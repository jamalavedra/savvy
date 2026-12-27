import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import { transcriptionModels } from "../../src/lib/transcriptionModels.js";
import { openServiceDatabase } from "./db.js";
import { ServiceState } from "./state.js";
import { configuration } from "./config.js";
import { ApiError } from "./errors.js";
import { insertGrant, balance } from "./billing.js";
import { createSession, sessionView, lifecycle } from "./sessions.js";
import { attachAudio, upstreamUrl } from "./transcription.js";

const ID = "00000000-0000-0000-0000-000000000001";
async function fixture(
  t: TestContext,
  rejectSupplier: boolean | "stall" = false,
  tokenMs = 60_000n,
) {
  const db = openServiceDatabase(":memory:");
  let now = 1_700_000_000_000n;
  let supplierConnections = 0,
    forwarded = 0,
    transcript = "Synthetic transcript";
  const supplier = createServer();
  const rawSupplierSockets = new Set<Duplex>();
  const stalled: (() => void)[] = [];
  const supplierSockets = new WebSocketServer({ noServer: true });
  supplier.on("upgrade", (req, socket, head) => {
    rawSupplierSockets.add(socket);
    socket.on("close", () => rawSupplierSockets.delete(socket));
    supplierConnections++;
    assert.equal(req.headers.authorization, "Token synthetic");
    const url = new URL(req.url!, "http://supplier");
    assert.equal(url.searchParams.get("model"), "nova-3");
    assert.equal(url.searchParams.get("mip_opt_out"), "true");
    if (rejectSupplier === "stall") {
      stalled.push(() => supplier.emit("upgrade", req, socket, head));
      return;
    }
    if (rejectSupplier) {
      socket.end("HTTP/1.1 503 Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    supplierSockets.handleUpgrade(req, socket, head, (ws) => {
      ws.on("error", () => {});
      ws.on("message", (data, binary) => {
        if (!binary) return;
        forwarded += (data as Buffer).length;
        ws.send(
          JSON.stringify({
            type: "Results",
            start: 0,
            duration: 0.02,
            is_final: true,
            speech_final: true,
            metadata: { secret: "must disappear" },
            channel: {
              alternatives: [
                {
                  transcript,
                  confidence: 0.9,
                  languages: ["es", { secret: "must disappear" }],
                  words: [{ word: "hidden" }],
                },
              ],
            },
          }),
        );
      });
    });
  });
  supplier.listen(0, "127.0.0.1");
  await once(supplier, "listening");
  const supplierAddress = supplier.address();
  assert.ok(supplierAddress && typeof supplierAddress !== "string");
  const state = new ServiceState(
    configuration({
      SAVVY_STRIPE_SECRET_KEY: "synthetic",
      SAVVY_STRIPE_WEBHOOK_SECRET: "synthetic",
      SAVVY_STRIPE_PRICE_MONTHLY: "price_monthly",
      SAVVY_STRIPE_PRICE_PACK: "price_pack",
      SAVVY_ANTHROPIC_API_KEY: "synthetic",
      SAVVY_DEEPGRAM_API_KEY: "synthetic",
      SAVVY_DEEPGRAM_URL: `ws://127.0.0.1:${supplierAddress.port}/listen`,
    }),
    db,
    () => now,
    async (headers) => {
      if (
        !["Bearer valid", "Bearer foreign"].includes(
          headers.authorization ?? "",
        )
      )
        throw new ApiError("sign_in_required", "invalid test token");
      return {
        accountId: headers.authorization === "Bearer foreign" ? 2n : 1n,
        subject: "a",
        expiresAtMs: now + tokenMs,
        displayIdentity: {
          issuer: "issuer",
          subject: "a",
          name: null,
          email: null,
          emailVerified: false,
        },
      };
    },
  );
  db.prepare(
    "INSERT INTO accounts(id,issuer,subject,created_at_ms) VALUES(1,'issuer','a',0)",
  ).run();
  db.transaction(() => {
    insertGrant(db, 1n, "pack", "pack", 10_800_000n, 6n, now, null);
    createSession(db, 1n, ID, now);
  }).immediate();
  const server = createServer();
  let closeAudio = attachAudio(server, state);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `ws://127.0.0.1:${address.port}/v1/sessions/${ID}/audio`;
  t.after(async () => {
    await closeAudio();
    for (const ws of supplierSockets.clients) ws.terminate();
    supplierSockets.close();
    for (const socket of rawSupplierSockets) socket.destroy();
    for (const listener of [server, supplier]) {
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
    db.close();
  });
  const connect = (source = "microphone", token = "valid", version = 1) => {
    const ws = new WebSocket(
      `${base}/${source}?leaseVersion=${version}&language=ca`,
      { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 2000 },
    );
    ws.on("error", () => {});
    return ws;
  };
  return {
    state,
    db,
    connect,
    closeAudio,
    async reopenRelay() {
      await closeAudio();
      closeAudio = attachAudio(server, state);
    },
    supplierSockets,
    acceptStalled() {
      rejectSupplier = false;
      for (const retry of stalled) retry();
    },
    advance(ms: bigint) {
      now += ms;
    },
    hears(words: string) {
      transcript = words;
    },
    view: () => sessionView(db, 1n, ID, now),
    calls: () => supplierConnections,
    forwarded: () => forwarded,
  };
}
async function waitFor(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), "condition did not settle");
}

