import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { migrateService, openServiceDatabase } from "./db.js";
import { ComposioSources, SOURCE_LIMIT, sourceResult } from "./composio.js";
import { ApiError } from "./errors.js";
import type { ServiceState } from "./state.js";

const ISSUER = "https://api.savvy.test";
const USER_ONE = `savvy:${createHash("sha256").update(ISSUER).digest("hex")}:1`;

function fixture(t: TestContext, issuer = ISSUER) {
  const db = openServiceDatabase(":memory:");
  t.after(() => db.close());
  db.prepare(
    "INSERT INTO accounts(id,issuer,subject,created_at_ms) VALUES(1,'test','one',0),(2,'test','two',0)",
  ).run();
  const state = {
    config: { issuer },
    db,
    clock: () => 1_000n,
  } as unknown as ServiceState;
  const service = new ComposioSources(state, "synthetic");
  const calls: Array<{ user: string; cursor?: string }> = [];
  const proxyCalls: Array<{
    endpoint: string;
    parameters?: unknown;
    body?: unknown;
  }> = [];
  const revoked: string[] = [];
  const deleted: string[] = [];
  const createdUsers: string[] = [];
  const reusedSessions: string[] = [];
  let created: unknown;
  let scope: string | undefined;
  let toolkit = "hubspot";
  let response: unknown = {
    results: [
      {
        id: "company-1",
        properties: { name: "Acme", description: "Full description" },
        updatedAt: "2026-10-01",
      },
    ],
    paging: { next: { after: "next-page" } },
  };
  const session = {
    sessionId: "session-1",
    authorize: async () => ({
      redirectUrl: "https://connect.composio.dev/link",
    }),
    proxyExecute: async (args: {
      endpoint: string;
      parameters?: unknown;
      body?: unknown;
    }) => {
      proxyCalls.push(args);
      return {
        status: 200,
        data:
          typeof response === "function"
            ? (response as (args: { endpoint: string }) => unknown)(args)
            : response,
      };
    },
    execute: async () => ({ data: response, error: null }),
  };
  const client = {
    sessions: {
      create: async (user: string, config: unknown) => {
        createdUsers.push(user);
        created = config;
        return session;
      },
      use: async (id?: string) => {
        if (id) reusedSessions.push(id);
        return session;
      },
    },
    connectedAccounts: {
      list: async (query: {
        userIds: string[];
        cursor?: string;
        toolkitSlugs?: string[];
      }): Promise<{
        items: Array<{
          id: string;
          toolkit: { slug: string };
          status: string;
          isDisabled: boolean;
          data?: { scope: string };
        }>;
        nextCursor: string | null;
      }> => {
        calls.push({ user: query.userIds[0], cursor: query.cursor });
        const owner = query.userIds[0].endsWith(":1") ? "one" : "two";
        const items = query.cursor
          ? []
          : [
              {
                id: `account-${owner}`,
                toolkit: {
                  slug:
                    query.toolkitSlugs?.length === 1
                      ? query.toolkitSlugs[0]
                      : toolkit,
                },
                status: "ACTIVE",
                isDisabled: false,
                ...(scope ? { data: { scope } } : {}),
              },
            ];
        return { items, nextCursor: null };
      },
      revoke: async (id: string) => {
        revoked.push(id);
        return {};
      },
      delete: async (id: string) => {
        deleted.push(id);
        return {};
      },
    },
  };
  (service as unknown as { client: unknown }).client = client;
  return {
    service,
    calls,
    proxyCalls,
    setResponse: (value: unknown) => {
      response = value;
    },
    setScope: (value: string) => {
      scope = value;
    },
    setToolkit: (value: string) => {
      toolkit = value;
    },
    getCreated: () => created,
    db,
    client,
    revoked,
    deleted,
    createdUsers,
    reusedSessions,
  };
}

test("the shared source provider catalog is well formed", () => {
  const catalog = JSON.parse(
    readFileSync(new URL("./source-providers.json", import.meta.url), "utf8"),
  ) as { id: string; label: string; kinds: string[] }[];
  assert.ok(catalog.length > 0);
  assert.equal(
    new Set(catalog.map((entry) => entry.id)).size,
    catalog.length,
    "provider ids must be unique",
  );
  for (const entry of catalog) {
    assert.ok(entry.label, `${entry.id} needs a label`);
    assert.ok(entry.kinds.length > 0, `${entry.id} needs record kinds`);
  }
});

test("the live check explains what an unfinished fixture needs without quoting it", () => {
  const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
  const example = path("../e2e/connected-live.example.json");
  const stopped = (fixture: string) =>
    spawnSync(
      process.execPath,
      ["--import", "tsx", path("./composio.live.ts")],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          COMPOSIO_API_KEY: "synthetic",
          SAVVY_CONNECTED_LIVE_FIXTURE: fixture,
        },
      },
    ).stderr;
  assert.equal(
    stopped(example),
    "Live connected-source check stopped: salesforce:account needs recordId\n",
  );
  assert.equal(
    stopped(path("./composio.live.ts")),
    "Live connected-source check stopped: SyntaxError\n",
  );
});

test("sessions expose only source toolkits and no remote sandbox", async (t) => {
  const h = fixture(t);
  await assert.rejects(
    h.service.connect(1n, "unknown"),
    (error: unknown) => error instanceof ApiError && error.status === 422,
  );
  // Connecting an already active toolkit requires an explicit disconnect.
  await assert.rejects(
    h.service.connect(1n, "hubspot"),
    (error: unknown) => error instanceof ApiError && error.status === 409,
  );
  await h.service.search(1n, {
    provider: "hubspot",
    kind: "company",
    accountId: "account-one",
    query: "Acme",
  });
  assert.deepEqual(h.getCreated(), {
    toolkits: [
      "salesforce",
      "hubspot",
      "gmail",
      "outlook",
      "notion",
      "googledrive",
    ],
    manageConnections: false,
    sandbox: { enable: false },
    multiAccount: { enable: false },
  });
});

