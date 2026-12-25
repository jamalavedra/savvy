import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { WebSocket } from "ws";
import {
  PACING_TOLERANCE_MS,
  assertDebits,
  connect,
  deepgram,
  diagnostic,
  eventually,
  meeting,
  probe,
  row,
  stream,
} from "./audio-fixture.ts";

test(
  "a stream survives a sign-in transaction held for 6 s",
  {
    timeout: 40_000,
  },
  async () => {
    await deepgram("reset");
    const m = await meeting("held-user");
    const { ws, messages } = connect(m);
    await once(ws, "open");
    const streamed = stream(ws, 14_000);
    await eventually(async () => messages.length >= 2, 5000);
    await sleep(500);
    const held = probe("hold-auth", "ms=6000");
    await sleep(500);
    const before = messages.length;
    await streamed;
    await held;
    assert.equal(ws.readyState, WebSocket.OPEN);
    assert.ok(messages.length > before + 3, `${before} -> ${messages.length}`);
    ws.close();
    await once(ws, "close");
    await eventually(async () => (await row(m.id)).state === "paused", 5000);
    const closing = await diagnostic(m.id);
    assert.equal(closing.reason, "client_closed");
    assert.ok(
      Math.abs(closing.droppedBytes / 32 - 6000) <= PACING_TOLERANCE_MS,
      String(closing.droppedBytes),
    );
    assertDebits(await row(m.id), closing.deliveredBytes / 32);
    assert.ok(
      closing.deliveredBytes / 32 >= 14_000 - 6000 - PACING_TOLERANCE_MS,
    );
  },
);

test(
  "a stream survives a 1 s transaction queued behind a 6 s hold",
  {
    timeout: 40_000,
  },
  async () => {
    await deepgram("reset");
    const m = await meeting("chained-hold-user");
    const { ws, messages } = connect(m);
    await once(ws, "open");
    const streamed = stream(ws, 14_000);
    await eventually(async () => messages.length >= 2, 5000);
    await sleep(500);
    const held = probe("hold-auth", "ms=6000");
    await sleep(200);
    const chained = probe("hold-auth", "ms=1000");
    await held;
    await chained;
    await streamed;
    await sleep(300);
    assert.equal(ws.readyState, WebSocket.OPEN);
    ws.close();
    await once(ws, "close");
    await eventually(async () => (await row(m.id)).state === "paused", 5000);
    const closing = await diagnostic(m.id);
    assert.equal(closing.reason, "client_closed");
    assertDebits(await row(m.id), closing.deliveredBytes / 32);
  },
);