test("audio upgrade rejects unauthorized and stale leases before supplier connection", async (t) => {
  const h = await fixture(t);
  for (const [token, version] of [
    ["wrong", 1],
    ["valid", 99],
  ] as const) {
    const ws = h.connect("microphone", token, version);
    await assert.rejects(once(ws, "open"));
    assert.equal(h.calls(), 0);
  }
  const ws = h.connect("unknown");
  await assert.rejects(once(ws, "open"));
  assert.equal(h.calls(), 0);
});

test("an unexpected failure while audio connects is logged with its cause", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const h = await fixture(t);
  h.db.exec("DROP TABLE attempt_counters");
  await assert.rejects(once(h.connect(), "open"), /500/);
  assert.match(
    errors.mock.calls.map((call) => call.arguments.join(" ")).join(),
    /^audio upgrade failed .*no such table: attempt_counters$/,
  );
});

test("supplier handshake failure delivers typed control and never charges", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const logs = t.mock.method(console, "info", () => {});
  const h = await fixture(t, true),
    ws = h.connect();
  const message = once(ws, "message");
  const closed = once(ws, "close");
  await once(ws, "open");
  const [data] = await message;
  assert.deepEqual(JSON.parse(String(data)), {
    type: "SavvyControl",
    reason: "provider_unavailable",
  });
  await closed;
  assert.equal(h.view().settledMs, 0n);
  assert.equal(h.calls(), 1);
  assert.deepEqual(
    warnings.mock.calls.map((call) => call.arguments),
    [["transcription provider unavailable"]],
  );
  const { reason, supplierStatus } = JSON.parse(
    String(logs.mock.calls[0]!.arguments),
  );
  assert.deepEqual(
    [reason, supplierStatus],
    ["supplier_handshake_failed", 503],
  );
});

test("silent reconnect attempts are durably limited before supplier handshakes", async (t) => {
  const h = await fixture(t, true);
  for (let attempt = 0; attempt < 12; attempt++) {
    const ws = h.connect();
    await once(ws, "close");
  }
  assert.equal(h.calls(), 12);
  await h.reopenRelay();
  const limited = h.connect();
  await assert.rejects(once(limited, "open"));
  assert.equal(h.calls(), 12);
  assert.equal(h.view().settledMs, 0n);
});

test("accepted PCM produces filtered transcripts and EOF settles full observed coverage once", async (t) => {
  const h = await fixture(t),
    ws = h.connect();
  await once(ws, "open");
  const message = once(ws, "message");
  ws.send(Buffer.alloc(640));
  const [data] = await message;
  assert.deepEqual(JSON.parse(String(data)), {
    type: "Results",
    start: 0,
    duration: 0.02,
    is_final: true,
    speech_final: true,
    channel: {
      alternatives: [
        {
          transcript: "Synthetic transcript",
          confidence: 0.9,
          languages: ["es"],
        },
      ],
    },
  });
  assert.equal(h.forwarded(), 640);
  const closed = once(ws, "close");
  ws.close();
  await closed;
  await waitFor(() => h.view().state === "paused");
  assert.equal(h.view().settledMs, 20n);
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
  assert.deepEqual(
    h.db
      .prepare(
        "SELECT count(*) AS n FROM usage_events WHERE kind='debit_meeting'",
      )
      .get(),
    { n: 1n },
  );
});

test("invalid terminal frame settles earlier accepted audio and stops both sockets", async (t) => {
  const h = await fixture(t),
    ws = h.connect();
  await once(ws, "open");
  const message = once(ws, "message");
  ws.send(Buffer.alloc(640));
  await message;
  const closed = once(ws, "close");
  ws.send(Buffer.alloc(3));
  await closed;
  await waitFor(() => h.view().state === "paused");
  assert.equal(h.view().settledMs, 20n);
  assert.equal(h.forwarded(), 640);
  await waitFor(() => h.supplierSockets.clients.size === 0);
});