test("the Composio SDK calls nothing but Composio's API", async (t) => {
  // TELEMETRY_DISABLED or NODE_ENV=test would hide requests that production makes.
  t.mock.property(process, "env", {});
  const hosts: string[] = [];
  let status = 200;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    hosts.push(new URL(input instanceof Request ? input.url : input).hostname);
    return Response.json(
      {
        items: [],
        next_cursor: null,
        total_pages: 1,
        current_page: 1,
        total_items: 0,
      },
      { status },
    );
  });
  const service = new ComposioSources(
    {
      config: { issuer: ISSUER },
      db: fixture(t).db,
      clock: () => 1_000n,
    } as unknown as ServiceState,
    "synthetic",
  );
  await service.connections(1n);
  status = 400;
  await assert.rejects(service.connections(1n));
  assert.deepEqual(hosts, ["backend.composio.dev", "backend.composio.dev"]);
});

test("an unexpected source failure is logged by name and status without its text", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      { error: { message: "Invalid API key private-key" } },
      { status: 401 },
    ),
  );
  const service = new ComposioSources(
    {
      config: { issuer: ISSUER },
      db: fixture(t).db,
      clock: () => 1_000n,
    } as unknown as ServiceState,
    "synthetic",
  );
  for (const [provider, operation] of [
    ["notion", () => service.connections(1n)],
    [
      "private-provider",
      async () => {
        throw new TypeError("private-record");
      },
    ],
  ] as const)
    await assert.rejects(
      sourceResult("/v1/sources/connect", provider, operation),
      {
        code: "provider_unavailable",
        message: "connected source is unavailable",
      },
    );
  const route = "/v1/sources/connect";
  assert.deepEqual(
    errors.mock.calls.map((call) => call.arguments),
    [
      [
        "connected source request failed",
        {
          route,
          provider: "notion",
          error: "AuthenticationError",
          status: 401,
        },
      ],
      [
        "connected source request failed",
        { route, provider: undefined, error: "TypeError", status: undefined },
      ],
    ],
  );
});

test("an email-only Google grant requires reconnect before Drive reads", async (t) => {
  const h = fixture(t);
  h.setToolkit("googledrive");
  h.setScope("https://www.googleapis.com/auth/userinfo.email");
  const status = (await h.service.connections(1n)).find(
    (item) => item.provider === "googledrive",
  );
  assert.equal(status?.connected, false);
  assert.equal(status?.status, "PERMISSION_REQUIRED");
  assert.equal(status?.accountId, null);
  await assert.rejects(
    h.service.search(1n, {
      provider: "googledrive",
      kind: "document",
      accountId: "account-one",
      query: "Acme",
    }),
    (error: unknown) => error instanceof ApiError && error.status === 403,
  );
  await h.service.connect(1n, "googledrive");
  assert.deepEqual(h.revoked, ["account-one"]);
  h.setScope("https://www.googleapis.com/auth/drive.readonly");
  assert.equal(
    (await h.service.connections(1n)).find(
      (item) => item.provider === "googledrive",
    )?.connected,
    true,
  );
});

test("mail connections require a scope that can read message bodies", async (t) => {
  const h = fixture(t);
  for (const [name, insufficient, readable] of [
    [
      "gmail",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/gmail.readonly",
    ],
    ["outlook", "User.Read Mail.Send", "User.Read Mail.Read"],
  ]) {
    h.setToolkit(name);
    h.setScope(insufficient);
    const missing = (await h.service.connections(1n)).find(
      (item) => item.provider === name,
    );
    assert.equal(missing?.status, "PERMISSION_REQUIRED");
    assert.equal(missing?.connected, false);
    await assert.rejects(
      h.service.search(1n, {
        provider: name,
        kind: "thread",
        accountId: "account-one",
        query: "Acme",
      }),
      (error: unknown) => error instanceof ApiError && error.status === 403,
    );
    h.setScope(readable);
    assert.equal(
      (await h.service.connections(1n)).find((item) => item.provider === name)
        ?.connected,
      true,
    );
  }
});

test("connection status and unfinished disconnect paginate within one account", async (t) => {
  const h = fixture(t);
  let page = 0;
  h.client.connectedAccounts.list = async (query) => {
    assert.deepEqual(query.userIds, [USER_ONE]);
    page++;
    return page === 1
      ? {
          items: [
            {
              id: "pending",
              toolkit: { slug: "gmail" },
              status: "INITIATED",
              isDisabled: false,
            },
          ],
          nextCursor: "page-two",
        }
      : {
          items:
            query.toolkitSlugs?.length === 1 &&
            query.toolkitSlugs[0] === "gmail"
              ? []
              : [
                  {
                    id: "active",
                    toolkit: { slug: "hubspot" },
                    status: "ACTIVE",
                    isDisabled: false,
                  },
                ],
          nextCursor: null,
        };
  };
  const connections = await h.service.connections(1n);
  assert.equal(
    connections.find((item) => item.provider === "gmail")?.status,
    "INITIATED",
  );
  assert.equal(
    connections.find((item) => item.provider === "hubspot")?.accountId,
    "active",
  );
  page = 0;
  await h.service.disconnect(1n, "gmail");
  assert.deepEqual(h.deleted, ["pending"]);
  assert.deepEqual(h.revoked, []);
});

test("an abandoned connection link can be replaced", async (t) => {
  const h = fixture(t);
  let pending = true;
  h.client.connectedAccounts.list = async () => ({
    items: pending
      ? [
          {
            id: "old-link",
            toolkit: { slug: "hubspot" },
            status: "INITIALIZING",
            isDisabled: false,
          },
        ]
      : [],
    nextCursor: null,
  });
  h.client.connectedAccounts.delete = async (id) => {
    h.deleted.push(id);
    pending = false;
    return {};
  };
  assert.match((await h.service.connect(1n, "hubspot")).url, /^https:/);
  assert.deepEqual(h.deleted, ["old-link"]);
});

test("expired links can be disconnected and retried", async (t) => {
  const h = fixture(t);
  h.client.connectedAccounts.list = async () => ({
    items: [
      {
        id: "expired-link",
        toolkit: { slug: "notion" },
        status: "EXPIRED",
        isDisabled: false,
      },
    ],
    nextCursor: null,
  });
  await h.service.disconnect(1n, "notion");
  assert.match((await h.service.connect(1n, "notion")).url, /^https:/);
  assert.deepEqual(h.deleted, ["expired-link", "expired-link"]);
  assert.deepEqual(h.revoked, []);
});

