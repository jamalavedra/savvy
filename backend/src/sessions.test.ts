import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { openServiceDatabase } from "./db.js";
import { ServiceState } from "./state.js";
import { configuration } from "./config.js";
import { insertGrant, balance, reserveBrief } from "./billing.js";
import { recover } from "./app.js";
import {
  createSession,
  reopenSession,
  requireSession,
  sessionView,
  lifecycle,
  onAudio,
  attachSource,
  sourceGeneration,
  detachSource,
  checkAudio,
  settleDisconnectedSource,
  expireStaleSessions,
  recoverRestart,
  finishInterval,
  CHECKPOINT_MS,
  LEASE_MS,
  onIdleCheck,
  healthyAudio,
  pauseSession,
  validateSessionId,
  type Source,
} from "./sessions.js";

const ID = "00000000-0000-0000-0000-000000000001";
const OTHER = "00000000-0000-0000-0000-000000000002";
function fixture(t: TestContext, allowance = 36_000_000n) {
  const db = openServiceDatabase(":memory:");
  t.after(() => db.close());
  let now = 1_700_000_000_000n;
  db.prepare(
    "INSERT INTO accounts(id,issuer,subject,created_at_ms) VALUES(1,'issuer','a',0),(2,'issuer','b',0)",
  ).run();
  const state = new ServiceState(
    configuration({
      SAVVY_STRIPE_SECRET_KEY: "synthetic",
      SAVVY_STRIPE_WEBHOOK_SECRET: "synthetic",
      SAVVY_STRIPE_PRICE_MONTHLY: "price_monthly",
      SAVVY_STRIPE_PRICE_PACK: "price_pack",
      SAVVY_ANTHROPIC_API_KEY: "synthetic",
      SAVVY_DEEPGRAM_API_KEY: "synthetic",
    }),
    db,
    () => now,
    async () => {
      throw new Error("Unused authorizer");
    },
  );
  db.transaction(() =>
    insertGrant(db, 1n, "original", "monthly", allowance, 20n, now, null),
  ).immediate();
  const create = (id = ID, account = 1n) =>
    db.transaction(() => createSession(db, account, id, now)).immediate();
  const advance = (ms: bigint) => {
    now += ms;
  };
  const feed = (
    duration: bigint,
    sources: Source[] = ["microphone"],
    id = ID,
  ) => {
    for (let elapsed = 0n; elapsed < duration; elapsed += 500n) {
      for (const source of sources)
        assert.equal(onAudio(state, 1n, id, source, 16_000, now), "continue");
      advance(500n);
    }
  };
  return {
    db,
    state,
    create,
    advance,
    feed,
    view: () => sessionView(db, 1n, ID, now),
  };
}

test("two simultaneous sources cost 75 seconds across pause/resume and lifecycle replay cannot change state", (t) => {
  const h = fixture(t);
  h.create();
  h.feed(65_000n, ["microphone", "system"]);
  const paused = lifecycle(h.state, 1n, ID, "pause", 1n, 1n);
  assert.equal(paused.settledMs, 65_000n);
  assert.equal(paused.pauseReason, "user");
  h.advance(20_000n);
  const resumed = lifecycle(h.state, 1n, ID, "resume", 2n, 3n);
  assert.equal(resumed.settledMs, 65_000n);
  assert.equal(resumed.pauseReason, null);
  // An older release resumes without clearing the column; only a paused session reports it.
  h.db
    .prepare(
      "UPDATE managed_sessions SET pause_reason='user' WHERE state='active'",
    )
    .run();
  assert.equal(h.view().pauseReason, null);
  const controller = new AbortController();
  h.state.cancellations.set(
    1n,
    new Map([
      [
        "advice",
        {
          controller,
          fundingAssignmentId: null,
          sessionId: requireSession(h.db, 1n, ID).id,
        },
      ],
    ]),
  );
  assert.deepEqual(lifecycle(h.state, 1n, ID, "pause", 1n, 2n), resumed);
  assert.equal(
    controller.signal.aborted,
    false,
    "stale pause must not cancel newer work",
  );
  assert.throws(() => lifecycle(h.state, 1n, ID, "pause", 1n, 4n), {
    code: "session_conflict",
  });
  assert.equal(controller.signal.aborted, false);
  h.feed(10_000n);
  const stopped = lifecycle(h.state, 1n, ID, "stop", 3n, 4n);
  assert.equal(stopped.settledMs, 75_000n);
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(lifecycle(h.state, 1n, ID, "stop", 3n, 4n), stopped);
  assert.equal(
    balance(h.db, 1n, h.state.clock()).meetingMsAvailable,
    36_000_000n - 75_000n,
  );
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
  assert.equal(h.state.sessions.size, 0);
});

