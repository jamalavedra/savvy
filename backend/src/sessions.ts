import type { Db } from "./db.js";
import type { ServiceState } from "./state.js";
import { ApiError } from "./errors.js";
import { balance, reserveAttempt, recordUsage, min, max } from "./billing.js";

import {
  PERSONAL,
  assertFunding,
  assertFundingChoice,
  fundingForRow,
  scopeFilter,
  type FundingChoice,
  type FundingRow,
} from "./funding.js";
import { resolveFundingContext } from "./org.js";
import { transition, type PauseReason } from "./transition.js";

export const RESERVATION_MS = 30_000n;
export const CHECKPOINT_MS = 5_000n;
export const AUDIO_IDLE_MS = 5_000n;
export const LEASE_MS = RESERVATION_MS;
/** How long after a pause for silence a meeting can still carry on by itself. */
const REOPEN_MS = 120_000n;
export const BYTES_PER_SECOND = 32_000n;
const FRAME_WINDOW_MS = 1000n;
const FRAMES_PER_WINDOW = 200;
/**
 * A meeting in which nobody has said a word for this long was probably
 * forgotten. Long enough for a lunch break of an hour.
 */
export const QUIET_MS = 5_400_000n;
export type Source = "microphone" | "system";
export function parseSource(value: string): Source {
  if (value !== "microphone" && value !== "system")
    throw new ApiError(
      "invalid_request",
      "source must be microphone or system",
    );
  return value;
}
export function validateSessionId(value: string) {
  let raw = value.trim();
  if (raw.length === 45 && raw.startsWith("urn:uuid:")) raw = raw.slice(9);
  else if (raw.length === 38 && raw.startsWith("{") && raw.endsWith("}"))
    raw = raw.slice(1, -1);
  if (
    !/^(?:[a-fA-F0-9]{32}|[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12})$/.test(
      raw,
    )
  )
    throw new ApiError("invalid_request", "sessionId must be a UUID");
  return raw
    .replaceAll("-", "")
    .toLowerCase()
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}
interface SourceState {
  generation: bigint;
  connected: boolean;
  lastAudioMs: bigint;
  bytes: bigint;
  startedMs: bigint;
  audioEndUnits: bigint;
  recentAudio: [bigint, bigint][];
}
export interface LiveSession {
  sources: Map<Source, SourceState>;
  deliveredUntilMs: bigint;
  /** When either source last heard a word, or since when they listen. */
  heardMs: bigint;
}
export interface AudioAdmission {
  windowStartedMs: bigint;
  frames: number;
  pacing: Map<Source, { debt: bigint; updatedMs: bigint }>;
}
export interface SessionRow extends FundingRow {
  id: bigint;
  account_id: bigint;
  local_session_id: string;
  state: string;
  lease_version: bigint;
  lease_expires_ms: bigint | null;
  reserved_ms: bigint;
  settled_ms: bigint;
  billable_since_ms: bigint | null;
  pause_reason: PauseReason | null;
  updated_at_ms: bigint;
}
export interface SessionView {
  funding:
    { kind: "personal" } | { kind: "organization"; organizationId: string };
  sessionId: string;
  state: string;
  leaseVersion: bigint;
  leaseExpiresMs: bigint;
  settledMs: bigint;
  meetingMsAvailable: bigint;
  warning: string | null;
  pauseReason: PauseReason | null;
}
function freshSource(now = 0n): SourceState {
  return {
    generation: 0n,
    connected: false,
    lastAudioMs: now,
    bytes: 0n,
    startedMs: now,
    audioEndUnits: now * 32n,
    recentAudio: [],
  };
}
function liveSession(state: ServiceState, id: bigint, now: bigint) {
  let live = state.sessions.get(id);
  if (!live) {
    live = { sources: new Map(), deliveredUntilMs: 0n, heardMs: now };
    state.sessions.set(id, live);
  }
  return live;
}
function readSession(db: Db, account: bigint, id: string) {
  return db
    .prepare<[bigint, string], SessionRow>(
      "SELECT id,account_id,local_session_id,state,lease_version,lease_expires_ms,reserved_ms,settled_ms,billable_since_ms,pause_reason,updated_at_ms,funding_scope,funding_assignment_id FROM managed_sessions WHERE account_id=? AND local_session_id=?",
    )
    .get(account, id);
}
export function requireSession(db: Db, account: bigint, id: string) {
  const session = readSession(db, account, id);
  if (!session)
    throw new ApiError(
      "session_conflict",
      "this meeting session is not active for your account",
    );
  return session;
}
function requireTransaction(db: Db) {
  if (!db.inTransaction)
    throw new Error("Session ledger changes require a transaction");
}