test("two sources share coverage, superseded connections close, and pause prevents further delivery", async (t) => {
  const h = await fixture(t),
    mic = h.connect(),
    system = h.connect("system");
  await Promise.all([once(mic, "open"), once(system, "open")]);
  const transcripts = [once(mic, "message"), once(system, "message")];
  mic.send(Buffer.alloc(640));
  system.send(Buffer.alloc(640));
  await Promise.all(transcripts);
  const oldClosed = once(mic, "close");
  const next = h.connect();
  await once(next, "open");
  await oldClosed;
  assert.equal(h.view().state, "active");
  await waitFor(() => h.calls() === 3);
  h.advance(20n);
  const nextTranscript = once(next, "message");
  next.send(Buffer.alloc(640));
  await nextTranscript;
  h.advance(20n);
  const closed = [once(next, "close"), once(system, "close")];
  lifecycle(h.state, 1n, ID, "pause", 1n, 1n);
  await Promise.all(closed);
  assert.equal(h.view().settledMs, 40n);
  assert.equal(h.forwarded(), 1920);
});

test("supplier loss absorbs uncheckpointed time while explicit drain settles observed audio", async (t) => {
  const logs: string[] = [];
  t.mock.method(console, "info", (line: string) => logs.push(line));
  for (const drain of [false, true]) {
    const h = await fixture(t),
      ws = h.connect();
    await once(ws, "open");
    const transcript = once(ws, "message");
    ws.send(Buffer.alloc(640));
    await transcript;
    const closed = once(ws, "close");
    if (drain) {
      h.state.draining = true;
      await h.closeAudio();
    } else for (const socket of h.supplierSockets.clients) socket.terminate();
    await closed;
    assert.equal(h.view().settledMs, drain ? 20n : 0n);
    const diagnostic = JSON.parse(logs.at(-1)!);
    assert.equal(
      diagnostic.reason,
      drain ? "client_closed" : "supplier_closed",
    );
    assert.equal(diagnostic.supplierFailure, !drain);
  }
});

test("reconnecting after supplier loss never debits the abandoned audio tail", async (t) => {
  const h = await fixture(t);
  const first = h.connect();
  await once(first, "open");
  const received = once(first, "message");
  first.send(Buffer.alloc(640));
  await received;
  const closed = once(first, "close");
  for (const socket of h.supplierSockets.clients) socket.terminate();
  await closed;
  assert.equal(h.view().settledMs, 0n);
  h.advance(100n);
  const next = h.connect();
  await once(next, "open");
  const fresh = once(next, "message");
  next.send(Buffer.alloc(640));
  await fresh;
  assert.equal(h.view().settledMs, 0n);
  const stopped = once(next, "close");
  next.close();
  await stopped;
  await waitFor(() => h.view().state === "paused");
  assert.equal(h.view().settledMs, 20n);
});

test("abnormal client drop can reconnect without pausing the meeting", async (t) => {
  const h = await fixture(t);
  const first = h.connect();
  await once(first, "open");
  const received = once(first, "message");
  first.send(Buffer.alloc(640));
  await received;
  const closed = once(first, "close");
  first.terminate();
  await closed;
  await waitFor(
    () =>
      h.view().state === "active" &&
      balance(h.db, 1n, h.state.clock()).meetingMsReserved === 0n,
  );
  const next = h.connect();
  await once(next, "open");
  const transcript = once(next, "message");
  next.send(Buffer.alloc(640));
  await transcript;
  const nextClosed = once(next, "close");
  next.close();
  await nextClosed;
  await waitFor(() => h.view().state === "paused");
});

test("a connection that the pause for silence overtook carries the meeting on, but not past a mute", async (t) => {
  const h = await fixture(t);
  const speak = async (ws: WebSocket) => {
    await once(ws, "open");
    const transcript = once(ws, "message");
    ws.send(Buffer.alloc(640));
    await transcript;
  };
  const first = h.connect();
  await speak(first);
  const closed = once(first, "close");
  h.advance(5000n);
  await closed;
  await waitFor(() => h.view().state === "paused");
  // The service had answered "active" with this lease just before the pause.
  const next = h.connect();
  await speak(next);
  assert.equal(h.view().state, "active");
  const muted = once(next, "close");
  const { leaseVersion } = h.view();
  assert.equal(
    lifecycle(h.state, 1n, ID, "pause", leaseVersion, 1n).settledMs,
    40n,
  );
  await muted;
  await assert.rejects(once(h.connect(), "open"));
  assert.equal(h.view().pauseReason, "user");
});

test("upstream language selection fixes the supplier model and replaces caller query options", () => {
  const url = new URL(
    upstreamUrl("wss://supplier/listen?model=other", "klingon"),
  );
  assert.equal(url.searchParams.get("language"), "multi");
  assert.equal(url.searchParams.get("model"), "nova-3");
});