test("expiry splits exact reservations between the old monthly grant and pack", (t) => {
  const h = fixture(t);
  h.db
    .prepare(
      "UPDATE allowance_grants SET valid_until_ms=? WHERE origin='original'",
    )
    .run(h.state.clock() + 7500n);
  h.db
    .transaction(() =>
      insertGrant(
        h.db,
        1n,
        "pack",
        "pack",
        10_800_000n,
        6n,
        h.state.clock(),
        null,
      ),
    )
    .immediate();
  h.create();
  h.feed(12_000n, ["microphone", "system"]);
  lifecycle(h.state, 1n, ID, "stop", 1n, 1n);
  assert.deepEqual(
    h.db
      .prepare(
        "SELECT origin,meeting_ms_used,meeting_ms_reserved FROM allowance_grants ORDER BY origin",
      )
      .all(),
    [
      { origin: "original", meeting_ms_used: 7500n, meeting_ms_reserved: 0n },
      { origin: "pack", meeting_ms_used: 4500n, meeting_ms_reserved: 0n },
    ],
  );
});

test("fractional PCM carry settles the same duration regardless of frame boundaries or gaps", (t) => {
  for (const [size, gap] of [
    [32000, 0],
    [640, 0],
    [32, 0],
    [2, 0],
    [2, 5],
  ]) {
    const h = fixture(t);
    const row = h.create();
    const generation = attachSource(
      h.state,
      row,
      "microphone",
      h.state.clock(),
    );
    for (let bytes = 0; bytes < 32_000; bytes += size) {
      h.advance(BigInt(gap));
      onAudio(h.state, 1n, ID, "microphone", size, h.state.clock(), {
        version: row.lease_version,
        generation,
      });
    }
    settleDisconnectedSource(h.state, 1n, ID, "microphone", generation);
    assert.equal(h.view().settledMs, 1000n, `size=${size} gap=${gap}`);
    assert.equal(h.view().state, "paused");
    assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
    settleDisconnectedSource(h.state, 1n, ID, "microphone", generation);
    assert.equal(h.view().settledMs, 1000n);
    assert.throws(() =>
      checkAudio(h.state, row, {
        source: "microphone",
        generation,
        bytes: 2,
        now: h.state.clock(),
      }),
    );
  }
});

test("abnormal audio disconnect releases the reservation and allows a same-lease reconnect", (t) => {
  const h = fixture(t);
  const row = h.create();
  const first = attachSource(h.state, row, "microphone", h.state.clock());
  onAudio(h.state, 1n, ID, "microphone", 32_000, h.state.clock(), {
    version: row.lease_version,
    generation: first,
  });
  settleDisconnectedSource(h.state, 1n, ID, "microphone", first, true);
  assert.equal(h.view().state, "active");
  assert.equal(h.view().settledMs, 1000n);
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
  h.advance(1000n);
  const second = attachSource(
    h.state,
    requireSession(h.db, 1n, ID),
    "microphone",
    h.state.clock(),
  );
  assert.notEqual(second, first);
  onAudio(h.state, 1n, ID, "microphone", 1600, h.state.clock(), {
    version: row.lease_version,
    generation: second,
  });
  assert.equal(h.view().state, "active");
});

test("audio that ran ahead of the clock is charged once when another source carries on", (t) => {
  for (const dropped of [false, true]) {
    const h = fixture(t);
    h.create();
    // A stalled connection catches up: its last second arrives all at once.
    const speak = (source: Source) => {
      const row = requireSession(h.db, 1n, ID);
      const generation = attachSource(h.state, row, source, h.state.clock());
      onAudio(h.state, 1n, ID, source, 32_000, h.state.clock());
      return generation;
    };
    const first = speak("microphone");
    settleDisconnectedSource(h.state, 1n, ID, "microphone", first, dropped);
    assert.equal(h.view().state, dropped ? "active" : "paused");
    h.advance(300n);
    expireStaleSessions(h.state);
    reopenSession(h.state, requireSession(h.db, 1n, ID));
    const second = speak("system");
    settleDisconnectedSource(h.state, 1n, ID, "system", second);
    assert.equal(h.view().settledMs, 1300n);
    h.advance(1000n);
    expireStaleSessions(h.state);
    assert.equal(h.state.sessions.size, 0);
  }
});

test("a mute or stop counts even if its own closing connections paused the meeting first", (t) => {
  for (const [action, state] of [
    ["pause", "paused"],
    ["stop", "stopped"],
  ] as const) {
    const h = fixture(t);
    const { id, lease_version: sent } = h.create();
    h.feed(5000n);
    const refuses = (command: typeof action | "resume", version: bigint) =>
      assert.throws(() => lifecycle(h.state, 1n, ID, command, version, 1n), {
        code: "session_conflict",
      });
    refuses(action, sent - 1n);
    const generation = sourceGeneration(h.state, id, "microphone");
    settleDisconnectedSource(h.state, 1n, ID, "microphone", generation);
    assert.equal(h.view().leaseVersion, sent + 1n);
    refuses(action, sent - 1n);
    refuses("resume", sent);
    const view = lifecycle(h.state, 1n, ID, action, sent, 1n);
    assert.equal(view.settledMs, 5000n);
    const row = requireSession(h.db, 1n, ID);
    assert.equal(row.state, state);
    assert.deepEqual(reopenSession(h.state, row), row);
  }
});