function setReservation(
  db: Db,
  session: SessionRow,
  desired: bigint,
  now: bigint,
) {
  requireTransaction(db);
  const funding = fundingForRow(db, session.account_id, session);
  if (desired > 0n) assertFunding(db, session.account_id, funding, now);
  const scope = scopeFilter(funding);
  db.prepare(
    "UPDATE allowance_grants SET meeting_ms_reserved=meeting_ms_reserved-(SELECT amount_ms FROM session_reservations WHERE session_id=? AND grant_id=allowance_grants.id) WHERE id IN (SELECT grant_id FROM session_reservations WHERE session_id=?)",
  ).run(session.id, session.id);
  db.prepare("DELETE FROM session_reservations WHERE session_id=?").run(
    session.id,
  );
  const rows = db
    .prepare<bigint[], { id: bigint; available: bigint }>(
      `SELECT id,min(meeting_ms_total-meeting_ms_used-meeting_ms_reserved,COALESCE(valid_until_ms-?,9223372036854775807)) AS available FROM allowance_grants WHERE account_id=? AND ${scope.sql} AND revoked=0 AND valid_from_ms<=? AND (valid_until_ms IS NULL OR valid_until_ms>?) ORDER BY (valid_until_ms IS NULL),valid_until_ms,created_at_ms,id`,
    )
    .all(now, session.account_id, ...scope.params, now, now);
  let remaining = max(desired, 0n);
  for (const row of rows) {
    const take = min(remaining, max(row.available, 0n));
    if (!take) continue;
    db.prepare("INSERT INTO session_reservations VALUES(?,?,?)").run(
      session.id,
      row.id,
      take,
    );
    db.prepare(
      "UPDATE allowance_grants SET meeting_ms_reserved=meeting_ms_reserved+? WHERE id=?",
    ).run(take, row.id);
    remaining -= take;
  }
  const reserved = max(desired, 0n) - remaining;
  db.prepare(
    "UPDATE managed_sessions SET reserved_ms=?,updated_at_ms=? WHERE id=?",
  ).run(reserved, now, session.id);
  return reserved;
}

/**
 * Charges an interval to the purchases the session reserved, adding to one
 * ledger row per meeting and purchase. The caller moves the interval's start in
 * the same transaction, so a crash cannot charge an interval twice.
 */
function spendInterval(
  db: Db,
  session: SessionRow,
  since: bigint,
  until: bigint,
) {
  requireTransaction(db);
  const rows = db
    .prepare<
      [bigint],
      {
        id: bigint;
        amount_ms: bigint;
        valid_from_ms: bigint;
        valid_until_ms: bigint | null;
        revoked: bigint;
        financially_eligible: bigint;
      }
    >(
      `SELECT g.id,r.amount_ms,g.valid_from_ms,g.valid_until_ms,g.revoked,
       CASE WHEN g.kind='seat' THEN ms.funding_scope='organization' AND EXISTS(
         SELECT 1 FROM seat_assignments a JOIN seats s ON s.id=a.seat_id
         JOIN seat_periods p ON p.seat_id=s.id
         JOIN organization_members m ON m.organization_id=s.organization_id AND m.account_id=a.account_id
         WHERE a.id=ms.funding_assignment_id AND a.id=g.seat_assignment_id
           AND a.account_id=ms.account_id AND a.account_id=g.account_id AND a.ended_at_ms IS NULL
           AND p.id=g.seat_period_id AND p.organization_id=s.organization_id AND p.financial_status='paid')
       ELSE ms.funding_scope='personal' AND g.seat_assignment_id IS NULL AND g.seat_period_id IS NULL END AS financially_eligible
       FROM session_reservations r JOIN allowance_grants g ON g.id=r.grant_id
       JOIN managed_sessions ms ON ms.id=r.session_id WHERE r.session_id=?
       ORDER BY (g.valid_until_ms IS NULL),g.valid_until_ms,g.created_at_ms,g.id`,
    )
    .all(session.id);
  let cursor = since,
    spent = 0n;
  for (const row of rows) {
    if (row.revoked || !row.financially_eligible) continue;
    const start = max(cursor, row.valid_from_ms);
    const take = min(
      max(min(until, row.valid_until_ms ?? until) - start, 0n),
      row.amount_ms,
    );
    if (!take) continue;
    db.prepare(
      "UPDATE allowance_grants SET meeting_ms_used=meeting_ms_used+?,meeting_ms_reserved=meeting_ms_reserved-? WHERE id=?",
    ).run(take, take, row.id);
    db.prepare(
      "UPDATE session_reservations SET amount_ms=amount_ms-? WHERE session_id=? AND grant_id=?",
    ).run(take, session.id, row.id);
    db.prepare(
      `INSERT INTO usage_events(account_id,grant_id,session_id,kind,amount_ms,operation_key,created_at_ms)
       VALUES(?,?,?,'debit_meeting',?,?,?)
       ON CONFLICT(operation_key) DO UPDATE SET amount_ms=amount_ms+excluded.amount_ms`,
    ).run(
      session.account_id,
      row.id,
      session.local_session_id,
      take,
      `session:${session.id}:grant:${row.id}`,
      until,
    );
    cursor = start + take;
    spent += take;
  }
  // Cleanup deletes old empty meetings unless the ledger refers to them, so an
  // interval that charged nothing, as after a refund, still leaves a row.
  if (!spent)
    recordUsage(
      db,
      session.account_id,
      null,
      session.local_session_id,
      null,
      "settlement",
      0n,
      0n,
      `session:${session.id}:${since}:${until}`,
      until,
    );
  return spent;
}

