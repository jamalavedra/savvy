import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import { createTestHarness } from "wrangler";
import { ADMIN_TOKEN, sealEmpty } from "./seal.ts";

const configPath = new URL("./entry.wrangler.jsonc", import.meta.url);
const secrets = {
  BETTER_AUTH_SECRET: "workerd-secret-workerd-secret-0123456789",
  SAVVY_ANTHROPIC_API_KEY: "synthetic",
  SAVVY_DEEPGRAM_API_KEY: "synthetic",
  ADMIN_TOKEN,
};
export const server = createTestHarness({ workers: [{ configPath, secrets }] });
export const FRAME = 3200;
const FRAME_MS = 100;
export const MAX_QUEUED_AUDIO = 160_000;
export const PACING_TOLERANCE_MS = 1000;
let base: URL;
let objectId: string;

before(async () => {
  base = (await server.listen()).url;
  await sealEmpty(server.fetch);
  objectId = (await probe<{ id: string }>("alarm")).id;
});
after(() => server.close());

type Row = Record<string, unknown>;
interface Diagnostic {
  reason: string;
  supplierFailure: boolean;
  clientCloseCode: number | null;
  upstreamBufferedBytes: number | null;
  upstreamWriteFailure: string | null;
  sessionId: string;
  deliveredBytes: number;
  droppedBytes: number;
}

export async function probe<T>(name: string, query = ""): Promise<T> {
  const response = await server.fetch(`/__probe/${name}?${query}`);
  const body = await response.text();
  assert.equal(response.status, 200, body);
  return (name === "token" ? body : JSON.parse(body)) as T;
}

export async function deepgram(action: string) {
  const response = await server.fetch(`/__deepgram/${action}`);
  return (await response.json()) as {
    connections: number;
    forwarded: number;
    open: number;
    requests: { authorization: string; query: string }[];
    closeCodes: number[];
  };
}

export async function sql(query: string): Promise<Row[]> {
  const storage = await server
    .getWorker()
    .getDurableObjectStorage("SavvyBackend", { id: objectId });
  return (await storage.exec(query)) as Row[];
}

export async function eventually(check: () => Promise<boolean>, ms: number) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `condition not met within ${ms} ms`);
    await sleep(100);
  }
}

export async function stop(m: Meeting, commandId = 1) {
  await api(m.token, `/v1/sessions/${m.id}/stop`, {
    leaseVersion: m.leaseVersion,
    commandId,
  });
}

async function api(token: string, path: string, body: unknown) {
  const response = await server.fetch(path, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
}

let sessions = 0;
export async function meeting(user: string) {
  const token = await probe<string>("token", `sub=${user}`);
  const id = `00000000-0000-4000-8000-${String(++sessions).padStart(12, "0")}`;
  const created = await api(token, "/v1/sessions", { sessionId: id });
  return { token, id, leaseVersion: Number(created.leaseVersion) };
}

export type Meeting = Awaited<ReturnType<typeof meeting>>;

export function connect(m: Meeting, source = "microphone") {
  const url = new URL(
    `/v1/sessions/${m.id}/audio/${source}?leaseVersion=${m.leaseVersion}&language=ca`,
    base,
  );
  url.protocol = "ws:";
  const ws = new WebSocket(url, {
    headers: { authorization: `Bearer ${m.token}` },
  });
  ws.on("error", () => {});
  const messages: string[] = [];
  ws.on("message", (data) => messages.push(String(data)));
  return { ws, messages };
}

export async function stream(ws: WebSocket, ms: number, every = FRAME_MS) {
  const started = performance.now();
  for (let sent = 0; sent < ms && ws.readyState === WebSocket.OPEN;) {
    ws.send(Buffer.alloc(FRAME));
    sent += every;
    await sleep(Math.max(0, started + sent - performance.now()));
  }
}

export async function row(id: string) {
  const [session] = await sql(
    `SELECT state,settled_ms,reserved_ms,(SELECT count(*) FROM session_reservations r WHERE r.session_id=s.id) AS open,(SELECT coalesce(sum(amount_ms),0) FROM usage_events WHERE kind='debit_meeting' AND session_id='${id}') AS debited,(SELECT coalesce(sum(meeting_ms_reserved),0) FROM allowance_grants g WHERE g.account_id=s.account_id) AS held FROM managed_sessions s WHERE local_session_id='${id}'`,
  );
  return session as {
    state: string;
    settled_ms: number;
    reserved_ms: number;
    open: number;
    debited: number;
    held: number;
  };
}

function closedLog(id: string): Diagnostic | undefined {
  for (const log of server.getLogs().toReversed()) {
    const match = /\{"event":"audio_closed".*?\}(?=["\s]|$)/.exec(
      JSON.stringify(log).replaceAll('\\"', '"'),
    );
    if (!match) continue;
    const diagnostic = JSON.parse(match[0]) as Diagnostic;
    if (diagnostic.sessionId === id) return diagnostic;
  }
  return undefined;
}

export async function diagnostic(id: string) {
  await eventually(async () => closedLog(id) !== undefined, 5000);
  return closedLog(id)!;
}

export function assertDebits(
  ended: Awaited<ReturnType<typeof row>>,
  ms: number,
) {
  assert.equal(ended.reserved_ms, 0);
  assert.equal(ended.open, 0);
  assert.equal(ended.debited, ended.settled_ms);
  assert.ok(
    Math.abs(ended.settled_ms - ms) <= PACING_TOLERANCE_MS,
    `settled ${ended.settled_ms} ms for ${ms} ms of audio`,
  );
}