test("account identity is scoped before any record request", async (t) => {
  const h = fixture(t);
  await assert.rejects(
    h.service.search(2n, {
      provider: "hubspot",
      kind: "company",
      accountId: "account-one",
      query: "Acme",
    }),
    (error: unknown) => error instanceof ApiError && error.status === 403,
  );
  assert.equal(h.proxyCalls.length, 0);
  await h.service.search(1n, {
    provider: "hubspot",
    kind: "company",
    accountId: "account-one",
    query: "Acme",
  });
});

test("search cursor, malformed records, size cap and request rate are enforced", async (t) => {
  const h = fixture(t);
  const query = {
    provider: "hubspot",
    kind: "company",
    accountId: "account-one",
    query: "Acme",
  };
  const first = await h.service.search(1n, query);
  assert.equal(first.nextCursor, "next-page");
  assert.equal(first.records[0].title, "Acme");
  await h.service.search(1n, { ...query, cursor: "next-page" });
  assert.deepEqual(h.proxyCalls.at(-1)?.body, {
    query: "Acme",
    limit: 20,
    after: "next-page",
  });
  h.setResponse({ results: "bad" });
  await assert.rejects(
    h.service.search(1n, query),
    (error: unknown) =>
      error instanceof ApiError && error.code === "provider_unavailable",
  );
  h.setResponse({ unexpected: [] });
  await assert.rejects(
    h.service.search(1n, query),
    (error: unknown) =>
      error instanceof ApiError && error.code === "provider_unavailable",
  );
  h.setResponse({
    id: "company-1",
    properties: { name: "Acme", description: "x".repeat(SOURCE_LIMIT) },
  });
  await assert.rejects(
    h.service.fetch(1n, {
      provider: "hubspot",
      kind: "company",
      accountId: "account-one",
      recordId: "company-1",
    }),
    (error: unknown) =>
      error instanceof ApiError && error.code === "context_too_large",
  );
  h.setResponse({ results: [] });
  for (let i = 4; i < 60; i++) await h.service.search(1n, query);
  await assert.rejects(
    h.service.search(1n, query),
    (error: unknown) =>
      error instanceof ApiError && error.code === "rate_limited",
  );
});

test("Gmail search accepts empty results and cleans highlighted snippets", async (t) => {
  const h = fixture(t);
  h.setToolkit("gmail");
  h.setScope("https://www.googleapis.com/auth/gmail.readonly");
  h.setResponse({ resultSizeEstimate: 0 });
  assert.deepEqual(
    await h.service.search(1n, {
      provider: "gmail",
      kind: "thread",
      accountId: "account-one",
      query: "missing subject",
    }),
    { records: [], nextCursor: null },
  );
  h.setResponse({
    threads: [
      { id: "thread-one", snippet: "Fictional <b>Acme</b> &amp; renewal" },
    ],
  });
  const result = await h.service.search(1n, {
    provider: "gmail",
    kind: "thread",
    accountId: "account-one",
    query: "Acme",
  });
  assert.equal(result.records[0].title, "Fictional Acme & renewal");
});

test("HubSpot note previews request and display readable note text", async (t) => {
  const h = fixture(t);
  h.setResponse(({ body }: { body: { properties?: string[] } }) => ({
    results: [
      {
        id: "note-1",
        properties: body.properties?.includes("hs_note_body")
          ? { hs_note_body: "<p>Fictional Acme <b>renewal</b> note</p>" }
          : {},
      },
    ],
  }));
  const result = await h.service.search(1n, {
    provider: "hubspot",
    kind: "note",
    accountId: "account-one",
    query: "Acme",
  });
  assert.equal(result.records[0].title, "Fictional Acme renewal note");
  assert.equal(result.records[0].recordId, "note-1");
});

test("Notion search uses the page title property", async (t) => {
  const h = fixture(t);
  h.setResponse({
    results: [
      {
        id: "page-1",
        properties: {
          Name: { title: [{ plain_text: "Acme " }, { plain_text: "renewal" }] },
        },
        url: "https://notion.so/page-1",
        last_edited_time: "2026-10-16T11:00:00Z",
      },
    ],
    next_cursor: null,
  });
  const result = await h.service.search(1n, {
    provider: "notion",
    kind: "page",
    accountId: "account-one",
    query: "Acme",
  });
  assert.equal(result.records[0].title, "Acme renewal");
  const unrelated = await h.service.search(1n, {
    provider: "notion",
    kind: "page",
    accountId: "account-one",
    query: "Notes",
  });
  assert.equal(unrelated.records.length, 0);
});

test("Outlook search continues with the token of the next page", async (t) => {
  const h = fixture(t);
  h.setResponse(({ parameters }: { parameters: { name: string }[] }) => ({
    value: [{ id: "message-1", conversationId: "thread-1", subject: "Acme" }],
    ...(parameters.some(({ name }) => name === "$skiptoken")
      ? {}
      : {
          "@odata.nextLink":
            "https://graph.microsoft.com/v1.0/me/messages?$search=%22Acme%22&$top=20&$skiptoken=MSZZVlE%3d",
        }),
  }));
  const search = {
    provider: "outlook",
    kind: "thread",
    accountId: "account-one",
    query: "Acme",
  };
  const first = await h.service.search(1n, search);
  assert.equal(first.nextCursor, "MSZZVlE=");
  const last = await h.service.search(1n, {
    ...search,
    cursor: first.nextCursor,
  });
  assert.equal(last.records.length, 1);
  assert.equal(last.nextCursor, null);
  // Graph refuses $skip in a search and wants the rest of the query repeated.
  assert.deepEqual(h.proxyCalls[1].parameters, [
    ...(h.proxyCalls[0].parameters as object[]),
    { in: "query", name: "$skiptoken", value: "MSZZVlE=" },
  ]);
});

test("Notion rejects an empty body before adding the page title and URL", async (t) => {
  const h = fixture(t);
  for (const blocks of [
    [],
    [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "   " }] } }],
  ]) {
    h.setResponse(({ endpoint }: { endpoint: string }) =>
      endpoint.includes("/blocks/")
        ? { results: blocks, next_cursor: null }
        : {
            properties: { Name: { title: [{ plain_text: "Acme renewal" }] } },
            url: "https://notion.so/acme",
          },
    );
    await assert.rejects(
      h.service.fetch(1n, {
        provider: "notion",
        kind: "page",
        accountId: "account-one",
        recordId: "page-1",
      }),
      (error: unknown) =>
        error instanceof ApiError &&
        error.status === 422 &&
        error.code === "invalid_request" &&
        /no supported text/.test(error.message),
    );
  }
});

