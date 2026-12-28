import { Composio } from "@composio/core";
import { createHash } from "node:crypto";
import sourceProviders from "./source-providers.json" with { type: "json" };
import type { ServiceState } from "./state.js";
import { withDeadline } from "./deadline.js";
import { ApiError, errorName, readLimited } from "./errors.js";
import { reserveAttempt } from "./billing.js";

export const SOURCE_LIMIT = 256 * 1024;
// single source of truth for the provider list, shared with the desktop UI
// (bundled at build time) and the native filename allowlist (include_str!)
const CATALOG: {
  id: string;
  label: string;
  connectable: boolean;
  kinds: string[];
}[] = sourceProviders;
export const PROVIDERS = CATALOG.filter((entry) => entry.connectable).map(
  (entry) => entry.id,
);
const KNOWN_PROVIDERS = CATALOG.map((entry) => entry.id);
export type Provider = (typeof KNOWN_PROVIDERS)[number];
const KINDS: Record<string, readonly string[]> = Object.fromEntries(
  CATALOG.map((entry) => [entry.id, entry.kinds]),
);

/** One below the six connections that a request to a Worker may have waiting at once. */
const NOTION_READS_AT_ONCE = 5;

type RecordPreview = {
  provider: Provider;
  kind: string;
  accountId: string;
  recordId: string;
  title: string;
  url: string;
  modifiedAt: string | null;
};

const READ_SCOPES: Record<string, readonly string[]> = {
  googledrive: [
    "https://www.googleapis.com/auth/drive",
    "https://www.googleapis.com/auth/drive.readonly",
  ],
  gmail: [
    "https://mail.google.com/",
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/gmail.modify",
  ],
  outlook: [
    "mail.read",
    "mail.readwrite",
    "mail.read.shared",
    "mail.readwrite.shared",
  ],
};

function missingReadScope(name: string, data: unknown): boolean {
  const readScopes = READ_SCOPES[name];
  if (!readScopes || !data || typeof data !== "object") return false;
  const scope = (data as Record<string, unknown>).scope;
  return (
    typeof scope === "string" &&
    !scope
      .split(/[\s,]+/)
      .some((value) => readScopes.includes(value.toLowerCase()))
  );
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ApiError(
      "provider_unavailable",
      "connected source returned an unexpected response",
    );
  return value as Record<string, unknown>;
}
function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}
function list(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value))
    throw new ApiError(
      "provider_unavailable",
      "connected source returned an unexpected list",
    );
  return value.map(record);
}
function bounded(value: unknown): Record<string, unknown> {
  const data = record(value);
  if (Buffer.byteLength(JSON.stringify(data)) > 1_048_576)
    throw new ApiError(
      "context_too_large",
      "connected source response is too large",
    );
  return data;
}
function provider(value: unknown): Provider {
  if (!KNOWN_PROVIDERS.includes(value as Provider))
    throw new ApiError(
      "invalid_request",
      "unsupported connected source",
      undefined,
      422,
    );
  return value as Provider;
}
function releasedProvider(value: unknown): Provider {
  const name = provider(value);
  if (name === "gong")
    throw new ApiError(
      "invalid_request",
      "Gong is not available in this release",
      undefined,
      422,
    );
  return name;
}
function kindFor(name: Provider, value: unknown): string {
  if (typeof value !== "string" || !KINDS[name]?.includes(value))
    throw new ApiError(
      "invalid_request",
      "unsupported record type",
      undefined,
      422,
    );
  return value;
}
function input(value: unknown, label: string, max = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new ApiError("invalid_request", `invalid ${label}`, undefined, 422);
  return value.trim();
}
function sourceText(value: string): string {
  if (!value.trim())
    throw new ApiError(
      "invalid_request",
      "record has no supported text",
      undefined,
      422,
    );
  if (Buffer.byteLength(value) > SOURCE_LIMIT)
    throw new ApiError(
      "context_too_large",
      "record exceeds the 256 KiB import limit",
    );
  return value;
}
/** A title for a list. Half an emoji would make the answer unreadable for the app. */
function listTitle(title: string): string {
  return title.slice(0, 200).replace(/[\ud800-\udbff]$/, "");
}
function markdown(title: string, url: string, content: string): string {
  return sourceText(
    `# ${title.replace(/[\r\n]+/g, " ")}\n\nSource: ${url}\n\n${content}`,
  );
}
function textFields(value: Record<string, unknown>): string {
  return Object.entries(value)
    .filter(
      ([key, item]) =>
        !["id", "url", "webViewLink"].includes(key) &&
        (typeof item === "string" || typeof item === "number"),
    )
    .map(([key, item]) => `**${key}:** ${String(item)}`)
    .join("\n\n");
}
// HTML's names for the characters mail uses, each followed by its character.
const ENTITIES = new Map(
  (
    "amp& lt< gt> quot\" apos' nbsp\u00a0 iexcl¡ cent¢ pound£ curren¤ yen¥ " +
    "brvbar¦ sect§ uml¨ copy© ordfª laquo« not¬ shy\u00ad reg® macr¯ deg° " +
    "plusmn± sup2² sup3³ acute´ microµ para¶ middot· cedil¸ sup1¹ ordmº " +
    "raquo» frac14¼ frac12½ frac34¾ iquest¿ AgraveÀ AacuteÁ AcircÂ AtildeÃ " +
    "AumlÄ AringÅ AEligÆ CcedilÇ EgraveÈ EacuteÉ EcircÊ EumlË IgraveÌ " +
    "IacuteÍ IcircÎ IumlÏ ETHÐ NtildeÑ OgraveÒ OacuteÓ OcircÔ OtildeÕ " +
    "OumlÖ times× OslashØ UgraveÙ UacuteÚ UcircÛ UumlÜ YacuteÝ THORNÞ " +
    "szligß agraveà aacuteá acircâ atildeã aumlä aringå aeligæ ccedilç " +
    "egraveè eacuteé ecircê eumlë igraveì iacuteí icircî iumlï ethð " +
    "ntildeñ ograveò oacuteó ocircô otildeõ oumlö divide÷ oslashø ugraveù " +
    "uacuteú ucircû uumlü yacuteý thornþ yumlÿ ndash– mdash— lsquo‘ rsquo’ " +
    "sbquo‚ ldquo“ rdquo” bdquo„ bull• hellip… euro€ trade™ zwnj\u200c " +
    "zwj\u200d"
  )
    .split(" ")
    .map((entry) => [entry.slice(0, -1), entry.slice(-1)]),
);
const BLOCK_TAGS = new Set(
  (
    "address article aside blockquote center dd div dl dt fieldset figcaption " +
    "figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre " +
    "section table tr ul"
  ).split(" "),
);
// Anyone can send a mail, and one slow match would stop the service for everybody.
// So a comment, style or tag that never ends takes the rest of the text: a pattern
// that gave up on it would scan that rest again from every later "<".
const HIDDEN_HTML =
  /<!--[\s\S]*?(?:-->|$)|<(script|style|title)\b(?:[^>]*\/>|[\s\S]*?(?:<\/\1\b[^>]*(?:>|$)|$))/gi;
