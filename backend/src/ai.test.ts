import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { openServiceDatabase, type Db } from "./db.js";
import { createAuthorizer, type Authorizer } from "./authorize.js";
import { ServiceState } from "./state.js";
import { configuration } from "./config.js";
import { withDeadline } from "./deadline.js";
import { ApiError } from "./errors.js";
import { recentErrors } from "./recent-errors.js";
import { insertGrant, balance } from "./billing.js";
import { managedRequest } from "./api.js";
import { reconcile, bindCustomer } from "./stripe.js";
import { CATALOG } from "./catalog.js";
import { setCapability } from "./capability.js";
import {
  createOrganization,
  inviteMember,
  acceptInvitation,
  assignSeat,
} from "./org.js";
import { fulfillSeatInvoice } from "./org-billing.js";
import { completeRequest } from "./advice.js";
import { checkInput, generate, requestBody } from "./ai.js";

test("provider failure logs contain only the HTTP status", async (t) => {
  const h = await fixture(t, { env: { SAVVY_FIREWORKS_API_KEY: "synthetic" } });
  const errors = t.mock.method(console, "error", () => {});
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        JSON.stringify({
          error: {
            type: "private-type",
            message: "private-context synthetic-key",
          },
        }),
        { status: 401 },
      ),
  );
  await assert.rejects(
    generate(
      h.state,
      requestBody(h.state, "invented", contracts.adviceSchema),
      {
        maxTokens: 1024,
        account: 1n,
        key: "private-log",
        signal: new AbortController().signal,
      },
    ),
    (error: unknown) =>
      error instanceof ApiError && error.code === "provider_unavailable",
  );
  assert.deepEqual(
    errors.mock.calls.map((call) => call.arguments),
    [["reasoning provider returned 401"]],
  );
});

test("an unreachable or stalled supplier is logged and counted, a canceled request is not", async (t) => {
  const h = await fixture(t, { env: { SAVVY_FIREWORKS_API_KEY: "synthetic" } });
  const errors = t.mock.method(console, "error", () => {});
  const supplier = t.mock.method(globalThis, "fetch");
  const ask = (signal: AbortSignal) =>
    assert.rejects(
      generate(
        h.state,
        requestBody(h.state, "invented", contracts.adviceSchema),
        { maxTokens: 1024, account: 1n, key: "unreachable", signal },
      ),
      { code: "provider_unavailable" },
    );
  const before = recentErrors().reasoning_http_errors_5m;
  supplier.mock.mockImplementation(async () => {
    throw new TypeError("fetch failed for private-context");
  });
  await ask(new AbortController().signal);
  supplier.mock.mockImplementation(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        const { signal } = init!;
        signal!.addEventListener("abort", () => reject(signal!.reason));
      }),
  );
  await withDeadline(10, ask);
  const caller = new AbortController();
  const canceled = ask(caller.signal);
  caller.abort();
  await canceled;
  assert.deepEqual(
    errors.mock.calls.map((call) => call.arguments),
    [
      ["reasoning provider unreachable: TypeError"],
      ["reasoning provider unreachable: TimeoutError"],
    ],
  );
  assert.equal(recentErrors().reasoning_http_errors_5m, before + 2);
});

test("Fireworks uses Messages without count_tokens or fallbacks and accounts for cached input", async (t) => {
  const h = await fixture(t, { env: { SAVVY_FIREWORKS_API_KEY: "synthetic" } });
  const response = await h.post("/v1/briefs", {
    idempotencyKey: "fireworks",
    request,
  });
  assert.equal(response.status, 200);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].path, "/v1/messages");
  assert.equal(h.calls[0].body.model, "accounts/fireworks/models/glm-5p3");
  assert.equal(h.calls[0].body.thinking, undefined);
  assert.deepEqual(
    h.db
      .prepare(
        "SELECT input_tokens,output_tokens,cost_microdollars,state FROM provider_requests WHERE account_id=1",
      )
      .get(),
    {
      input_tokens: 60n,
      output_tokens: 20n,
      cost_microdollars: 115n,
      state: "succeeded",
    },
  );
  assert.equal(balance(h.db, 1n, h.state.clock()).briefsAvailable, 19n);
  const body = requestBody(h.state, "😀".repeat(3000), contracts.adviceSchema);
  const bound = Buffer.byteLength(JSON.stringify(body), "utf8") + 4096;
  await checkInput(h.state, body, bound, new AbortController().signal);
  await assert.rejects(
    checkInput(h.state, body, bound - 1, new AbortController().signal),
    (error: unknown) =>
      error instanceof ApiError && error.code === "context_too_large",
  );
  assert.equal(h.calls.length, 1);
  await generate(h.state, body, {
    maxTokens: 1024,
    account: 1n,
    key: "budget",
    signal: new AbortController().signal,
  });
  assert.equal(h.calls[1].body.max_tokens, 4096);
  assert.equal(
    (h.calls[1].body.output_config as { effort: string }).effort,
    "low",
  );
  assert.match(h.calls[1].body.system as string, /Output schema:/);
  assert.throws(
    () =>
      configuration({
        SAVVY_FIREWORKS_API_KEY: "synthetic",
        SAVVY_AI_MODEL: "unknown",
        SAVVY_DEEPGRAM_API_KEY: "synthetic",
      }),
    /supports GLM-5.3/,
  );
});
import {
  CHECKPOINT_MS,
  LEASE_MS,
  createSession,
  onAudio,
  requireSession,
  recoverRestart,
  stopSessionsForShutdown,
  detachSource,
  attachSource,
  healthyAudio,
  expireStaleSessions,
  pauseSession,
  settleDisconnectedSource,
  sourceGeneration,
} from "./sessions.js";
import { sources } from "./composio.js";
import {
  briefRequest,
  briefPrompt,
  briefOutputSchema,
  contracts,
  validateAdvice,
  validateBrief,
  adviceOutputSchema,
  advicePrompt,
  adviceRequest as adviceRequestSchema,
} from "./context.js";

const SESSION = "00000000-0000-0000-0000-000000000001",
  SOURCE = "00000000-0000-0000-0000-000000000002",
  TURN = "00000000-0000-0000-0000-000000000003";