test("every language the app offers reaches the supplier unchanged", () => {
  const app = readFileSync(
    new URL("../../src/App.tsx", import.meta.url),
    "utf8",
  );
  const picker = /const conversationLanguages = \[([\s\S]*?)\n\];/.exec(app);
  assert.ok(picker);
  // The app hides picker entries that no transcription model lists.
  const listed = new Set(
    Object.values(transcriptionModels).flatMap((models) =>
      models.flatMap((model) => model.languages),
    ),
  );
  const offered = [...picker[1]!.matchAll(/value: "([^"]+)"/g)]
    .map((match) => match[1]!)
    .filter((code) => listed.has(code));
  assert.ok(offered.length);
  const sent = offered.map((code) =>
    new URL(upstreamUrl("wss://supplier/listen", code)).searchParams.get(
      "language",
    ),
  );
  assert.deepEqual(sent, offered);
});

test("idle and disabled accounts close supplier work without charging a silent tail", async (t) => {
  const logs: string[] = [];
  t.mock.method(console, "info", (line: string) => logs.push(line));
  for (const disabled of [false, true]) {
    const h = await fixture(t),
      ws = h.connect();
    await once(ws, "open");
    const transcript = once(ws, "message");
    ws.send(Buffer.alloc(640));
    await transcript;
    const closed = once(ws, "close");
    if (disabled) h.db.prepare("UPDATE accounts SET disabled=1").run();
    else h.advance(5000n);
    await closed;
    await waitFor(() => h.supplierSockets.clients.size === 0);
    assert.equal(h.view().settledMs, 20n);
    assert.equal(h.view().state, "paused");
    const diagnostic = JSON.parse(logs.at(-1)!);
    assert.equal(diagnostic.event, "audio_closed");
    assert.equal(
      diagnostic.reason,
      disabled ? "account_disabled" : "audio_idle",
    );
    assert.equal(diagnostic.sessionId, ID);
    assert.equal(diagnostic.supplierFailure, false);
    assert.equal(diagnostic.lastDeliveredAgeMs, disabled ? 0 : 5000);
    assert.equal(diagnostic.lastReceivedAgeMs, disabled ? 0 : 5000);
    assert.equal(diagnostic.receivedBytes, 640);
    assert.equal(diagnostic.deliveredBytes, 640);
    assert.deepEqual(
      Object.keys(diagnostic).sort(),
      [
        "event",
        "source",
        "reason",
        "sessionId",
        "supplierFailure",
        "lastDeliveredAgeMs",
        "lastReceivedAgeMs",
        "receivedBytes",
        "deliveredBytes",
        "droppedBytes",
        "tokenRemainingMs",
        "queuedBytes",
        "outputBytes",
        "clientState",
        "upstreamState",
        "clientCloseCode",
        "supplierCloseCode",
        "supplierStatus",
        "upstreamBufferedBytes",
        "upstreamWriteFailure",
      ].sort(),
    );
    assert.equal(diagnostic.upstreamWriteFailure, null);
    assert.ok(!logs.join(" ").includes("Synthetic transcript"));
    assert.ok(!logs.join(" ").includes("Bearer"));
  }
});

test("a live stream ends when the service drains, assistance pauses or its token expires", async (t) => {
  const logs: string[] = [];
  t.mock.method(console, "info", (line: string) => logs.push(line));
  type Harness = Awaited<ReturnType<typeof fixture>>;
  for (const [reason, end] of [
    ["service_draining", (h: Harness) => (h.state.draining = true)],
    ["assistance_paused", (h: Harness) => (h.state.aiPaused = true)],
    ["token_expired", (h: Harness) => h.advance(60_000n)],
  ] as const) {
    const h = await fixture(t),
      ws = h.connect();
    await once(ws, "open");
    const transcript = once(ws, "message");
    ws.send(Buffer.alloc(640));
    await transcript;
    end(h);
    await waitFor(() => ws.readyState === WebSocket.CLOSED);
    assert.equal(JSON.parse(logs.at(-1)!).reason, reason);
  }
});

test(
  "audio sent while a slow supplier accepts is held, then delivered and charged",
  { timeout: 10_000 },
  async (t) => {
    const h = await fixture(t, "stall"),
      ws = h.connect();
    await once(ws, "open");
    // Eight seconds of speech: more than an open stream may queue.
    for (let i = 0; i < 160; i++) ws.send(Buffer.alloc(1600));
    const heard = once(ws, "message");
    ws.send(JSON.stringify({ type: "SavvyAuth", token: "valid" }));
    await heard;
    let received = 0;
    ws.on("message", () => {
      received++;
      h.advance(50n);
    });
    h.acceptStalled();
    await waitFor(() => received >= 5);
    ws.send(Buffer.alloc(1600));
    await waitFor(() => received >= 10);
    assert.equal(ws.readyState, WebSocket.OPEN);
    const closed = once(ws, "close");
    ws.close();
    await closed;
    await waitFor(() => h.supplierSockets.clients.size === 0);
    assert.equal(h.view().state, "paused");
    assert.equal(h.view().settledMs, BigInt(h.forwarded() / 32));
  },
);