test("Notion pages may hold empty text blocks but no unsupported ones", async (t) => {
  const h = fixture(t);
  const page = (type: string, block: object) => {
    h.setResponse(({ endpoint }: { endpoint: string }) =>
      endpoint.includes("/blocks/")
        ? {
            results: [
              {
                type: "paragraph",
                paragraph: { rich_text: [{ plain_text: "Hello" }] },
              },
              { type, [type]: block },
            ],
          }
        : { url: "https://notion.so/acme" },
    );
    return h.service.fetch(1n, {
      provider: "notion",
      kind: "page",
      accountId: "account-one",
      recordId: "page-1",
    });
  };
  for (const type of [
    "bulleted_list_item",
    "numbered_list_item",
    "heading_2",
    "to_do",
    "toggle",
    "quote",
  ])
    assert.match((await page(type, { rich_text: [] })).content, /Hello$/, type);
  await assert.rejects(page("image", { caption: [] }), {
    code: "invalid_request",
    message: "unsupported Notion block: image",
  });
});

/**
 * Reads a Notion page. `below` names the blocks below the "page" and below each block that
 * has any, or gives the status of a refusal. Requests are answered one by one.
 */
async function readNotion(
  t: TestContext,
  below: Record<string, string[] | number>,
  { pageStatus = 200, newestFirst = false } = {},
) {
  const h = fixture(t);
  const asked: string[] = [];
  const waiting: (() => void)[] = [];
  let most = 0;
  const session = await h.client.sessions.use();
  session.proxyExecute = async ({ endpoint, parameters }) => {
    asked.push(`${endpoint} ${JSON.stringify(parameters)}`);
    await new Promise<void>((resolve) => {
      most = Math.max(most, waiting.push(resolve));
    });
    const id = /\/blocks\/(.+)\/children$/.exec(endpoint)?.[1];
    if (!id)
      return { status: pageStatus, data: { url: "https://notion.so/acme" } };
    const blocks = below[decodeURIComponent(id)];
    if (typeof blocks === "number") return { status: blocks, data: {} };
    const cursor = (parameters as { name: string; value: unknown }[]).find(
      ({ name }) => name === "start_cursor",
    );
    const from = Number(cursor?.value ?? 0);
    const results = blocks.slice(from, from + 100).map((name) => ({
      id: name,
      type: name === "image" ? "image" : "toggle",
      has_children: name in below,
      toggle: { rich_text: [{ plain_text: name }] },
    }));
    const more = blocks.length > from + 100;
    return {
      status: 200,
      data: { results, next_cursor: more ? String(from + 100) : null },
    };
  };
  let outcome: string[] | string | undefined;
  void h.service
    .fetch(1n, {
      provider: "notion",
      kind: "page",
      accountId: "account-one",
      recordId: "page",
    })
    .then(
      ({ content }) => (outcome = content.split("\n\n").slice(2)),
      (error: ApiError) => (outcome = `${error.code}: ${error.message}`),
    );
  // Goes on after the outcome, in case the requests still running lead to more.
  for (let answer: (() => void) | undefined; answer || !outcome;) {
    await new Promise((resolve) => setImmediate(resolve));
    answer = newestFirst ? waiting.pop() : waiting.shift();
    answer?.();
  }
  return { outcome, asked, most };
}

test("a Notion page keeps its order while up to five indented parts are read at once", async (t) => {
  const top = Array.from({ length: 110 }, (_, index) => `part ${index}`);
  const below: Record<string, string[]> = { page: top };
  const lines = top.flatMap((name, index) => {
    if (index % 10) return [name];
    below[name] = [`${name} inside`];
    return [name, `${name} inside`];
  });
  below["part 30 inside"] = ["deeper"];
  lines.splice(lines.indexOf("part 30 inside") + 1, 0, "deeper");
  const page = await readNotion(t, below, { newestFirst: true });
  assert.deepEqual(page.outcome, lines);
  assert.equal(page.most, 5);
  // The page, its 110 blocks in two requests, eleven parts and the deeper one.
  assert.equal(page.asked.length, 1 + 2 + 11 + 1);
  assert.equal(new Set(page.asked).size, page.asked.length);

  const flat = await readNotion(t, { page: ["one", "two"] });
  assert.deepEqual(flat.outcome, ["one", "two"]);
  assert.equal(flat.most, 2, "the page and its blocks are asked for together");
});

test("the first refusal in a Notion page's order counts, and nothing after it is asked for", async (t) => {
  const top = Array.from({ length: 40 }, (_, index) => `part ${index}`);
  const below: Record<string, string[] | number> = { page: top };
  for (const name of top) below[name] = [`${name} inside`];
  below["part 0 inside"] = ["image"];
  below["part 1"] = 429;
  // Part 1 is refused while the image below part 0 is still unknown.
  const page = await readNotion(t, below);
  assert.equal(
    page.outcome,
    "invalid_request: unsupported Notion block: image",
  );
  assert.ok(page.asked.length <= 1 + 1 + 5 + 1, `${page.asked.length}`);

  below["part 0 inside"] = ["line"];
  const limited = await readNotion(t, below);
  assert.equal(
    limited.outcome,
    "rate_limited: connected source is rate limited",
  );

  const gone = await readNotion(t, below, { pageStatus: 404 });
  assert.equal(
    gone.outcome,
    "provider_unavailable: connected source returned 404",
  );
  assert.ok(gone.asked.length <= 2, `${gone.asked.length}`);
});

test("Notion pages are refused above nine levels or 200 blocks", async (t) => {
  const nested = (levels: number) => {
    const below: Record<string, string[]> = { page: ["level 1"] };
    for (let level = 1; level < levels; level++)
      below[`level ${level}`] = [`level ${level + 1}`];
    return below;
  };
  const lines = Array.from({ length: 200 }, (_, index) => `line ${index}`);
  assert.equal((await readNotion(t, nested(9))).outcome?.length, 9);
  assert.equal(
    (await readNotion(t, nested(10))).outcome,
    "context_too_large: page nesting exceeds the import limit",
  );
  assert.deepEqual((await readNotion(t, { page: lines })).outcome, lines);
  for (const last of ["line 200", "image"])
    assert.equal(
      (await readNotion(t, { page: [...lines, last] })).outcome,
      "context_too_large: page has too many blocks",
    );
});

