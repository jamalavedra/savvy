// Budgets for what Cloudflare bills, measured in the real runtime. Rows written
// cost a thousand times more than rows read, so a write per audio frame is the
// expensive mistake; reads must only stay independent of how much history exists.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import { createTestHarness } from "wrangler";
import { ADMIN_TOKEN, sealEmpty } from "./seal.ts";
import type { Usage } from "./usage.ts";

// An account with billing and no news: every sweep finds an empty event list.
const stripe = createServer((_, res) =>
  res.end(JSON.stringify({ data: [], has_more: false })),
).listen(0, "127.0.0.1");
await once(stripe, "listening");
const { port } = stripe.address() as { port: number };
const server = createTestHarness({
  workers: [
    {
      configPath: new URL("./entry.wrangler.jsonc", import.meta.url),
      secrets: {
        BETTER_AUTH_SECRET: "workerd-secret-workerd-secret-0123456789",
        SAVVY_ANTHROPIC_API_KEY: "synthetic",
        SAVVY_DEEPGRAM_API_KEY: "synthetic",
        SAVVY_STRIPE_BASE_URL: `http://127.0.0.1:${port}`,
        SAVVY_STRIPE_SECRET_KEY: "synthetic",
        SAVVY_STRIPE_WEBHOOK_SECRET: "synthetic",
        SAVVY_STRIPE_PRICE_MONTHLY: "price_monthly",
        SAVVY_STRIPE_PRICE_PACK: "price_pack",
        ADMIN_TOKEN,
      },
    },
  ],
});
// The desktop client sends 50 ms of 16 kHz PCM per frame and source.
const FRAME = 1600;
const FRAME_MS = 50;
const HISTORY = 4000;
let base: URL;
let objectId: string;

before(async () => {
  base = (await server.listen()).url;
  await sealEmpty(server.fetch);
  objectId = (await probe<{ id: string }>("alarm")).id;
});
after(async () => {
  await server.close();
  stripe.closeAllConnections();
  stripe.close();
});