test("supplier write latency cannot shift pacing or bill the pre-delivery gap", (t) => {
  const h = fixture(t),
    row = h.create(),
    start = h.state.clock();
  const generation = attachSource(h.state, row, "microphone", start);
  checkAudio(h.state, row, {
    source: "microphone",
    generation,
    bytes: 32_000,
    now: start,
  });
  h.advance(100n);
  onAudio(h.state, 1n, ID, "microphone", 32_000, h.state.clock(), {
    version: 1n,
    generation,
    admittedAt: start,
  });
  const source = h.state.sessions.get(row.id)!.sources.get("microphone")!;
  assert.equal(source.lastAudioMs, start + 100n);
  assert.equal(source.audioEndUnits, (start + 1100n) * 32n);
  h.advance(900n);
  checkAudio(h.state, row, {
    source: "microphone",
    generation,
    bytes: 32_000,
    now: h.state.clock(),
  });
  h.advance(100n);
  onAudio(h.state, 1n, ID, "microphone", 32_000, h.state.clock(), {
    version: 1n,
    generation,
    admittedAt: start + 1000n,
  });
  h.advance(1000n);
  const stopped = lifecycle(h.state, 1n, ID, "stop", 1n, 1n);
  assert.equal(stopped.settledMs, 2000n);
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
});

test("pacing reports the wait without committing a rejected admission", (t) => {
  for (const delivered of [false, true]) {
    const h = fixture(t),
      row = h.create(),
      now = h.state.clock();
    const generation = attachSource(h.state, row, "microphone", now);
    checkAudio(h.state, row, {
      source: "microphone",
      generation,
      bytes: 32_000,
      now,
    });
    if (delivered)
      onAudio(h.state, 1n, ID, "microphone", 32_000, now, {
        version: 1n,
        generation,
        admittedAt: now,
      });
    const before = structuredClone(h.state.audioAdmissions.get(1n));
    assert.throws(
      () =>
        checkAudio(h.state, row, {
          source: "microphone",
          generation,
          bytes: 2,
          now,
        }),
      { code: "invalid_request", retryAfterMs: 1n },
    );
    assert.deepEqual(h.state.audioAdmissions.get(1n), before);
    h.advance(1n);
    checkAudio(h.state, row, {
      source: "microphone",
      generation,
      bytes: 2,
      now: h.state.clock(),
    });
    assert.equal(h.state.audioAdmissions.get(1n)!.frames, 2);
  }
});

test("account pacing survives reconnect and stale owners cannot mutate health or metering", (t) => {
  const h = fixture(t),
    row = h.create();
  const first = attachSource(h.state, row, "microphone", h.state.clock());
  checkAudio(h.state, row, {
    source: "microphone",
    generation: first,
    bytes: 32_000,
    now: h.state.clock(),
  });
  onAudio(h.state, 1n, ID, "microphone", 32_000, h.state.clock(), {
    version: 1n,
    generation: first,
  });
  const next = attachSource(h.state, row, "microphone", h.state.clock());
  const before = structuredClone(h.state.sessions.get(row.id));
  assert.throws(
    () =>
      onAudio(h.state, 1n, ID, "microphone", 32, h.state.clock(), {
        version: 1n,
        generation: first,
      }),
    { code: "session_conflict" },
  );
  assert.deepEqual(h.state.sessions.get(row.id), before);
  assert.throws(
    () =>
      checkAudio(h.state, row, {
        source: "microphone",
        generation: next,
        bytes: 2,
        now: h.state.clock(),
      }),
    { code: "invalid_request" },
  );
  detachSource(h.state, row.id, "microphone", first);
  assert.equal(sourceGeneration(h.state, row.id, "microphone"), next);
  assert.equal(healthyAudio(h.state, row.id, h.state.clock()), false);
  h.advance(1000n);
  checkAudio(h.state, row, {
    source: "microphone",
    generation: next,
    bytes: 32_000,
    now: h.state.clock(),
  });
  assert.throws(
    () =>
      checkAudio(h.state, row, {
        source: "microphone",
        generation: next,
        bytes: 3,
        now: h.state.clock(),
      }),
    { code: "invalid_request" },
  );
});

test("restart and lease expiry absorb uncheckpointed time and release revoked reservations", (t) => {
  for (const [audioMs, durableMs, idleMs, revoked] of [
    [6500n, 5000n, LEASE_MS + CHECKPOINT_MS, true],
    [12_000n, 10_000n, 120_000n, false],
  ] as const) {
    for (const restart of [true, false]) {
      const h = fixture(t);
      h.create();
      h.feed(audioMs);
      const checkpoint = h.view().settledMs;
      assert.equal(checkpoint, durableMs);
      if (revoked) h.db.prepare("UPDATE allowance_grants SET revoked=1").run();
      if (restart) {
        recoverRestart(h.state);
        assert.equal(h.view().state, "active");
        assert.equal(h.view().settledMs, checkpoint);
        assert.equal(h.state.sessions.size, 0);
      }
      h.advance(idleMs);
      assert.equal(expireStaleSessions(h.state), 1);
      assert.equal(h.view().settledMs, checkpoint);
      assert.equal(h.view().state, "stopped");
      assert.deepEqual(
        h.db.prepare("SELECT meeting_ms_reserved FROM allowance_grants").get(),
        { meeting_ms_reserved: 0n },
      );
      assert.deepEqual(
        h.db.prepare("SELECT count(*) AS n FROM session_reservations").get(),
        { n: 0n },
      );
      assert.equal(h.state.sessions.size, 0);
      assert.equal(
        balance(h.db, 1n, h.state.clock()).meetingMsAvailable,
        revoked ? 0n : 36_000_000n - durableMs,
      );
    }
  }
});