export function createSession(
  db: Db,
  account: bigint,
  id: string,
  now: bigint,
  choice: FundingChoice = PERSONAL,
): SessionRow {
  requireTransaction(db);
  const existing = readSession(db, account, id);
  if (existing) {
    const funding = fundingForRow(db, account, existing);
    assertFundingChoice(funding, choice);
    if (existing.state !== "stopped") assertFunding(db, account, funding, now);
    if (existing.state === "stopped")
      throw new ApiError(
        "session_ended",
        "this meeting already ended; start a new meeting",
      );
    return existing;
  }
  const funding = resolveFundingContext(db, account, choice, now);
  reserveAttempt(db, account, "session", now, 3_600_000n, 120n);
  // A session's usage keys start with its row id, so their index answers this.
  db.prepare(
    "DELETE FROM managed_sessions WHERE account_id=? AND state='stopped' AND settled_ms=0 AND reserved_ms=0 AND updated_at_ms<? AND NOT EXISTS(SELECT 1 FROM session_reservations WHERE session_id=managed_sessions.id) AND NOT EXISTS(SELECT 1 FROM usage_events WHERE operation_key>='session:'||managed_sessions.id||':' AND operation_key<'session:'||managed_sessions.id||';')",
  ).run(account, now - 86_400_000n);
  const empty = db
    .prepare<[bigint], { n: bigint }>(
      "SELECT count(*) AS n FROM managed_sessions WHERE account_id=? AND settled_ms=0",
    )
    .get(account)!.n;
  if (empty >= 1024n)
    throw new ApiError("rate_limited", "session limit reached", 3_600_000n);
  // A new meeting replaces a paused one, even if that reopened and is still silent.
  transition(db, "managed_sessions", ["active", "paused"], "stopped", {
    set: "lease_version=lease_version+1,lease_expires_ms=NULL,updated_at_ms=?",
    where:
      "account_id=? AND reserved_ms=0 AND (state='paused' OR pause_reason='disconnected')",
    params: [now, account],
  });
  if (
    db
      .prepare(
        "SELECT 1 FROM managed_sessions WHERE account_id=? AND state IN ('active','paused') LIMIT 1",
      )
      .get(account)
  )
    throw new ApiError(
      "session_conflict",
      "another assisted meeting is already running on this account",
    );
  if (balance(db, account, now, funding).meetingMsAvailable <= 0n)
    throw new ApiError(
      "quota_exhausted",
      funding.kind === "organization"
        ? "no meeting time remains on your organization seat"
        : "no meeting time remains; buy an hours pack to continue",
    );
  db.prepare(
    "INSERT INTO managed_sessions(account_id,local_session_id,state,lease_version,lease_expires_ms,created_at_ms,updated_at_ms,funding_scope,funding_assignment_id) VALUES(?,?,'active',1,?,?,?,?,?)",
  ).run(
    account,
    id,
    now + LEASE_MS,
    now,
    now,
    funding.kind,
    funding.kind === "organization" ? funding.assignmentId : null,
  );
  setReservation(db, requireSession(db, account, id), RESERVATION_MS, now);
  return requireSession(db, account, id);
}

/**
 * Undoes the pause of a meeting whose audio stopped arriving, when its app asks
 * to connect again within `REOPEN_MS`, so a short network gap needs no unmute.
 * Apps keep asking only while they run the meeting; a mute or stop asks once,
 * just before its own request. The lease version goes back to the one the app
 * still sends with advice. The first audio reserves time. Until then the reason
 * and time of the pause stay, so a meeting that remains silent is paused again
 * and gets no new two minutes.
 */