test("a stalled supplier handshake cannot buffer more than 15 seconds of client audio", async (t) => {
  const h = await fixture(t, "stall"),
    ws = h.connect();
  await once(ws, "open");
  await waitFor(() => h.calls() === 1);
  const closed = once(ws, "close");
  for (let i = 0; i < 15; i++) ws.send(Buffer.alloc(32_000));
  ws.send(Buffer.alloc(2));
  await closed;
  await waitFor(() => h.view().state === "paused");
  assert.equal(h.view().settledMs, 0n);
  assert.equal(h.forwarded(), 0);
});

test("quota exhaustion delivers explicit control and purchase does not reopen audio", async (t) => {
  const h = await fixture(t);
  h.db
    .prepare(
      "UPDATE allowance_grants SET meeting_ms_total=20,meeting_ms_reserved=20",
    )
    .run();
  h.db.prepare("UPDATE managed_sessions SET reserved_ms=20").run();
  h.db.prepare("UPDATE session_reservations SET amount_ms=20").run();
  const ws = h.connect();
  await once(ws, "open");
  const transcript = once(ws, "message");
  ws.send(Buffer.alloc(640));
  await transcript;
  h.advance(20n);
  const controls: unknown[] = [];
  ws.on("message", (data) => {
    const value = JSON.parse(String(data));
    if (value.type === "SavvyControl") controls.push(value);
  });
  const closed = once(ws, "close");
  ws.send(Buffer.alloc(32));
  await closed;
  assert.deepEqual(controls, [
    { type: "SavvyControl", reason: "quota_exhausted" },
  ]);
  assert.equal(h.view().settledMs, 20n);
  h.db
    .transaction(() =>
      insertGrant(
        h.db,
        1n,
        "new_pack",
        "pack",
        1000n,
        0n,
        h.state.clock(),
        null,
      ),
    )
    .immediate();
  const reconnect = h.connect();
  await assert.rejects(once(reconnect, "open"));
  assert.equal(h.calls(), 1);
});

test("a stalled transcript consumer closes the relay with bounded queued output", async (t) => {
  const h = await fixture(t),
    ws = h.connect();
  await once(ws, "open");
  const transcript = once(ws, "message");
  ws.send(Buffer.alloc(640));
  await transcript;
  ws.pause();
  try {
    const payload = JSON.stringify({
      type: "Results",
      channel: { alternatives: [{ transcript: "x".repeat(800_000) }] },
    });
    for (const upstream of h.supplierSockets.clients)
      for (let i = 0; i < 6; i++) upstream.send(payload);
    await waitFor(() => h.view().state === "paused");
    assert.equal(h.view().settledMs, 20n);
    await waitFor(() => h.supplierSockets.clients.size === 0);
  } finally {
    ws.resume();
    ws.terminate();
  }
});

test("deeply nested supplier fields are dropped instead of crashing the relay", async (t) => {
  const h = await fixture(t),
    ws = h.connect();
  await once(ws, "open");
  const first = once(ws, "message");
  ws.send(Buffer.alloc(640));
  await first;
  const nested = "[".repeat(100_000) + "]".repeat(100_000);
  const relayed = once(ws, "message");
  for (const upstream of h.supplierSockets.clients)
    upstream.send(
      `{"type":"Results","start":${nested},"channel":{"alternatives":[{"transcript":"ok","confidence":${nested}}]}}`,
    );
  const message = JSON.parse(String((await relayed)[0]));
  assert.equal(message.start, null);
  assert.equal(message.channel.alternatives[0].confidence, null);
  assert.equal(message.channel.alternatives[0].transcript, "ok");
  ws.terminate();
});

test("dual sources idle independently and account disable closes the remaining supplier without billing the gap", async (t) => {
  const h = await fixture(t),
    mic = h.connect(),
    system = h.connect("system");
  await Promise.all([once(mic, "open"), once(system, "open")]);
  const first = [once(mic, "message"), once(system, "message")];
  mic.send(Buffer.alloc(640));
  system.send(Buffer.alloc(640));
  await Promise.all(first);
  assert.equal(h.calls(), 2);
  h.advance(4990n);
  const transcript = once(system, "message");
  system.send(Buffer.alloc(640));
  await transcript;
  const micClosed = once(mic, "close");
  h.advance(20n);
  await micClosed;
  assert.equal(system.readyState, WebSocket.OPEN);
  await waitFor(() => h.supplierSockets.clients.size === 1);
  const systemClosed = once(system, "close");
  h.db.prepare("UPDATE accounts SET disabled=1").run();
  await systemClosed;
  await waitFor(() => h.supplierSockets.clients.size === 0);
  assert.ok(h.view().settledMs <= 40n);
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
});