test("Gong is unavailable for discovery, connection and reads, but can be disconnected", async (t) => {
  const h = fixture(t);
  const unavailable = (error: unknown) =>
    error instanceof ApiError &&
    error.status === 422 &&
    /not available/.test(error.message);
  await assert.rejects(h.service.connect(1n, "gong"), unavailable);
  await assert.rejects(
    h.service.search(1n, {
      provider: "gong",
      kind: "call",
      accountId: "account-one",
      query: "Acme",
    }),
    unavailable,
  );
  await assert.rejects(
    h.service.fetch(1n, {
      provider: "gong",
      kind: "call",
      accountId: "account-one",
      recordId: "call-1",
    }),
    unavailable,
  );
  assert.equal(h.calls.length, 0);
  assert.equal(h.proxyCalls.length, 0);
  assert.equal(h.createdUsers.length, 0);
  h.setToolkit("gong");
  const connections = await h.service.connections(1n);
  assert.equal(connections.length, 6);
  assert.deepEqual(
    connections.map((item) => item.provider),
    ["salesforce", "hubspot", "gmail", "outlook", "notion", "googledrive"],
  );
  await h.service.disconnect(1n, "gong");
  assert.deepEqual(h.revoked, ["account-one"]);
});

test("the same internal account ID cannot discover another issuer's connections", async (t) => {
  const staging = fixture(t, "https://staging-api.savvycopilot.com");
  const production = fixture(t, "https://api.savvycopilot.com");
  await staging.service.connections(1n);
  const stagingUser = staging.calls[0].user;
  production.client.connectedAccounts.list = async (query) => {
    production.calls.push({ user: query.userIds[0] });
    return {
      items:
        query.userIds[0] === stagingUser
          ? [
              {
                id: "staging-account",
                toolkit: { slug: "hubspot" },
                status: "ACTIVE",
                isDisabled: false,
              },
            ]
          : [],
      nextCursor: null,
    };
  };
  assert.equal(
    (await production.service.connections(1n)).some((item) => item.connected),
    false,
  );
  assert.notEqual(production.calls[0].user, stagingUser);
  await assert.rejects(
    production.service.fetch(1n, {
      provider: "hubspot",
      kind: "company",
      accountId: "staging-account",
      recordId: "record-1",
    }),
    (error: unknown) => error instanceof ApiError && error.status === 403,
  );
  assert.equal(production.proxyCalls.length, 0);
});

test("legacy and foreign-issuer session caches are replaced without reusing their sessions", async (t) => {
  const h = fixture(t);
  h.db.exec(`DROP TABLE composio_sessions;
    CREATE TABLE composio_sessions(account_id INTEGER PRIMARY KEY REFERENCES accounts(id),session_id TEXT NOT NULL UNIQUE);
    INSERT INTO composio_sessions(account_id,session_id) VALUES(1,'legacy-session');`);
  migrateService(h.db);
  assert.equal(
    h.db
      .prepare("SELECT user_id FROM composio_sessions WHERE account_id=1")
      .pluck()
      .get(),
    "",
  );
  await h.service.search(1n, {
    provider: "hubspot",
    kind: "company",
    accountId: "account-one",
    query: "Acme",
  });
  assert.deepEqual(h.createdUsers, [USER_ONE]);
  assert.deepEqual(h.reusedSessions, []);
  assert.equal(
    h.db
      .prepare("SELECT user_id FROM composio_sessions WHERE account_id=1")
      .pluck()
      .get(),
    USER_ONE,
  );
  await h.service.search(1n, {
    provider: "hubspot",
    kind: "company",
    accountId: "account-one",
    query: "Acme",
  });
  assert.deepEqual(h.reusedSessions, ["session-1"]);
  h.db
    .prepare(
      "UPDATE composio_sessions SET user_id=?,session_id='foreign-session' WHERE account_id=1",
    )
    .run("savvy:another-issuer:1");
  await h.service.search(1n, {
    provider: "hubspot",
    kind: "company",
    accountId: "account-one",
    query: "Acme",
  });
  assert.deepEqual(h.createdUsers, [USER_ONE, USER_ONE]);
  assert.deepEqual(h.reusedSessions, ["session-1"]);
  migrateService(h.db);
  assert.equal(
    h.db
      .prepare("SELECT user_id FROM composio_sessions WHERE account_id=1")
      .pluck()
      .get(),
    USER_ONE,
  );
});

for (const [name, secondIssuer] of [
  ["same-issuer requests share the winning cached session", ISSUER],
  [
    "different-issuer requests never reuse a foreign concurrent session",
    "https://staging.savvy.test",
  ],
] as const) {
  test(name, async (t) => {
    const h = fixture(t);
    const template = await h.client.sessions.use();
    const sessions = new Map<
      string,
      { user: string; session: typeof template }
    >();
    const reused: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const services = [
      h.service,
      new ComposioSources(
        {
          config: { issuer: secondIssuer },
          db: h.db,
          clock: () => 1_000n,
        } as unknown as ServiceState,
        "synthetic",
      ),
    ];
    for (const service of services) {
      let expectedUser: string;
      const client = {
        ...h.client,
        connectedAccounts: {
          ...h.client.connectedAccounts,
          list: async (
            query: Parameters<typeof h.client.connectedAccounts.list>[0],
          ) => {
            expectedUser = query.userIds[0];
            return h.client.connectedAccounts.list(query);
          },
        },
        sessions: {
          create: async (user: string) => {
            assert.equal(user, expectedUser);
            const session = {
              ...template,
              sessionId: `concurrent-session-${sessions.size + 1}`,
              proxyExecute: async (
                args: Parameters<typeof template.proxyExecute>[0],
              ) => {
                assert.equal(
                  user,
                  expectedUser,
                  "record request used a foreign session",
                );
                return template.proxyExecute(args);
              },
            };
            sessions.set(session.sessionId, { user, session });
            await gate;
            return session;
          },
          use: async (id: string) => {
            const saved = sessions.get(id);
            assert.ok(saved);
            assert.equal(
              saved.user,
              expectedUser,
              "foreign cached session reused",
            );
            reused.push(id);
            return saved.session;
          },
        },
      };
      (service as unknown as { client: unknown }).client = client;
    }
    const body = {
      provider: "hubspot",
      kind: "company",
      accountId: "account-one",
      query: "Acme",
    };
    const pending = services.map((service) => service.search(1n, body));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const started = sessions.size;
    release();
    const results = await Promise.all(pending);
    assert.equal(started, 2, "both requests must reach uncached creation");
    assert.ok(results.every((result) => result.records[0].title === "Acme"));
    const row = h.db
      .prepare<[], { session_id: string; user_id: string }>(
        "SELECT session_id,user_id FROM composio_sessions WHERE account_id=1",
      )
      .get()!;
    assert.equal(sessions.get(row.session_id)?.user, row.user_id);
    if (secondIssuer === ISSUER) {
      assert.deepEqual(reused, [row.session_id]);
      await services[0].search(1n, body);
      assert.equal(sessions.size, 2);
      assert.deepEqual(reused, [row.session_id, row.session_id]);
    } else assert.deepEqual(reused, []);
  });
}