export function reopenSession(state: ServiceState, session: SessionRow) {
  const { db } = state;
  const now = state.clock();
  if (
    session.state !== "paused" ||
    session.pause_reason !== "disconnected" ||
    now - session.updated_at_ms >= REOPEN_MS ||
    state.draining ||
    state.aiPaused
  )
    return session;
  const funding = fundingForRow(db, session.account_id, session);
  if (balance(db, session.account_id, now, funding).meetingMsAvailable <= 0n)
    return session;
  transition(db, "managed_sessions", ["paused"], "active", {
    set: "lease_version=lease_version-1,lease_expires_ms=?",
    where: "id=?",
    params: [now + LEASE_MS, session.id],
  });
  return requireSession(db, session.account_id, session.local_session_id);
}
/** When audio stopped: a meeting still silent since it reopened keeps that time. */
function silentSince(session: SessionRow, now: bigint) {
  return session.pause_reason === "disconnected" ? session.updated_at_ms : now;
}

function settleTo(
  db: Db,
  session: SessionRow,
  now: bigint,
  close: boolean,
): [bigint, boolean] {
  const since = session.billable_since_ms;
  if (since === null) return [0n, false];
  const elapsed = max(now - since, 0n);
  if (!elapsed && !close) return [0n, false];
  const spent = elapsed ? spendInterval(db, session, since, now) : 0n;
  db.prepare(
    "UPDATE managed_sessions SET settled_ms=settled_ms+?,billable_since_ms=?,reserved_ms=reserved_ms-?,updated_at_ms=? WHERE id=?",
  ).run(
    spent,
    close ? null : now,
    min(spent, session.reserved_ms),
    now,
    session.id,
  );
  return [spent, spent < elapsed];
}
export function finishInterval(
  db: Db,
  account: bigint,
  id: string,
  now: bigint,
) {
  const [spent] = settleTo(db, requireSession(db, account, id), now, true);
  setReservation(db, requireSession(db, account, id), 0n, now);
  return spent;
}

export function sourceGeneration(
  state: ServiceState,
  row: bigint,
  source: Source,
) {
  return state.sessions.get(row)?.sources.get(source)?.generation ?? -1n;
}
let nextGeneration = 1n;
export function attachSource(
  state: ServiceState,
  session: SessionRow,
  source: Source,
  now: bigint,
) {
  assertFunding(
    state.db,
    session.account_id,
    fundingForRow(state.db, session.account_id, session),
    now,
  );
  const live = liveSession(state, session.id, now);
  const entry = live.sources.get(source) ?? freshSource();
  entry.generation = nextGeneration++;
  entry.connected = true;
  if (entry.startedMs === 0n) entry.startedMs = now;
  live.sources.set(source, entry);
  return entry.generation;
}
export function detachSource(
  state: ServiceState,
  row: bigint,
  source: Source,
  generation: bigint,
) {
  const entry = state.sessions.get(row)?.sources.get(source);
  if (entry?.generation === generation) {
    entry.generation++;
    entry.connected = false;
  }
}
export function healthyAudio(state: ServiceState, row: bigint, now: bigint) {
  return [...(state.sessions.get(row)?.sources.values() ?? [])].some(
    (s) =>
      s.connected &&
      s.lastAudioMs > 0n &&
      now - s.lastAudioMs < AUDIO_IDLE_MS &&
      s.recentAudio.reduce(
        (total, [start, end]) =>
          total +
          max(
            0n,
            min(end, now * 32n) - max(start, (now - AUDIO_IDLE_MS) * 32n),
          ),
        0n,
      ) >=
        4000n * 32n,
  );
}
export interface AudioFrame {
  source: Source;
  generation: bigint;
  bytes: number;
  now: bigint;
}

/**
 * Admits one frame against the source's and the account's real-time pacing and
 * the account's frame rate, or throws without counting it. The limits live in
 * memory: one process owns every account, and they are kept across reconnects.
 */
export function checkAudio(
  state: ServiceState,
  session: SessionRow,
  frame: AudioFrame,
) {
  const { source, generation, bytes, now } = frame;
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes % 2 !== 0)
    throw new ApiError("invalid_request", "invalid PCM frame");
  const entry =
    state.sessions.get(session.id)?.sources.get(source) ?? freshSource();
  if (entry.generation !== generation)
    throw new ApiError("session_conflict", "superseded audio connection");
  paced(
    { debt: entry.bytes, updatedMs: entry.startedMs },
    frame,
    "audio is being uploaded faster than real time",
  );
  const account = audioAdmission(state, session.account_id, now);
  if (account.frames >= FRAMES_PER_WINDOW)
    throw new ApiError(
      "rate_limited",
      "operation limit reached",
      max(1n, account.windowStartedMs + FRAME_WINDOW_MS - now),
    );
  const debt = paced(
    account.pacing.get(source) ?? { debt: 0n, updatedMs: now },
    frame,
    "audio exceeds account real-time pacing",
  );
  account.frames++;
  account.pacing.set(source, { debt, updatedMs: now });
}