const request = {
  clientName: "Synthetic client",
  instructions: "Prepare a meeting",
  guidance: [],
  clientEvidence: [
    {
      sourceId: SOURCE,
      relativePath: "notes.md",
      locator: { label: "Notes" },
      text: "June launch",
    },
  ],
};
const brief = {
  title: "Launch",
  objective: "Agree scope",
  responseLanguage: "English",
  ourPosition: "Ready",
  clientPosition: "Needs scope",
  priorities: [],
  agenda: [
    { title: "Scope", objective: "Agree", talkingPoints: [], keywords: [] },
  ],
  desiredOutcomes: [],
  questionsToAsk: [],
  factsToUse: [{ statement: "June launch", sourceIds: [SOURCE] }],
  concessions: [],
  redLines: [],
  prohibitedClaims: [],
  unauthorizedCommitments: [],
  risks: [],
};
const adviceRequest = {
  sessionId: SESSION,
  generationId: 1,
  transcriptRevision: 1,
  trigger: "manual",
  language: "English",
  briefMarkdown: "# Launch",
  hardConstraints: [],
  evidence: [
    {
      id: SOURCE,
      kind: "client",
      relativePath: "notes.md",
      locator: { label: "Notes" },
      excerpt: "June launch",
    },
  ],
  meetingLedger: { items: [] },
  recentTurns: [
    {
      id: TURN,
      sessionId: SESSION,
      channel: "other",
      text: "Can we launch in June?",
      language: "English",
      startMs: 0,
      endMs: 1000,
      isFinal: true,
      confidence: 0.99,
    },
  ],
  focalTurnIds: [TURN],
};
const advice = {
  action: "show",
  say: "Which scope is essential for June?",
  avoid: "",
  rationale: "Clarify scope",
  language: "English",
  evidenceIds: [SOURCE],
  turnIds: [TURN],
  memoryUpdates: [],
  validForMs: 30_000,
};
async function fixture(
  t: TestContext,
  options: {
    env?: NodeJS.ProcessEnv;
    authorizer?: (db: Db, clock: () => bigint) => Authorizer;
  } = {},
) {
  const calls: {
    path: string;
    body: Record<string, unknown>;
    affinity: string | string[] | undefined;
  }[] = [];
  let output: unknown = brief;
  let status = 200;
  let tokenCount = 100;
  let countGate: (() => Promise<void>) | undefined;
  let generationGate: (() => Promise<void>) | undefined;
  let rawText: string | undefined;
  const provider = createServer(async (req, res) => {
    let raw = "";
    req.setEncoding("utf8"); // A chunk can end in the middle of a character.
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Record<string, unknown>;
    calls.push({
      path: req.url!,
      body,
      affinity: req.headers["x-session-affinity"],
    });
    if (options.env?.SAVVY_FIREWORKS_API_KEY) {
      assert.equal(req.headers.authorization, "Bearer synthetic");
      assert.equal(req.headers["x-api-key"], undefined);
      assert.equal(req.headers["anthropic-version"], undefined);
      assert.equal(body.fallbacks, undefined);
    } else {
      assert.equal(req.headers["x-api-key"], "synthetic");
      assert.equal(req.headers["anthropic-version"], "2023-06-01");
    }
    assert.equal(
      req.headers["anthropic-beta"],
      body.fallbacks === undefined
        ? undefined
        : "server-side-fallback-2026-07-01",
    );
    if (req.url?.endsWith("count_tokens")) await countGate?.();
    else await generationGate?.();
    res.writeHead(req.url?.endsWith("count_tokens") ? 200 : status, {
      "content-type": "application/json",
    });
    res.end(
      JSON.stringify(
        req.url?.endsWith("count_tokens")
          ? { input_tokens: tokenCount }
          : {
              id: "vendor_test",
              usage: {
                input_tokens: 10,
                output_tokens: 20,
                cache_read_input_tokens: options.env?.SAVVY_FIREWORKS_API_KEY
                  ? 50
                  : 0,
              },
              stop_reason: "end_turn",
              content: [
                { type: "text", text: rawText ?? JSON.stringify(output) },
              ],
            },
      ),
    );
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const address = provider.address();
  assert.ok(address && typeof address !== "string");
  const db = openServiceDatabase(":memory:");
  let now = 1_700_000_000_000n;
  db.prepare(
    "INSERT INTO accounts(id,issuer,subject,created_at_ms) VALUES(1,'issuer','a',0),(2,'issuer','b',0)",
  ).run();
  db.transaction(() =>
    insertGrant(db, 1n, "pack", "pack", 10_800_000n, 20n, now, null),
  ).immediate();
  const state = new ServiceState(
    configuration({
      SAVVY_STRIPE_SECRET_KEY: "synthetic",
      SAVVY_STRIPE_WEBHOOK_SECRET: "synthetic",
      SAVVY_STRIPE_PRICE_MONTHLY: "price_monthly",
      SAVVY_STRIPE_PRICE_PACK: "price_pack",
      SAVVY_ANTHROPIC_API_KEY: "synthetic",
      SAVVY_ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
      ...(options.env?.SAVVY_FIREWORKS_API_KEY
        ? { SAVVY_FIREWORKS_BASE_URL: `http://127.0.0.1:${address.port}` }
        : {}),
      SAVVY_DEEPGRAM_API_KEY: "synthetic",
      ...options.env,
    }),
    db,
    () => now,
    options.authorizer?.(db, () => now) ??
      (async (headers) => {
        if (!["Bearer a", "Bearer b"].includes(headers.authorization ?? ""))
          throw new ApiError("sign_in_required", "missing test token");
        return {
          accountId: headers.authorization === "Bearer a" ? 1n : 2n,
          subject: "test",
          expiresAtMs: now + 60_000n,
          displayIdentity: {
            issuer: "issuer",
            subject: "test",
            name: null,
            email: null,
            emailVerified: false,
          },
        };
      }),
  );
  const server = createServer((req, res) => {
    void managedRequest(
      state,
      req,
      res,
      new URL(req.url!, "http://localhost").pathname,
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const apiAddress = server.address();
  assert.ok(apiAddress && typeof apiAddress !== "string");
  const base = `http://127.0.0.1:${apiAddress.port}`;
  t.after(async () => {
    for (const listener of [server, provider]) {
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
    db.close();
  });
  const post = async (path: string, body: unknown, account = "a") => {
    const result = await fetch(base + path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${account}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return { status: result.status, body: await result.json() };
  };
  const audio = (id = SESSION) => {
    for (let i = 0; i < 10; i++) {
      onAudio(state, 1n, id, "microphone", 16_000, now);
      now += 500n;
    }
  };
  return {
    audio,
    state,
    db,
    calls,
    post,
    base,
    setOutput(value: unknown) {
      output = value;
    },
    setStatus(value: number) {
      status = value;
    },
    setCount(value: number) {
      tokenCount = value;
    },
    gate(fn: () => Promise<void>) {
      countGate = fn;
    },
    generationGate(fn: () => Promise<void>) {
      generationGate = fn;
    },
    setRawText(value: string) {
      rawText = value;
    },
    advance(ms: bigint) {
      now += ms;
    },
    live() {
      db.transaction(() => createSession(db, 1n, SESSION, now)).immediate();
      audio();
    },
  };
}

test("connected CRM and document reach managed advice; outage uses a marked local copy", async (t) => {
  const h = await fixture(t, { env: { COMPOSIO_API_KEY: "synthetic" } });
  const tx = <T>(fn: () => T) => h.db.transaction(fn).immediate();
  const personalBefore = balance(h.db, 1n, h.state.clock());
  tx(() => setCapability(h.db, "team_purchase_enabled", "1", h.state.clock()));
  const org = tx(() =>
    createOrganization(h.db, 2n, "Synthetic sales team", h.state.clock()),
  );
  tx(() => bindCustomer(h.db, "organization", org, "cus_connected_team"));
  h.db
    .prepare(
      "INSERT INTO organization_subscriptions(organization_id,stripe_subscription_id,stripe_item_id,price_id,status,quantity_next,updated_at_ms) VALUES(?,'sub_connected','si_connected','price_monthly','active',2,?)",
    )
    .run(org, h.state.clock());
  h.db
    .prepare(
      "INSERT INTO organization_checkouts(organization_id,request_key,quantity,price_id,return_url,stripe_idempotency_key,stripe_session_id,stripe_subscription_id,stripe_item_id,state,created_at_ms,updated_at_ms) VALUES(?,'synthetic-checkout',2,'price_monthly','https://fixture.test/team','connected','cs_connected','sub_connected','si_connected','payment_pending',?,?)",
    )
    .run(org, h.state.clock(), h.state.clock());
  const start = Number(h.state.clock() / 1000n);
  tx(() =>
    fulfillSeatInvoice(
      h.state,
      org,
      {
        id: "in_connected",
        customer: "cus_connected_team",
        status: "paid",
        currency: "usd",
        amount_paid: 2 * CATALOG.monthly.amountCents,
        billing_reason: "subscription_create",
        parent: { subscription_details: { subscription: "sub_connected" } },
        lines: {
          data: [
            {
              quantity: 2,
              pricing: { price_details: { price: "price_monthly" } },
              period: { start, end: start + 30 * 86400 },
              parent: {
                subscription_item_details: {
                  subscription_item: "si_connected",
                  proration: false,
                },
              },
            },
          ],
        },
      },
      CATALOG.monthly,
      h.state.clock(),
    ),
  )();
  const invitation = tx(() =>
    inviteMember(h.db, 2n, org, "rep@example.test", false, h.state.clock()),
  );
  tx(() =>
    acceptInvitation(
      h.db,
      1n,
      "rep@example.test",
      invitation.token,
      h.state.clock(),
    ),
  );
  const assignment = tx(() => assignSeat(h.db, 2n, org, 1n, h.state.clock()));
  const funding = { kind: "organization", organizationId: org.toString() };
  const seatFunding = {
    kind: "organization" as const,
    organizationId: org,
    assignmentId: BigInt(assignment.assignmentId),
  };
  const seatAudio = () => {
    for (let i = 0; i < 10; i++) {
      for (const source of ["microphone", "system"] as const)
        onAudio(h.state, 1n, SESSION, source, 16_000, h.state.clock());
      h.advance(500n);
    }
  };
  const connected = new Set<string>();
  let unavailable = false;
  let proxyCalls = 0;
  const session = {
    sessionId: "connected-session",
    authorize: async (toolkit: string) => {
      connected.add(toolkit);
      return { redirectUrl: `https://connect.composio.dev/${toolkit}` };
    },
    proxyExecute: async ({
      toolkit,
      endpoint,
      parameters,
    }: {
      toolkit: string;
      endpoint: string;
      parameters?: { name: string }[];
    }) => {
      proxyCalls++;
      if (unavailable) throw new Error("synthetic Composio outage");
      if (toolkit === "hubspot")
        return {
          status: 200,
          data: endpoint.endsWith("/search")
            ? { results: [{ id: "crm-1", properties: { name: "Acme" } }] }
            : {
                id: "crm-1",
                properties: {
                  name: "Acme",
                  description: "Renewal price is 24,000 euros",
                },
              },
        };
      return {
        status: 200,
        data: endpoint.endsWith("/files")
          ? {
              files: [
                { id: "doc-1", name: "Playbook", mimeType: "text/plain" },
              ],
            }
          : parameters?.some((parameter) => parameter.name === "alt")
            ? "Protect implementation capacity"
            : {
                id: "doc-1",
                name: "Playbook",
                mimeType: "text/plain",
                webViewLink: "https://drive.google.com/file/doc-1",
              },
      };
    },
  };
  const connector = sources(h.state) as unknown as { client: unknown };
  connector.client = {
    sessions: { create: async () => session, use: async () => session },
    connectedAccounts: {
      list: async ({
        userIds,
        toolkitSlugs,
      }: {
        userIds: string[];
        toolkitSlugs: string[];
      }) => ({
        items: [...connected]
          .filter((toolkit) => toolkitSlugs.includes(toolkit))
          .map((toolkit) => ({
            id: `${toolkit}-account`,
            toolkit: { slug: toolkit },
            status: "ACTIVE",
            isDisabled: false,
            userId: userIds[0],
          })),
        nextCursor: null,
      }),
      revoke: async (id: string) => {
        connected.delete(id.replace(/-account$/, ""));
      },
    },
  };
  for (const provider of ["hubspot", "googledrive"]) {
    const link = await h.post("/v1/sources/connect", { provider });
    assert.equal(link.status, 200);
    assert.match(link.body.url, /^https:\/\//);
  }
  const status = await fetch(h.base + "/v1/sources/connections", {
    headers: { authorization: "Bearer a" },
  });
  assert.equal(status.status, 200);
  assert.equal(
    (await status.json()).connections.filter(
      (item: { connected: boolean }) => item.connected,
    ).length,
    2,
  );
  const chosen = [];
  for (const [provider, kind, query] of [
    ["hubspot", "company", "Acme"],
    ["googledrive", "document", "Playbook"],
  ]) {
    const accountId = `${provider}-account`;
    const search = await h.post("/v1/sources/search", {
      provider,
      kind,
      accountId,
      query,
    });
    assert.equal(search.status, 200, JSON.stringify(search.body));
    assert.equal(search.body.records.length, 1);
    const result = await h.post("/v1/sources/fetch", search.body.records[0]);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    chosen.push(result.body);
  }
  const [crm, doc] = chosen;
  assert.match(crm.content, /Renewal price is 24,000 euros/);
  assert.match(doc.content, /Protect implementation capacity/);
  let evidence = chosen.map((item, index) => ({
    id: index ? "00000000-0000-0000-0000-000000000005" : SOURCE,
    kind: "client",
    relativePath: index ? "savvy-source-drive.md" : "savvy-source-crm.md",
    locator: { label: item.title },
    excerpt: item.content,
  }));
  let runNative:
    | ((phase: string) => Promise<{
        evidence: typeof evidence;
        excluded: typeof evidence;
        refresh: { status: string }[];
      }>)
    | undefined;
  if (process.env.SAVVY_CONNECTED_E2E_NATIVE === "1") {
    const directory = await mkdtemp(join(tmpdir(), "savvy-connected-e2e-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const input = join(directory, "input.json"),
      output = join(directory, "evidence.json");
    runNative = async (phase) => {
      await writeFile(
        input,
        JSON.stringify({ directory, service_url: h.base, phase }),
      );
      const native = spawn(
        "cargo",
        [
          "test",
          "-p",
          "savvy",
          "--lib",
          "connected_source_e2e_bridge",
          "--locked",
          "--",
          "--ignored",
        ],
        {
          cwd: resolve(".."),
          env: {
            ...process.env,
            SAVVY_CONNECTED_E2E_IN: input,
            SAVVY_CONNECTED_E2E_OUT: output,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let log = "";
      native.stdout.on("data", (chunk) => {
        log = (log + chunk).slice(-10000);
      });
      native.stderr.on("data", (chunk) => {
        log = (log + chunk).slice(-10000);
      });
      const [code] = await once(native, "exit");
      assert.equal(code, 0, log);
      return JSON.parse(await readFile(output, "utf8"));
    };
    const native = await runNative("fresh");
    assert.ok(native.refresh.every((item) => item.status === "fresh"));
    evidence = native.evidence;
    assert.equal(evidence.length, 2);
    assert.ok(
      evidence.every((item) => item.relativePath.startsWith("savvy-source-")),
    );
  }
  assert.equal(
    (await h.post("/v1/sessions", { sessionId: SESSION, funding })).status,
    200,
  );
  seatAudio();
  assert.equal(requireSession(h.db, 1n, SESSION).funding_scope, "organization");
  assert.equal(
    requireSession(h.db, 1n, SESSION).funding_assignment_id,
    seatFunding.assignmentId,
  );
  const request = { ...adviceRequest, evidence };
  assert.equal(
    (
      await h.post(`/v1/sessions/${SESSION}/context`, {
        request: {
          ...request,
          generationId: 0,
          transcriptRevision: 0,
          recentTurns: [],
          focalTurnIds: [],
        },
      })
    ).status,
    200,
  );
  h.setOutput({ ...advice, evidenceIds: evidence.map((item) => item.id) });
  const recommendation = await h.post(
    `/v1/sessions/${SESSION}/recommendations`,
    {
      idempotencyKey: "connected-advice",
      leaseVersion: 1,
      request,
    },
  );
  assert.equal(recommendation.status, 200, JSON.stringify(recommendation.body));
  assert.deepEqual(
    recommendation.body.advice.evidenceIds,
    evidence.map((item) => item.id),
  );
  assert.match(
    JSON.stringify(h.calls.at(-1)?.body),
    /Renewal price is 24,000 euros/,
  );
  assert.match(
    JSON.stringify(h.calls.at(-1)?.body),
    /Protect implementation capacity/,
  );

  unavailable = true;
  const errors = t.mock.method(console, "error", () => {});
  const failed = await h.post("/v1/sources/fetch", {
    provider: "hubspot",
    kind: "company",
    accountId: "hubspot-account",
    recordId: "crm-1",
  });
  assert.equal(failed.status, 503);
  const { route, provider } = errors.mock.calls[0]!.arguments[1];
  assert.deepEqual([route, provider], ["/v1/sources/fetch", "hubspot"]);
  errors.mock.restore();
  const unavailableSnapshot = await runNative?.("outage");
  if (unavailableSnapshot) {
    assert.ok(
      unavailableSnapshot.refresh.every((item) => item.status === "failed"),
    );
    assert.equal(unavailableSnapshot.excluded.length, 1);
  }
  const beforeAdvice = proxyCalls;
  const crmEvidence = (unavailableSnapshot?.evidence ?? evidence).find((item) =>
    item.excerpt.includes("Renewal price"),
  );
  assert.ok(crmEvidence);
  const stale = unavailableSnapshot
    ? crmEvidence
    : {
        ...crmEvidence,
        locator: { ...crmEvidence.locator, label: "Acme (stale copy)" },
      };
  h.setOutput({ ...advice, evidenceIds: [stale.id] });
  h.advance(5_000n);
  seatAudio();
  const fallback = await h.post(`/v1/sessions/${SESSION}/recommendations`, {
    idempotencyKey: "stale-advice",
    leaseVersion: 1,
    request: {
      ...request,
      generationId: 2,
      transcriptRevision: 2,
      evidence: [stale],
    },
  });
  assert.equal(fallback.status, 200, JSON.stringify(fallback.body));
  assert.equal(proxyCalls, beforeAdvice);
  assert.match(JSON.stringify(h.calls.at(-1)?.body), /stale copy/);
  if (unavailableSnapshot) {
    h.advance(5_000n);
    seatAudio();
    h.setOutput({
      ...advice,
      evidenceIds: [unavailableSnapshot.excluded[0].id],
    });
    const excluded = await h.post(`/v1/sessions/${SESSION}/recommendations`, {
      idempotencyKey: "excluded-advice",
      leaseVersion: 1,
      request: {
        ...request,
        generationId: 3,
        transcriptRevision: 3,
        evidence: unavailableSnapshot.excluded,
      },
    });
    assert.equal(excluded.status, 200, JSON.stringify(excluded.body));
    assert.equal(proxyCalls, beforeAdvice);
    assert.doesNotMatch(
      JSON.stringify(h.calls.at(-1)?.body),
      /Renewal price is 24,000 euros/,
    );
  }
  const stopped = await h.post(`/v1/sessions/${SESSION}/stop`, {
    leaseVersion: 1,
    commandId: 1,
  });
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  const deliveredMs = unavailableSnapshot ? 15_000n : 10_000n;
  assert.equal(
    requireSession(h.db, 1n, SESSION).settled_ms,
    deliveredMs,
    "two simultaneous sources debit their union, without the outage gaps",
  );
  assert.equal(
    balance(h.db, 1n, h.state.clock(), seatFunding).meetingMsAvailable,
    BigInt(CATALOG.monthly.hours) * 3_600_000n - deliveredMs,
  );
  assert.deepEqual(balance(h.db, 1n, h.state.clock()), personalBefore);
  assert.equal(
    (await h.post("/v1/sessions", { sessionId: SOURCE, funding })).status,
    200,
  );
  h.advance(10_000n);
  assert.equal(
    (
      await h.post(`/v1/sessions/${SOURCE}/stop`, {
        leaseVersion: 1,
        commandId: 2,
      })
    ).status,
    200,
  );
  assert.equal(
    requireSession(h.db, 1n, SOURCE).settled_ms,
    0n,
    "an idle seat session never debits",
  );
  h.setStatus(503);
  const rejectedBrief = await h.post("/v1/briefs", {
    idempotencyKey: "seat-brief-failure",
    funding,
    request: {
      clientName: "Acme",
      instructions: "Prepare a renewal",
      guidance: [],
      clientEvidence: [],
    },
  });
  assert.equal(rejectedBrief.status, 503, JSON.stringify(rejectedBrief.body));
  const remaining = balance(h.db, 1n, h.state.clock(), seatFunding);
  assert.equal(remaining.briefsReserved, 0n);
  assert.equal(remaining.briefsAvailable, BigInt(CATALOG.monthly.briefs));
  assert.deepEqual(balance(h.db, 1n, h.state.clock()), personalBefore);
  t.diagnostic(
    `SYNTHETIC organization invoice, invitation, assignment, ${runNative ? "native local imports" : "source wire fixtures"}, cited advice, outage and metering: ${deliveredMs}ms seat debit; personal unchanged; idle and failed brief zero debit.`,
  );
});

test(
  "live Notion record reaches native meeting advice and survives a Composio outage",
  {
    skip:
      !process.env.SAVVY_CONNECTED_E2E_LIVE_NOTION ||
      !process.env.SAVVY_CONNECTED_E2E_MODEL,
  },
  async (t) => {
    const h = await fixture(t, {
      env: { COMPOSIO_API_KEY: process.env.COMPOSIO_API_KEY },
    });
    const status = await fetch(h.base + "/v1/sources/connections", {
      headers: { authorization: "Bearer a" },
    });
    assert.equal(status.status, 200);
    const notion = (await status.json()).connections.find(
      (item: { provider: string }) => item.provider === "notion",
    );
    assert.equal(notion.connected, true);
    const selected = {
      provider: "notion",
      kind: "page",
      accountId: notion.accountId as string,
      query: "Savvy connector test",
    };
    const search = await h.post("/v1/sources/search", selected);
    assert.equal(search.status, 200, JSON.stringify(search.body));
    const page = search.body.records.find(
      (item: { title: string }) =>
        item.title === "Savvy connector test — Acme renewal",
    );
    assert.ok(page);
    const fetched = await h.post("/v1/sources/fetch", page);
    assert.equal(fetched.status, 200, JSON.stringify(fetched.body));
    assert.match(fetched.body.content, /Maya Chen/);
    assert.match(fetched.body.content, /24000/);

    const directory = await mkdtemp(join(tmpdir(), "savvy-live-notion-e2e-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const input = join(directory, "input.json");
    const output = join(directory, "evidence.json");
    const runNative = async (phase: string) => {
      await writeFile(
        input,
        JSON.stringify({
          directory,
          service_url: h.base,
          phase,
          sources: [selected],
          model_question: "Who is the buyer for the Acme renewal?",
          model_expected: "Maya Chen",
          model_alternative: "Olivia Park",
        }),
      );
      const native = spawn(
        "cargo",
        [
          "test",
          "-p",
          "savvy",
          "--lib",
          "connected_source_e2e_bridge",
          "--locked",
          "--",
          "--ignored",
        ],
        {
          cwd: resolve(".."),
          env: {
            ...process.env,
            SAVVY_CONNECTED_E2E_IN: input,
            SAVVY_CONNECTED_E2E_OUT: output,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let log = "";
      native.stdout.on("data", (chunk) => {
        log = (log + chunk).slice(-10000);
      });
      native.stderr.on("data", (chunk) => {
        log = (log + chunk).slice(-10000);
      });
      const [code] = await once(native, "exit");
      assert.equal(code, 0, log);
      return JSON.parse(await readFile(output, "utf8"));
    };
    const fresh = await runNative("fresh");
    assert.equal(fresh.refresh[0].status, "fresh");
    assert.equal(fresh.evidence.length, 1);
    assert.match(fresh.evidence[0].excerpt, /Maya Chen/);
    assert.match(fresh.evidence[0].relativePath, /^savvy-source-/);

    const meetingRequest = fresh.modelRequest;
    assert.ok(meetingRequest);
    assert.match(
      JSON.stringify(meetingRequest.recentTurns),
      /Who is the buyer/,
    );
    assert.equal(
      (await h.post("/v1/sessions", { sessionId: meetingRequest.sessionId }))
        .status,
      200,
    );
    h.audio(meetingRequest.sessionId);
    assert.equal(
      (
        await h.post(`/v1/sessions/${meetingRequest.sessionId}/context`, {
          request: {
            ...meetingRequest,
            generationId: 0,
            transcriptRevision: 0,
            recentTurns: [],
            focalTurnIds: [],
          },
        })
      ).status,
      200,
    );
    h.setOutput(fresh.modelAdvice);
    const recommendation = await h.post(
      `/v1/sessions/${meetingRequest.sessionId}/recommendations`,
      {
        idempotencyKey: "live-notion-advice",
        leaseVersion: 1,
        request: meetingRequest,
      },
    );
    assert.equal(
      recommendation.status,
      200,
      JSON.stringify(recommendation.body),
    );
    assert.deepEqual(recommendation.body.advice.evidenceIds, [
      fresh.evidence[0].id,
    ]);
    assert.match(
      `${recommendation.body.advice.say} ${recommendation.body.advice.rationale}`,
      /Maya Chen/,
    );
    assert.match(JSON.stringify(h.calls.at(-1)?.body), /Maya Chen/);

    // The reads above keep their session handle, but every read lists the accounts.
    const connector = sources(h.state) as unknown as {
      client: { connectedAccounts: { list: () => Promise<never> } };
    };
    connector.client.connectedAccounts.list = async () => {
      throw new Error("synthetic Composio outage");
    };
    const failed = await h.post("/v1/sources/fetch", page);
    assert.equal(failed.status, 503);
    const outage = await runNative("outage");
    assert.equal(outage.refresh[0].status, "failed");
    assert.match(outage.evidence[0].locator.label, /stale copy/);
    assert.equal(outage.excluded.length, 0);
  },
);

test("brief output schema permits only client citations and no facts for guidance-only requests", async (t) => {
  const input = briefRequest.parse(request);
  const schema = briefOutputSchema(input) as typeof contracts.briefSchema & {
    properties: {
      factsToUse: {
        maxItems: number;
        items: { properties: { sourceIds: { items: unknown } } };
      };
    };
  };
  assert.deepEqual(
    schema.properties.factsToUse.items.properties.sourceIds.items,
    {
      type: "string",
      enum: [SOURCE],
    },
  );
  const h = await fixture(t, { env: { SAVVY_FIREWORKS_API_KEY: "synthetic" } });
  h.setOutput({ ...brief, factsToUse: [] });
  const response = await h.post("/v1/briefs", {
    idempotencyKey: "guidance_only",
    request: {
      ...request,
      guidance: request.clientEvidence,
      clientEvidence: [],
    },
  });
  assert.equal(response.status, 200);
  const output = h.calls[0].body.output_config as {
    format: { schema: typeof schema };
  };
  assert.equal(output.format.schema.properties.factsToUse.maxItems, 0);
  assert.match(
    h.calls[0].body.system as string,
    /"factsToUse":\{"type":"array","maxItems":0/,
  );
  assert.equal(
    (contracts.briefSchema.properties as typeof schema.properties).factsToUse
      .maxItems,
    20,
  );
});

test("provider advice bounds reject oversized text and repeated citations before delivery", async (t) => {
  const input = adviceRequestSchema.parse(adviceRequest);
  const schema = adviceOutputSchema(input);
  const properties = schema.properties as Record<
    string,
    Record<string, unknown>
  >;
  assert.deepEqual(properties.language.enum, [input.language]);
  assert.deepEqual(properties.evidenceIds.items, {
    type: "string",
    enum: [SOURCE],
  });
  assert.deepEqual(properties.turnIds.items, { type: "string", enum: [TURN] });
  assert.equal(
    (
      contracts.adviceSchema.properties as Record<
        string,
        Record<string, unknown>
      >
    ).language.enum,
    undefined,
  );
  assert.doesNotThrow(() => validateAdvice(advice, input));
  for (const invalid of [
    { ...advice, say: "x".repeat(100000) },
    { ...advice, avoid: "😀".repeat(513) },
    { ...advice, evidenceIds: [SOURCE, SOURCE] },
    {
      ...advice,
      memoryUpdates: Array(9).fill({
        kind: "decision",
        text: "fact",
        sourceTurnIds: [TURN],
      }),
    },
    {
      ...advice,
      memoryUpdates: [
        { kind: "decision", text: "fact", sourceTurnIds: [TURN, TURN] },
      ],
    },
  ])
    assert.throws(() => validateAdvice(invalid, input), /output limits/);
  const h = await fixture(t);
  h.live();
  h.setOutput({ ...advice, say: "x".repeat(100000) });
  const result = await h.post(`/v1/sessions/${SESSION}/recommendations`, {
    idempotencyKey: "oversized",
    leaseVersion: 1,
    request: adviceRequest,
  });
  assert.equal(result.status, 410);
  assert.equal(result.body.code, "result_unavailable");
  assert.equal(h.state.aiInFlight.size, 0);
});

test("validators reject output the desktop would reject after settlement", () => {
  const input = adviceRequestSchema.parse(adviceRequest);
  assert.throws(
    () => validateAdvice({ ...advice, rationale: "  " }, input),
    /output validation/,
  );
  const question = adviceRequestSchema.parse({
    ...adviceRequest,
    trigger: "question",
  });
  assert.doesNotThrow(() =>
    validateAdvice({ ...advice, action: "skip", rationale: "" }, question),
  );
  const parsed = briefRequest.parse(request);
  assert.doesNotThrow(() => validateBrief(brief, parsed));
  const point = { title: "T", objective: "O", talkingPoints: [], keywords: [] };
  for (const invalid of [
    { ...brief, title: "x".repeat(8001) },
    { ...brief, risks: Array(21).fill("risk") },
    { ...brief, agenda: [{ ...point, keywords: Array(21).fill("k") }] },
    {
      ...brief,
      concessions: [
        { item: "😀".repeat(8001), condition: "c", requiresApproval: false },
      ],
    },
  ])
    assert.throws(() => validateBrief(invalid, parsed), /output limits/);
});

test("consecutive advice requests share their prompt up to what the meeting changed", async (t) => {
  const h = await fixture(t, { env: { SAVVY_FIREWORKS_API_KEY: "synthetic" } });
  h.live();
  const next = "00000000-0000-0000-0000-0000000000ff";
  const briefMarkdown = "Cedar scope and pricing. ".repeat(200);
  for (const [index, id] of [TURN, next].entries()) {
    const evidenceId = index ? next : SOURCE;
    h.setOutput({ ...advice, turnIds: [id], evidenceIds: [evidenceId] });
    const result = await h.post(`/v1/sessions/${SESSION}/recommendations`, {
      idempotencyKey: `prefix-${index}`,
      leaseVersion: 1,
      request: {
        ...adviceRequest,
        briefMarkdown,
        trigger: "opportunity",
        recentTurns: adviceRequest.recentTurns.map((turn) => ({ ...turn, id })),
        evidence: adviceRequest.evidence.map((item) => ({
          ...item,
          id: evidenceId,
        })),
        focalTurnIds: [id],
      },
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    h.audio();
  }
  const [first, second] = h.calls.map(({ body }) => ({
    system: body.system as string,
    prompt: (body.messages as { content: string }[])[0].content,
    schema: (
      body.output_config as { format: { schema: { properties: object } } }
    ).format.schema.properties as Record<string, { items: unknown }>,
  }));
  assert.equal(second.system, first.system);
  assert.match(first.system, /Output schema: \{/);
  assert.ok(!first.system.includes(TURN));
  // Repeated IDs void a paid answer, so the prompt has to rule them out.
  assert.equal(first.system.match(/"uniqueItems":true/g)?.length, 3);
  // Later requests only know what these notes and the latest turns tell them.
  const stated = JSON.parse(first.system.slice(first.system.indexOf("{")));
  assert.match(
    stated.properties.memoryUpdates.description,
    /^What later advice must remember/,
  );
  let shared = 0;
  while (first.prompt[shared] === second.prompt[shared]) shared++;
  assert.ok(
    first.prompt.slice(0, shared).includes(JSON.stringify(briefMarkdown)),
    "the brief is part of the shared prefix",
  );
  // The schema that constrains decoding still names this request's IDs only.
  assert.deepEqual(second.schema.turnIds.items, {
    type: "string",
    enum: [next],
  });
  assert.deepEqual(second.schema.evidenceIds.items, {
    type: "string",
    enum: [next],
  });
  assert.deepEqual(
    h.calls.map(({ affinity }) => affinity),
    [SESSION, SESSION],
  );
});

test("the advice prompt leaves out constant turn fields and empty locator fields", () => {
  const [source] = adviceRequest.evidence;
  const prompt = advicePrompt(
    adviceRequestSchema.parse({
      ...adviceRequest,
      evidence: [
        { ...source, locator: { label: "Notes", page: 3, heading: null } },
      ],
    }),
  );
  const context = JSON.parse(prompt.split("CONTEXT_JSON:\n")[1]);
  assert.deepEqual(context.evidence, [
    { ...source, locator: { label: "Notes", page: 3 } },
  ]);
  assert.deepEqual(context.recentTranscript, [
    {
      id: TURN,
      channel: "other",
      text: "Can we launch in June?",
      language: "English",
      startMs: 0,
      endMs: 1000,
      confidence: 0.99,
    },
  ]);
});

test("tiny keepalives cannot authorize paid advice but sustained audio can", async (t) => {
  const h = await fixture(t);
  h.setOutput(advice);
  h.db
    .transaction(() => createSession(h.db, 1n, SESSION, h.state.clock()))
    .immediate();
  const body = {
    idempotencyKey: "audio-readiness",
    leaseVersion: 1,
    request: adviceRequest,
  };
  const path = `/v1/sessions/${SESSION}/recommendations`;
  for (let i = 0; i < 30; i++) {
    onAudio(h.state, 1n, SESSION, "microphone", 2, h.state.clock());
    assert.equal((await h.post(path, body)).status, 409);
    h.advance(4000n);
  }
  assert.equal(h.calls.length, 0);
  h.audio();
  assert.equal((await h.post(path, body)).status, 200);
  assert.equal(h.calls.length, 2); // Token count and one generation.
});

test("brief generation debits once, caches briefly and isolates accounts before supplier calls", async (t) => {
  const h = await fixture(t),
    body = { idempotencyKey: "one", request };
  assert.equal((await h.post("/v1/briefs", body, "invalid")).status, 401);
  assert.equal((await h.post("/v1/briefs", body, "b")).status, 402);
  assert.equal(h.calls.length, 0);
  const result = await h.post("/v1/briefs", body);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { brief });
  assert.deepEqual(await h.post("/v1/briefs", body), result);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(
    h.db
      .prepare(
        "SELECT count(*) AS n FROM usage_events WHERE kind='debit_brief'",
      )
      .get(),
    { n: 1n },
  );
  assert.equal(balance(h.db, 1n, h.state.clock()).briefsAvailable, 19n);
  assert.equal(balance(h.db, 1n, h.state.clock()).briefsReserved, 0n);
  assert.deepEqual(
    h.db
      .prepare(
        "SELECT input_tokens,output_tokens,cost_microdollars,state FROM provider_requests WHERE account_id=1",
      )
      .get(),
    {
      input_tokens: 10n,
      output_tokens: 20n,
      cost_microdollars: 220n,
      state: "succeeded",
    },
  );
  const sent = h.calls[0].body.messages as { content: string }[];
  assert.equal(sent[0].content, briefPrompt(briefRequest.parse(request)));
  assert.equal(h.calls[1].body.max_tokens, 4096);
  assert.equal(h.calls[1].body.fallbacks, "default");
  h.advance(300_001n);
  assert.equal((await h.post("/v1/briefs", body)).status, 410);
  assert.equal(h.calls.length, 2);
});

test("cancel during token counting aborts dispatch, releases allowance and cannot be retried silently", async (t) => {
  const h = await fixture(t);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.gate(async () => {
    entered();
    await blocked;
  });
  const response = h.post("/v1/briefs", {
    idempotencyKey: "cancel_me",
    request,
  });
  await started;
  try {
    assert.equal(
      (await h.post("/v1/requests/cancel_me/cancel", {})).status,
      200,
    );
    assert.equal((await response).status, 410);
    assert.equal(balance(h.db, 1n, h.state.clock()).briefsAvailable, 20n);
    assert.equal(balance(h.db, 1n, h.state.clock()).briefsReserved, 0n);
    assert.equal(h.calls.length, 1);
    assert.equal(h.state.aiHealth.failures.length, 0);
    assert.equal(
      (await h.post("/v1/briefs", { idempotencyKey: "cancel_me", request }))
        .status,
      410,
    );
    assert.equal(h.state.aiInFlight.size, 0);
    assert.equal(h.state.cancellations.size, 0);
  } finally {
    release();
  }
});

test("rejected grounding and excessive context release reservations without opening the outage circuit", async (t) => {
  const h = await fixture(t);
  h.live();
  h.setOutput({
    ...brief,
    factsToUse: [{ statement: "Invented", sourceIds: [TURN] }],
  });
  assert.equal(
    (await h.post("/v1/briefs", { idempotencyKey: "bad", request })).status,
    410,
  );
  assert.deepEqual(
    h.db
      .prepare("SELECT input_tokens,output_tokens,state FROM provider_requests")
      .get(),
    { input_tokens: 10n, output_tokens: 20n, state: "failed" },
  );
  assert.equal(requireSession(h.db, 1n, SESSION).state, "active");
  assert.equal(h.state.aiHealth.failures.length, 0);
  h.setCount(120001);
  assert.equal(
    (await h.post("/v1/briefs", { idempotencyKey: "large", request })).status,
    413,
  );
  assert.equal(h.calls.filter((c) => c.path === "/v1/messages").length, 1);
  assert.equal(balance(h.db, 1n, h.state.clock()).briefsAvailable, 20n);
  assert.equal(balance(h.db, 1n, h.state.clock()).briefsReserved, 0n);
  h.setCount(10);
  h.setStatus(400);
  for (let i = 0; i < 3; i++)
    assert.equal(
      (await h.post("/v1/briefs", { idempotencyKey: `rejected${i}`, request }))
        .status,
      410,
    );
  assert.equal(h.state.aiPaused, false);
  assert.equal(h.state.aiHealth.failures.length, 0);
  assert.equal(requireSession(h.db, 1n, SESSION).state, "active");
});

test("supplier failures pause sessions, shared cooldown probes contain no customer context and never resume listening", async (t) => {
  const h = await fixture(t);
  h.live();
  h.db
    .transaction(() => {
      insertGrant(
        h.db,
        2n,
        "other_pack",
        "pack",
        10_800_000n,
        6n,
        h.state.clock(),
        null,
      );
      createSession(h.db, 2n, SOURCE, h.state.clock());
    })
    .immediate();
  h.setStatus(503);
  for (let i = 0; i < 3; i++)
    assert.equal(
      (await h.post("/v1/briefs", { idempotencyKey: `fail_${i}`, request }))
        .status,
      503,
    );
  assert.equal(requireSession(h.db, 1n, SESSION).state, "paused");
  assert.equal(h.state.aiPaused, true);
  assert.equal(requireSession(h.db, 2n, SOURCE).state, "paused");
  const charged = requireSession(h.db, 1n, SESSION).settled_ms;
  const before = h.calls.length;
  h.advance(20_000n);
  assert.equal(
    (await h.post("/v1/briefs", { idempotencyKey: "cooldown", request }))
      .status,
    503,
  );
  assert.equal(h.calls.length, before);
  assert.equal(requireSession(h.db, 1n, SESSION).settled_ms, charged);
  h.advance(10_000n);
  h.setStatus(200);
  assert.equal(
    (await h.post("/v1/briefs", { idempotencyKey: "recovered", request }))
      .status,
    200,
  );
  const probe = h.calls.find((c) => c.body.max_tokens === 16)!;
  assert.deepEqual(probe.body.messages, [
    { role: "user", content: "Reply with OK." },
  ]);
  assert.equal(JSON.stringify(probe.body).includes("Synthetic client"), false);
  assert.equal(h.state.aiPaused, false);
  assert.equal(requireSession(h.db, 1n, SESSION).settled_ms, charged);
  assert.equal(requireSession(h.db, 2n, SOURCE).state, "paused");
  assert.equal(requireSession(h.db, 1n, SESSION).state, "paused");
});

test("a refused request is sent once more, on Priority at Fireworks, and the meeting goes on", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const errors = t.mock.method(console, "error", () => {});
  const h = await fixture(t, { env: { SAVVY_FIREWORKS_API_KEY: "synthetic" } });
  h.live();
  h.setOutput({ ...advice, action: "skip" });
  const scan = (idempotencyKey: string) =>
    h.post(`/v1/sessions/${SESSION}/recommendations`, {
      idempotencyKey,
      leaseVersion: 1,
      request: { ...adviceRequest, trigger: "opportunity" },
    });
  const paged = recentErrors().reasoning_http_errors_5m;
  for (const status of [429, 503, 529]) {
    h.calls.length = 0;
    h.generationGate(async () =>
      h.setStatus(h.calls.length > 1 ? 200 : status),
    );
    assert.equal((await scan(`refused_${status}`)).status, 200);
    const [first, second] = h.calls;
    assert.equal(h.calls.length, 2);
    assert.equal(first!.body.service_tier, undefined);
    assert.deepEqual(second, {
      ...first,
      body: { ...first!.body, service_tier: "priority" },
    });
    assert.equal(
      warnings.mock.calls.at(-1)!.arguments[0],
      `reasoning provider returned ${status}; retrying`,
    );
    h.audio();
  }
  assert.equal(requireSession(h.db, 1n, SESSION).state, "active");
  assert.equal(errors.mock.callCount(), 0);
  assert.equal(recentErrors().reasoning_http_errors_5m, paged);

  // Refused again: the supplier really is unavailable, so the meeting pauses.
  h.calls.length = 0;
  h.generationGate(async () => h.setStatus(529));
  assert.equal((await scan("refused_twice")).status, 503);
  assert.equal(h.calls.length, 2);
  assert.equal(
    requireSession(h.db, 1n, SESSION).pause_reason,
    "provider_failure",
  );
});

test("Claude is asked again without a tier, and a failure that is no refusal is final", async (t) => {
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  const h = await fixture(t);
  const ask = (idempotencyKey: string) =>
    h.post("/v1/briefs", { idempotencyKey, request });
  const generations = () =>
    h.calls.filter(({ path }) => path === "/v1/messages");
  h.generationGate(async () =>
    h.setStatus(generations().length > 1 ? 200 : 529),
  );
  assert.equal((await ask("overloaded")).status, 200);
  const [first, second, ...more] = generations();
  assert.deepEqual([second, more], [first, []]);

  h.calls.length = 0;
  h.generationGate(async () => h.setStatus(500));
  assert.equal((await ask("failed")).status, 503);
  assert.equal(generations().length, 1);
});

test("a question or a mute does not wait for a refused scan to be sent again", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const h = await fixture(t, { env: { SAVVY_FIREWORKS_API_KEY: "synthetic" } });
  h.live();
  h.setOutput(advice);
  const path = `/v1/sessions/${SESSION}`;
  const ask = (idempotencyKey: string, trigger: string) =>
    h.post(`${path}/recommendations`, {
      idempotencyKey,
      leaseVersion: 1,
      request: { ...adviceRequest, trigger },
    });
  /** Sends a scan that is refused, and returns while it waits for its second try. */
  const refusedScan = async (key: string) => {
    const refused = new Promise<void>((resolve) =>
      warn.mock.mockImplementationOnce(() => resolve(), warn.mock.callCount()),
    );
    h.setStatus(503);
    const answer = ask(key, "opportunity");
    await Promise.race([refused, answer]);
    h.setStatus(200);
    return { answer };
  };

  // The desktop cancels a running scan when a question comes.
  const replaced = await refusedScan("replaced");
  await h.post("/v1/requests/replaced/cancel", {});
  assert.equal((await ask("question", "question")).status, 200);
  assert.equal((await replaced.answer).body.code, "result_unavailable");
  assert.equal(h.calls.length, 2);

  h.advance(5000n);
  h.audio();
  const muted = await refusedScan("muted");
  await h.post(`${path}/pause`, { leaseVersion: 1, commandId: 1 });
  assert.equal((await muted.answer).body.code, "result_unavailable");
  assert.equal(h.calls.length, 3);
  assert.equal(requireSession(h.db, 1n, SESSION).pause_reason, "user");
});

test("live advice requires healthy audio and enforces language, duplicate and pacing limits", async (t) => {
  const h = await fixture(t);
  h.setOutput(advice);
  h.db
    .transaction(() => createSession(h.db, 1n, SESSION, h.state.clock()))
    .immediate();
  const body = {
    idempotencyKey: "advice_one",
    leaseVersion: 1,
    request: adviceRequest,
  };
  const path = `/v1/sessions/${SESSION}/recommendations`;
  assert.equal((await h.post(path, body)).status, 409);
  assert.equal(h.calls.length, 0);
  h.audio();
  const response = await h.post(path, body);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    advice,
    model: h.state.config.aiModel,
    sessionId: SESSION,
    generationId: 1,
    transcriptRevision: 1,
  });
  assert.equal((await h.post(path, body)).status, 410);
  const send = (idempotencyKey: string, trigger: string) =>
    h.post(path, {
      ...body,
      idempotencyKey,
      request: { ...adviceRequest, trigger },
    });
  const tooSoon = await send("too_soon", "opportunity");
  assert.equal(tooSoon.status, 429);
  assert.equal(tooSoon.body.retryAfterMs, 5000);
  h.advance(5000n);
  h.audio();
  const gate = barrier();
  h.generationGate(gate.wait);
  const scan = send("scan", "opportunity");
  await gate.entered;
  // Only the scan is held at the supplier, so only the lock can stop this one.
  h.generationGate(async () => {});
  const during = await send("question", "question");
  gate.release();
  assert.equal((await scan).status, 200);
  assert.equal(during.status, 409);
  assert.equal(during.body.code, "session_conflict");
  // The scan is over but its five seconds are not, and these do not wait.
  for (const trigger of ["question", "risk", "manual"])
    assert.equal((await send(trigger, trigger)).status, 200, trigger);
  h.advance(5000n);
  h.audio();
  h.setOutput({ ...advice, language: "Spanish" });
  assert.equal(
    (await h.post(path, { ...body, idempotencyKey: "wrong_language" })).status,
    410,
  );
  assert.equal(h.state.aiHealth.failures.length, 0);
  assert.deepEqual(
    h.db
      .prepare(
        "SELECT input_tokens,output_tokens,state FROM provider_requests WHERE request_key='wrong_language'",
      )
      .get(),
    { input_tokens: 10n, output_tokens: 20n, state: "failed" },
  );
  const multi = "the dominant language used in the recent transcript";
  h.advance(5000n);
  h.audio();
  h.setOutput({ ...advice, language: multi });
  assert.equal(
    (
      await h.post(path, {
        ...body,
        idempotencyKey: "multi_language",
        request: { ...adviceRequest, language: multi },
      })
    ).status,
    200,
  );
  assert.equal(requireSession(h.db, 1n, SESSION).state, "active");
  assert.equal(balance(h.db, 1n, h.state.clock()).briefsAvailable, 20n);
  const callsBeforeDetach = h.calls.length;
  detachSource(h.state, requireSession(h.db, 1n, SESSION).id, "microphone", 0n);
  assert.equal(
    (await h.post(path, { ...body, idempotencyKey: "disconnected" })).status,
    409,
  );
  assert.equal(h.calls.length, callsBeforeDetach);
});

test("stale, sparse and disconnected audio cannot dispatch paid advice", async (t) => {
  const h = await fixture(t);
  h.setOutput(advice);
  const row = h.db
    .transaction(() => createSession(h.db, 1n, SESSION, h.state.clock()))
    .immediate();
  const old = attachSource(h.state, row, "microphone", h.state.clock());
  const current = attachSource(h.state, row, "microphone", h.state.clock());
  assert.throws(
    () =>
      onAudio(h.state, 1n, SESSION, "microphone", 3200, h.state.clock(), {
        version: 1n,
        generation: old,
      }),
    { code: "session_conflict" },
  );
  assert.equal(healthyAudio(h.state, row.id, h.state.clock()), false);
  assert.equal(requireSession(h.db, 1n, SESSION).settled_ms, 0n);
  onAudio(h.state, 1n, SESSION, "microphone", 3200, h.state.clock(), {
    version: 1n,
    generation: current,
  });
  const path = `/v1/sessions/${SESSION}/recommendations`;
  const body = { leaseVersion: 1, request: adviceRequest };
  assert.equal(
    (await h.post(path, { ...body, idempotencyKey: "sparse" })).status,
    409,
  );
  assert.equal(h.calls.length, 0);
  h.advance(100n);
  h.audio();
  assert.equal(healthyAudio(h.state, row.id, h.state.clock()), true);
  detachSource(h.state, row.id, "microphone", current);
  assert.equal(healthyAudio(h.state, row.id, h.state.clock()), false);
  assert.equal(
    (await h.post(path, { ...body, idempotencyKey: "disconnected" })).status,
    409,
  );
  assert.equal(h.calls.length, 0);
});

type Harness = Awaited<ReturnType<typeof fixture>>;
/** The network goes quiet, so the relay closes the microphone after five seconds. */
function goQuiet(h: Harness) {
  h.advance(5000n);
  const { id } = requireSession(h.db, 1n, SESSION);
  const generation = sourceGeneration(h.state, id, "microphone");
  settleDisconnectedSource(h.state, 1n, SESSION, "microphone", generation);
  assert.equal(requireSession(h.db, 1n, SESSION).pause_reason, "disconnected");
}
/** What the app sends before every connect. */
const ask = (h: Harness) => h.post("/v1/sessions", { sessionId: SESSION });

test("a network gap under two minutes needs no unmute, keeps advice working and is free", async (t) => {
  for (const [gap, state] of [
    [3000n, "active"],
    [119_999n, "active"],
    [120_000n, "paused"],
  ] as const) {
    const h = await fixture(t);
    h.setOutput(advice);
    // The app sends this version with its advice requests until the next unmute.
    const { leaseVersion } = (await ask(h)).body;
    h.audio();
    goQuiet(h);
    h.advance(gap);
    const { body } = await ask(h);
    assert.equal(body.state, state);
    assert.equal(body.settledMs, 5000);
    if (state === "paused") continue;
    h.audio();
    const path = `/v1/sessions/${SESSION}`;
    const answer = await h.post(`${path}/recommendations`, {
      idempotencyKey: "after_the_gap",
      leaseVersion,
      request: adviceRequest,
    });
    assert.deepEqual(answer.body.advice, advice);
    const stop = { leaseVersion, commandId: 1 };
    assert.equal((await h.post(`${path}/stop`, stop)).body.settledMs, 10_000);
  }
});

test("a reopened meeting that stays silent is paused again without a new two minutes", async (t) => {
  const h = await fixture(t);
  await ask(h);
  h.audio();
  goQuiet(h);
  const lapse = () => {
    h.advance(LEASE_MS);
    assert.equal(expireStaleSessions(h.state), 1);
    const { state, reserved_ms } = requireSession(h.db, 1n, SESSION);
    assert.deepEqual([state, reserved_ms], ["paused", 0n]);
  };
  h.advance(60_000n);
  assert.equal((await ask(h)).body.state, "active");
  lapse();
  // 90 seconds after the pause: this time a connection opens, but no audio comes.
  assert.equal((await ask(h)).body.state, "active");
  const row = requireSession(h.db, 1n, SESSION);
  attachSource(h.state, row, "microphone", h.state.clock());
  goQuiet(h);
  h.advance(24_999n);
  assert.equal((await ask(h)).body.state, "active");
  lapse();
  assert.equal((await ask(h)).body.state, "paused");
  assert.equal(requireSession(h.db, 1n, SESSION).settled_ms, 5000n);
});

test("asking again reopens only a meeting that the network silenced", async (t) => {
  const path = `/v1/sessions/${SESSION}`;
  const command = { leaseVersion: 1, commandId: 1 };
  const cases: [string, string, (h: Harness) => unknown][] = [
    ["only the network was gone", "active", goQuiet],
    ["muted", "paused", (h) => h.post(`${path}/pause`, command)],
    [
      "muted after the gap",
      "paused",
      async (h) => {
        goQuiet(h);
        await ask(h);
        await h.post(`${path}/pause`, command);
      },
    ],
    ["stopped", "session_ended", (h) => h.post(`${path}/stop`, command)],
    [
      "out of time",
      "paused",
      (h) => {
        h.db.exec(
          "UPDATE allowance_grants SET meeting_ms_total=meeting_ms_used+meeting_ms_reserved",
        );
        for (let i = 0; i < 7; i++) h.audio();
      },
    ],
    [
      "refunded in the gap",
      "paused",
      (h) => {
        goQuiet(h);
        h.db.exec("UPDATE allowance_grants SET revoked=1");
      },
    ],
    ["AI supplier failed", "paused", (h) => pauseSession(h.state, 1n, SESSION)],
    [
      "AI supplier paused in the gap",
      "paused",
      (h) => {
        goQuiet(h);
        h.state.aiPaused = true;
      },
    ],
    [
      "service draining",
      "paused",
      (h) => {
        goQuiet(h);
        h.state.draining = true;
      },
    ],
    [
      "another device started a meeting",
      "session_ended",
      async (h) => {
        goQuiet(h);
        await h.post("/v1/sessions", { sessionId: SOURCE });
      },
    ],
    [
      "a new meeting began after a stop that got lost",
      "session_ended",
      async (h) => {
        goQuiet(h);
        await ask(h);
        await h.post("/v1/sessions", { sessionId: SOURCE });
      },
    ],
    [
      "lease lapsed after the gap",
      "session_ended",
      async (h) => {
        goQuiet(h);
        await ask(h);
        h.audio();
        h.advance(LEASE_MS + CHECKPOINT_MS);
        expireStaleSessions(h.state);
      },
    ],
  ];
  for (const [name, expected, end] of cases) {
    const h = await fixture(t);
    await ask(h);
    h.audio();
    await end(h);
    const before = requireSession(h.db, 1n, SESSION);
    const { body } = await ask(h);
    assert.equal(body.state ?? body.code, expected, name);
    if (expected !== "active")
      assert.deepEqual(requireSession(h.db, 1n, SESSION), before, name);
  }
});

test("wire schemas and prompt assets match the recorded contract and forbid absolute evidence paths", async (t) => {
  const h = await fixture(t);
  assert.equal(
    (
      await h.post("/v1/briefs", {
        idempotencyKey: "path",
        request: {
          ...request,
          clientEvidence: [
            { ...request.clientEvidence[0], relativePath: "/private/notes.md" },
          ],
        },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await h.post("/v1/briefs", {
        idempotencyKey: "shape",
        request: { ...request, guidance: "invalid" },
      })
    ).status,
    422,
  );
  assert.equal(h.calls.length, 0);
  assert.deepEqual(
    [...(contracts.briefSchema.required as string[])].sort(),
    Object.keys(brief).sort(),
  );
});

test("disconnecting the real HTTP request cancels supplier work and releases its reservation", async (t) => {
  const h = await fixture(t);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.gate(async () => {
    entered();
    await blocked;
  });
  const controller = new AbortController();
  const response = fetch(h.base + "/v1/briefs", {
    method: "POST",
    headers: { authorization: "Bearer a", "content-type": "application/json" },
    body: JSON.stringify({ idempotencyKey: "disconnect", request }),
    signal: controller.signal,
  });
  await started;
  try {
    controller.abort();
    await assert.rejects(response, { name: "AbortError" });
    for (let i = 0; i < 200 && h.state.aiInFlight.size; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(h.state.aiInFlight.size, 0);
    assert.equal(h.state.cancellations.size, 0);
    assert.equal(balance(h.db, 1n, h.state.clock()).briefsReserved, 0n);
    assert.equal(balance(h.db, 1n, h.state.clock()).briefsAvailable, 20n);
    assert.equal(h.calls.length, 1);
    assert.equal(
      (await h.post("/v1/briefs", { idempotencyKey: "disconnect", request }))
        .status,
      410,
    );
  } finally {
    release();
  }
});

test("shared provider schemas remain identical to the retained desktop source", () => {
  const source = readFileSync(
    new URL("../../crates/providers/src/lib.rs", import.meta.url),
    "utf8",
  );
  for (const [name, schema] of [
    ["BRIEF_OUTPUT_SCHEMA", contracts.briefSchema],
    ["PROVIDER_OUTPUT_SCHEMA", contracts.adviceSchema],
  ] as const) {
    const match = new RegExp(
      `pub const ${name}: &str = r#"([\\s\\S]*?)"#;`,
    ).exec(source);
    assert.ok(match);
    assert.deepEqual(JSON.parse(match[1]), schema);
  }
});

test("drain during an outage probe cannot admit a late advice request", async (t) => {
  const h = await fixture(t);
  h.live();
  let release!: () => void;
  h.state.aiHealth.blockedUntil = h.state.clock() - 1n;
  h.state.aiHealth.probe = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = h.post(`/v1/sessions/${SESSION}/recommendations`, {
    idempotencyKey: "late",
    leaseVersion: 1,
    request: adviceRequest,
  });
  try {
    for (let i = 0; i < 200 && !h.state.aiInFlight.size; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(h.state.aiInFlight.size, 1);
    h.state.draining = true;
    release();
    assert.equal((await pending).status, 503);
    assert.equal(h.calls.length, 0);
    assert.deepEqual(
      h.db
        .prepare<[], { n: bigint }>(
          "SELECT count(*) AS n FROM provider_requests",
        )
        .get(),
      { n: 0n },
    );
    assert.equal(h.state.aiHealth.failures.length, 0);
  } finally {
    release();
  }
});

function barrier() {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    entered,
    release,
    wait: async () => {
      enter();
      await blocked;
    },
  };
}

test("racing HTTP requests for the last brief dispatch once and monthly allowance is spent before packs", async (t) => {
  const h = await fixture(t);
  h.db.prepare("UPDATE allowance_grants SET briefs_total=1").run();
  const gate = barrier();
  h.generationGate(gate.wait);
  const first = h.post("/v1/briefs", { idempotencyKey: "winner", request });
  await gate.entered;
  try {
    assert.equal(balance(h.db, 1n, h.state.clock()).briefsReserved, 1n);
    assert.equal(
      (await h.post("/v1/briefs", { idempotencyKey: "loser", request })).status,
      409,
    );
  } finally {
    gate.release();
  }
  assert.equal((await first).status, 200);
  assert.equal(
    (await h.post("/v1/briefs", { idempotencyKey: "empty", request })).status,
    402,
  );
  assert.equal(h.calls.filter((c) => c.path === "/v1/messages").length, 1);
  assert.equal(balance(h.db, 1n, h.state.clock()).briefsAvailable, 0n);
  assert.equal(balance(h.db, 1n, h.state.clock()).briefsReserved, 0n);
  h.db
    .transaction(() => {
      insertGrant(
        h.db,
        1n,
        "second_pack",
        "pack",
        0n,
        1n,
        h.state.clock(),
        null,
      );
      insertGrant(
        h.db,
        1n,
        "monthly",
        "monthly",
        0n,
        1n,
        h.state.clock(),
        h.state.clock() + 1000n,
      );
    })
    .immediate();
  assert.equal(
    (await h.post("/v1/briefs", { idempotencyKey: "monthly_first", request }))
      .status,
    200,
  );
  assert.deepEqual(
    h.db
      .prepare(
        "SELECT origin,briefs_used FROM allowance_grants WHERE origin<>'pack' ORDER BY origin",
      )
      .all(),
    [
      { origin: "monthly", briefs_used: 1n },
      { origin: "second_pack", briefs_used: 0n },
    ],
  );
});

test("a brief spends allowance renewed while its request waited, once", async (t) => {
  const h = await fixture(t);
  const brief = (idempotencyKey: string) =>
    h.post("/v1/briefs", { idempotencyKey, request }, "b");
  const gate = barrier();
  h.state.aiHealth.blockedUntil = h.state.clock();
  h.state.aiHealth.probe = gate.wait();
  const waiting = brief("waiting");
  for (let i = 0; i < 200 && !h.state.aiInFlight.size; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  h.advance(300n);
  h.db
    .transaction(() =>
      insertGrant(h.db, 2n, "renewal", "pack", 0n, 1n, h.state.clock(), null),
    )
    .immediate();
  gate.release();
  assert.equal((await waiting).status, 200);
  assert.deepEqual(
    h.db
      .prepare(
        "SELECT briefs_used,briefs_reserved FROM allowance_grants WHERE account_id=2",
      )
      .all(),
    [{ briefs_used: 1n, briefs_reserved: 0n }],
  );
  assert.equal((await brief("next")).status, 402);
});

test("failed generation and invalid JSON release allowance, retain typed errors and never redispatch a failed key", async (t) => {
  const h = await fixture(t);
  h.setStatus(500);
  const failed = await h.post("/v1/briefs", {
    idempotencyKey: "failed",
    request,
  });
  assert.equal(failed.status, 503);
  assert.equal(failed.body.code, "provider_unavailable");
  assert.equal(JSON.stringify(failed.body).includes("vendor_test"), false);
  assert.equal(balance(h.db, 1n, h.state.clock()).briefsAvailable, 20n);
  h.setStatus(200);
  assert.equal(
    (await h.post("/v1/briefs", { idempotencyKey: "failed", request })).status,
    410,
  );
  assert.equal(
    (await h.post("/v1/briefs", { idempotencyKey: "fresh", request })).status,
    200,
  );
  h.setRawText("{not json");
  assert.equal(
    (await h.post("/v1/briefs", { idempotencyKey: "invalid_json", request }))
      .status,
    410,
  );
  assert.equal(balance(h.db, 1n, h.state.clock()).briefsAvailable, 19n);
  assert.equal(balance(h.db, 1n, h.state.clock()).briefsReserved, 0n);
  assert.equal(h.state.aiHealth.failures.length, 0);
});

test("pre-cancellation and cancellation at completion preserve durable failure and refund cannot settle a brief", async (t) => {
  const h = await fixture(t);
  assert.equal(
    (await h.post("/v1/requests/pre_canceled/cancel", {})).status,
    200,
  );
  assert.equal(
    (await h.post("/v1/briefs", { idempotencyKey: "pre_canceled", request }))
      .status,
    410,
  );
  assert.equal(h.calls.length, 0);
  h.live();
  h.db
    .prepare(
      "INSERT INTO provider_requests(account_id,request_key,operation,state,created_at_ms) VALUES(1,'finishing','advice','pending',?)",
    )
    .run(h.state.clock());
  assert.equal((await h.post("/v1/requests/finishing/cancel", {})).status, 200);
  assert.throws(
    () =>
      h.db
        .transaction(() =>
          completeRequest(
            h.state,
            1n,
            SESSION,
            1n,
            "finishing",
            h.state.clock(),
          ),
        )
        .immediate(),
    { code: "result_unavailable" },
  );
  assert.deepEqual(
    h.db
      .prepare(
        "SELECT state FROM provider_requests WHERE request_key='finishing'",
      )
      .get(),
    { state: "failed" },
  );
  const gate = barrier();
  h.generationGate(gate.wait);
  const pending = h.post("/v1/briefs", { idempotencyKey: "refunded", request });
  await gate.entered;
  h.db.prepare("UPDATE allowance_grants SET revoked=1").run();
  gate.release();
  assert.equal((await pending).status, 402);
  assert.deepEqual(
    h.db
      .prepare("SELECT briefs_used,briefs_reserved FROM allowance_grants")
      .get(),
    { briefs_used: 0n, briefs_reserved: 0n },
  );
  assert.equal(h.state.aiInFlight.size, 0);
});

test("scans stop at 120 requests an hour, and everything else, a modified-client flood included, at 150", async (t) => {
  const h = await fixture(t);
  const started = h.state.clock();
  h.live();
  h.setOutput({
    ...advice,
    action: "skip",
    say: "",
    rationale: "No new action",
    evidenceIds: [],
    turnIds: [],
  });
  const path = `/v1/sessions/${SESSION}/recommendations`;
  for (let i = 0; i < 120; i++) {
    if (i) h.advance(5500n);
    h.audio();
    const result = await h.post(path, {
      idempotencyKey: `skip_${i}`,
      leaseVersion: 1,
      request: { ...adviceRequest, trigger: "opportunity" },
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.advice.action, "skip");
  }
  h.advance(5500n);
  h.audio();
  const send = (idempotencyKey: string, trigger: string) =>
    h.post(path, {
      idempotencyKey,
      leaseVersion: 1,
      request: { ...adviceRequest, trigger },
    });
  const scan = await send("scan_too_many", "opportunity");
  assert.equal(scan.status, 429);
  assert.equal(scan.body.message, "hourly advice limit reached");
  h.setOutput(advice);
  for (let i = 0; i < 10; i++)
    for (const trigger of ["question", "risk", "manual"])
      assert.equal((await send(`${trigger}_${i}`, trigger)).status, 200);
  for (let i = 0; i < 100; i++) {
    const result = await h.post(path, {
      idempotencyKey: `flood_${i}`,
      leaseVersion: 1,
      request: { ...adviceRequest, trigger: "question" },
    });
    assert.equal(result.status, 429, JSON.stringify(result.body));
    assert.ok(
      result.body.retryAfterMs > 0 && result.body.retryAfterMs < 3_600_000,
    );
  }
  assert.equal(h.calls.filter((c) => c.path === "/v1/messages").length, 150);
  assert.deepEqual(
    h.db
      .prepare(
        "SELECT count(*) AS n,sum(input_tokens) AS input FROM provider_requests WHERE operation='advice'",
      )
      .get(),
    { n: 150n, input: 1500n },
  );
  assert.ok(
    requireSession(h.db, 1n, SESSION).settled_ms <= h.state.clock() - started,
  );
  assert.equal(balance(h.db, 1n, h.state.clock()).briefsAvailable, 20n);
});

test("selected private context reaches the supplier but only usage metadata reaches durable tables", async (t) => {
  const h = await fixture(t);
  const sentinel = "PRIVATE_CONTEXT_SENTINEL_47d5d780";
  assert.equal(
    (
      await h.post("/v1/briefs", {
        idempotencyKey: "privacy",
        request: {
          ...request,
          clientEvidence: [{ ...request.clientEvidence[0], text: sentinel }],
          document_path: "/Users/private/hidden",
          unselectedText: "UNSELECTED_SECRET",
        },
      })
    ).status,
    200,
  );
  const wire = JSON.stringify(h.calls);
  assert.ok(wire.includes(sentinel));
  for (const value of [
    "/Users/",
    "document_path",
    "UNSELECTED_SECRET",
    "Bearer a",
  ])
    assert.equal(wire.includes(value), false, value);
  const tables = h.db
    .prepare<[], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table'",
    )
    .all();
  const dump = JSON.stringify(
    tables.map(({ name }) =>
      h.db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all(),
    ),
    (_, value) => (typeof value === "bigint" ? value.toString() : value),
  );
  for (const value of [
    sentinel,
    brief.title,
    "Bearer a",
    "/Users/",
    "UNSELECTED_SECRET",
  ])
    assert.equal(dump.includes(value), false, value);
  assert.deepEqual(
    h.db
      .prepare(
        "SELECT input_tokens,output_tokens FROM provider_requests WHERE request_key='privacy'",
      )
      .get(),
    { input_tokens: 10n, output_tokens: 20n },
  );
});

test(
  "stalled brief and advice stop at their outer deadlines and release allowance",
  { timeout: 20_000 },
  async (t) => {
    const timer = globalThis.setTimeout;
    for (const isBrief of [true, false]) {
      const h = await fixture(t);
      h.live();
      const gate = barrier();
      h.generationGate(gate.wait);
      // Hold the long deadlines and expire them by hand instead of waiting.
      const deadlines: { ms: number; expire: () => void }[] = [];
      const held = t.mock.method(
        globalThis,
        "setTimeout",
        (...args: Parameters<typeof setTimeout>) => {
          const [expire, ms = 0] = args;
          if (ms < 30_000) return timer(...args);
          deadlines.push({ ms, expire });
          return timer(() => {}, 0);
        },
      );
      const pending = isBrief
        ? h.post("/v1/briefs", { idempotencyKey: "deadline", request })
        : h.post(`/v1/sessions/${SESSION}/recommendations`, {
            idempotencyKey: "deadline",
            leaseVersion: 1,
            request: adviceRequest,
          });
      await gate.entered;
      held.mock.restore();
      try {
        // The request's own deadline starts first, then the supplier call's.
        assert.deepEqual(
          deadlines.map(({ ms }) => ms),
          [isBrief ? 120_000 : 30_000, 120_000],
        );
        deadlines[0]!.expire();
        const result = await pending;
        assert.equal(result.status, 503, JSON.stringify(result.body));
        assert.equal(result.body.code, "provider_unavailable");
        assert.equal(balance(h.db, 1n, h.state.clock()).briefsAvailable, 20n);
        assert.equal(balance(h.db, 1n, h.state.clock()).briefsReserved, 0n);
        assert.equal(h.state.aiInFlight.size, 0);
        assert.equal(h.state.cancellations.size, 0);
        assert.equal(requireSession(h.db, 1n, SESSION).state, "paused");
        assert.deepEqual(
          h.db
            .prepare(
              "SELECT state FROM provider_requests WHERE request_key='deadline'",
            )
            .get(),
          { state: "failed" },
        );
      } finally {
        gate.release();
      }
    }
  },
);

test("generation disconnect and cancellation abort paid work after dispatch", async (t) => {
  const h = await fixture(t);
  const gate = barrier();
  h.generationGate(gate.wait);
  const controller = new AbortController();
  const response = fetch(h.base + "/v1/briefs", {
    method: "POST",
    headers: { authorization: "Bearer a", "content-type": "application/json" },
    body: JSON.stringify({ idempotencyKey: "generation_disconnect", request }),
    signal: controller.signal,
  });
  await gate.entered;
  try {
    controller.abort();
    await assert.rejects(response, { name: "AbortError" });
    for (let i = 0; i < 200 && h.state.aiInFlight.size; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(h.state.aiInFlight.size, 0);
    assert.equal(balance(h.db, 1n, h.state.clock()).briefsAvailable, 20n);
    assert.equal(balance(h.db, 1n, h.state.clock()).briefsReserved, 0n);
    assert.equal(
      (
        await h.post("/v1/briefs", {
          idempotencyKey: "generation_disconnect",
          request,
        })
      ).status,
      410,
    );
    assert.equal(h.calls.filter((c) => c.path === "/v1/messages").length, 1);
  } finally {
    gate.release();
  }
});

test("two devices racing for the final seconds reserve once through HTTP and foreign lifecycle calls cannot spend", async (t) => {
  const h = await fixture(t);
  h.db.prepare("UPDATE allowance_grants SET meeting_ms_total=500").run();
  const responses = await Promise.all(
    [SESSION, SOURCE].map((sessionId) => h.post("/v1/sessions", { sessionId })),
  );
  assert.equal(responses.filter((r) => r.status === 200).length, 1);
  const id = responses[0].status === 200 ? SESSION : SOURCE;
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 500n);
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsAvailable, 0n);
  for (const action of ["pause", "resume", "stop"])
    assert.equal(
      (
        await h.post(
          `/v1/sessions/${id}/${action}`,
          { leaseVersion: 1, commandId: 1 },
          "b",
        )
      ).status,
      409,
    );
  onAudio(h.state, 1n, id, "microphone", 16_000, h.state.clock());
  h.advance(500n);
  assert.equal(
    onAudio(h.state, 1n, id, "microphone", 16_000, h.state.clock()),
    "exhausted",
  );
  assert.equal(requireSession(h.db, 1n, id).settled_ms, 500n);
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
  assert.equal(h.calls.length, 0);
});

test("invalid output and cancellation floods hit durable attempt ceilings, and expired leases cannot complete advice", async (t) => {
  const h = await fixture(t);
  h.setRawText("{invalid");
  for (let i = 0; i < 6; i++)
    assert.equal(
      (await h.post("/v1/briefs", { idempotencyKey: `bad_${i}`, request }))
        .status,
      410,
    );
  assert.equal(
    (await h.post("/v1/briefs", { idempotencyKey: "blocked", request })).status,
    429,
  );
  assert.equal(h.state.aiPaused, false);
  assert.equal(balance(h.db, 1n, h.state.clock()).briefsAvailable, 20n);
  for (let i = 6; i < 21; i++) {
    if (i % 6 === 0) h.advance(60_001n);
    assert.equal(
      (await h.post("/v1/briefs", { idempotencyKey: `day_${i}`, request }))
        .status,
      i < 20 ? 410 : 429,
    );
  }
  h.advance(86_400_000n);
  assert.equal(
    (await h.post("/v1/briefs", { idempotencyKey: "next_day", request }))
      .status,
    410,
  );
  for (let i = 0; i < 60; i++)
    assert.equal(
      (await h.post(`/v1/requests/cancel_${i}/cancel`, {})).status,
      200,
    );
  assert.equal(
    (await h.post("/v1/requests/cancel_over/cancel", {})).status,
    429,
  );
  assert.deepEqual(
    h.db.prepare("SELECT count(*) AS n FROM cancellation_tombstones").get(),
    { n: 60n },
  );
  h.live();
  h.db
    .prepare(
      "INSERT INTO provider_requests(account_id,request_key,operation,state,created_at_ms) VALUES(1,'late','advice','pending',?)",
    )
    .run(h.state.clock());
  h.advance(LEASE_MS + CHECKPOINT_MS + 1n);
  assert.throws(
    () =>
      h.db
        .transaction(() =>
          completeRequest(h.state, 1n, SESSION, 1n, "late", h.state.clock()),
        )
        .immediate(),
    { code: "result_unavailable" },
  );
});

test("draining refuses new sessions, briefs and checkout while releasing reservations", async (t) => {
  const h = await fixture(t);
  h.live();
  h.state.draining = true;
  stopSessionsForShutdown(h.state);
  for (const [path, body] of [
    ["/v1/sessions", { sessionId: SOURCE }],
    ["/v1/briefs", { idempotencyKey: "drain", request }],
    ["/v1/billing/checkout", { product: "pack", idempotencyKey: "drain" }],
  ] as const)
    assert.equal((await h.post(path, body)).status, 503);
  assert.equal(balance(h.db, 1n, h.state.clock()).meetingMsReserved, 0n);
  assert.equal(h.calls.length, 0);
  assert.equal((await fetch(h.base + "/readyz")).status, 503);
});

test("meeting context admission counts full source before capture without charging allowance", async (t) => {
  const h = await fixture(t);
  h.db
    .transaction(() => createSession(h.db, 1n, SESSION, h.state.clock()))
    .immediate();
  const before = balance(h.db, 1n, h.state.clock());
  const path = `/v1/sessions/${SESSION}/context`;
  const body = {
    request: { ...adviceRequest, recentTurns: [], focalTurnIds: [] },
  };
  assert.equal((await h.post(path, body, "b")).body.code, "session_conflict");
  assert.equal(h.calls.length, 0);
  h.setCount(16_000);
  assert.deepEqual((await h.post(path, body)).body, {
    ready: true,
    reservedInputTokens: 8_000,
  });
  assert.equal(h.calls.length, 1);
  assert.ok(h.calls[0].path.endsWith("count_tokens"));
  assert.ok(JSON.stringify(h.calls[0].body).includes("# Launch"));
  h.setCount(16_001);
  assert.equal((await h.post(path, body)).body.code, "context_too_large");
  for (const text of ["x".repeat(800_000), "\0".repeat(140_000)]) {
    assert.equal(
      (
        await h.post(path, {
          request: { ...body.request, briefMarkdown: text },
        })
      ).body.code,
      "context_too_large",
    );
  }
  assert.equal(h.calls.length, 2);
  assert.deepEqual(balance(h.db, 1n, h.state.clock()), before);
  assert.equal(
    h.db
      .prepare<[], { n: bigint }>("SELECT count(*) AS n FROM provider_requests")
      .get()!.n,
    0n,
  );
  h.setCount(100);
  for (let i = 0; i < 4; i++)
    assert.equal((await h.post(path, body)).status, 200);
  assert.equal((await h.post(path, body)).body.code, "rate_limited");
  assert.equal(h.state.aiInFlight.size, 0);
});

test("without Stripe, a new account gets an unmetered grant and billing routes refuse", async (t) => {
  let stripeRequests = 0;
  const stripe = createServer((_req, res) => {
    stripeRequests++;
    res.writeHead(500).end();
  });
  stripe.listen(0, "127.0.0.1");
  await once(stripe, "listening");
  t.after(() => new Promise<void>((resolve) => stripe.close(() => resolve())));
  const stripeAddress = stripe.address();
  assert.ok(stripeAddress && typeof stripeAddress !== "string");
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const keys = {
    keys: [{ ...(await exportJWK(publicKey)), kid: "one", alg: "RS256" }],
  };
  const h = await fixture(t, {
    env: {
      SAVVY_STRIPE_SECRET_KEY: "",
      SAVVY_STRIPE_WEBHOOK_SECRET: "",
      SAVVY_STRIPE_PRICE_MONTHLY: "",
      SAVVY_STRIPE_PRICE_PACK: "",
      SAVVY_STRIPE_BASE_URL: `http://127.0.0.1:${stripeAddress.port}`,
    },
    authorizer: (db, clock) =>
      createAuthorizer(
        db,
        { issuer: "issuer", audience: "savvy-tests", unmetered: true },
        async () => keys,
        clock,
      ),
  });
  assert.equal(h.state.config.billing, null);
  const token = await new SignJWT({ sub: "unmetered" })
    .setProtectedHeader({ alg: "RS256", kid: "one" })
    .setIssuer("issuer")
    .setAudience("savvy-tests")
    .setExpirationTime("5m")
    .sign(privateKey);
  const account = await fetch(h.base + "/v1/account", {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(account.status, 200);
  const summary = await account.json();
  assert.equal(summary.catalog, null);
  assert.deepEqual(summary.pendingPurchases, []);
  assert.equal(summary.latestConfirmedPurchase, null);
  assert.equal(summary.briefsAvailable, 1_000_000);
  const brief = await h.post(
    "/v1/briefs",
    { idempotencyKey: "unmetered", request },
    token,
  );
  assert.equal(brief.status, 200);
  const session = await h.post("/v1/sessions", { sessionId: SESSION }, token);
  assert.equal(session.status, 200);
  const accountId = BigInt(
    (
      h.db
        .prepare("SELECT id FROM accounts WHERE subject='unmetered'")
        .get() as { id: bigint }
    ).id,
  );
  const totals = balance(h.db, accountId, h.state.clock());
  assert.equal(totals.briefsAvailable, 999_999n);
  assert.ok(totals.meetingMsReserved > 0n);
  await fetch(h.base + "/v1/account", {
    headers: { authorization: `Bearer ${token}` },
  }).then((r) => r.arrayBuffer());
  assert.deepEqual(
    h.db
      .prepare("SELECT COUNT(*) AS n FROM allowance_grants WHERE account_id=?")
      .get(accountId),
    { n: 1n },
  );
  for (const [path, body] of [
    ["/v1/billing/checkout", { product: "pack", idempotencyKey: "u" }],
    ["/v1/billing/portal", {}],
    ["/v1/billing/webhook", {}],
  ] as const) {
    const refused = await h.post(path, body, token);
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.body, {
      code: "invalid_request",
      message: "billing is not configured on this backend",
    });
  }
  await reconcile(h.state);
  assert.equal(stripeRequests, 0);
  h.state.config.billing = {
    key: "synthetic",
    webhookSecret: "synthetic",
    priceMonthly: "price_monthly",
    pricePack: "price_pack",
  };
  recoverRestart(h.state);
  assert.equal(balance(h.db, accountId, h.state.clock()).briefsAvailable, 0n);
  assert.deepEqual(
    h.db
      .prepare("SELECT revoked FROM allowance_grants WHERE kind='unmetered'")
      .all(),
    [{ revoked: 1n }],
  );
  h.state.config.billing = null;
  recoverRestart(h.state);
  assert.ok(balance(h.db, accountId, h.state.clock()).briefsAvailable > 0n);
});

test("Fireworks admits a full generated brief and still rejects oversized context", async (t) => {
  const h = await fixture(t, { env: { SAVVY_FIREWORKS_API_KEY: "synthetic" } });
  h.db
    .transaction(() => createSession(h.db, 1n, SESSION, h.state.clock()))
    .immediate();
  const before = balance(h.db, 1n, h.state.clock());
  const request = {
    ...adviceRequest,
    briefMarkdown: "Cedar scope. ".repeat(510),
    recentTurns: [],
    focalTurnIds: [],
  };
  const path = `/v1/sessions/${SESSION}/context`;
  assert.equal((await h.post(path, { request })).status, 200);
  assert.equal(
    (
      await h.post(path, {
        request: { ...request, briefMarkdown: "x".repeat(60_000) },
      })
    ).body.code,
    "context_too_large",
  );
  assert.deepEqual(balance(h.db, 1n, h.state.clock()), before);
  assert.equal(h.calls.length, 0);
});

test("Fireworks accepts the longest documents the desktop collects for a brief", async (t) => {
  const h = await fixture(t, { env: { SAVVY_FIREWORKS_API_KEY: "synthetic" } });
  const excerpts = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      ...request.clientEvidence[0],
      sourceId: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
      text: "д".repeat(2500),
    }));
  // 320,000 characters of client documents and 120,000 of guidance.
  const response = await h.post("/v1/briefs", {
    idempotencyKey: "longest",
    request: {
      ...request,
      clientEvidence: excerpts(128),
      guidance: excerpts(48),
    },
  });
  assert.equal(response.status, 200);
  assert.equal(JSON.stringify(h.calls[0].body).match(/д/g)?.length, 440_000);
  assert.equal(balance(h.db, 1n, h.state.clock()).briefsAvailable, 19n);
});

test("Fireworks refuses a brief that could overflow the model before paying for it", async (t) => {
  const h = await fixture(t, { env: { SAVVY_FIREWORKS_API_KEY: "synthetic" } });
  const empty = briefRequest.parse({ ...request, instructions: "" });
  const body = requestBody(
    h.state,
    briefPrompt(empty),
    briefOutputSchema(empty),
  );
  // Every byte could be a token, beside 4,096 for the template and as many for output.
  const room =
    1_040_000 - 2 * 4096 - Buffer.byteLength(JSON.stringify(body), "utf8");
  const send = (key: string, length: number) =>
    h.post("/v1/briefs", {
      idempotencyKey: key,
      request: { ...request, instructions: "x".repeat(length) },
    });
  const before = balance(h.db, 1n, h.state.clock());
  const refused = await send("over", room + 1);
  assert.equal(refused.status, 413);
  assert.match(refused.body.message, /exceeds the managed limit/);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(balance(h.db, 1n, h.state.clock()), before);
  assert.equal((await send("fits", room)).status, 200);
});

test("Claude briefs keep their limit of 120,000 counted tokens", async (t) => {
  const h = await fixture(t);
  h.setCount(120_001);
  const refused = await h.post("/v1/briefs", {
    idempotencyKey: "over",
    request,
  });
  assert.equal(refused.body.code, "context_too_large");
  h.setCount(120_000);
  const accepted = await h.post("/v1/briefs", {
    idempotencyKey: "at",
    request,
  });
  assert.equal(accepted.status, 200);
  assert.equal(h.calls.filter((c) => c.path === "/v1/messages").length, 1);
});

test("Fireworks advises a long Cyrillic meeting with full notes and refuses more before paying for it", async (t) => {
  const h = await fixture(t, { env: { SAVVY_FIREWORKS_API_KEY: "synthetic" } });
  h.setOutput(advice);
  h.db
    .transaction(() => createSession(h.db, 1n, SESSION, h.state.clock()))
    .immediate();
  const id = (n: number) =>
    `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
  // The desktop sends up to six excerpts of 300 words and keeps twelve notes of each kind.
  const start = {
    ...adviceRequest,
    briefMarkdown: "Условия ".repeat(800),
    evidence: Array.from({ length: 6 }, (_, i) => ({
      ...adviceRequest.evidence[0],
      id: i ? id(10 + i) : SOURCE,
      excerpt: "сделка ".repeat(300).trim(),
    })),
    recentTurns: [],
    focalTurnIds: [],
  };
  const ready = await h.post(`/v1/sessions/${SESSION}/context`, {
    request: start,
  });
  assert.deepEqual(ready.body, { ready: true, reservedInputTokens: 28_000 });
  h.audio();
  const kinds = [
    "decision",
    "objection",
    "question",
    "commitment",
    "constraint",
    "concession",
  ];
  const notes = Array.from({ length: 72 }, (_, i) => ({
    kind: kinds[i % 6],
    text: `${i} ${"сделка ".repeat(8).trim()}`,
    sourceTurnIds: [id(100 + i)],
  }));
  const send = (idempotencyKey: string, padding: number) =>
    h.post(`/v1/sessions/${SESSION}/recommendations`, {
      idempotencyKey,
      leaseVersion: 1,
      request: {
        ...start,
        briefMarkdown: start.briefMarkdown + "x".repeat(padding),
        meetingLedger: { items: notes },
        recentTurns: Array.from({ length: 26 }, (_, i) => ({
          ...adviceRequest.recentTurns[0],
          id: i ? id(200 + i) : TURN,
          text: "сделка ".repeat(13).trim(),
        })),
        focalTurnIds: [TURN],
      },
    });
  assert.equal((await send("full", 0)).status, 200);
  const sent = JSON.stringify({ ...h.calls[0].body, max_tokens: undefined });
  for (const note of notes) assert.ok(sent.includes(note.text));
  // The count is what was sent, in bytes, plus 4,096 for the supplier's template.
  const room = 76_000 - 4096 - Buffer.byteLength(sent, "utf8");
  assert.equal((await send("fits", room)).status, 200);
  const refused = await send("over", room + 1);
  assert.equal(refused.body.code, "context_too_large");
  assert.equal(h.calls.length, 2);
});