/** Records each session lookup and the session behind each record request. */
function storedSessions(t: TestContext) {
  const h = fixture(t);
  const lookups: string[] = [];
  const served: string[] = [];
  let generation = 0;
  h.setResponse({ properties: { name: "Acme" } });
  const template = h.client.sessions.use;
  h.client.sessions.use = async (id = "") => {
    lookups.push(id);
    const session = await template();
    const born = generation;
    const requireFresh = () => {
      if (born !== generation) throw new Error("stale handle");
    };
    return {
      ...session,
      sessionId: id,
      authorize: async () => {
        requireFresh();
        return session.authorize();
      },
      proxyExecute: async (args) => {
        requireFresh();
        served.push(id);
        return session.proxyExecute(args);
      },
    };
  };
  const store = (account: bigint, id: string) =>
    h.db
      .prepare(
        "INSERT OR REPLACE INTO composio_sessions(account_id,session_id,user_id) VALUES(?,?,?)",
      )
      .run(account, id, USER_ONE.replace(/1$/, String(account)));
  const read = (account = 1n) =>
    h.service.fetch(account, {
      provider: "hubspot",
      kind: "company",
      accountId: account === 1n ? "account-one" : "account-two",
      recordId: "company-1",
    });
  const disconnect = () => {
    h.client.connectedAccounts.list = async () => ({
      items: [],
      nextCursor: null,
    });
  };
  const expireHandles = () => generation++;
  store(1n, "session-a");
  return { ...h, lookups, served, store, read, disconnect, expireHandles };
}

test("reads make one session lookup but check the connected account every time", async (t) => {
  const h = storedSessions(t);
  await Promise.all([h.read(), h.read(), h.read()]);
  await h.read();
  assert.deepEqual(h.lookups, ["session-a"]);
  assert.equal(h.served.length, 4);
  h.disconnect();
  await assert.rejects(
    h.read(),
    (error: unknown) =>
      error instanceof ApiError && error.code === "sign_in_required",
  );
  assert.equal(h.served.length, 4);
});

test("a stale session handle is replaced", async (t) => {
  const h = storedSessions(t);
  const lookup = h.client.sessions.use;
  await h.read();
  h.expireHandles();
  await assert.rejects(h.read(), /stale handle/);
  await h.read();
  assert.deepEqual(h.lookups, ["session-a", "session-a"]);

  h.store(1n, "session-b");
  h.client.sessions.use = async () => {
    throw new Error("lookup failed");
  };
  await assert.rejects(Promise.all([h.read(), h.read()]), /lookup failed/);
  h.client.sessions.use = lookup;
  await h.read();
  assert.equal(h.served.at(-1), "session-b");

  h.disconnect();
  h.expireHandles();
  await assert.rejects(h.service.connect(1n, "hubspot"), /stale handle/);
  await h.service.connect(1n, "hubspot");
});

test("a stuck session lookup does not hold up later reads", async (t) => {
  const h = storedSessions(t);
  const lookup = h.client.sessions.use;
  Object.assign(h.client.sessions, {
    use: (_id: string, _options: unknown, request: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        const { signal } = request;
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  });
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stuck = h.read().catch((error: Error) => error.name);
  await turn();
  t.mock.timers.tick(10_000);
  assert.equal(await Promise.race([stuck, turn()]), "TimeoutError");
  h.client.sessions.use = lookup;
  await h.read();
});

test("a kept session handle serves only the identity its row is stored for", async (t) => {
  const h = storedSessions(t);
  h.store(2n, "session-b");
  for (const account of [1n, 2n, 1n, 2n]) await h.read(account);
  const served = ["session-a", "session-b", "session-a", "session-b"];
  assert.deepEqual(h.served, served);
  assert.deepEqual(h.lookups, ["session-a", "session-b"]);
  h.db
    .prepare(
      "UPDATE composio_sessions SET user_id='savvy:another-issuer:1' WHERE account_id=1",
    )
    .run();
  await h.read();
  assert.deepEqual(h.createdUsers, [USER_ONE]);
  assert.deepEqual(h.served, served);
});

test("only the newest 1000 session handles are kept", async (t) => {
  const h = storedSessions(t);
  const add = h.db.prepare(
    "INSERT OR IGNORE INTO accounts(id,issuer,subject,created_at_ms) VALUES(?,'test',?,0)",
  );
  for (let account = 1n; account <= 1001n; account++) {
    add.run(account, `subject-${account}`);
    h.store(account, `session-${account}`);
    await h.read(account);
  }
  await h.read(1001n);
  assert.equal(h.lookups.length, 1001);
  await h.read(1n);
  assert.equal(h.lookups.at(-1), "session-1");
});

test("Salesforce reads use the configured API base and retain record links", async (t) => {
  const h = fixture(t);
  const noteText = "<p>Security review on Friday</p>";
  let noteUrl =
    "https://temp.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/note";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), noteUrl);
    return new Response(noteText);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const session = await h.client.sessions.use();
  const execute = session.proxyExecute;
  session.proxyExecute = async (args) => {
    const result = await execute(args);
    return args.endpoint.endsWith("/Content")
      ? {
          ...result,
          data: null,
          binaryData: { url: noteUrl, size: Buffer.byteLength(noteText) },
        }
      : result;
  };
  const accounts = h.client.connectedAccounts.list;
  h.client.connectedAccounts.list = async (query) => {
    const result = await accounts(query);
    return {
      ...result,
      items: result.items.map((item) => ({
        ...item,
        data: { scope: "", subdomain: "acme.my" },
      })),
    };
  };
  for (const [kind, object] of [
    ["account", "Account"],
    ["opportunity", "Opportunity"],
    ["note", "ContentNote"],
  ]) {
    h.setResponse(({ endpoint }: { endpoint: string }) => {
      assert.ok(
        endpoint === "/query" ||
          endpoint === `/sobjects/${object}/record-1` ||
          (kind === "note" &&
            endpoint === "/sobjects/ContentNote/record-1/Content"),
      );
      if (endpoint.endsWith("/Content")) return null;
      return endpoint === "/query"
        ? {
            records: [
              { Id: "record-1", [kind === "note" ? "Title" : "Name"]: "Acme" },
            ],
          }
        : {
            Name: "Acme",
            Description: "Security review on Friday",
            Content:
              "/services/data/v67.0/sobjects/ContentNote/record-1/Content",
            LastModifiedDate: "2026-10-24T12:00:00Z",
          };
    });
    const found = await h.service.search(1n, {
      provider: "salesforce",
      kind,
      accountId: "account-one",
      query: "Acme",
    });
    assert.equal(found.records[0].title, "Acme");
    const source = await h.service.fetch(1n, found.records[0]);
    assert.match(source.content, /Security review on Friday/);
    assert.doesNotMatch(source.content, /<p>|\uFFFD/);
    assert.equal(source.url, "https://acme.my.salesforce.com/record-1");
  }
  noteUrl = "https://r2.cloudflarestorage.com.evil.test/note";
  await assert.rejects(
    h.service.fetch(1n, {
      provider: "salesforce",
      kind: "note",
      accountId: "account-one",
      recordId: "record-1",
    }),
    (error: unknown) =>
      error instanceof ApiError && error.code === "provider_unavailable",
  );
});