/** Adds a frame to a debt that real time pays off, or throws with the wait. */
function paced(
  previous: { debt: bigint; updatedMs: bigint },
  { bytes, now }: AudioFrame,
  message: string,
) {
  const paid = max(now - previous.updatedMs, 0n) * 32n;
  const debt = max(previous.debt - paid, 0n) + BigInt(bytes);
  if (debt > BYTES_PER_SECOND)
    throw new ApiError(
      "invalid_request",
      message,
      (debt - BYTES_PER_SECOND + 31n) / 32n,
    );
  return debt;
}

function audioAdmission(state: ServiceState, account: bigint, now: bigint) {
  let admission = state.audioAdmissions.get(account);
  if (!admission) {
    admission = { windowStartedMs: now, frames: 0, pacing: new Map() };
    state.audioAdmissions.set(account, admission);
  }
  if (now - admission.windowStartedMs >= FRAME_WINDOW_MS) {
    admission.windowStartedMs = now;
    admission.frames = 0;
  }
  return admission;
}

export function onAudio(
  state: ServiceState,
  account: bigint,
  id: string,
  source: Source,
  bytes: number,
  now: bigint,
  expected?: { version: bigint; generation: bigint; admittedAt?: bigint },
): "continue" | "exhausted" | "lapsed" {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes % 2)
    throw new ApiError("invalid_request", "invalid PCM frame");
  let updated: { row: bigint; live: LiveSession } | undefined;
  const outcome = state.db
    .transaction(() => {
      const db = state.db;
      let session = requireSession(db, account, id);
      if (
        expected &&
        (expected.version !== session.lease_version ||
          sourceGeneration(state, session.id, source) !== expected.generation)
      )
        throw new ApiError("session_conflict", "stale audio owner");
      const lease = session.lease_expires_ms;
      if (session.state !== "active" || lease === null || lease <= now)
        return "lapsed";
      if (
        db
          .prepare<[bigint], { disabled: bigint }>(
            "SELECT disabled FROM accounts WHERE id=?",
          )
          .get(account)!.disabled
      )
        throw new ApiError("sign_in_required", "account disabled");
      assertFunding(db, account, fundingForRow(db, account, session), now);
      const previous = state.sessions.get(session.id);
      const live: LiveSession = {
        sources: new Map(
          [...(previous?.sources ?? [])].map(([key, value]) => [
            key,
            { ...value, recentAudio: [...value.recentAudio] },
          ]),
        ),
        deliveredUntilMs: previous?.deliveredUntilMs ?? 0n,
        heardMs: previous?.heardMs ?? now,
      };
      const previousEnd = live.deliveredUntilMs;
      const entry = live.sources.get(source) ?? freshSource(now);
      const admittedAt = expected?.admittedAt ?? now;
      const debt =
        max(entry.bytes - max(admittedAt - entry.startedMs, 0n) * 32n, 0n) +
        BigInt(bytes);
      if (debt > BYTES_PER_SECOND)
        throw new ApiError(
          "invalid_request",
          "audio is being uploaded faster than real time",
        );
      entry.bytes = debt;
      entry.connected = true;
      // Pacing uses admission time; coverage and billing use delivered time below.
      entry.startedMs = admittedAt;
      entry.lastAudioMs = now;
      // One unit is 1/32 ms. Retain fractional samples across frames and gaps.
      const startUnits = max(
        entry.audioEndUnits,
        now * 32n + (entry.audioEndUnits % 32n),
      );
      entry.audioEndUnits = startUnits + BigInt(bytes);
      entry.recentAudio = entry.recentAudio.filter(
        ([, end]) => end > (now - AUDIO_IDLE_MS) * 32n,
      );
      const last = entry.recentAudio.at(-1);
      if (last && last[1] >= startUnits)
        entry.recentAudio[entry.recentAudio.length - 1] = [
          last[0],
          entry.audioEndUnits,
        ];
      else entry.recentAudio.push([startUnits, entry.audioEndUnits]);
      // Normal PCM merges into one interval; cap deliberately fragmented input.
      if (entry.recentAudio.length > 256) entry.recentAudio.shift();
      live.deliveredUntilMs = max(
        live.deliveredUntilMs,
        entry.audioEndUnits / 32n,
      );
      live.sources.set(source, entry);
      if (
        session.billable_since_ms !== null &&
        previousEnd > 0n &&
        now > previousEnd
      ) {
        settleTo(db, session, previousEnd, true);
        session = requireSession(db, account, id);
      }
      if (session.billable_since_ms === null) {
        // Audio that ran ahead of the clock is already charged up to its end.
        const since = max(now, previousEnd);
        db.prepare(
          "UPDATE managed_sessions SET billable_since_ms=?,pause_reason=NULL,updated_at_ms=? WHERE id=?",
        ).run(since, now, session.id);
        session.billable_since_ms = since;
      }
      let exhausted = false;
      let reserved = session.reserved_ms;
      // Gaps settle coverage and reset `since`; replenish by remaining
      // reservation too, before a later contiguous frame can overrun it.
      const checkpoint =
        now - session.billable_since_ms >= min(CHECKPOINT_MS, reserved) ||
        reserved <= RESERVATION_MS - CHECKPOINT_MS;
      if (checkpoint) {
        [, exhausted] = settleTo(db, session, now, false);
        reserved = setReservation(db, session, RESERVATION_MS, now);
      }
      if (reserved === 0n) exhausted = true;
      // Every frame leaves at least LEASE_MS on the lease. A checkpoint of slack
      // on top means one write per checkpoint instead of one per 50 ms frame.
      if (checkpoint || lease < now + LEASE_MS)
        db.prepare(
          "UPDATE managed_sessions SET lease_expires_ms=?,updated_at_ms=? WHERE id=?",
        ).run(now + LEASE_MS + CHECKPOINT_MS, now, session.id);
      if (exhausted) {
        finishInterval(db, account, id, now);
        transition(db, "managed_sessions", ["active"], "paused", {
          set: "lease_version=lease_version+1,lease_expires_ms=NULL,pause_reason='exhausted'",
          where: "id=?",
          params: [session.id],
        });
      }
      updated = { row: session.id, live };
      return exhausted ? "exhausted" : "continue";
    })
    .immediate();
  // A pause drops the live session, which stops the other source's relay too.
  if (updated && outcome === "exhausted") state.sessions.delete(updated.row);
  else if (updated) state.sessions.set(updated.row, updated.live);
  return outcome;
}