test("delayed pause after resume cannot prevent restart from releasing revoked grants", (t) => {
  const h = fixture(t);
  h.create();
  h.feed(12_000n);
  const resumed = lifecycle(h.state, 1n, ID, "resume", 1n, 2n);
  const stale = lifecycle(h.state, 1n, ID, "pause", 1n, 1n);
  assert.deepEqual(stale, resumed);
  assert.equal(stale.state, "active");
  assert.equal(stale.settledMs, 12_000n);
  h.db.prepare("UPDATE allowance_grants SET revoked=1").run();
  recoverRestart(h.state);
  assert.equal(h.view().state, "active");
  assert.deepEqual(lifecycle(h.state, 1n, ID, "pause", 1n, 1n), h.view());
  h.advance(LEASE_MS);
  assert.equal(expireStaleSessions(h.state), 1);
  assert.deepEqual(
    h.db
      .prepare("SELECT sum(meeting_ms_reserved) AS n FROM allowance_grants")
      .get(),
    { n: 0n },
  );
  assert.deepEqual(
    h.db.prepare("SELECT count(*) AS n FROM session_reservations").get(),
    { n: 0n },
  );
  assert.equal(h.view().state, "stopped");
  assert.equal(h.view().settledMs, 12_000n);
});

test("an active session that reconnects after a restart bills only audio delivered after it", (t) => {
  const h = fixture(t);
  h.create();
  h.feed(12_000n);
  assert.equal(h.view().settledMs, 10_000n);
  recoverRestart(h.state);
  h.advance(3000n);
  h.feed(6000n);
  assert.equal(h.view().state, "active");
  lifecycle(h.state, 1n, ID, "stop", h.view().leaseVersion, 1n);
  assert.equal(h.view().settledMs, 16_000n);
  assert.deepEqual(
    h.db
      .prepare(
        "SELECT sum(amount_ms) AS n FROM usage_events WHERE kind='debit_meeting'",
      )
      .get(),
    { n: 16_000n },
  );
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
  assert.equal(
    balance(h.db, 1n, h.state.clock()).meetingMsAvailable,
    36_000_000n - 16_000n,
  );
});

test("exhaustion requires explicit resume, session ownership and single-account admission", (t) => {
  const h = fixture(t, 1000n);
  const row = h.create();
  assert.throws(() => h.create(OTHER), { code: "session_conflict" });
  assert.throws(() => requireSession(h.db, 2n, ID), {
    code: "session_conflict",
  });
  assert.deepEqual(h.create(), row);
  const generation = attachSource(h.state, row, "microphone", h.state.clock());
  onAudio(h.state, 1n, ID, "microphone", 32_000, h.state.clock(), {
    version: 1n,
    generation,
  });
  h.advance(1000n);
  assert.equal(
    onAudio(h.state, 1n, ID, "microphone", 32, h.state.clock(), {
      version: 1n,
      generation,
    }),
    "exhausted",
  );
  assert.equal(h.view().settledMs, 1000n);
  assert.equal(h.view().state, "paused");
  assert.equal(h.view().pauseReason, "exhausted");
  assert.throws(() => lifecycle(h.state, 1n, ID, "resume", 2n, 1n), {
    code: "quota_exhausted",
  });
  h.db
    .transaction(() =>
      insertGrant(
        h.db,
        1n,
        "topup",
        "pack",
        10_800_000n,
        0n,
        h.state.clock(),
        null,
      ),
    )
    .immediate();
  assert.equal(h.view().state, "paused");
  assert.equal(lifecycle(h.state, 1n, ID, "resume", 2n, 1n).state, "active");
  assert.throws(() => lifecycle(h.state, 1n, ID, "pause", 2n, 2n), {
    code: "session_conflict",
  });
  h.feed(6000n);
  assert.equal(lifecycle(h.state, 1n, ID, "stop", 3n, 2n).settledMs, 7000n);
  assert.equal(
    balance(h.db, 1n, h.state.clock()).meetingMsAvailable,
    10_800_000n - 6000n,
  );
});

test("idle closes delivered coverage only", (t) => {
  const h = fixture(t),
    row = h.create();
  const generation = attachSource(h.state, row, "microphone", h.state.clock());
  onAudio(h.state, 1n, ID, "microphone", 3200, h.state.clock(), {
    version: 1n,
    generation,
  });
  h.advance(5000n);
  assert.equal(onIdleCheck(h.state, 1n, ID, h.state.clock()), true);
  assert.equal(h.view().settledMs, 100n);
  settleDisconnectedSource(h.state, 1n, ID, "microphone", generation);
  assert.equal(h.view().state, "paused");
  assert.equal(h.view().pauseReason, "disconnected");
});