const SPACE_OR_PRE = /\s+|<pre\b[\s\S]*?(?:<\/pre\b|$)/gi;
const TAG =
  /<\/?([a-z][^\s/>]*)[^>=]*(?:=\s*(?:"[^"]*"|'[^']*')?[^>=]*)*(?:>|$)|<[!?/][^>]*(?:>|$)/gi;
const ENTITY = /&(#\d+|#x[\da-f]+|[a-z][\da-z]*);/gi;

function entityText(name: string): string | undefined {
  if (!name.startsWith("#")) return ENTITIES.get(name);
  const code = Number(name.slice(1).replace(/^x/i, "0x"));
  const valid =
    code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code < 0xe000);
  return valid ? String.fromCodePoint(code) : "\ufffd";
}
/** The text a page or a fragment shows: blocks become paragraphs, breaks lines. */
function cleanHtml(html: string): string {
  return html
    .replace(HIDDEN_HTML, "")
    .replace(SPACE_OR_PRE, (match) => (match.startsWith("<") ? match : " "))
    .replace(TAG, (_tag, name?: string) => {
      const tag = name?.toLowerCase() ?? "";
      if (tag === "br") return "\n";
      if (tag === "td" || tag === "th") return " ";
      return BLOCK_TAGS.has(tag) ? "\n\n" : "";
    })
    .replace(ENTITY, (entity, name: string) => entityText(name) ?? entity)
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
function base64Text(value: string): string {
  return Buffer.from(
    value.replace(/-/g, "+").replace(/_/g, "/"),
    "base64",
  ).toString("utf8");
}
function outlookText(message: Record<string, unknown>): string {
  const { contentType, content } = record(message.body ?? {});
  return contentType === "text" ? str(content) : cleanHtml(str(content));
}
/** A Notion block's own text, or null for a type that has none. */
function notionText(block: Record<string, unknown>): string | null {
  const type = str(block.type);
  const inner = record(block[type] ?? {});
  const rich = list(inner.rich_text ?? [])
    .map((part) => str(part.plain_text))
    .join("");
  if (rich) return rich;
  if (type === "table_row")
    return (Array.isArray(inner.cells) ? inner.cells : [])
      .map((cell) =>
        list(cell)
          .map((part) => str(part.plain_text))
          .join(""),
      )
      .join(" | ");
  if (
    !Array.isArray(inner.rich_text) &&
    !["paragraph", "divider", "table"].includes(type)
  )
    throw new ApiError(
      "invalid_request",
      `unsupported Notion block: ${type}`,
      undefined,
      422,
    );
  return null;
}
/** Blocks of a Notion page that take one request: up to 100 below the page or a block. */
type NotionPart = { id: string; depth: number; cursor: string };
/** What is known of a Notion page, in its order. */
type NotionItem = { text: string | null } | NotionPart | { refusal: unknown };

/** The lines and unread parts of a Notion page, up to the first refusal in it. */
function notionProgress(page: NotionItem[]) {
  const lines: string[] = [];
  const unread: NotionPart[] = [];
  let refusal: unknown;
  let blocks = 0;
  for (const item of page) {
    if ("id" in item) unread.push(item);
    else if ("refusal" in item) refusal = item.refusal;
    else if (++blocks > 200)
      refusal = new ApiError("context_too_large", "page has too many blocks");
    else if (item.text !== null) lines.push(item.text);
    if (refusal) break;
  }
  return { lines, unread, refusal };
}
/** A thread's messages. One without text, such as a lone attachment, is marked. */
function threadText(messages: string[]): string {
  if (!messages.some((text) => text.trim())) return "";
  return messages
    .map((text) => (text.trim() ? text : "(no text)"))
    .join("\n\n---\n\n");
}
/** A message's text: its parts in order, but only one version of an alternative. */
function gmailText(part: Record<string, unknown>): string {
  if (Array.isArray(part.parts) && part.parts.length) {
    const parts = list(part.parts)
      .map((item) => ({ type: item.mimeType, text: gmailText(item) }))
      .filter(({ text }) => text.trim());
    if (part.mimeType !== "multipart/alternative")
      return parts.map(({ text }) => text).join("\n\n");
    const plain = parts.find(({ type }) => type === "text/plain");
    return (plain ?? parts[0])?.text ?? "";
  }
  const text = base64Text(str(record(part.body ?? {}).data));
  if (part.mimeType === "text/html") return cleanHtml(text);
  return part.mimeType === "text/plain" ? text : "";
}

/** About 5 MB of session handles. An evicted one costs its account one lookup. */
const MAX_HANDLES = 1000;

export class ComposioSources {
  private client: Composio;
  private handles = new Map<string, ReturnType<Composio["sessions"]["use"]>>();
  constructor(
    private state: ServiceState,
    apiKey: string,
  ) {
    // Usage events repeat Composio's error text, which may quote a customer's records.
    this.client = new Composio({
      apiKey,
      allowTracking: false,
      disableVersionCheck: true,
    });
  }
  private user(account: bigint) {
    const issuer = createHash("sha256")
      .update(this.state.config.issuer)
      .digest("hex");
    return `savvy:${issuer}:${account}`;
  }
  private limit(account: bigint, action: string, count: bigint) {
    this.state.db
      .transaction(() =>
        reserveAttempt(
          this.state.db,
          account,
          `composio:${action}`,
          this.state.clock(),
          60_000n,
          count,
        ),
      )
      .immediate();
  }
  /**
   * The handle for a stored session. Calls through it send only the session ID, and
   * Composio applies the session's toolkits and picks the connected account each time,
   * so one lookup serves every read. A failed lookup or call drops the handle.
   */
  private reopen(id: string) {
    const kept = this.handles.get(id);
    if (kept) return kept;
    // Reads that arrive together share this lookup. It ends before the 15 seconds the
    // desktop waits, so a stuck one cannot also hold up the reads that follow.
    const handle = withDeadline(10_000, (signal) =>
      this.client.sessions.use(id, undefined, { signal }),
    );
    if (this.handles.size >= MAX_HANDLES)
      this.handles.delete(this.handles.keys().next().value!);
    this.handles.set(id, handle);
    handle.catch(() => this.handles.delete(id));
    return handle;
  }
  private async session(account: bigint) {
    const user = this.user(account);
    const row = this.state.db
      .prepare<[bigint, string], { session_id: string }>(
        "SELECT session_id FROM composio_sessions WHERE account_id=? AND user_id=?",
      )
      .get(account, user);
    if (row) return this.reopen(row.session_id);
    // shortcut: Composio disables proxy reads with a tool list; use session.execute
    // once the project key can list and execute tools. Search/fetch fix the read endpoints.
    const session = await this.client.sessions.create(user, {
      toolkits: [...PROVIDERS],
      manageConnections: false,
      sandbox: { enable: false },
      multiAccount: { enable: false },
    });
    this.state.db
      .prepare(
        `INSERT INTO composio_sessions(account_id,session_id,user_id) VALUES(?,?,?)
         ON CONFLICT(account_id) DO UPDATE SET session_id=excluded.session_id,user_id=excluded.user_id
         WHERE composio_sessions.user_id<>excluded.user_id`,
      )
      .run(account, session.sessionId, user);
    const saved = this.state.db
      .prepare<[bigint, string], { session_id: string }>(
        "SELECT session_id FROM composio_sessions WHERE account_id=? AND user_id=?",
      )
      .get(account, user);
    return !saved || saved.session_id === session.sessionId
      ? session
      : this.reopen(saved.session_id);
  }
  private async accounts(account: bigint, name?: Provider, activeOnly = true) {
    const items = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const result = await this.client.connectedAccounts.list({
        userIds: [this.user(account)],
        toolkitSlugs: name ? [name] : [...PROVIDERS],
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      items.push(
        ...result.items.filter(
          (item) =>
            (!activeOnly ||
              (item.status === "ACTIVE" &&
                !item.isDisabled &&
                !missingReadScope(item.toolkit.slug, item.data))) &&
            (!name || item.toolkit.slug === name) &&
            KNOWN_PROVIDERS.includes(item.toolkit.slug as Provider),
        ),
      );
      cursor = result.nextCursor ?? undefined;
      if (items.length > 100 || (cursor && seen.has(cursor)))
        throw new ApiError(
          "provider_unavailable",
          "connected account pagination failed",
        );
      if (cursor) seen.add(cursor);
    } while (cursor);
    return items;
  }
  async connections(account: bigint) {
    this.limit(account, "connections", 120n);
    const accounts = await this.accounts(account, undefined, false);
    return PROVIDERS.map((name) => {
      const connection =
        accounts.find(
          (item) =>
            item.toolkit.slug === name &&
            item.status === "ACTIVE" &&
            !item.isDisabled &&
            !missingReadScope(item.toolkit.slug, item.data),
        ) ??
        accounts.find(
          (item) => item.toolkit.slug === name && item.status !== "REVOKED",
        );
      return {
        provider: name,
        accountId:
          connection?.status === "ACTIVE" &&
          !connection.isDisabled &&
          !missingReadScope(connection.toolkit.slug, connection.data)
            ? connection.id
            : null,
        connected:
          connection?.status === "ACTIVE" &&
          !connection.isDisabled &&
          !missingReadScope(connection.toolkit.slug, connection.data),
        status:
          connection?.status === "ACTIVE" &&
          missingReadScope(connection.toolkit.slug, connection.data)
            ? "PERMISSION_REQUIRED"
            : (connection?.status ?? "DISCONNECTED"),
      };
    });
  }
  async connect(account: bigint, rawProvider: unknown) {
    this.limit(account, "connect", 10n);
    const name = releasedProvider(rawProvider);
    for (const item of await this.accounts(account, name, false)) {
      if (item.status === "ACTIVE" && missingReadScope(name, item.data))
        await this.client.connectedAccounts.revoke(item.id);
      else if (item.status === "ACTIVE")
        throw new ApiError(
          "invalid_request",
          "disconnect the existing account first",
          undefined,
          409,
        );
      if (item.status !== "REVOKED")
        await this.client.connectedAccounts.delete(item.id);
    }
    const session = await this.session(account);
    const link = await session.authorize(name).catch((error: unknown) => {
      this.handles.delete(session.sessionId);
      throw error;
    });
    if (!link.redirectUrl?.startsWith("https://"))
      throw new ApiError(
        "provider_unavailable",
        "connection link is unavailable",
      );
    return { url: link.redirectUrl };
  }
  async disconnect(account: bigint, rawProvider: unknown) {
    this.limit(account, "disconnect", 10n);
    const name = provider(rawProvider);
    for (const item of await this.accounts(account, name, false))
      if (item.status === "ACTIVE")
        await this.client.connectedAccounts.revoke(item.id);
      else if (item.status !== "REVOKED")
        await this.client.connectedAccounts.delete(item.id);
    return { connected: false };
  }
  private async active(account: bigint, name: Provider, accountId: string) {
    const accounts = await this.accounts(account, name);
    if (
      accounts.length !== 1 ||
      accounts[0].id !== accountId ||
      accounts[0].toolkit.slug !== name
    )
      throw new ApiError(
        "sign_in_required",
        "connected account is no longer available",
        undefined,
        403,
      );
    return accounts[0];
  }
  private async proxy(
    account: bigint,
    name: Provider,
    endpoint: string,
    method: "GET" | "POST",
    parameters?: Array<{
      in: "query" | "header";
      name: string;
      value: string | number;
    }>,
    body?: unknown,
  ) {
    const request = {
      toolkit: name,
      endpoint,
      method,
      ...(parameters || name === "notion"
        ? {
            parameters: [
              ...(parameters ?? []),
              ...(name === "notion"
                ? [
                    {
                      in: "header" as const,
                      name: "Notion-Version",
                      value: "2022-06-28",
                    },
                  ]
                : []),
            ],
          }
        : {}),
      ...(body ? { body } : {}),
    };
    const session = await this.session(account);
    const result = await session
      .proxyExecute(request)
      .catch((error: unknown) => {
        this.handles.delete(session.sessionId);
        throw error;
      });
    if (result.status === 429)
      throw new ApiError("rate_limited", "connected source is rate limited");
    if (result.status < 200 || result.status >= 300)
      throw new ApiError(
        "provider_unavailable",
        `connected source returned ${result.status}`,
      );
    if (result.binaryData) {
      if (result.binaryData.size > SOURCE_LIMIT)
        throw new ApiError(
          "context_too_large",
          "record exceeds the 256 KiB import limit",
        );
      const url = new URL(result.binaryData.url);
      if (
        url.protocol !== "https:" ||
        !/(?:^|\.)(?:amazonaws\.com|composio\.dev|googleapis\.com|r2\.cloudflarestorage\.com)$/.test(
          url.hostname,
        )
      )
        throw new ApiError(
          "provider_unavailable",
          "connected source returned an unsafe download URL",
        );
      const bytes = await withDeadline(15_000, async (signal) => {
        const response = await fetch(url, { redirect: "manual", signal });
        if (
          !response.ok ||
          !response.body ||
          Number(response.headers.get("content-length") ?? 0) > SOURCE_LIMIT
        ) {
          // The deadline ends with this call, so nothing else would close it.
          await response.body?.cancel().catch(() => {});
          throw new ApiError(
            "provider_unavailable",
            "connected document download failed",
          );
        }
        return readLimited(
          response,
          SOURCE_LIMIT,
          new ApiError(
            "context_too_large",
            "record exceeds the 256 KiB import limit",
          ),
        );
      });
      return {
        text: new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: false,
        }).decode(bytes),
      };
    }
    if (typeof result.data === "string")
      return { text: sourceText(result.data) };
    return bounded(result.data);
  }
  async search(account: bigint, body: Record<string, unknown>) {
    this.limit(account, "search", 60n);
    const name = releasedProvider(body.provider),
      kind = kindFor(name, body.kind);
    const query = input(body.query, "search", 120);
    const cursor = body.cursor == null ? "" : input(body.cursor, "cursor", 512);
    const accountId = input(body.accountId, "account", 120);
    await this.active(account, name, accountId);
    let data: Record<string, unknown>;
    const offset = cursor && name === "salesforce" ? Number(cursor) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1980)
      throw new ApiError(
        "invalid_request",
        "invalid search cursor",
        undefined,
        422,
      );
    if (name === "salesforce") {
      const object = {
        account: "Account",
        opportunity: "Opportunity",
        note: "ContentNote",
      }[kind]!;
      const term = query.replace(/[\\']/g, "\\$&").replace(/[%_]/g, "\\$&");
      const field = kind === "note" ? "Title" : "Name";
      data = await this.proxy(account, name, "/query", "GET", [
        {
          in: "query",
          name: "q",
          value: `SELECT Id,${field},LastModifiedDate FROM ${object} WHERE ${field} LIKE '%${term}%' ORDER BY LastModifiedDate DESC LIMIT 20 OFFSET ${offset}`,
        },
      ]);
    } else if (name === "hubspot") {
      const object = { company: "companies", deal: "deals", note: "notes" }[
        kind
      ]!;
      data = await this.proxy(
        account,
        name,
        `/crm/v3/objects/${object}/search`,
        "POST",
        undefined,
        {
          query,
          limit: 20,
          ...(kind === "note" ? { properties: ["hs_note_body"] } : {}),
          ...(cursor ? { after: cursor } : {}),
        },
      );
    } else if (name === "gong") {
      data = await this.proxy(
        account,
        name,
        "/v2/calls/extensive",
        "POST",
        undefined,
        {
          filter: {
            fromDateTime: new Date(Date.now() - 365 * 86_400_000).toISOString(),
          },
          ...(cursor ? { cursor } : {}),
        },
      );
    } else if (name === "gmail") {
      data = await this.proxy(
        account,
        name,
        "/gmail/v1/users/me/threads",
        "GET",
        [
          { in: "query", name: "q", value: query },
          { in: "query", name: "maxResults", value: 20 },
          ...(cursor
            ? [{ in: "query" as const, name: "pageToken", value: cursor }]
            : []),
        ],
      );
    } else if (name === "outlook") {
      data = await this.proxy(account, name, "/v1.0/me/messages", "GET", [
        {
          in: "query",
          name: "$search",
          value: `"${query.replaceAll('"', "")}"`,
        },
        { in: "query", name: "$top", value: 20 },
        // Graph refuses $skip together with $search.
        ...(cursor
          ? [{ in: "query" as const, name: "$skiptoken", value: cursor }]
          : []),
      ]);
    } else if (name === "notion") {
      data = await this.proxy(account, name, "/v1/search", "POST", undefined, {
        query,
        filter: { property: "object", value: "page" },
        page_size: 20,
        ...(cursor ? { start_cursor: cursor } : {}),
      });
    } else {
      const escaped = query.replace(/[\\']/g, "\\$&");
      data = await this.proxy(account, name, "/files", "GET", [
        {
          in: "query",
          name: "q",
          value: `name contains '${escaped}' and trashed = false`,
        },
        {
          in: "query",
          name: "fields",
          value:
            "nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink,size)",
        },
        { in: "query", name: "pageSize", value: 20 },
        ...(cursor
          ? [{ in: "query" as const, name: "pageToken", value: cursor }]
          : []),
      ]);
    }
    const items = list(
      (name === "gong" ? data.calls : undefined) ??
        data.records ??
        data.results ??
        data.calls ??
        data.threads ??
        (name === "gmail" && data.resultSizeEstimate === 0 ? [] : undefined) ??
        data.files ??
        data.value,
    );
    const records: RecordPreview[] = items.slice(0, 100).flatMap((item) => {
      const props =
        item.properties && typeof item.properties === "object"
          ? record(item.properties)
          : item;
      const metadata =
        item.metaData && typeof item.metaData === "object"
          ? record(item.metaData)
          : item;
      const id = str(item.Id ?? item.id ?? metadata.id);
      const notionTitle =
        name === "notion"
          ? Object.values(props)
              .flatMap((value) =>
                Array.isArray(record(value).title)
                  ? list(record(value).title).map((part) =>
                      str(part.plain_text),
                    )
                  : [],
              )
              .join("")
          : "";
      const noteTitle =
        typeof props.hs_note_body === "string"
          ? cleanHtml(props.hs_note_body).replace(/\s+/g, " ").trim()
          : "";
      const title = str(
        notionTitle ||
          (item.Name ??
            item.Title ??
            item.title ??
            metadata.title ??
            item.name ??
            item.subject ??
            props.name ??
            props.dealname ??
            (noteTitle || undefined) ??
            (typeof item.snippet === "string"
              ? cleanHtml(item.snippet)
              : item.snippet)),
        "Untitled",
      );
      if (
        ["gong", "notion"].includes(name) &&
        !title.toLowerCase().includes(query.toLowerCase())
      )
        return [];
      if (
        !id ||
        (name === "googledrive" &&
          ![
            "text/plain",
            "text/markdown",
            "application/vnd.google-apps.document",
          ].includes(str(item.mimeType)))
      )
        return [];
      return [
        {
          provider: name,
          kind,
          accountId,
          recordId: name === "outlook" ? str(item.conversationId, id) : id,
          title: listTitle(title),
          url: str(
            item.webViewLink ?? item.webLink ?? item.url ?? metadata.url,
            "",
          ),
          modifiedAt:
            str(
              item.modifiedTime ??
                metadata.started ??
                item.last_edited_time ??
                item.LastModifiedDate ??
                item.updatedAt ??
                item.lastModifiedDateTime,
            ) || null,
        },
      ];
    });
    const paging =
      data.paging && typeof data.paging === "object" ? record(data.paging) : {};
    const next =
      paging.next && typeof paging.next === "object"
        ? record(paging.next).after
        : undefined;
    // Microsoft Graph gives a link to the next page; only its token is new.
    const graphCursor = new URLSearchParams(
      str(data["@odata.nextLink"]).split("?")[1],
    ).get("$skiptoken");
    const gongCursor =
      data.records &&
      typeof data.records === "object" &&
      !Array.isArray(data.records)
        ? record(data.records).cursor
        : undefined;
    return {
      records: [
        ...new Map(records.map((item) => [item.recordId, item])).values(),
      ],
      nextCursor:
        name === "salesforce"
          ? items.length === 20 && offset < 1980
            ? String(offset + 20)
            : null
          : str(
              data.nextPageToken ??
                data.next_cursor ??
                data.cursor ??
                gongCursor ??
                next ??
                graphCursor,
            ) || null,
    };
  }
  /** Reads one part of a Notion page. A refusal takes its place in the page's order. */
  private async readNotionPart(account: bigint, part: NotionPart) {
    const items: NotionItem[] = [];
    try {
      if (part.depth > 8)
        throw new ApiError(
          "context_too_large",
          "page nesting exceeds the import limit",
        );
      const blocks = await this.proxy(
        account,
        "notion",
        `/v1/blocks/${encodeURIComponent(part.id)}/children`,
        "GET",
        [
          { in: "query", name: "page_size", value: 100 },
          ...(part.cursor
            ? [
                {
                  in: "query" as const,
                  name: "start_cursor",
                  value: part.cursor,
                },
              ]
            : []),
        ],
      );
      for (const block of list(blocks.results)) {
        const item: NotionItem = { text: null };
        items.push(item); // First, because a refused block counts as well.
        item.text = notionText(block);
        if (block.has_children)
          items.push({ id: str(block.id), depth: part.depth + 1, cursor: "" });
      }
      const cursor = str(blocks.next_cursor);
      if (cursor) items.push({ ...part, cursor });
    } catch (refusal) {
      items.push({ refusal });
    }
    return items;
  }
  /**
   * The lines of a Notion page that starts with `page`. Everything indented takes a request
   * of its own, so several are read at once, but the page's order decides what is asked for
   * next and which refusal counts.
   */
  private async notionLines(account: bigint, page: NotionItem[]) {
    const reading = new Map<NotionPart, Promise<void>>();
    for (;;) {
      const { lines, unread, refusal } = notionProgress(page);
      if (!unread.length) {
        if (refusal) throw refusal;
        return lines;
      }
      const next = unread
        .filter((part) => !reading.has(part))
        .slice(0, NOTION_READS_AT_ONCE - reading.size);
      for (const part of next) {
        const read = this.readNotionPart(account, part).then((items) => {
          page.splice(page.indexOf(part), 1, ...items);
          reading.delete(part);
        });
        reading.set(part, read);
      }
      await Promise.race(reading.values());
    }
  }
  async fetch(account: bigint, body: Record<string, unknown>) {
    this.limit(account, "fetch", 30n);
    const name = releasedProvider(body.provider),
      kind = kindFor(name, body.kind);
    const accountId = input(body.accountId, "account", 120);
    const recordId = input(body.recordId, "record", 512);
    const connection = await this.active(account, name, accountId);
    let data: Record<string, unknown>;
    let title = "Untitled",
      url = "",
      modifiedAt: string | null = null,
      content = "";
    if (name === "salesforce") {
      const object = {
        account: "Account",
        opportunity: "Opportunity",
        note: "ContentNote",
      }[kind]!;
      data = await this.proxy(
        account,
        name,
        `/sobjects/${object}/${encodeURIComponent(recordId)}`,
        "GET",
      );
      title = str(data.Name ?? data.Title, title);
      modifiedAt = str(data.LastModifiedDate) || null;
      const subdomain = str(record(connection.data ?? {}).subdomain);
      url = str(
        data.url ?? data.webUrl,
        /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(subdomain) &&
          !["login", "test"].includes(subdomain)
          ? `https://${subdomain}.salesforce.com/${encodeURIComponent(recordId)}`
          : `https://login.salesforce.com/?startURL=${encodeURIComponent(`/${recordId}`)}`,
      );
      if (kind === "note") {
        const note = await this.proxy(
          account,
          name,
          `/sobjects/ContentNote/${encodeURIComponent(recordId)}/Content`,
          "GET",
        );
        content = cleanHtml(sourceText(str(note.text)));
      } else content = textFields(data);
    } else if (name === "hubspot") {
      const object = { company: "companies", deal: "deals", note: "notes" }[
        kind
      ]!;
      const properties = {
        company: "name,description,domain,industry,city,notes_last_updated",
        deal: "dealname,description,amount,dealstage,closedate",
        note: "hs_note_body,hs_timestamp",
      }[kind]!;
      data = await this.proxy(
        account,
        name,
        `/crm/v3/objects/${object}/${encodeURIComponent(recordId)}`,
        "GET",
        [{ in: "query", name: "properties", value: properties }],
      );
      const props = record(data.properties);
      title = str(
        props.name ?? props.dealname,
        kind === "note" ? "HubSpot note" : title,
      );
      modifiedAt = str(data.updatedAt) || null;
      if (typeof props.hs_note_body === "string")
        props.hs_note_body = cleanHtml(props.hs_note_body);
      content = textFields(props);
      url = str(data.url ?? data.webUrl);
    } else if (name === "gong") {
      const details = await this.proxy(
        account,
        name,
        "/v2/calls/extensive",
        "POST",
        undefined,
        { filter: { callIds: [recordId] } },
      );
      const call = list(details.calls)[0];
      if (!call || str(record(call.metaData).id) !== recordId)
        throw new ApiError(
          "provider_unavailable",
          "Gong call metadata is unavailable",
        );
      const metadata = record(call.metaData);
      title = str(metadata.title, "Gong call");
      url = str(metadata.url);
      modifiedAt = str(metadata.started) || null;
      data = await this.proxy(
        account,
        name,
        "/v2/calls/transcript",
        "POST",
        undefined,
        { filter: { callIds: [recordId] } },
      );
      const transcript = list(data.callTranscripts).find(
        (item) => str(item.callId) === recordId,
      );
      if (!transcript)
        throw new ApiError(
          "provider_unavailable",
          "Gong transcript is unavailable",
        );
      content = list(transcript.transcript)
        .map(
          (turn) =>
            `${str(turn.speakerId)}: ${list(turn.sentences)
              .map((sentence) => str(sentence.text))
              .join(" ")}`,
        )
        .join("\n\n");
    } else if (name === "gmail") {
      data = await this.proxy(
        account,
        name,
        `/gmail/v1/users/me/threads/${encodeURIComponent(recordId)}`,
        "GET",
        [{ in: "query", name: "format", value: "full" }],
      );
      const messages = list(data.messages);
      title = str(
        record(messages[0]?.payload ?? {}).headers &&
          list(record(messages[0]?.payload ?? {}).headers).find(
            (h) => str(h.name).toLowerCase() === "subject",
          )?.value,
        "Gmail thread",
      );
      modifiedAt = messages.at(-1)?.internalDate
        ? new Date(Number(messages.at(-1)!.internalDate)).toISOString()
        : null;
      content = sourceText(
        threadText(
          messages.map((message) => gmailText(record(message.payload))),
        ),
      );
      url = `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(recordId)}`;
    } else if (name === "outlook") {
      const safeId = recordId.replaceAll("'", "''");
      data = await this.proxy(account, name, "/v1.0/me/messages", "GET", [
        {
          in: "query",
          name: "$filter",
          value: `conversationId eq '${safeId}'`,
        },
        { in: "query", name: "$top", value: 50 },
      ]);
      const messages = list(data.value);
      title = str(messages[0]?.subject, "Outlook thread");
      modifiedAt = str(messages.at(-1)?.lastModifiedDateTime) || null;
      content = sourceText(threadText(messages.map(outlookText)));
      url = str(messages[0]?.webLink);
      if (data["@odata.nextLink"])
        throw new ApiError(
          "context_too_large",
          "thread has more than 50 messages",
        );
    } else if (name === "notion") {
      // Asked for together. If the blocks are refused, that waits until the page is fine.
      const top = this.readNotionPart(account, {
        id: recordId,
        depth: 0,
        cursor: "",
      });
      data = await this.proxy(
        account,
        name,
        `/v1/pages/${encodeURIComponent(recordId)}`,
        "GET",
      );
      title = str(
        Object.values(record(data.properties ?? {}))
          .flatMap((v) =>
            Array.isArray(record(v).title)
              ? list(record(v).title).map((r) => str(r.plain_text))
              : [],
          )
          .join(""),
        "Notion page",
      );
      modifiedAt = str(data.last_edited_time) || null;
      url = str(data.url);
      const lines = await this.notionLines(account, await top);
      content = sourceText(lines.join("\n\n"));
    } else {
      data = await this.proxy(
        account,
        name,
        `/files/${encodeURIComponent(recordId)}`,
        "GET",
        [
          {
            in: "query",
            name: "fields",
            value: "id,name,mimeType,modifiedTime,webViewLink,size",
          },
        ],
      );
      title = str(data.name, title);
      modifiedAt = str(data.modifiedTime) || null;
      url = str(data.webViewLink);
      const mime = str(data.mimeType);
      if (
        ![
          "text/plain",
          "text/markdown",
          "application/vnd.google-apps.document",
        ].includes(mime)
      )
        throw new ApiError(
          "invalid_request",
          "unsupported Drive document type",
          undefined,
          422,
        );
      if (Number(data.size ?? 0) > SOURCE_LIMIT)
        throw new ApiError(
          "context_too_large",
          "record exceeds the 256 KiB import limit",
        );
      const endpoint =
        mime === "application/vnd.google-apps.document"
          ? `/files/${encodeURIComponent(recordId)}/export`
          : `/files/${encodeURIComponent(recordId)}`;
      const document = await this.proxy(account, name, endpoint, "GET", [
        {
          in: "query",
          name:
            mime === "application/vnd.google-apps.document"
              ? "mimeType"
              : "alt",
          value:
            mime === "application/vnd.google-apps.document"
              ? "text/plain"
              : "media",
        },
      ]);
      content = str(document.text);
    }
    if (url.length > 2048 || (url && !/^https?:\/\//.test(url)))
      throw new ApiError(
        "provider_unavailable",
        "connected source returned invalid metadata",
      );
    return {
      provider: name,
      kind,
      accountId,
      recordId,
      title: listTitle(title),
      url,
      modifiedAt,
      content: markdown(title, url, content),
    };
  }
}

const instances = new WeakMap<ServiceState, ComposioSources>();
export function sources(state: ServiceState): ComposioSources {
  if (!state.config.composioKey)
    throw new ApiError(
      "provider_unavailable",
      "connected sources are not configured",
    );
  let instance = instances.get(state);
  if (!instance) {
    instance = new ComposioSources(state, state.config.composioKey);
    instances.set(state, instance);
  }
  return instance;
}

export async function sourceResult<T>(
  route: string,
  provider: unknown,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const { status, statusCode } = Object(error) as Record<string, unknown>;
    console.error("connected source request failed", {
      route,
      provider: KNOWN_PROVIDERS.find((name) => name === provider),
      error: errorName(error),
      status: [status, statusCode].find((code) => typeof code === "number"),
    });
    throw new ApiError(
      "provider_unavailable",
      "connected source is unavailable",
    );
  }
}