export function onIdleCheck(
  state: ServiceState,
  account: bigint,
  id: string,
  now: bigint,
) {
  const session = readSession(state.db, account, id);
  if (!session) return true;
  assertFunding(
    state.db,
    account,
    fundingForRow(state.db, account, session),
    now,
  );
  const live = state.sessions.get(session.id);
  const idle = [...(live?.sources.values() ?? [])].every(
    (s) => now - s.lastAudioMs >= AUDIO_IDLE_MS,
  );
  if (!idle || session.billable_since_ms === null) return idle;
  state.db
    .transaction(() =>
      finishInterval(
        state.db,
        account,
        id,
        min(live?.deliveredUntilMs ?? 0n, now),
      ),
    )
    .immediate();
  return true;
}
export function sessionView(
  db: Db,
  account: bigint,
  id: string,
  now: bigint,
): SessionView {
  const session = requireSession(db, account, id),
    available = balance(db, account, now, fundingForRow(db, account, session));
  const remaining = available.meetingMsAvailable + available.meetingMsReserved;
  const warning =
    remaining === 0n
      ? "exhausted"
      : remaining <= 120_000n
        ? "two_minutes_left"
        : remaining <= 600_000n
          ? "ten_minutes_left"
          : available.monthlyMsTotal > 0n &&
              available.monthlyMsUsed * 100n >= available.monthlyMsTotal * 80n
            ? "monthly_eighty_percent"
            : null;
  const funding = fundingForRow(db, account, session);
  return {
    funding:
      funding.kind === "personal"
        ? { kind: "personal" }
        : {
            kind: "organization",
            organizationId: funding.organizationId.toString(),
          },
    sessionId: session.local_session_id,
    state: session.state,
    leaseVersion: session.lease_version,
    leaseExpiresMs: session.lease_expires_ms ?? 0n,
    settledMs: session.settled_ms,
    meetingMsAvailable: remaining,
    warning,
    // A reopened session keeps the column until audio arrives, and an older
    // release can resume one without clearing it.
    pauseReason: session.state === "paused" ? session.pause_reason : null,
  };
}
export function lifecycle(
  state: ServiceState,
  account: bigint,
  id: string,
  action: "pause" | "resume" | "stop",
  version: bigint,
  command: bigint,
) {
  const now = state.clock();
  let changed = false;
  const view = state.db
    .transaction(() => {
      const db = state.db,
        session = requireSession(db, account, id);
      const last = db
        .prepare<[bigint], { lifecycle_command: bigint }>(
          "SELECT lifecycle_command FROM managed_sessions WHERE id=?",
        )
        .get(session.id)!.lifecycle_command;
      if (command <= last) return sessionView(db, account, id, now);
      // A mute or stop can cross the pause that its own closing sockets cause.
      const crossed =
        action !== "resume" &&
        session.pause_reason === "disconnected" &&
        version === session.lease_version - 1n;
      if (version !== session.lease_version && !crossed)
        throw new ApiError("session_conflict", "invalid session lease");
      if (session.state === "stopped")
        throw new ApiError(
          "session_ended",
          "meeting ended; start a new meeting",
        );
      // Audio already forwarded is billed in full, as when the last source disconnects.
      const end = state.sessions.get(session.id)?.deliveredUntilMs ?? 0n;
      finishInterval(db, account, id, end > 0n ? end : now);
      if (action === "resume") {
        state.requireAssistance();
        if (
          setReservation(
            db,
            requireSession(db, account, id),
            RESERVATION_MS,
            now,
          ) === 0n
        )
          throw new ApiError("quota_exhausted", "buy a pack before resuming");
      }
      const to =
        action === "resume"
          ? "active"
          : action === "stop"
            ? "stopped"
            : "paused";
      // A user pause records its reason; a resume clears it; a stop keeps the last one.
      transition(db, "managed_sessions", ["active", "paused"], to, {
        set: "lease_version=lease_version+1,lease_expires_ms=?,lifecycle_command=?,pause_reason=CASE ? WHEN 'paused' THEN 'user' WHEN 'active' THEN NULL ELSE pause_reason END",
        where: "id=?",
        params: [
          to === "active" ? now + LEASE_MS : null,
          command,
          to,
          session.id,
        ],
      });
      changed = true;
      return sessionView(db, account, id, now);
    })
    .immediate();
  if (changed) {
    state.sessions.delete(requireSession(state.db, account, id).id);
    const row = requireSession(state.db, account, id).id;
    for (const entry of state.cancellations.get(account)?.values() ?? [])
      if (entry.sessionId === row) entry.controller.abort();
  }
  return view;
}
export function settleDisconnectedSource(
  state: ServiceState,
  account: bigint,
  id: string,
  source: Source,
  generation: bigint,
  allowReconnect = false,
) {
  state.db
    .transaction(() => {
      const db = state.db,
        session = requireSession(db, account, id);
      if (
        session.state !== "active" ||
        sourceGeneration(state, session.id, source) !== generation
      )
        return;
      const live = state.sessions.get(session.id)!;
      const remaining = [...live.sources].some(
        ([key, s]) => key !== source && s.connected,
      );
      settleTo(
        db,
        session,
        remaining
          ? min(live.deliveredUntilMs, state.clock())
          : live.deliveredUntilMs,
        !remaining,
      );
      if (!remaining) {
        // Reserves nothing; the time says when the audio stopped.
        setReservation(
          db,
          requireSession(db, account, id),
          0n,
          silentSince(session, state.clock()),
        );
        // An abnormal socket loss may reconnect under the existing short lease.
        if (!allowReconnect)
          transition(db, "managed_sessions", ["active"], "paused", {
            set: "lease_version=lease_version+1,lease_expires_ms=NULL,pause_reason='disconnected'",
            where: "id=?",
            params: [session.id],
          });
      }
    })
    .immediate();
  const session = requireSession(state.db, account, id);
  detachSource(state, session.id, source, generation);
}