test("provider pause preserves observed coverage and frame admission limits survive a source reconnect", (t) => {
  const h = fixture(t),
    row = h.create();
  const generation = attachSource(h.state, row, "microphone", h.state.clock());
  for (let count = 0; count < 200; count++)
    checkAudio(h.state, row, {
      source: "microphone",
      generation,
      bytes: 2,
      now: h.state.clock(),
    });
  assert.throws(
    () =>
      checkAudio(h.state, row, {
        source: "microphone",
        generation,
        bytes: 2,
        now: h.state.clock(),
      }),
    { code: "rate_limited" },
  );
  const next = attachSource(h.state, row, "microphone", h.state.clock());
  assert.throws(
    () =>
      checkAudio(h.state, row, {
        source: "microphone",
        generation: next,
        bytes: 2,
        now: h.state.clock(),
      }),
    { code: "rate_limited" },
  );
  h.advance(1000n);
  checkAudio(h.state, row, {
    source: "microphone",
    generation: next,
    bytes: 3200,
    now: h.state.clock(),
  });
  onAudio(h.state, 1n, ID, "microphone", 3200, h.state.clock(), {
    version: 1n,
    generation: next,
  });
  h.advance(500n);
  const paused = pauseSession(h.state, 1n, ID);
  assert.equal(paused.settledMs, 100n);
  assert.equal(paused.state, "paused");
  assert.equal(paused.pauseReason, "provider_failure");
  assert.equal(h.state.sessions.size, 0);
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
});

test("session IDs canonicalize Rust UUID formats and reject malformed values", () => {
  for (const value of [
    ID,
    ` {${ID}} `,
    `urn:uuid:${ID}`,
    ID.replaceAll("-", ""),
  ])
    assert.equal(validateSessionId(value), ID);
  for (const value of [
    "",
    "not-a-uuid",
    `${ID}a`,
    "0000000-00000-0000-0000-000000000001",
  ])
    assert.throws(() => validateSessionId(value), { code: "invalid_request" });
});

test("six ten-minute meetings charge one hour and reconnecting dual sources never doubles time", (t) => {
  const h = fixture(t);
  for (let i = 0; i < 6; i++) {
    const id = `00000000-0000-0000-0000-${String(i + 1).padStart(12, "0")}`;
    h.create(id);
    h.feed(600_000n, ["microphone"], id);
    assert.equal(
      lifecycle(h.state, 1n, id, "stop", 1n, 1n).settledMs,
      600_000n,
    );
    h.advance(120_000n);
  }
  assert.equal(
    balance(h.db, 1n, h.state.clock()).meetingMsAvailable,
    32_400_000n,
  );
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
  const id = "00000000-0000-0000-0000-000000000007";
  h.create(id);
  h.feed(10_000n, ["microphone"], id);
  const row = requireSession(h.db, 1n, id);
  const old = attachSource(h.state, row, "microphone", h.state.clock());
  const current = attachSource(h.state, row, "microphone", h.state.clock());
  assert.ok(current > old);
  h.feed(10_000n, ["microphone", "system"], id);
  assert.equal(lifecycle(h.state, 1n, id, "stop", 1n, 1n).settledMs, 20_000n);
});

test("duplicate frames and bulk upload are refused while exact checkpoint exhaustion stops immediately", (t) => {
  const h = fixture(t);
  h.create();
  assert.throws(
    () =>
      onAudio(h.state, 1n, ID, "microphone", 3_600 * 32_000, h.state.clock()),
    { code: "invalid_request" },
  );
  assert.equal(h.view().settledMs, 0n);
  let accepted = 0,
    refused = false;
  for (let i = 0; i < 60 && !refused; i++) {
    for (let j = 0; j < 2; j++) {
      try {
        onAudio(h.state, 1n, ID, "microphone", 16_000, h.state.clock());
        accepted++;
      } catch (error) {
        assert.equal((error as { code: string }).code, "invalid_request");
        refused = true;
      }
    }
    h.advance(500n);
  }
  assert.ok(accepted > 0 && refused);
  for (const allowance of [500n, 5000n, 8000n]) {
    const exact = fixture(t, allowance);
    exact.create();
    exact.feed(allowance);
    assert.equal(
      onAudio(exact.state, 1n, ID, "microphone", 16_000, exact.state.clock()),
      "exhausted",
    );
    assert.equal(exact.view().settledMs, allowance);
    assert.equal(exact.view().state, "paused");
    assert.equal(
      balance(exact.db, 1n, exact.state.clock()).meetingMsAvailable,
      0n,
    );
    assert.equal(
      balance(exact.db, 1n, exact.state.clock()).meetingMsReserved,
      0n,
    );
  }
});