test("audio authorization renews in place without reopening suppliers or extending idle billing", async (t) => {
  const h = await fixture(t),
    ws = h.connect();
  await once(ws, "open");
  for (let i = 0; i < 18; i++) {
    h.advance(4000n);
    if (i === 9) {
      const acknowledged = once(ws, "message");
      ws.send(JSON.stringify({ type: "SavvyAuth", token: "valid" }));
      assert.equal(
        JSON.parse(String((await acknowledged)[0])).type,
        "SavvyAuthOk",
      );
    }
    const transcript = once(ws, "message");
    ws.send(Buffer.alloc(640));
    await transcript;
  }
  assert.equal(h.view().state, "active");
  assert.equal(h.calls(), 1);
  const closed = once(ws, "close");
  h.advance(5000n);
  await closed;
  assert.equal(h.view().state, "paused");
  assert.equal(h.view().settledMs, 360n);
});

test("audio authorization rejects invalid and foreign-account credentials", async (t) => {
  for (const token of ["invalid", "foreign"]) {
    const h = await fixture(t),
      ws = h.connect();
    await once(ws, "open");
    const closed = once(ws, "close");
    const message = once(ws, "message");
    ws.send(JSON.stringify({ type: "SavvyAuth", token }));
    assert.equal(
      JSON.parse(String((await message)[0])).reason,
      "sign_in_required",
    );
    await closed;
    assert.equal(h.view().settledMs, 0n);
  }
});

test("a failed ledger commit ends the relay after that frame and bills nothing for it", async (t) => {
  const h = await fixture(t),
    ws = h.connect();
  await once(ws, "open");
  const transaction = h.db.transaction.bind(h.db);
  let fail = true;
  t.mock.method(
    h.db,
    "transaction",
    (callback: (...args: unknown[]) => unknown) => {
      const outer = !h.db.inTransaction;
      return transaction((...args: unknown[]) => {
        const result = callback(...args);
        if (outer && fail) {
          fail = false;
          throw new Error("synthetic commit failure");
        }
        return result;
      });
    },
  );
  const closed = once(ws, "close");
  ws.send(Buffer.alloc(640));
  ws.send(Buffer.alloc(640));
  await closed;
  await waitFor(() => h.view().state === "paused");
  assert.equal(fail, false);
  assert.equal(h.forwarded(), 640, "no audio follows the failed commit");
  assert.equal(h.view().settledMs, 0n);
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
});

test(
  "a lease that lapses mid-stream or during the supplier handshake is not reported as spent allowance",
  { timeout: 10_000 },
  async (t) => {
    for (const during of ["handshake", "stream"]) {
      const h = await fixture(t);
      const lapse = () =>
        h.db
          .prepare("UPDATE managed_sessions SET lease_expires_ms=?")
          .run(h.state.clock());
      const upgrade = h.supplierSockets.handleUpgrade.bind(h.supplierSockets);
      if (during === "handshake")
        t.mock.method(
          h.supplierSockets,
          "handleUpgrade",
          (...args: Parameters<typeof upgrade>) => {
            lapse();
            upgrade(...args);
          },
        );
      const ws = h.connect();
      const messages: string[] = [];
      ws.on("message", (data) => messages.push(String(data)));
      await once(ws, "open");
      const closed = once(ws, "close");
      ws.send(Buffer.alloc(640));
      if (during === "stream") {
        await waitFor(() => messages.length === 1);
        lapse();
        ws.send(Buffer.alloc(640));
      }
      await closed;
      assert.ok(!messages.join().includes("SavvyControl"), during);
      if (during === "handshake") assert.equal(h.forwarded(), 0);
      assert.ok(balance(h.db, 1n, h.state.clock()).meetingMsAvailable > 0n);
    }
  },
);

test("one source waiting for pacing does not block another source's admission", async (t) => {
  const h = await fixture(t),
    mic = h.connect(),
    system = h.connect("system");
  await Promise.all([once(mic, "open"), once(system, "open")]);
  h.state.audioAdmissions.set(1n, {
    windowStartedMs: h.state.clock(),
    frames: 0,
    pacing: new Map([
      ["microphone", { debt: 32_000n, updatedMs: h.state.clock() }],
    ]),
  });
  const microphone = once(mic, "message"),
    speaker = once(system, "message");
  mic.send(Buffer.alloc(640));
  system.send(Buffer.alloc(640));
  await speaker;
  assert.equal(h.forwarded(), 640);
  assert.equal(h.state.audioAdmissions.get(1n)!.frames, 1);
  h.advance(1000n);
  await microphone;
  assert.equal(h.forwarded(), 1280);
  h.advance(20n);
  const closed = [once(mic, "close"), once(system, "close")];
  mic.close();
  system.close();
  await Promise.all(closed);
  await waitFor(() => h.view().state === "paused");
  assert.equal(h.view().settledMs, 40n);
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
});