export function abandonFailedSource(
  state: ServiceState,
  account: bigint,
  id: string,
  source: Source,
  generation: bigint,
) {
  const session = requireSession(state.db, account, id);
  if (
    session.state !== "active" ||
    sourceGeneration(state, session.id, source) !== generation
  )
    return;
  // Coverage is a union shared by both sources. Absorb its ambiguous tail once;
  // retain the reservation and lease so a reconnect can deliver fresh audio.
  state.db
    .prepare("UPDATE managed_sessions SET billable_since_ms=NULL WHERE id=?")
    .run(session.id);
  const live = state.sessions.get(session.id)!;
  live.deliveredUntilMs = 0n;
  for (const entry of live.sources.values()) {
    entry.audioEndUnits = state.clock() * 32n;
    entry.lastAudioMs = 0n;
    entry.recentAudio = [];
  }
}
/** Ends every open session and releases its reservation before the process exits. */
export function stopSessionsForShutdown(state: ServiceState) {
  state.db
    .transaction(() => {
      const rows = state.db
        .prepare<[], { account_id: bigint; local_session_id: string }>(
          "SELECT account_id,local_session_id FROM managed_sessions WHERE state IN ('active','paused')",
        )
        .all();
      for (const row of rows) {
        const session = requireSession(
          state.db,
          row.account_id,
          row.local_session_id,
        );
        setReservation(state.db, session, 0n, state.clock());
        transition(
          state.db,
          "managed_sessions",
          ["active", "paused"],
          "stopped",
          {
            set: "billable_since_ms=NULL,lease_expires_ms=NULL,lease_version=lease_version+1",
            where: "id=?",
            params: [session.id],
          },
        );
      }
    })
    .immediate();
  state.sessions.clear();
}