async function probe<T>(name: string, query = "", body?: string): Promise<T> {
  const response = await server.fetch(`/__probe/${name}?${query}`, {
    method: body === undefined ? "GET" : "POST",
    body,
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return (name === "token" ? text : JSON.parse(text)) as T;
}
const usage = () => probe<Usage>("usage");
const reset = () => probe<Usage>("usage", "reset");

async function api(token: string, path: string, body?: unknown) {
  const response = await server.fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text) as Record<string, unknown>;
}

/** A signed-in account with ten hours of meeting time. */
async function customer(sub: string) {
  const token = await probe<string>("token", `sub=${sub}`);
  await api(token, "/v1/account");
  await probe(
    "sql",
    "",
    `INSERT INTO allowance_grants(account_id,origin,kind,meeting_ms_total,briefs_total,valid_from_ms,policy_version,created_at_ms) SELECT id,'${sub}','pack',36000000,6,0,'v',0 FROM accounts WHERE subject='${sub}'`,
  );
  return token;
}

/** What one request costs, with its answer discarded. */
async function cost(run: () => Promise<unknown>) {
  await reset();
  await run();
  return usage();
}

/** One maintenance tick on an object that was hibernating, as when idle. */
async function idleTick() {
  await server.getWorker().evictDurableObject("SavvyBackend", { id: objectId });
  await reset();
  await server.getWorker().evictDurableObject("SavvyBackend", { id: objectId });
  await probe("fire");
  // The tick ends with the event sweep recording when it ran.
  const swept = (spent: Usage) =>
    Object.keys(spent.sql).some((sql) => sql.includes("SET cursor=NULL"));
  for (let i = 0; !swept(await usage()); i++) {
    assert.ok(i < 200, "the billing sweep did not finish");
    await sleep(20);
  }
  await sleep(200);
  return usage();
}

test("a two-source meeting writes rows at checkpoints, not for every frame", async () => {
  const token = await customer("budget-meeting");
  const id = "00000000-0000-4000-8000-0000000000b1";
  const { leaseVersion } = await api(token, "/v1/sessions", { sessionId: id });
  const sockets = ["microphone", "system"].map((source) => {
    const url = new URL(
      `/v1/sessions/${id}/audio/${source}?leaseVersion=${leaseVersion}`,
      base,
    );
    url.protocol = "ws:";
    return new WebSocket(url, {
      headers: { authorization: `Bearer ${token}` },
    });
  });
  await Promise.all(sockets.map((ws) => once(ws, "open")));
  const started = performance.now();
  const stream = async (from: number, until: number) => {
    for (let at = from; at < until; at += FRAME_MS) {
      for (const ws of sockets) ws.send(Buffer.alloc(FRAME));
      await sleep(Math.max(0, started + at + FRAME_MS - performance.now()));
    }
  };
  await stream(0, 1000);
  await reset();
  await stream(1000, 11_000);
  const spent = await usage();
  for (const ws of sockets) {
    assert.equal(ws.readyState, WebSocket.OPEN);
    ws.close();
  }
  await Promise.all(sockets.map((ws) => once(ws, "close")));
  const detail = JSON.stringify(spent.sql, null, 1);
  // 400 frames and two or three checkpoints of about 11 rows.
  assert.ok(spent.rowsWritten > 0, "checkpoints settle the ledger");
  assert.ok(spent.rowsWritten <= 50, `${spent.rowsWritten} rows: ${detail}`);
  assert.ok(spent.statements <= 1400, `${spent.statements} runs: ${detail}`);
  assert.ok(spent.alarmsRun <= 1, `${spent.alarmsRun} alarms`);
  // The export before each deploy reads the whole ledger while customers wait.
  const kept = await probe<unknown[]>(
    "sql",
    "",
    `SELECT kind,amount_ms FROM usage_events WHERE session_id='${id}'`,
  );
  assert.equal(kept.length, 1, `ledger rows kept: ${JSON.stringify(kept)}`);
});

test("history does not make requests, meetings or idle ticks read more", async () => {
  const token = await customer("budget-history");
  const start = (n: number) =>
    api(token, "/v1/sessions", {
      sessionId: `00000000-0000-4000-8000-0000000001b${n}`,
    });
  const stop = (n: number) =>
    api(token, `/v1/sessions/00000000-0000-4000-8000-0000000001b${n}/stop`, {
      leaseVersion: 1,
      commandId: 1,
    });
  const measure = async (n: number) => {
    const account = await cost(() => api(token, "/v1/account"));
    const session = await cost(() => start(n));
    await stop(n);
    return { account, session, idle: await idleTick() };
  };
  const fresh = await measure(1);
  // An empty meeting old enough for the next one to clear it away.
  await probe(
    "sql",
    "",
    "UPDATE managed_sessions SET updated_at_ms=0 WHERE state='stopped'",
  );
  const rows = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${HISTORY})`;
  for (const insert of [
    `INSERT INTO accounts(id,issuer,subject,created_at_ms) ${rows} SELECT 100000+i,'history','user-'||i,0 FROM n`,
    `INSERT INTO allowance_grants(account_id,origin,kind,meeting_ms_total,briefs_total,valid_from_ms,policy_version,created_at_ms) ${rows} SELECT 100000+i,'history:'||i,'pack',1000,1,0,'v',0 FROM n`,
    `INSERT INTO subscriptions(account_id,stripe_subscription_id,price_id,status,updated_at_ms) ${rows} SELECT 100000+i,'sub_'||i,'price','canceled',0 FROM n`,
    `INSERT INTO managed_sessions(id,account_id,local_session_id,state,settled_ms,created_at_ms,updated_at_ms) ${rows} SELECT 100000+i,100000+i,'session-'||i,'stopped',5,0,0 FROM n`,
    `INSERT INTO provider_requests(account_id,request_key,operation,state,created_at_ms) ${rows} SELECT 100000+i,'request-'||i,'advice','succeeded',0 FROM n`,
    `INSERT INTO usage_events(account_id,session_id,kind,operation_key,created_at_ms) ${rows} SELECT 100000+i,'session-'||i,'settlement','session:'||(100000+i)||':0:5',0 FROM n`,
    `INSERT INTO checkouts(account_id,request_key,product,state,stripe_id) ${rows} SELECT 100000+i,'purchase','pack','complete','cs_'||i FROM n`,
    `INSERT INTO billing_events(stripe_event_id,event_type,status,created_at_ms) ${rows} SELECT 'evt_'||i,'invoice.paid','processed',0 FROM n`,
  ])
    await probe("sql", "", insert);
  const aged = await measure(2);
  for (const name of ["account", "session", "idle"] as const)
    assert.ok(
      aged[name].rowsRead <= fresh[name].rowsRead + 60,
      `${name} read ${fresh[name].rowsRead} rows, then ${aged[name].rowsRead}: ${JSON.stringify(
        Object.entries(aged[name].sql).filter(
          ([sql, s]) => s.rowsRead > (fresh[name].sql[sql]?.rowsRead ?? 0) + 5,
        ),
      )}`,
    );
  // The heartbeat, the next alarm and the sweep, plus the probe firing this one.
  assert.ok(
    aged.idle.rowsWritten <= 4,
    JSON.stringify({
      ...aged.idle,
      sql: Object.entries(aged.idle.sql).filter(([, s]) => s.rowsWritten),
    }),
  );
});

test("an idle object may hibernate as soon as its tick is done", async () => {
  await idleTick();
  // Eviction waits for whatever still holds the object in memory, and billed.
  const started = performance.now();
  await server.getWorker().evictDurableObject("SavvyBackend", { id: objectId });
  assert.ok(performance.now() - started < 1000);
});