test("CRM, mail, page and Drive adapters retain provider text", async (t) => {
  const h = fixture(t);
  const cases = [
    {
      provider: "salesforce",
      kind: "account",
      text: "Renewal in October",
      response: () => ({ Name: "Acme", Description: "Renewal in October" }),
    },
    {
      provider: "gmail",
      kind: "thread",
      text: "Budget approved",
      response: () => ({
        messages: [
          {
            internalDate: "1790000000000",
            payload: {
              headers: [{ name: "Subject", value: "Renewal" }],
              mimeType: "text/plain",
              body: { data: Buffer.from("Budget approved").toString("base64") },
            },
          },
        ],
      }),
    },
    {
      provider: "outlook",
      kind: "thread",
      text: "Legal signed",
      response: () => ({
        value: [
          { subject: "Renewal", body: { content: "<p>Legal signed</p>" } },
        ],
      }),
    },
    {
      provider: "notion",
      kind: "page",
      text: "Implementation starts Monday",
      response: ({ endpoint }: { endpoint: string }) =>
        endpoint.includes("/children")
          ? {
              results: [
                {
                  type: "paragraph",
                  paragraph: {
                    rich_text: [{ plain_text: "Implementation starts Monday" }],
                  },
                },
              ],
              next_cursor: null,
            }
          : {
              properties: { Name: { title: [{ plain_text: "Plan" }] } },
              url: "https://notion.so/plan",
            },
    },
    {
      provider: "googledrive",
      kind: "document",
      text: "Customer playbook",
      response: ({ endpoint }: { endpoint: string }) =>
        endpoint.endsWith("/files/record-1") &&
        h.proxyCalls.at(-1)?.parameters &&
        JSON.stringify(h.proxyCalls.at(-1)?.parameters).includes("alt")
          ? "Customer playbook"
          : {
              name: "Playbook",
              mimeType: "text/plain",
              webViewLink: "https://drive.google.com/file/record-1",
            },
    },
  ] as const;
  for (const item of cases) {
    h.setResponse(item.response);
    const result = await h.service.fetch(1n, {
      provider: item.provider,
      kind: item.kind,
      accountId: "account-one",
      recordId: "record-1",
    });
    assert.match(result.content, new RegExp(item.text));
  }
});

const encoded = (text: string) => ({
  data: Buffer.from(text).toString("base64url"),
});
const part = (mimeType: string, text: string) => ({
  mimeType,
  body: encoded(text),
});
/** Imports a thread or note and returns the text below its title and link. */
async function imported(
  h: ReturnType<typeof fixture>,
  provider: string,
  response: unknown,
) {
  h.setResponse(response);
  const { content } = await h.service.fetch(1n, {
    provider,
    kind: provider === "hubspot" ? "note" : "thread",
    accountId: "account-one",
    recordId: "record-1",
  });
  return content.split("\n\n").slice(2).join("\n\n");
}

test("HTML mail and notes are saved as readable text", async (t) => {
  const h = fixture(t);
  const html = `<html><head><title>Mail</title>
    <style type="text/css"><!-- P {margin-top:0;} --></style></head>
    <body><!--[if mso]>Office only<![endif]--><script>track("x > y")</script>
    <div title="a > b">Legal&nbsp;signed
      today</div><div>Second <b>line</b><br>Caf&eacute; &#8364;5&#x21; &lt;ok&gt; R&D</div>
    <table><tr><td>Price</td><td>24,000</td></tr></table>
    <pre>1. Sign
2. Pay</pre><font color="red>Bye</font></body></html>`;
  const text =
    "Legal signed today\n\nSecond line\nCaf\u00e9 \u20ac5! <ok> R&D\n\n" +
    "Price 24,000\n\n1. Sign\n2. Pay\n\nBye";
  assert.equal(
    await imported(h, "outlook", {
      value: [{ body: { contentType: "html", content: html } }],
    }),
    text,
  );
  assert.equal(
    await imported(h, "gmail", {
      messages: [{ payload: part("text/html", html) }],
    }),
    text,
  );
  assert.equal(
    await imported(h, "hubspot", { properties: { hs_note_body: html } }),
    `**hs_note_body:** ${text}`,
  );
  const plain = "Reply to Maya <maya@example.test>\nby Friday";
  assert.equal(
    await imported(h, "outlook", {
      value: [{ body: { contentType: "text", content: plain } }],
    }),
    plain,
  );
});

