import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { WebSocket } from "ws";
import {
  server,
  FRAME,
  PACING_TOLERANCE_MS,
  probe,
  deepgram,
  sql,
  eventually,
  stop,
  meeting,
  type Meeting,
  connect,
  stream,
  row,
  diagnostic,
  assertDebits,
} from "./audio-fixture.ts";

test("a stream delivers transcripts and settles on client close", async () => {
  await deepgram("reset");
  const m = await meeting("stream-user");
  const { ws, messages } = connect(m);
  await once(ws, "open");
  await stream(ws, 3000);
  await eventually(async () => messages.length >= 3, 3000);
  assert.deepEqual(JSON.parse(messages[0]!), {
    type: "Results",
    start: 0,
    duration: 1,
    is_final: true,
    speech_final: true,
    channel: {
      alternatives: [
        {
          transcript: "Synthetic transcript",
          confidence: 0.9,
          languages: [],
        },
      ],
    },
  });
  const supplier = await deepgram("stats");
  assert.equal(supplier.forwarded, 30 * FRAME);
  assert.equal(supplier.requests[0]!.authorization, "Token synthetic");
  assert.match(supplier.requests[0]!.query, /model=nova-3/);
  assert.match(supplier.requests[0]!.query, /language=ca/);
  const closed = once(ws, "close");
  ws.close();
  await closed;
  await eventually(async () => (await row(m.id)).state === "paused", 5000);
  assertDebits(await row(m.id), 3000);
  assert.equal((await diagnostic(m.id)).reason, "client_closed");
  await eventually(async () => (await deepgram("stats")).open === 0, 3000);
});

test("rejections before upgrade answer with the JSON error body", async () => {
  const m = await meeting("reject-user");
  const url = `/v1/sessions/${m.id}/audio/microphone?leaseVersion=99`;
  const upgrade = { upgrade: "websocket", connection: "Upgrade" };
  const stale = await server.fetch(url, {
    headers: { ...upgrade, authorization: `Bearer ${m.token}` },
  });
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), {
    code: "session_conflict",
    message: "expired or stale lease",
  });
  const unsigned = await server.fetch(url, { headers: upgrade });
  assert.equal(unsigned.status, 401);
  assert.equal(
    ((await unsigned.json()) as { code: string }).code,
    "sign_in_required",
  );
});

test("an unexpected failure before the upgrade is logged with its cause", async () => {
  const m = await meeting("broken-user");
  await sql("ALTER TABLE attempt_counters RENAME TO misplaced");
  try {
    const failed = await server.fetch(
      `/v1/sessions/${m.id}/audio/microphone?leaseVersion=${m.leaseVersion}`,
      {
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          authorization: `Bearer ${m.token}`,
        },
      },
    );
    assert.equal(failed.status, 500);
    assert.deepEqual(await failed.json(), {
      code: "internal",
      message: "audio upgrade failed",
    });
  } finally {
    await sql("ALTER TABLE misplaced RENAME TO attempt_counters");
  }
  await eventually(
    async () =>
      /audio upgrade failed.*no such table: attempt_counters/.test(
        JSON.stringify(server.getLogs()),
      ),
    3000,
  );
  await stop(m);
});

test(
  "the 129th audio socket is refused at the capacity ceiling",
  {
    timeout: 120_000,
  },
  async () => {
    await deepgram("reset");
    const meetings: Meeting[] = [];
    for (let i = 0; i < 64; i++) meetings.push(await meeting(`capacity-${i}`));
    const sockets = meetings.flatMap((m) =>
      ["microphone", "system"].map((source) => connect(m, source).ws),
    );
    await Promise.all(sockets.map((ws) => once(ws, "open")));
    const extra = await meeting("capacity-extra");
    const refused = await server.fetch(
      `/v1/sessions/${extra.id}/audio/microphone?leaseVersion=${extra.leaseVersion}`,
      {
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          authorization: `Bearer ${extra.token}`,
        },
      },
    );
    assert.equal(refused.status, 429);
    assert.deepEqual(await refused.json(), {
      code: "rate_limited",
      message: "audio connection capacity reached",
      retryAfterMs: 1000,
    });
    const closed = sockets.map((ws) => once(ws, "close"));
    for (const ws of sockets) ws.close();
    await Promise.all(closed);
    await eventually(async () => (await deepgram("stats")).open === 0, 10_000);
    const retry = connect(extra);
    await once(retry.ws, "open");
    retry.ws.close();
    await once(retry.ws, "close");
  },
);

test("an abrupt client drop keeps the meeting active for a reconnect", async () => {
  await deepgram("reset");
  const m = await meeting("drop-user");
  const first = connect(m);
  await once(first.ws, "open");
  await stream(first.ws, 1000);
  first.ws.terminate();
  const dropped = await diagnostic(m.id);
  assert.equal(dropped.reason, "client_closed");
  assert.equal(dropped.clientCloseCode, 1006);
  const kept = await row(m.id);
  assert.equal(kept.state, "active");
  assert.ok(kept.settled_ms > 0);
  const next = connect(m);
  await once(next.ws, "open");
  await stream(next.ws, 1000);
  next.ws.close();
  await once(next.ws, "close");
  await eventually(async () => (await row(m.id)).state === "paused", 5000);
  assertDebits(await row(m.id), 2000);
});

test("a client that stops reading frees its source after a supplier close", async () => {
  await deepgram("reset");
  const m = await meeting("deaf-user");
  const first = connect(m);
  await once(first.ws, "open");
  await stream(first.ws, 1000);
  (first.ws as unknown as { _socket: { pause(): void } })._socket.pause();
  await deepgram("close");
  assert.equal((await diagnostic(m.id)).reason, "supplier_closed");
  const next = connect(m);
  await once(next.ws, "open");
  await stream(next.ws, 2000);
  await eventually(async () => next.messages.length === 2, 3000);
  assert.equal(next.ws.readyState, WebSocket.OPEN);
  first.ws.terminate();
  next.ws.close();
  await once(next.ws, "close");
  await eventually(async () => (await row(m.id)).state === "paused", 5000);
});

test(
  "resetting the object mid-stream ends the session through its lease",
  {
    timeout: 60_000,
  },
  async () => {
    await deepgram("reset");
    const m = await meeting("reset-user");
    const { ws } = connect(m);
    await once(ws, "open");
    const closed = once(ws, "close");
    void stream(ws, 15_000);
    await sleep(7000);
    await server.fetch("/__probe/reset").catch(() => {});
    await closed;
    assert.equal((await server.fetch("/ready")).status, 200);
    const kept = await row(m.id);
    assert.equal(kept.state, "active");
    assert.ok(kept.reserved_ms > 0);
    assert.ok(
      kept.settled_ms > 0 && kept.settled_ms <= 7000 + PACING_TOLERANCE_MS,
      String(kept.settled_ms),
    );
    // Lapse the lease now instead of waiting out its 30 s.
    await sql(
      `UPDATE managed_sessions SET lease_expires_ms=${Date.now()} WHERE local_session_id='${m.id}'`,
    );
    await probe("fire");
    await eventually(async () => (await row(m.id)).state === "stopped", 5000);
    const ended = await row(m.id);
    assert.equal(ended.reserved_ms, 0);
    assert.equal(ended.open, 0);
    assert.equal(ended.held, 0);
    assert.equal(ended.settled_ms, kept.settled_ms);
    assert.equal(ended.debited, kept.settled_ms);
  },
);