test("warnings precede exhaustion, foreign lifecycle commands leave balances intact and abandoned sessions cannot resume", (t) => {
  const h = fixture(t, 90_000n);
  h.create();
  assert.equal(h.view().warning, "two_minutes_left");
  h.db
    .transaction(() =>
      insertGrant(
        h.db,
        2n,
        "other",
        "monthly",
        36_000_000n,
        20n,
        h.state.clock(),
        null,
      ),
    )
    .immediate();
  for (const action of ["pause", "resume", "stop"] as const)
    assert.throws(() => lifecycle(h.state, 2n, ID, action, 1n, 1n), {
      code: "session_conflict",
    });
  assert.equal(
    balance(h.db, 2n, h.state.clock()).meetingMsAvailable,
    36_000_000n,
  );
  lifecycle(h.state, 1n, ID, "pause", 1n, 1n);
  h.create(OTHER);
  assert.throws(() => lifecycle(h.state, 1n, ID, "resume", 3n, 2n), {
    code: "session_ended",
  });
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 30_000n);
});

test("idle gaps bill delivered coverage and a stale fresh source cannot make transcription healthy", (t) => {
  const h = fixture(t);
  h.create();
  h.feed(1000n);
  onAudio(h.state, 1n, ID, "microphone", 16_000, h.state.clock());
  h.advance(4000n);
  h.feed(1000n);
  onAudio(h.state, 1n, ID, "microphone", 16_000, h.state.clock());
  assert.equal(lifecycle(h.state, 1n, ID, "stop", 1n, 1n).settledMs, 3000n);
  const stopped = requireSession(h.db, 1n, ID);
  const system = attachSource(h.state, stopped, "system", h.state.clock());
  detachSource(h.state, stopped.id, "system", system);
  assert.ok(attachSource(h.state, stopped, "system", h.state.clock()) > system);
  const row = h.create(OTHER);
  const first = attachSource(h.state, row, "microphone", h.state.clock());
  const current = attachSource(h.state, row, "microphone", h.state.clock());
  assert.throws(
    () =>
      onAudio(h.state, 1n, OTHER, "microphone", 3200, h.state.clock(), {
        version: 1n,
        generation: first,
      }),
    { code: "session_conflict" },
  );
  assert.equal(healthyAudio(h.state, row.id, h.state.clock()), false);
  assert.equal(requireSession(h.db, 1n, OTHER).settled_ms, 0n);
  onAudio(h.state, 1n, OTHER, "microphone", 3200, h.state.clock(), {
    version: 1n,
    generation: current,
  });
  assert.equal(healthyAudio(h.state, row.id, h.state.clock()), false);
  h.advance(100n);
  h.feed(4000n, ["microphone"], OTHER);
  assert.equal(healthyAudio(h.state, row.id, h.state.clock()), true);
  detachSource(h.state, row.id, "microphone", current);
  assert.equal(healthyAudio(h.state, row.id, h.state.clock()), false);
  assert.ok(
    attachSource(h.state, row, "microphone", h.state.clock()) > current,
  );
});

test("short PCM scheduling gaps renew reservations for one or two sources without false exhaustion", (t) => {
  for (const sources of [
    ["microphone"],
    ["microphone", "system"],
  ] as Source[][]) {
    const h = fixture(t);
    h.create();
    for (let frame = 0; frame < 1200; frame++) {
      for (const source of sources)
        assert.equal(
          onAudio(
            h.state,
            1n,
            ID,
            source,
            frame === 0 ? 1568 : 1600,
            h.state.clock(),
          ),
          "continue",
        );
      h.advance(frame < 600 ? 55n : 50n);
    }
    const stopped = lifecycle(h.state, 1n, ID, "stop", 1n, 1n);
    assert.equal(stopped.settledMs, 59_999n);
    assert.equal(
      balance(h.db, 1n, h.state.clock()).meetingMsAvailable,
      35_940_001n,
    );
    assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
  }
});