test("late pacing timers recover queued audio without accumulating delivery lag", async (t) => {
  const h = await fixture(t),
    ws = h.connect();
  await once(ws, "open");
  const ready = once(ws, "message");
  ws.send(Buffer.alloc(640));
  await ready;
  h.advance(20n);
  const timeout = globalThis.setTimeout;
  let lateTimers = 0;
  t.mock.method(
    globalThis,
    "setTimeout",
    (...args: Parameters<typeof setTimeout>) => {
      const delay = args[1] ?? 0;
      if (delay >= 25 && delay <= 50) {
        lateTimers++;
        args[1] = delay + 100;
      }
      return timeout(...args);
    },
  );
  let received = 0;
  ws.on("message", () => {
    received++;
    h.advance(50n);
  });
  const started = performance.now();
  for (let i = 0; i < 40; i++) ws.send(Buffer.alloc(1600));
  while (received < 40 && performance.now() - started < 3000)
    await new Promise((resolve) => timeout(resolve, 10));
  assert.ok(lateTimers > 10, "pacing timers must actually run late");
  assert.equal(received, 40, "all queued frames recover within three seconds");
  assert.ok(performance.now() - started >= 1900, "audio stays paced");
  assert.equal(h.forwarded(), 64_640);
  assert.equal(ws.readyState, WebSocket.OPEN);
  const closed = once(ws, "close");
  ws.close();
  await closed;
  await waitFor(() => h.view().state === "paused");
  assert.equal(h.view().settledMs, 2020n);
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
});

test("catch-up after a long timer stall stays within the durable pacing allowance", async (t) => {
  const h = await fixture(t),
    ws = h.connect();
  await once(ws, "open");
  const ready = once(ws, "message");
  ws.send(Buffer.alloc(640));
  await ready;
  const base = h.state.clock(),
    started = performance.now(),
    timeout = globalThis.setTimeout;
  t.mock.method(
    h.state,
    "clock",
    () => base + BigInt(Math.floor(performance.now() - started)),
  );
  let stalled = false;
  t.mock.method(
    globalThis,
    "setTimeout",
    (...args: Parameters<typeof setTimeout>) => {
      const delay = args[1] ?? 0;
      if (!stalled && delay > 0 && delay <= 50) {
        stalled = true;
        args[1] = delay + 1100;
      } else if (stalled && delay > 0 && delay <= 50) {
        args[1] = Math.max(0, delay - 2);
      }
      return timeout(...args);
    },
  );
  let received = 0;
  ws.on("message", () => received++);
  for (let i = 0; i < 40; i++) ws.send(Buffer.alloc(1600));
  while (received < 40 && performance.now() - started < 3000)
    await new Promise((resolve) => timeout(resolve, 10));
  assert.ok(stalled);
  assert.equal(received, 40);
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(h.forwarded(), 64_640);
});

test("a 2 s event-loop block delivers the audio sent during it late", async (t) => {
  const h = await fixture(t),
    ws = h.connect();
  await once(ws, "open");
  const ready = once(ws, "message");
  ws.send(Buffer.alloc(640));
  await ready;
  const base = h.state.clock(),
    started = performance.now();
  t.mock.method(
    h.state,
    "clock",
    () => base + BigInt(Math.floor(performance.now() - started)),
  );
  let received = 0;
  ws.on("message", () => received++);
  for (let i = 0; i < 40; i++) ws.send(Buffer.alloc(1600));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  await waitFor(() => received === 40);
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(h.forwarded(), 64_640);
});

test("live audio after a block the client was silent through is forwarded", async (t) => {
  const h = await fixture(t),
    ws = h.connect();
  await once(ws, "open");
  const ready = once(ws, "message");
  ws.send(Buffer.alloc(640));
  await ready;
  const base = h.state.clock(),
    started = performance.now();
  t.mock.method(
    h.state,
    "clock",
    () => base + BigInt(Math.floor(performance.now() - started)),
  );
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4500);
  await new Promise((resolve) => setTimeout(resolve, 600));
  let received = 0;
  ws.on("message", () => received++);
  for (let i = 0; i < 10; i++) ws.send(Buffer.alloc(1600));
  await waitFor(() => received === 10);
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(h.forwarded(), 16_640);
});

test(
  "empty and odd frames close the relay even right after a long block",
  { timeout: 20_000 },
  async (t) => {
    for (const [frame, blockMs] of [
      [Buffer.alloc(0), 0],
      [Buffer.alloc(3), 4500],
    ] as const) {
      const h = await fixture(t),
        ws = h.connect();
      await once(ws, "open");
      const ready = once(ws, "message");
      ws.send(Buffer.alloc(640));
      await ready;
      const closed = once(ws, "close");
      ws.send(frame);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockMs);
      await closed;
      await waitFor(() => h.view().state === "paused");
      assert.equal(h.forwarded(), 640);
    }
  },
);

