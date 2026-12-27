import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import {
  server,
  MAX_QUEUED_AUDIO,
  deepgram,
  eventually,
  stop,
  meeting,
  connect,
  stream,
  row,
  diagnostic,
} from "./audio-fixture.ts";
import { ADMIN_TOKEN } from "./seal.ts";

test("a supplier close ends the stream on the supplier-failure path", async () => {
  await deepgram("reset");
  const m = await meeting("supplier-close-user");
  const { ws } = connect(m);
  await once(ws, "open");
  await stream(ws, 1000);
  const closed = once(ws, "close");
  await deepgram("close");
  await closed;
  const closing = await diagnostic(m.id);
  assert.equal(closing.reason, "supplier_closed");
  assert.equal(closing.supplierFailure, true);
  const status = await server.fetch("/__admin/status", {
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  const counts = (await status.json()) as Record<string, number>;
  assert.ok(
    counts.transcription_provider_failures_5m! >= 1,
    JSON.stringify(counts),
  );
  const kept = await row(m.id);
  assert.equal(kept.state, "active");
  await stop(m);
  const ended = await row(m.id);
  assert.equal(ended.state, "stopped");
  assert.equal(ended.reserved_ms, 0);
  assert.equal(ended.open, 0);
  assert.equal(ended.debited, ended.settled_ms);
  assert.equal(ended.settled_ms, kept.settled_ms);
});

test(
  "a stalled supplier fails within a bounded backlog",
  {
    timeout: 30_000,
  },
  async () => {
    await deepgram("reset");
    await deepgram("stall");
    const m = await meeting("stall-user");
    const { ws } = connect(m);
    await once(ws, "open");
    const closed = once(ws, "close");
    await stream(ws, 9000);
    await closed;
    const stalled = await diagnostic(m.id);
    assert.equal(stalled.reason, "pump_provider_unavailable");
    assert.equal(stalled.supplierFailure, true);
    assert.equal(stalled.upstreamWriteFailure, "socket output limit");
    assert.ok(stalled.upstreamBufferedBytes! <= MAX_QUEUED_AUDIO);
    const supplier = await deepgram("stats");
    assert.ok(supplier.forwarded <= MAX_QUEUED_AUDIO);
    await eventually(async () => (await deepgram("stats")).open === 0, 3000);
    assert.deepEqual((await deepgram("stats")).closeCodes, [1005]);
    assert.equal((await row(m.id)).state, "active");
    await deepgram("reset");
    const next = connect(m);
    await once(next.ws, "open");
    await stream(next.ws, 1000);
    await eventually(async () => next.messages.length === 1, 3000);
    next.ws.close();
    await once(next.ws, "close");
    await eventually(async () => (await row(m.id)).state === "paused", 5000);
  },
);

test(
  "a supplier that never completes the upgrade fails after 10 s",
  {
    timeout: 30_000,
  },
  async () => {
    await deepgram("reset");
    await deepgram("hang");
    const m = await meeting("hang-user");
    const started = performance.now();
    const { ws, messages } = connect(m);
    await once(ws, "open");
    // The app sends audio as soon as its own socket opens.
    await stream(ws, 15_000);
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 10_000 && elapsed < 12_000, String(elapsed));
    assert.deepEqual(
      messages.map((text) => JSON.parse(text)),
      [{ type: "SavvyControl", reason: "provider_unavailable" }],
    );
    const failed = await diagnostic(m.id);
    assert.equal(failed.reason, "supplier_handshake_failed");
    assert.equal(failed.supplierFailure, true);
    assert.equal(failed.supplierStatus, null);
    assert.equal((await row(m.id)).state, "active");
    await deepgram("reset");
    await stop(m);
  },
);

test("a supplier that refuses the connection is logged with its status", async () => {
  await deepgram("reset");
  await deepgram("refuse");
  const m = await meeting("refused-user");
  const { ws } = connect(m);
  await once(ws, "close");
  const refused = await diagnostic(m.id);
  assert.equal(refused.reason, "supplier_handshake_failed");
  assert.equal(refused.supplierStatus, 402);
  await deepgram("reset");
  await stop(m);
});