/**
 * Runs whenever a fresh process or Durable Object instance takes over the
 * database. Paused sessions stay paused. Active sessions keep their lease and
 * reservation, so a reconnect can continue them and `expireStaleSessions` ends
 * the rest. The uncheckpointed tail before the restart is absorbed, not billed.
 */
export function recoverRestart(state: ServiceState) {
  state.db
    .transaction(() => {
      state.db
        .prepare(
          "UPDATE managed_sessions SET billable_since_ms=NULL WHERE state='active'",
        )
        .run();
      state.db
        .prepare(
          "UPDATE allowance_grants SET revoked=? WHERE kind='unmetered' AND revoked<>?",
        )
        .run(state.config.billing ? 1 : 0, state.config.billing ? 1 : 0);
    })
    .immediate();
  state.sessions.clear();
}

/**
 * Pauses an assisted meeting because the AI provider is failing, or as if the
 * user had muted it.
 */
export function pauseSession(
  state: ServiceState,
  account: bigint,
  id: string,
  reason: PauseReason = "provider_failure",
) {
  const now = state.clock();
  const view = state.db
    .transaction(() => {
      const session = requireSession(state.db, account, id);
      if (session.state === "stopped")
        throw new ApiError(
          "session_ended",
          "this meeting already ended; start a new meeting",
        );
      // Audio already forwarded is billed in full, as when the last source disconnects.
      const end = state.sessions.get(session.id)?.deliveredUntilMs ?? 0n;
      finishInterval(state.db, account, id, end > 0n ? end : now);
      transition(state.db, "managed_sessions", ["active", "paused"], "paused", {
        set: "lease_version=lease_version+1,lease_expires_ms=NULL,pause_reason=?,updated_at_ms=?",
        where: "id=?",
        params: [reason, now, session.id],
      });
      return sessionView(state.db, account, id, now);
    })
    .immediate();
  state.sessions.delete(requireSession(state.db, account, id).id);
  const row = requireSession(state.db, account, id).id;
  for (const entry of state.cancellations.get(account)?.values() ?? [])
    if (entry.sessionId === row) entry.controller.abort();
  return view;
}
export function expireStaleSessions(state: ServiceState) {
  const now = state.clock();
  const rows = state.db
    .prepare<
      [bigint],
      { id: bigint; account_id: bigint; local_session_id: string }
    >(
      "SELECT id,account_id,local_session_id FROM managed_sessions WHERE state='active' AND (lease_expires_ms IS NULL OR lease_expires_ms<=?)",
    )
    .all(now);
  for (const row of rows) {
    state.db
      .transaction(() => {
        const session = requireSession(
          state.db,
          row.account_id,
          row.local_session_id,
        );
        if (
          session.state !== "active" ||
          (session.lease_expires_ms !== null && session.lease_expires_ms > now)
        )
          return;
        state.db
          .prepare(
            "UPDATE managed_sessions SET billable_since_ms=NULL WHERE id=?",
          )
          .run(session.id);
        finishInterval(state.db, row.account_id, row.local_session_id, now);
        // Reopened and still silent: back to the pause it came from.
        const to =
          session.pause_reason === "disconnected" ? "paused" : "stopped";
        transition(state.db, "managed_sessions", ["active"], to, {
          set: "lease_version=lease_version+1,lease_expires_ms=NULL,updated_at_ms=?",
          where: "id=?",
          params: [silentSince(session, now), session.id],
        });
      })
      .immediate();
    state.sessions.delete(row.id);
  }
  const active = new Set(
    state.db
      .prepare<[], { id: bigint }>(
        "SELECT id FROM managed_sessions WHERE state='active'",
      )
      .all()
      .map((s) => s.id),
  );
  state.db
    .prepare("DELETE FROM cancellation_tombstones WHERE expires_ms<=?")
    .run(now);
  // A meeting that reopens must still know up to where its audio is charged.
  for (const [id, { deliveredUntilMs }] of state.sessions)
    if (!active.has(id) && deliveredUntilMs <= now) state.sessions.delete(id);
  // An account quiet for two windows has no frame count or pacing debt left.
  for (const [account, { windowStartedMs }] of state.audioAdmissions)
    if (now - windowStartedMs >= 2n * FRAME_WINDOW_MS)
      state.audioAdmissions.delete(account);
  return rows.length;
}