test("a delayed audio burst survives the old one-second queue limit and settles only delivered audio", async (t) => {
  const h = await fixture(t),
    ws = h.connect();
  await once(ws, "open");
  const ready = once(ws, "message");
  ws.send(Buffer.alloc(640));
  await ready;
  h.advance(20n);
  let received = 0;
  ws.on("message", () => {
    received++;
    h.advance(50n);
  });
  const started = performance.now();
  for (let i = 0; i < 30; i++) ws.send(Buffer.alloc(1600));
  await waitFor(() => received === 30);
  assert.ok(performance.now() - started >= 1400);
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(h.forwarded(), 48_640);
  const closed = once(ws, "close");
  ws.close();
  await closed;
  await waitFor(() => h.view().state === "paused");
  assert.equal(h.view().settledMs, 1520n);
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
});

test("audio frame and five-second queue limits still reject oversized input", async (t) => {
  for (const oversizedFrame of [false, true]) {
    const h = await fixture(t),
      ws = h.connect();
    await once(ws, "open");
    const ready = once(ws, "message");
    ws.send(Buffer.alloc(640));
    await ready;
    // A second over the limit, since a slow machine delivers some of the burst.
    if (oversizedFrame) ws.send(Buffer.alloc(32_002));
    else for (let i = 0; i < 120; i++) ws.send(Buffer.alloc(1600));
    await waitFor(() => ws.readyState === WebSocket.CLOSED);
    await waitFor(() => h.view().state === "paused");
    assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
    assert.ok(h.view().settledMs <= BigInt(h.forwarded() / 32));
  }
});

type Harness = Awaited<ReturnType<typeof fixture>>;
const MINUTE = 60_000n;

/** Time passes while the streams keep sending sound, as they do in an empty room. */
async function pass(h: Harness, streams: WebSocket[], ms: bigint) {
  const end = h.state.clock() + ms;
  while (h.state.clock() < end) {
    const left = end - h.state.clock();
    h.advance(left < 4000n ? left : 4000n);
    for (const ws of streams) {
      const heard = once(ws, "message");
      ws.send(Buffer.alloc(2));
      await heard;
    }
  }
}

/** Longer than the relay takes to look at the ledger again. */
const relayChecks = () => new Promise((resolve) => setTimeout(resolve, 1200));

test("a meeting in which nobody speaks for 90 minutes is muted until the user comes back", async (t) => {
  const logs: string[] = [];
  t.mock.method(console, "info", (line: string) => logs.push(line));
  const h = await fixture(t, false, 240n * MINUTE),
    streams = [h.connect(), h.connect("system")];
  await Promise.all(streams.map((ws) => once(ws, "open")));
  await pass(h, streams, MINUTE);
  h.hears("");
  await pass(h, streams, 90n * MINUTE - 1n);
  await relayChecks();
  assert.equal(h.view().state, "active");

  h.advance(1n);
  await waitFor(() => h.view().state === "paused");
  await waitFor(() => streams.every((ws) => ws.readyState === ws.CLOSED));
  await waitFor(() => h.supplierSockets.clients.size === 0);
  assert.equal(h.view().pauseReason, "user");
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
  assert.ok(logs.some((line) => JSON.parse(line).reason === "nobody_speaks"));

  // Every app asks for its session again when its streams close.
  h.db.transaction(() => createSession(h.db, 1n, ID, h.state.clock()))();
  assert.equal(h.view().state, "paused");

  // An unmute starts the 90 minutes over, however long the meeting was muted.
  let command = 0n;
  const press = (button: "pause" | "resume") =>
    lifecycle(h.state, 1n, ID, button, h.view().leaseVersion, ++command);
  for (const muted of [0n, 90n * MINUTE]) {
    if (muted) press("pause");
    h.advance(muted);
    const { leaseVersion } = press("resume");
    const back = h.connect("microphone", "valid", Number(leaseVersion));
    await once(back, "open");
    await pass(h, [back], MINUTE);
    await relayChecks();
    assert.equal(h.view().state, "active");
  }
});

test("a word from either side counts for both, and a reconnect does not start the 90 minutes over", async (t) => {
  const h = await fixture(t, false, 240n * MINUTE),
    microphone = h.connect(),
    system = h.connect("system");
  await Promise.all([once(microphone, "open"), once(system, "open")]);
  h.hears("");
  await pass(h, [microphone, system], 60n * MINUTE);
  h.hears("Synthetic transcript");
  await pass(h, [system], 1000n);
  h.hears("");
  await pass(h, [microphone, system], 60n * MINUTE);
  await relayChecks();
  assert.equal(h.view().state, "active");

  const dropped = once(microphone, "close");
  microphone.terminate();
  await dropped;
  const again = h.connect();
  await once(again, "open");
  await pass(h, [again, system], 30n * MINUTE - 1n);
  await relayChecks();
  assert.equal(h.view().state, "active");
  h.advance(1n);
  await waitFor(() => h.view().state === "paused");
});