test("HTML that never ends cannot hold up the service", async (t) => {
  const h = fixture(t);
  const many = (text: string) => text.repeat(60_000);
  for (const [name, html] of Object.entries({
    bracket: many("<"),
    tag: many("<a "),
    declaration: many("<!"),
    comment: many("<!--"),
    preformatted: many("<pre>"),
    style: many("<style>"),
    "end of a style": `<style>${many("</style")}`,
    "space in a tag": `<br${many(" ")}`,
  })) {
    const started = performance.now();
    await imported(h, "outlook", {
      value: [{ body: { content: "kept" } }, { body: { content: html } }],
    });
    // Milliseconds, or many seconds if each "<" makes it scan the rest again.
    assert.ok(performance.now() - started < 1000, name);
  }
});

test("a Gmail message keeps all its text parts in order, one version of each", async (t) => {
  const h = fixture(t);
  const attachment = {
    mimeType: "application/pdf",
    filename: "quote.pdf",
    body: { attachmentId: "attachment-1" },
  };
  const alternative = (...parts: object[]) => ({
    mimeType: "multipart/alternative",
    parts,
  });
  for (const [parts, text] of [
    [
      [part("text/plain", "Before"), attachment, part("text/plain", "After")],
      "Before\n\nAfter",
    ],
    [
      [
        alternative(
          part("text/html", "<p>Budget approved, as HTML</p>"),
          part("text/plain", "Budget approved"),
        ),
        part("text/plain", "-- list footer"),
      ],
      "Budget approved\n\n-- list footer",
    ],
    [
      [
        alternative(part("text/plain", " "), {
          mimeType: "multipart/related",
          parts: [part("text/html", "<p>Only as HTML</p>"), attachment],
        }),
      ],
      "Only as HTML",
    ],
  ] as const)
    assert.equal(
      await imported(h, "gmail", {
        messages: [{ payload: { mimeType: "multipart/mixed", parts } }],
      }),
      text,
    );
});

test("a mail thread keeps a message without text and is refused only without any", async (t) => {
  const h = fixture(t);
  const empty = {
    gmail: { payload: { mimeType: "application/pdf", body: { size: 9 } } },
    outlook: { body: { contentType: "html", content: "<div><br></div>" } },
  };
  const approved = {
    gmail: { payload: part("text/plain", "Budget approved") },
    outlook: { body: { contentType: "html", content: "Budget approved" } },
  };
  for (const provider of ["gmail", "outlook"] as const) {
    const list = provider === "gmail" ? "messages" : "value";
    assert.equal(
      await imported(h, provider, {
        [list]: [approved[provider], empty[provider]],
      }),
      "Budget approved\n\n---\n\n(no text)",
    );
    await assert.rejects(imported(h, provider, { [list]: [empty[provider]] }), {
      status: 422,
      message: "record has no supported text",
    });
  }
});

test("a title over 200 characters is cut for the list and kept in the copy", async (t) => {
  const h = fixture(t);
  const long = `Acme ${"x".repeat(194)}\u{1f600} and the rest`;
  h.setResponse(({ endpoint }: { endpoint: string }) => {
    const page = {
      id: "page-1",
      properties: { Name: { title: [{ plain_text: long }] } },
      url: "https://notion.so/page-1",
    };
    if (endpoint === "/v1/search") return { results: [page] };
    return endpoint.includes("/blocks/")
      ? {
          results: [
            { type: "quote", quote: { rich_text: [{ plain_text: "Hello" }] } },
          ],
        }
      : page;
  });
  const { records } = await h.service.search(1n, {
    provider: "notion",
    kind: "page",
    accountId: "account-one",
    query: "Acme",
  });
  const source = await h.service.fetch(1n, records[0]);
  // Half an emoji would make the whole answer unreadable for the desktop.
  assert.equal(records[0].title, `Acme ${"x".repeat(194)}`);
  assert.equal(source.title, records[0].title);
  assert.ok(source.content.startsWith(`# ${long}\n`));
});

test("Drive download stops at the source limit without a content-length header", async (t) => {
  const h = fixture(t);
  const session = await h.client.sessions.use();
  session.proxyExecute = async (args) => {
    const download = JSON.stringify(args.parameters).includes('"alt"');
    return {
      status: 200,
      data: download
        ? {}
        : {
            name: "Playbook",
            mimeType: "text/plain",
            webViewLink: "https://drive.google.com/file/record-1",
          },
      binaryData: download
        ? { size: 0, url: "https://files.composio.dev/test" }
        : undefined,
    };
  };
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(SOURCE_LIMIT));
            controller.enqueue(new Uint8Array(1));
            controller.close();
          },
        }),
      ),
  );
  await assert.rejects(
    h.service.fetch(1n, {
      provider: "googledrive",
      kind: "document",
      accountId: "account-one",
      recordId: "record-1",
    }),
    (error: unknown) =>
      error instanceof ApiError && error.code === "context_too_large",
  );
});

test("a refused document download is closed, since no deadline is left to do it", async (t) => {
  const h = await fixture(t);
  const session = await h.client.sessions.use();
  const execute = session.proxyExecute;
  let refusal: ResponseInit = {};
  session.proxyExecute = async (args) => ({
    ...(await execute(args)),
    ...(args.endpoint.startsWith("/files/record-1/export") && {
      binaryData: { size: 0, url: "https://files.composio.dev/test" },
    }),
  });
  h.setResponse(() => ({
    id: "record-1",
    name: "Notes",
    mimeType: "application/vnd.google-apps.document",
  }));
  let closed = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        new ReadableStream({ cancel: () => void closed++ }),
        refusal,
      ),
  );
  for (refusal of [
    { status: 403 },
    { headers: { "content-length": String(SOURCE_LIMIT + 1) } },
  ])
    await assert.rejects(
      h.service.fetch(1n, {
        provider: "googledrive",
        kind: "document",
        accountId: "account-one",
        recordId: "record-1",
      }),
      { code: "provider_unavailable" },
    );
  assert.equal(closed, 2);
});