test("a restored SQLite snapshot preserves identities and unique grants while absorbing uncheckpointed time", async (t) => {
  const h = fixture(t);
  h.create();
  h.feed(12_000n);
  assert.equal(h.view().settledMs, 10_000n);
  const directory = await mkdtemp(join(tmpdir(), "savvy-session-restore-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "restored.sqlite");
  await h.db.backup(path);
  const restoredDb = openServiceDatabase(path);
  try {
    const restored = new ServiceState(
      h.state.config,
      restoredDb,
      h.state.clock,
      h.state.authorize,
    );
    recoverRestart(restored);
    assert.equal(requireSession(restoredDb, 1n, ID).state, "active");
    h.advance(LEASE_MS + CHECKPOINT_MS);
    assert.equal(expireStaleSessions(restored), 1);
    const row = requireSession(restoredDb, 1n, ID);
    assert.equal(row.state, "stopped");
    assert.throws(
      () =>
        restoredDb
          .transaction(() => createSession(restoredDb, 1n, ID, h.state.clock()))
          .immediate(),
      { code: "session_ended" },
    );
    assert.equal(row.settled_ms, 10_000n);
    assert.equal(row.reserved_ms, 0n);
    assert.equal(
      balance(restoredDb, 1n, h.state.clock()).meetingMsAvailable,
      36_000_000n - 10_000n,
    );
    assert.equal(
      restoredDb
        .transaction(() =>
          insertGrant(
            restoredDb,
            1n,
            "original",
            "monthly",
            36_000_000n,
            20n,
            h.state.clock(),
            null,
          ),
        )
        .immediate(),
      false,
    );
    assert.deepEqual(
      restoredDb
        .prepare("SELECT id,issuer,subject FROM accounts ORDER BY id")
        .all(),
      h.db.prepare("SELECT id,issuer,subject FROM accounts ORDER BY id").all(),
    );
    assert.deepEqual(
      restoredDb
        .prepare(
          "SELECT kind,amount_ms,operation_key FROM usage_events ORDER BY id",
        )
        .all(),
      h.db
        .prepare(
          "SELECT kind,amount_ms,operation_key FROM usage_events ORDER BY id",
        )
        .all(),
    );
    assert.equal(restoredDb.pragma("integrity_check", { simple: true }), "ok");
    assert.deepEqual(restoredDb.pragma("foreign_key_check"), []);
    assert.ok(
      h.view().state === "active" &&
        requireSession(h.db, 1n, ID).reserved_ms > 0n,
      "restoring a copy must not mutate the source",
    );
  } finally {
    restoredDb.close();
  }
});

test("reservation changes touch only the session's own grants", (t) => {
  const h = fixture(t);
  h.db
    .transaction(() =>
      insertGrant(h.db, 2n, "other", "monthly", 36_000_000n, 20n, 0n, null),
    )
    .immediate();
  h.db.exec(
    "CREATE TEMP TABLE grant_writes(id INTEGER); CREATE TEMP TRIGGER count_grant_writes AFTER UPDATE ON allowance_grants BEGIN INSERT INTO grant_writes VALUES(NEW.id); END;",
  );
  h.create();
  h.feed(10_000n);
  lifecycle(h.state, 1n, ID, "stop", 1n, 1n);
  const touched = h.db
    .prepare<[], { account_id: bigint }>(
      "SELECT DISTINCT g.account_id FROM grant_writes w JOIN allowance_grants g ON g.id=w.id",
    )
    .all()
    .map((row) => row.account_id);
  assert.deepEqual(touched, [1n]);
});

test("frames between checkpoints write nothing, and the lease outlives the last frame by 30 s", (t) => {
  const h = fixture(t),
    row = h.create();
  h.db.exec(
    "CREATE TEMP TABLE session_writes(at INTEGER); CREATE TEMP TRIGGER count_session_writes AFTER UPDATE ON managed_sessions BEGIN INSERT INTO session_writes VALUES(NEW.updated_at_ms); END;",
  );
  const lease = () => requireSession(h.db, 1n, ID).lease_expires_ms!;
  for (let frame = 0; frame < 1200; frame++) {
    for (const source of ["microphone", "system"] as const)
      onAudio(h.state, 1n, ID, source, 1600, h.state.clock());
    assert.ok(lease() - h.state.clock() >= LEASE_MS, `frame ${frame}`);
    h.advance(50n);
  }
  const writes = h.db
    .prepare<[], { at: bigint; n: bigint }>(
      "SELECT at,count(*) AS n FROM session_writes GROUP BY at",
    )
    .all();
  // The first frames open the interval and extend the lease; then one
  // checkpoint every 5 s.
  assert.equal(writes.length, 13);
  assert.ok(writes.every(({ n }) => n <= 3n));
  h.advance(LEASE_MS - 51n);
  assert.equal(expireStaleSessions(h.state), 0, "a 30 s gap can still resume");
  h.advance(CHECKPOINT_MS + 1n);
  assert.equal(expireStaleSessions(h.state), 1);
  assert.equal(requireSession(h.db, 1n, row.local_session_id).state, "stopped");
});

test("an exhausted source ends the other source and quiet accounts leave no limits behind", (t) => {
  const h = fixture(t, 1000n),
    row = h.create();
  const now = h.state.clock();
  const mic = attachSource(h.state, row, "microphone", now);
  const system = attachSource(h.state, row, "system", now);
  checkAudio(h.state, row, {
    source: "microphone",
    generation: mic,
    bytes: 32_000,
    now,
  });
  const frame = (source: Source, generation: bigint, bytes: number) =>
    onAudio(h.state, 1n, ID, source, bytes, h.state.clock(), {
      version: 1n,
      generation,
    });
  assert.equal(frame("microphone", mic, 32_000), "continue");
  h.advance(1000n);
  assert.equal(frame("microphone", mic, 32), "exhausted");
  assert.equal(h.view().pauseReason, "exhausted");
  assert.notEqual(sourceGeneration(h.state, row.id, "system"), system);
  assert.throws(() => frame("system", system, 32), {
    code: "session_conflict",
  });
  assert.equal(h.view().settledMs, 1000n);
  h.advance(999n);
  expireStaleSessions(h.state);
  assert.equal(h.state.audioAdmissions.size, 1);
  h.advance(1n);
  expireStaleSessions(h.state);
  assert.equal(h.state.audioAdmissions.size, 0);
});

test("a new meeting clears old empty ones but keeps any the ledger refers to", (t) => {
  const h = fixture(t);
  const id = (n: number) =>
    `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
  const end = (n: number) => {
    const { lease_version: version } = requireSession(h.db, 1n, id(n));
    lifecycle(h.state, 1n, id(n), "stop", version, 1n);
  };
  h.create(id(1));
  end(1);
  h.create(id(2));
  // Revoked mid-meeting: its checkpoint settles nothing but leaves a ledger row.
  h.db.prepare("UPDATE allowance_grants SET revoked=1").run();
  for (let i = 0; i < 11; i++) {
    onAudio(h.state, 1n, id(2), "microphone", 16_000, h.state.clock());
    h.advance(500n);
  }
  h.db.prepare("UPDATE allowance_grants SET revoked=0").run();
  end(2);
  const { settled_ms, reserved_ms } = requireSession(h.db, 1n, id(2));
  assert.deepEqual([settled_ms, reserved_ms], [0n, 0n]);
  h.advance(86_400_001n);
  h.create(id(3));
  assert.deepEqual(
    h.db
      .prepare(
        "SELECT local_session_id AS id FROM managed_sessions ORDER BY id",
      )
      .all(),
    [{ id: id(2) }, { id: id(3) }],
  );
});

test("each meeting keeps one ledger total per purchase, equal to what it was charged", (t) => {
  const h = fixture(t, 20_000n);
  h.db
    .transaction(() =>
      insertGrant(h.db, 1n, "pack", "pack", 60_000n, 1n, h.state.clock(), null),
    )
    .immediate();
  const stop = (id: string) =>
    lifecycle(
      h.state,
      1n,
      id,
      "stop",
      requireSession(h.db, 1n, id).lease_version,
      1n,
    );
  const third = "00000000-0000-0000-0000-000000000003";
  // Spends the first purchase, then draws on the second, restarting on the way.
  h.create();
  h.feed(12_000n);
  recoverRestart(h.state);
  h.feed(16_000n);
  stop(ID);
  // Never heard, so a day later the next meeting clears it and takes its row id.
  const cleared = h.create(OTHER).id;
  stop(OTHER);
  h.advance(86_400_001n);
  assert.equal(h.create(third).id, cleared);
  h.feed(11_000n, ["microphone", "system"], third);
  stop(third);
  assert.deepEqual(
    h.db
      .prepare(
        "SELECT session_id,grant_id,amount_ms FROM usage_events WHERE kind='debit_meeting' ORDER BY id",
      )
      .all(),
    [
      { session_id: ID, grant_id: 1n, amount_ms: 20_000n },
      { session_id: ID, grant_id: 2n, amount_ms: 6000n },
      { session_id: third, grant_id: 2n, amount_ms: 11_000n },
    ],
  );
  assert.equal(requireSession(h.db, 1n, ID).settled_ms, 26_000n);
  assert.equal(requireSession(h.db, 1n, third).settled_ms, 11_000n);
  assert.deepEqual(
    h.db
      .prepare("SELECT id,meeting_ms_used FROM allowance_grants ORDER BY id")
      .all(),
    [
      { id: 1n, meeting_ms_used: 20_000n },
      { id: 2n, meeting_ms_used: 17_000n },
    ],
  );
});

test("an interval outside a transaction is refused before it charges anything", (t) => {
  const h = fixture(t);
  h.create();
  h.feed(1000n);
  const grant = () =>
    h.db
      .prepare(
        "SELECT meeting_ms_used,meeting_ms_reserved FROM allowance_grants",
      )
      .get();
  const before = grant();
  assert.throws(
    () => finishInterval(h.db, 1n, ID, h.state.clock()),
    /require a transaction/,
  );
  assert.deepEqual(grant(), before);
});

test("pause and stop right after a one-second frame bill the forwarded second", (t) => {
  for (const action of ["pause", "stop"] as const) {
    const h = fixture(t);
    h.create();
    assert.equal(
      onAudio(h.state, 1n, ID, "microphone", 32_000, h.state.clock()),
      "continue",
    );
    h.advance(100n);
    assert.equal(lifecycle(h.state, 1n, ID, action, 1n, 1n).settledMs, 1000n);
  }
});

test("restart recovery releases briefs whose supplier request never finished", (t) => {
  const h = fixture(t);
  const reserved = () =>
    h.db
      .prepare<[], { held: bigint }>(
        "SELECT sum(briefs_reserved) AS held FROM allowance_grants",
      )
      .get()!.held;
  h.db
    .transaction(() => reserveBrief(h.db, 1n, "unfinished", 1_700_000_000_000n))
    .immediate();
  assert.equal(reserved(), 1n);
  recover(h.state);
  assert.equal(reserved(), 0n);
  assert.equal(
    h.db.prepare("SELECT 1 FROM provider_requests WHERE state='pending'").get(),
    undefined,
  );
});
