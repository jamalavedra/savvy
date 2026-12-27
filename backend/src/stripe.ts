import {
  processOrganizationEvent,
  reconcileOrganizationBilling,
  refreshOrganizationForAccount,
} from "./org-stripe-events.js";
import type { ServiceState } from "./state.js";
import { transition } from "./transition.js";
import type { Db } from "./db.js";
import { startDeadline, withDeadline } from "./deadline.js";
import { ApiError, readLimited } from "./errors.js";
import { noteError } from "./recent-errors.js";
import {
  reserveAttempt,
  insertGrant,
  recordUsage,
  max,
  MS_PER_HOUR,
} from "./billing.js";
import {
  validatePrice,
  recoverPrice,
  type Offer,
  type Product,
} from "./catalog.js";
import { randomUUID, createHmac, timingSafeEqual } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

const DAY_MS = 86_400_000n;
const SWEEP_OVERLAP_MS = 3_600_000n;
const EVENT_RETENTION_MS = 30n * DAY_MS;
// Webhooks, the event sweep and an account's own reads report changes first.
// These re-reads only catch what all three missed.
export const RECHECK_MS = 3_600_000n;
export const LAPSED_RECHECK_MS = 300_000n;
// Stripe drafts a renewal invoice when the period ends and charges it about an
// hour later. Unused monthly hours last this much longer to cover the wait.
const RENEWAL_LEEWAY_MS = 10_800_000n;

export const billingDeadline = new AsyncLocalStorage<AbortSignal>();
export function checkDeadline() {
  billingDeadline.getStore()?.throwIfAborted();
}

export function stripeId(value: unknown): string {
  const raw =
    typeof value === "string"
      ? value
      : value && typeof value === "object" && "id" in value
        ? value.id
        : undefined;
  if (typeof raw !== "string")
    throw new ApiError("invalid_request", "missing Stripe identity");
  if (!/^[a-zA-Z0-9_]{1,128}$/.test(raw))
    throw new ApiError("invalid_request", "invalid Stripe identity");
  return raw;
}

// Provider values are validated by each operation before they enter the ledger.
export type StripeObject = Record<string, unknown>;

export function stripeObject(value: unknown): StripeObject {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as StripeObject)
    : {};
}

export function stripeBilling(state: ServiceState) {
  if (!state.config.billing)
    throw new Error("Stripe billing is not configured");
  return state.config.billing;
}

/** Stripe's definite answer that it has no such object, which an outage never gives. */
class MissingObject extends ApiError {
  constructor(readonly path: string) {
    super("provider_unavailable", "billing lookup failed");
  }
}

async function request(
  state: ServiceState,
  path: string,
  key?: string,
  form?: URLSearchParams,
): Promise<StripeObject> {
  checkDeadline();
  if (state.billingCalls >= 8)
    throw new ApiError(
      "payment_pending",
      "billing provider busy; retry shortly",
    );
  state.billingCalls++;
  const { signal: timeout, end } = startDeadline(10_000);
  try {
    let response: Response;
    try {
      response = await fetch(
        `${state.config.stripeBaseUrl.replace(/\/$/, "")}/v1/${path}`,
        {
          method: form ? "POST" : "GET",
          headers: {
            Authorization: `Bearer ${stripeBilling(state).key}`,
            "Stripe-Version": "2025-06-30.basil",
            ...(key === undefined ? {} : { "Idempotency-Key": key }),
          },
          body: form,
          redirect: "manual",
          signal: AbortSignal.any([
            timeout,
            ...(billingDeadline.getStore()
              ? [billingDeadline.getStore()!]
              : []),
          ]),
        },
      );
    } catch {
      throw new ApiError("provider_unavailable", "billing service unavailable");
    }
    if (!form && !response.ok && response.status !== 404) {
      await response.body?.cancel();
      throw new ApiError("provider_unavailable", "billing lookup failed");
    }
    const invalid = new ApiError(
      "provider_unavailable",
      "invalid billing response",
    );
    let value: StripeObject;
    try {
      const body = await readLimited(response, 1_048_576, invalid);
      value = JSON.parse(body.toString("utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("object required");
    } catch {
      throw new ApiError("provider_unavailable", "invalid billing response");
    }
    checkDeadline();
    if (response.ok) return value;
    if (!form)
      throw stripeObject(value.error).code === "resource_missing"
        ? new MissingObject(path)
        : new ApiError("provider_unavailable", "billing lookup failed");
    // Only these explicit rejections establish that creation did not happen.
    if (
      [400, 401, 402, 403, 404, 422].includes(response.status) &&
      ["invalid_request_error", "authentication_error", "card_error"].includes(
        String(stripeObject(value.error).type),
      )
    ) {
      throw new ApiError(
        "purchase_rejected",
        "billing rejected this attempt; retry the purchase",
      );
    }
    throw new ApiError(
      "provider_unavailable",
      "billing outcome unresolved; retry the same purchase",
    );
  } finally {
    end();
    state.billingCalls--;
  }
}

export function get(state: ServiceState, path: string) {
  return request(state, path);
}

export function post(
  state: ServiceState,
  path: string,
  key: string,
  form: [string, string][],
) {
  return request(state, path, key, new URLSearchParams(form));
}

export function hostedUrl(value: StripeObject, portal: boolean): string {
  if (typeof value.url !== "string")
    throw new ApiError("provider_unavailable", "missing billing URL");
  let url: URL;
  try {
    url = new URL(value.url);
  } catch {
    throw new ApiError("provider_unavailable", "invalid billing URL");
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== (portal ? "billing.stripe.com" : "checkout.stripe.com") ||
    url.username ||
    url.password
  )
    throw new ApiError("provider_unavailable", "untrusted billing URL");
  return value.url;
}

export function resolveCustomer(db: ServiceState["db"], customer: string) {
  return db
    .prepare<
      [string],
      { owner_kind: "account" | "organization"; owner_id: bigint }
    >(
      "SELECT owner_kind,owner_id FROM stripe_customers WHERE stripe_customer_id=?",
    )
    .get(stripeId(customer));
}
export function bindCustomer(
  db: ServiceState["db"],
  kind: "account" | "organization",
  owner: bigint,
  customer: string,
) {
  if (!db.inTransaction)
    throw new Error("Customer binding requires a transaction");
  const id = stripeId(customer),
    known = resolveCustomer(db, id);
  if (known && (known.owner_kind !== kind || known.owner_id !== owner))
    throw new ApiError(
      "invalid_request",
      "billing customer belongs to another payer",
    );
  const table = kind === "account" ? "accounts" : "organizations";
  const current = db
    .prepare<[bigint], { stripe_customer_id: string | null }>(
      `SELECT stripe_customer_id FROM ${table} WHERE id=?`,
    )
    .get(owner);
  if (
    !current ||
    (current.stripe_customer_id !== null && current.stripe_customer_id !== id)
  )
    throw new ApiError("invalid_request", "billing payer identity changed");
  db.prepare(
    "INSERT OR IGNORE INTO stripe_customers(stripe_customer_id,owner_kind,owner_id) VALUES(?,?,?)",
  ).run(id, kind, owner);
  const binding = resolveCustomer(db, id);
  if (!binding || binding.owner_kind !== kind || binding.owner_id !== owner)
    throw new ApiError("invalid_request", "billing customer binding failed");
  db.prepare(`UPDATE ${table} SET stripe_customer_id=? WHERE id=?`).run(
    id,
    owner,
  );
}

export function acquireBilling(
  state: ServiceState,
  account: `account:${bigint}` | `org:${bigint}`,
) {
  if (state.billingInFlight.size >= 8 || state.billingInFlight.has(account))
    throw new ApiError(
      "payment_pending",
      "billing operation already pending; refresh shortly",
    );
  state.billingInFlight.add(account);
  return () => {
    state.billingInFlight.delete(account);
  };
}

export function reserveBilling(state: ServiceState, account: bigint) {
  state.db
    .transaction(() => {
      reserveAttempt(state.db, account, "billing", state.clock(), 60_000n, 6n);
      reserveAttempt(
        state.db,
        account,
        "billing",
        state.clock(),
        3_600_000n,
        60n,
      );
    })
    .immediate();
}

export async function checkout(
  state: ServiceState,
  account: bigint,
  body: { product: string; idempotencyKey: string },
) {
  state.requireAdmission();
  const pending = () =>
    state.db
      .prepare<[bigint, string], { request_key: string }>(
        "SELECT request_key FROM checkouts WHERE account_id=? AND product=? AND state IN ('pending','payment_pending') ORDER BY created_at_ms LIMIT 1",
      )
      .get(account, body.product)?.request_key;
  let release: () => void;
  try {
    release = acquireBilling(state, `account:${account}`);
  } catch (error) {
    const key = pending();
    if (key !== undefined) return { status: "payment_pending", attemptId: key };
    throw error;
  }
  try {
    const product = body.product;
    if (product !== "monthly" && product !== "pack")
      throw new ApiError("invalid_request", "unknown product");
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(body.idempotencyKey))
      throw new ApiError("invalid_request", "invalid purchase key");
    reserveBilling(state, account);
    let key = pending();
    if (key === undefined) {
      if (
        product === "monthly" &&
        state.db
          .prepare(
            "SELECT 1 FROM subscriptions WHERE account_id=? AND status NOT IN ('canceled','incomplete_expired') LIMIT 1",
          )
          .get(account)
      )
        throw new ApiError(
          "session_conflict",
          "manage your existing subscription in billing",
        );
      await validatePrice(state, "monthly");
      await validatePrice(state, "pack");
      if (
        state.db
          .prepare(
            "SELECT 1 FROM checkouts WHERE account_id=? AND request_key=?",
          )
          .get(account, body.idempotencyKey)
      )
        throw new ApiError(
          "result_unavailable",
          "purchase attempt finished; start a new purchase",
        );
      key = body.idempotencyKey;
      state.db
        .prepare(
          "INSERT INTO checkouts(account_id,request_key,product,state,created_at_ms,price_id,return_url) VALUES(?,?,?,'pending',?,?,?)",
        )
        .run(
          account,
          key,
          product,
          state.clock(),
          product === "monthly"
            ? stripeBilling(state).priceMonthly
            : stripeBilling(state).pricePack,
          state.config.checkoutReturnUrl,
        );
    }
    const create = async (
      path: string,
      providerKey: string,
      form: [string, string][],
    ) => {
      try {
        return await post(state, path, providerKey, form);
      } catch (error) {
        if (error instanceof ApiError && error.code === "purchase_rejected")
          transition(
            state.db,
            "checkouts",
            ["pending", "payment_pending"],
            "failed",
            {
              where: "account_id=? AND request_key=?",
              params: [account, key],
            },
          );
        throw error;
      }
    };
    let customer = state.db
      .prepare<[bigint], { stripe_customer_id: string | null }>(
        "SELECT stripe_customer_id FROM accounts WHERE id=?",
      )
      .get(account)?.stripe_customer_id;
    if (!customer) {
      customer = stripeId(
        await create("customers", `savvy-customer-${account}`, [
          ["metadata[savvy_account]", String(account)],
        ]),
      );
      const createdCustomer = customer;
      state.db
        .transaction(() =>
          bindCustomer(state.db, "account", account, createdCustomer),
        )
        .immediate();
    }
    const row = state.db
      .prepare<
        [bigint, string],
        {
          stripe_id: string | null;
          created_at_ms: bigint;
          price_id: string | null;
          return_url: string | null;
        }
      >(
        "SELECT stripe_id,created_at_ms,price_id,return_url FROM checkouts WHERE account_id=? AND request_key=?",
      )
      .get(account, key)!;
    if (row.stripe_id !== null) {
      const session = await get(
        state,
        `checkout/sessions/${stripeId(row.stripe_id)}`,
      );
      if (session.status === "open")
        return {
          url: hostedUrl(session, false),
          status: "payment_pending",
          attemptId: key,
        };
      if (session.status === "expired") {
        transition(
          state.db,
          "checkouts",
          ["pending", "payment_pending"],
          "expired",
          {
            where: "account_id=? AND request_key=?",
            params: [account, key],
          },
        );
        throw new ApiError(
          "result_unavailable",
          "checkout expired; start a new purchase",
        );
      }
      throw new ApiError(
        "payment_pending",
        "payment is reconciling; refresh your account",
      );
    }
    if (state.clock() - row.created_at_ms >= 23n * 3_600_000n)
      throw new ApiError(
        "payment_pending",
        "an earlier purchase has an unknown outcome; reconciliation must confirm it before retrying",
      );
    if (row.price_id === null)
      throw new ApiError(
        "payment_pending",
        "legacy purchase needs catalog reconciliation",
      );
    if (row.return_url === null)
      throw new ApiError(
        "payment_pending",
        "legacy purchase needs reconciliation",
      );
    state.db
      .prepare(
        "UPDATE checkouts SET search_cursor=NULL WHERE account_id=? AND request_key=?",
      )
      .run(account, key);
    const response = await create(
      "checkout/sessions",
      `savvy-checkout-${account}-${key}`,
      [
        ["customer", customer],
        ["mode", product === "monthly" ? "subscription" : "payment"],
        ["managed_payments[enabled]", "false"],
        ["allow_promotion_codes", "true"],
        ["line_items[0][price]", row.price_id],
        ["line_items[0][quantity]", "1"],
        ["client_reference_id", String(account)],
        ["metadata[savvy_account]", String(account)],
        ["metadata[savvy_product]", product],
        ["metadata[savvy_key]", key],
        ["success_url", row.return_url],
        ["cancel_url", row.return_url],
      ],
    );
    state.db
      .prepare(
        "UPDATE checkouts SET stripe_id=? WHERE account_id=? AND request_key=?",
      )
      .run(stripeId(response), account, key);
    return {
      url: hostedUrl(response, false),
      status: "payment_pending",
      attemptId: key,
    };
  } finally {
    release();
  }
}

export async function portal(state: ServiceState, account: bigint) {
  const release = acquireBilling(state, `account:${account}`);
  try {
    reserveBilling(state, account);
    const customer = state.db
      .prepare<[bigint], { stripe_customer_id: string | null }>(
        "SELECT stripe_customer_id FROM accounts WHERE id=?",
      )
      .get(account)?.stripe_customer_id;
    if (!customer)
      throw new ApiError("payment_pending", "no billing account yet");
    const response = await post(
      state,
      "billing_portal/sessions",
      `portal-${account}-${randomUUID()}`,
      [
        ["customer", customer],
        ["return_url", state.config.checkoutReturnUrl],
      ],
    );
    return { url: hostedUrl(response, true) };
  } finally {
    release();
  }
}

export function verifySignature(
  secret: string,
  header: string,
  body: Buffer,
  now: bigint,
) {
  const parts = header.split(",");
  if (
    Buffer.byteLength(header) > 2048 ||
    parts.filter((part) => part.startsWith("v1=")).length > 4
  )
    throw new ApiError("invalid_request", "oversized webhook signature");
  const raw = parts.find((part) => part.startsWith("t="))?.slice(2);
  if (!raw || !/^[+-]?\d+$/.test(raw))
    throw new ApiError("invalid_request", "invalid webhook signature");
  const timestamp = BigInt(raw);
  if (timestamp < -(1n << 63n) || timestamp >= 1n << 63n)
    throw new ApiError("invalid_request", "invalid webhook signature");
  if (now - timestamp > 300n || timestamp - now > 300n)
    throw new ApiError("invalid_request", "expired webhook signature");
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(body)
    .digest();
  for (const part of parts) {
    if (!/^v1=[a-fA-F0-9]{64}$/.test(part)) continue;
    if (timingSafeEqual(expected, Buffer.from(part.slice(3), "hex"))) return;
  }
  throw new ApiError("invalid_request", "invalid webhook signature");
}

export function field(value: unknown, ...path: (string | number)[]): unknown {
  for (const key of path)
    value =
      value !== null && typeof value === "object"
        ? Reflect.get(value, key)
        : undefined;
  return value;
}

export function integer(value: unknown, message: string): bigint {
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new ApiError("invalid_request", message);
  return BigInt(value);
}

function eventObjectId(event: StripeObject, kind: string) {
  if (kind === "invoice.upcoming") return "";
  return kind.startsWith("checkout.session.") ||
    kind.startsWith("invoice.") ||
    kind.startsWith("customer.subscription.") ||
    kind === "charge.refunded" ||
    kind.startsWith("charge.dispute.")
    ? stripeId(field(event, "data", "object", "id"))
    : "";
}

function eventObjectPath(kind: string, objectId: string) {
  return !objectId
    ? ""
    : kind.startsWith("checkout.session.")
      ? `checkout/sessions/${objectId}?expand[]=line_items`
      : kind.startsWith("invoice.")
        ? `invoices/${objectId}`
        : kind.startsWith("customer.subscription.")
          ? `subscriptions/${objectId}`
          : kind === "charge.refunded"
            ? `charges/${objectId}`
            : kind.startsWith("charge.dispute.")
              ? `disputes/${objectId}`
              : "";
}

/**
 * Whether a bank holds or took back the money of a disputed charge. A dispute that
 * is won and a bank inquiry that closes clear only themselves, not another dispute.
 */
async function chargeDisputed(state: ServiceState, dispute: StripeObject) {
  const holdsMoney = (value: unknown) =>
    !["won", "warning_closed"].includes(String(field(value, "status")));
  if (holdsMoney(dispute)) return true;
  const { data } = await get(
    state,
    `disputes?charge=${stripeId(dispute.charge)}&limit=100`,
  );
  if (!Array.isArray(data))
    throw new ApiError("provider_unavailable", "invalid dispute list");
  return data.some(
    (other) => field(other, "id") !== dispute.id && holdsMoney(other),
  );
}

async function fetchEventObject(
  state: ServiceState,
  path: string,
  kind: string,
) {
  let object = await get(state, path);
  if (kind.startsWith("charge.dispute.")) {
    const disputed = await chargeDisputed(state, object);
    object = await get(state, `charges/${stripeId(object.charge)}`);
    object.savvy_disputed = disputed;
  }
  if (kind === "charge.refunded" || kind.startsWith("charge.dispute.")) {
    const payment = stripeId(object.payment_intent);
    const known = state.db
      .prepare("SELECT 1 FROM allowance_grants WHERE origin=? AND kind='pack'")
      .get(payment);
    if (!known && object.invoice == null) {
      const payments = await get(
        state,
        `invoice_payments?payment[type]=payment_intent&payment[payment_intent]=${payment}&limit=100`,
      );
      const invoice = field(payments, "data", 0, "invoice");
      if (typeof invoice === "string") object.invoice = invoice;
    }
  }
  return object;
}

export async function processEvent(state: ServiceState, event: StripeObject) {
  try {
    await processEventInner(state, event, true);
  } catch (error) {
    if (error instanceof ApiError && error.code === "invalid_request") {
      let id: string | undefined;
      try {
        id = stripeId(event.id);
      } catch {
        /* No valid identity to record. */
      }
      if (id)
        transition(state.db, "billing_events", ["pending"], "rejected", {
          where: "stripe_event_id=?",
          params: [id],
        });
    }
    throw error;
  }
}

function settleEvent(db: Db, id: string, status: "processed" | "ignored") {
  transition(db, "billing_events", ["pending"], status, {
    where: "stripe_event_id=?",
    params: [id],
  });
}

async function processEventInner(
  state: ServiceState,
  event: StripeObject,
  record: boolean,
  owner?: bigint,
) {
  checkDeadline();
  const eventId = stripeId(event.id);
  const kind = event.type;
  if (typeof kind !== "string")
    throw new ApiError("invalid_request", "missing event type");
  const objectId = eventObjectId(event, kind);
  const db = state.db;
  if (record) {
    if (
      db
        .prepare(
          "SELECT 1 FROM billing_events WHERE stripe_event_id=? AND status IN ('processed','ignored','rejected')",
        )
        .get(eventId)
    )
      return;
    db.prepare(
      "INSERT OR IGNORE INTO billing_events(stripe_event_id,event_type,status,related_ids,created_at_ms) VALUES(?,?,'pending',?,?)",
    ).run(eventId, kind, objectId, state.clock());
  }
  const path = eventObjectPath(kind, objectId);
  if (!path) {
    if (record) settleEvent(db, eventId, "processed");
    return;
  }
  let object = await fetchEventObject(state, path, kind);
  const customer = stripeId(object.customer);
  const payer = resolveCustomer(db, customer);
  if (payer?.owner_kind === "organization") {
    if (owner !== undefined)
      throw new ApiError("invalid_request", "billing payer mismatch");
    await processOrganizationEvent(state, payer.owner_id, kind, objectId);
    if (record) settleEvent(db, eventId, "processed");
    return;
  }
  const account = payer?.owner_kind === "account" ? payer.owner_id : undefined;
  if (account === undefined) {
    if (record) settleEvent(db, eventId, "ignored");
    return;
  }
  if (owner !== undefined && owner !== account)
    throw new ApiError("invalid_request", "billing account mismatch");
  const release =
    owner === undefined
      ? acquireBilling(state, `account:${account}`)
      : undefined;
  try {
    if (release) {
      // This fetch only proves ownership; ledger writes re-read the object
      // under the per-account billing lock.
      object = await fetchEventObject(state, path, kind);
      if (stripeId(object.customer) !== customer)
        throw new ApiError("invalid_request", "billing account changed");
    }
    const checkoutSettled =
      object.payment_status === "paid" ||
      (object.payment_status === "no_payment_required" &&
        object.status === "complete" &&
        object.amount_total === 0);
    let purchase: [string, Product] | undefined;
    if (
      kind.startsWith("checkout.session.") &&
      checkoutSettled &&
      object.mode === "payment"
    )
      purchase = [
        stripeId(field(object, "line_items", "data", 0, "price")),
        "pack",
      ];
    else if (kind.startsWith("invoice.") && object.status === "paid")
      purchase = [
        stripeId(
          field(
            object,
            "lines",
            "data",
            0,
            "pricing",
            "price_details",
            "price",
          ),
        ),
        "monthly",
      ];
    else if (kind.startsWith("customer.subscription."))
      purchase = [
        stripeId(field(object, "items", "data", 0, "price")),
        "monthly",
      ];
    const offer = purchase
      ? await recoverPrice(state, purchase[0], purchase[1])
      : undefined;
    const now = state.clock();
    db.transaction(() => {
      if (
        typeof object.payment_intent === "string" &&
        typeof object.invoice === "string"
      )
        db.prepare(
          "INSERT INTO stripe_payments(payment_id,invoice_id,account_id) VALUES(?,?,?) ON CONFLICT(payment_id) DO UPDATE SET invoice_id=excluded.invoice_id WHERE account_id=excluded.account_id",
        ).run(object.payment_intent, object.invoice, account);
      if (kind.startsWith("checkout.session.")) {
        const known = db
          .prepare<
            [bigint, string, string | null],
            { product: string; request_key: string; price_id: string | null }
          >(
            "SELECT product,request_key,price_id FROM checkouts WHERE account_id=? AND (stripe_id=? OR request_key=?)",
          )
          .get(
            account,
            objectId,
            typeof field(object, "metadata", "savvy_key") === "string"
              ? (field(object, "metadata", "savvy_key") as string)
              : null,
          );
        if (!known)
          throw new ApiError("invalid_request", "unrecognized purchase");
        const { product, request_key: key } = known;
        if (checkoutSettled && product === "pack") {
          const items = field(object, "line_items", "data");
          if (
            object.mode !== "payment" ||
            field(object, "line_items", "has_more") === true ||
            !Array.isArray(items) ||
            items.length !== 1 ||
            field(items, 0, "quantity") !== 1
          )
            throw new ApiError("invalid_request", "purchase product mismatch");
          const price = stripeId(field(items, 0, "price"));
          if (known.price_id !== null && known.price_id !== price)
            throw new ApiError("invalid_request", "purchase price mismatch");
          db.prepare(
            "UPDATE checkouts SET price_id=? WHERE account_id=? AND request_key=? AND price_id IS NULL",
          ).run(price, account, key);
          const origin =
            object.status === "complete" &&
            object.amount_total === 0 &&
            object.payment_intent === null
              ? objectId
              : stripeId(object.payment_intent);
          grantPurchase(state, account, origin, "pack", offer, now, null);
        }
        if (typeof object.subscription === "string")
          db.prepare(
            "UPDATE checkouts SET subscription_id=? WHERE account_id=? AND request_key=?",
          ).run(object.subscription, account, key);
        if (object.status === "complete" || object.status === "expired") {
          const status =
            !checkoutSettled && kind === "checkout.session.async_payment_failed"
              ? "failed"
              : object.status === "complete" &&
                  (product === "monthly" || !checkoutSettled)
                ? "payment_pending"
                : object.status === "complete"
                  ? "complete"
                  : "expired";
          // Proof of payment settles a checkout that failed earlier.
          transition(
            db,
            "checkouts",
            status === "complete"
              ? ["pending", "payment_pending", "failed"]
              : ["pending", "payment_pending"],
            status,
            {
              set: "stripe_id=?",
              where: "account_id=? AND request_key=?",
              params: [objectId, account, key],
            },
          );
        }
      } else if (kind.startsWith("invoice.") && object.status === "paid") {
        const lines = field(object, "lines", "data");
        if (
          !["subscription_create", "subscription_cycle"].includes(
            String(object.billing_reason),
          ) ||
          object.currency !== "usd" ||
          field(object, "lines", "has_more") === true ||
          !Array.isArray(lines) ||
          lines.length !== 1
        )
          throw new ApiError(
            "invalid_request",
            "invoice is not an eligible recurring subscription payment",
          );
        const line = lines[0];
        if (
          field(line, "quantity") !== 1 ||
          field(line, "parent", "subscription_item_details", "proration") ===
            true
        )
          throw new ApiError("invalid_request", "invoice product mismatch");
        const start =
          integer(field(line, "period", "start"), "missing paid period") *
          1000n;
        const end =
          integer(field(line, "period", "end"), "missing paid period") * 1000n;
        if (end <= start || start < -(1n << 63n) || end >= 1n << 63n)
          throw new ApiError("invalid_request", "invalid paid period");
        const subscription = stripeId(
          field(object, "parent", "subscription_details", "subscription"),
        );
        const fresh = db
          .prepare("INSERT OR IGNORE INTO subscription_periods VALUES(?,?,?,?)")
          .run(subscription, start, end, objectId).changes;
        if (fresh === 1)
          grantPurchase(
            state,
            account,
            objectId,
            "monthly",
            offer,
            start,
            end + RENEWAL_LEEWAY_MS,
          );
        db.prepare(
          "INSERT INTO subscriptions(account_id,stripe_subscription_id,price_id,status,paid_through_ms,updated_at_ms) VALUES(?,?,?,'active',?,?) ON CONFLICT(stripe_subscription_id) DO UPDATE SET paid_through_ms=max(COALESCE(paid_through_ms,0),excluded.paid_through_ms)",
        ).run(
          account,
          subscription,
          stripeId(field(line, "pricing", "price_details", "price")),
          end,
          now,
        );
      } else if (kind.startsWith("customer.subscription.")) {
        const price = stripeId(field(object, "items", "data", 0, "price"));
        db.prepare(
          "INSERT INTO subscriptions(account_id,stripe_subscription_id,price_id,status,cancel_at_period_end,updated_at_ms) VALUES(?,?,?,?,?,?) ON CONFLICT(stripe_subscription_id) DO UPDATE SET status=excluded.status,cancel_at_period_end=excluded.cancel_at_period_end,updated_at_ms=excluded.updated_at_ms",
        ).run(
          account,
          objectId,
          price,
          typeof object.status === "string" ? object.status : "unknown",
          object.cancel_at_period_end === true ? 1 : 0,
          now,
        );
        if (
          object.status === "canceled" ||
          object.status === "incomplete_expired"
        )
          transition(db, "checkouts", ["payment_pending"], "failed", {
            where:
              "account_id=? AND subscription_id=? AND product='monthly' AND NOT EXISTS(SELECT 1 FROM subscription_periods p WHERE p.subscription_id=checkouts.subscription_id)",
            params: [account, objectId],
          });
      } else if (
        (kind === "charge.refunded" &&
          typeof object.amount_refunded === "number" &&
          Number.isSafeInteger(object.amount_refunded) &&
          object.amount_refunded > 0) ||
        kind.startsWith("charge.dispute.")
      ) {
        const origin =
          typeof object.invoice === "string"
            ? object.invoice
            : typeof object.payment_intent === "string"
              ? object.payment_intent
              : undefined;
        if (!origin)
          throw new ApiError("invalid_request", "missing refunded purchase");
        db.prepare(
          "INSERT INTO reversals(origin,account_id,refunded,disputed) VALUES(?,?,?,?) ON CONFLICT(origin) DO UPDATE SET refunded=max(refunded,excluded.refunded),disputed=CASE WHEN ? THEN excluded.disputed ELSE disputed END",
        ).run(
          origin,
          account,
          kind === "charge.refunded" ? 1 : 0,
          object.savvy_disputed === true ? 1 : 0,
          kind.startsWith("charge.dispute.") ? 1 : 0,
        );
        db.prepare(
          "UPDATE allowance_grants SET revoked=1 WHERE origin=? AND account_id=?",
        ).run(origin, account);
        recordUsage(
          db,
          account,
          null,
          null,
          null,
          "payment_reversal",
          0n,
          0n,
          `reversal:${origin}`,
          now,
        );
      }
      transition(db, "checkouts", ["payment_pending", "failed"], "complete", {
        where:
          "product='monthly' AND EXISTS(SELECT 1 FROM subscription_periods p WHERE p.subscription_id=checkouts.subscription_id)",
        params: [],
      });
      db.prepare(
        "UPDATE allowance_grants SET revoked=COALESCE((SELECT refunded OR disputed FROM reversals WHERE origin=allowance_grants.origin),revoked) WHERE origin IN (SELECT origin FROM reversals)",
      ).run();
      if (record) settleEvent(db, eventId, "processed");
    }).immediate();
  } finally {
    release?.();
  }
}

function grantPurchase(
  state: ServiceState,
  account: bigint,
  origin: string,
  product: Product,
  offer: Offer | undefined,
  from: bigint,
  until: bigint | null,
) {
  if (!offer)
    throw new ApiError("invalid_request", "purchase product mismatch");
  const hours = integer(offer.hours, "invalid historical allowance"),
    briefs = integer(offer.briefs, "invalid historical allowance");
  if (hours < 0n || briefs < 0n || hours * MS_PER_HOUR >= 1n << 63n)
    throw new ApiError("invalid_request", "invalid historical allowance");
  if (
    insertGrant(
      state.db,
      account,
      origin,
      product,
      hours * MS_PER_HOUR,
      briefs,
      from,
      until,
    )
  )
    state.db
      .prepare("UPDATE allowance_grants SET policy_version=? WHERE origin=?")
      .run(offer.version, origin);
}

export async function webhook(
  state: ServiceState,
  header: string,
  body: Buffer,
) {
  verifySignature(
    stripeBilling(state).webhookSecret,
    header,
    body,
    state.clock() / 1000n,
  );
  state.db
    .transaction(() =>
      reserveAttempt(state.db, 0n, "webhook", state.clock(), 60_000n, 120n),
    )
    .immediate();
  let event: unknown;
  try {
    event = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body),
    );
  } catch {
    throw new ApiError("invalid_request", "invalid webhook JSON");
  }
  await processEvent(state, stripeObject(event));
  return { received: true };
}

function reconciliationEvent(
  state: ServiceState,
  type: string,
  id: string,
): StripeObject {
  return {
    id: `reconcile_${id}_${state.clock() / 60_000n}`,
    type,
    data: { object: { id } },
  };
}

export function logRetry(phase: string, error: unknown) {
  console.warn(
    `billing ${phase} requires retry code=${error instanceof ApiError ? error.code : "internal"}`,
  );
  noteError("billing_retries_5m");
}

export async function reconcile(state: ServiceState) {
  if (!state.config.billing) return;
  for (const phase of [
    reconcilePending,
    reconcileEvents,
    reconcilePurchases,
    reconcileSubscriptions,
    reconcileOrganizationBilling,
  ]) {
    if (state.draining) return;
    try {
      await withDeadline(5000, (signal) =>
        billingDeadline.run(signal, () => phase(state)),
      );
    } catch (error) {
      logRetry(phase.name, error);
    }
  }
}

/**
 * Processes an event Stripe itself returned. One whose object Stripe has dropped,
 * like a deleted draft invoice, has nothing left to apply. A webhook cannot end an
 * event this way: with another account's key, every object looks dropped.
 */
async function sweepEvent(
  state: ServiceState,
  event: StripeObject,
  phase: string,
) {
  try {
    await processEvent(state, event);
  } catch (error) {
    const kind = String(event.type);
    if (
      error instanceof MissingObject &&
      error.path === eventObjectPath(kind, eventObjectId(event, kind))
    )
      settleEvent(state.db, stripeId(event.id), "ignored");
    else logRetry(phase, error);
  }
}

interface PendingEvent {
  stripe_event_id: string;
  event_type: string;
  related_ids: string | null;
  created_at_ms: bigint;
}

/** Reads a pending event again, or rebuilds it once Stripe has dropped it for its age. */
async function pendingEvent(
  state: ServiceState,
  row: PendingEvent,
): Promise<StripeObject> {
  try {
    return await get(state, `events/${stripeId(row.stripe_event_id)}`);
  } catch (error) {
    if (
      !(error instanceof MissingObject) ||
      state.clock() - row.created_at_ms < EVENT_RETENTION_MS
    )
      throw error;
    return {
      id: row.stripe_event_id,
      type: row.event_type,
      data: { object: { id: row.related_ids } },
    };
  }
}

async function reconcilePending(state: ServiceState) {
  const rows = state.db
    .prepare<[], PendingEvent>(
      "SELECT stripe_event_id,event_type,related_ids,created_at_ms FROM billing_events WHERE status='pending' ORDER BY checked_at_ms,id LIMIT 100",
    )
    .all();
  for (const row of rows) {
    checkDeadline();
    state.db
      .prepare(
        "UPDATE billing_events SET checked_at_ms=? WHERE stripe_event_id=?",
      )
      .run(state.clock(), row.stripe_event_id);
    let event: StripeObject;
    try {
      event = await pendingEvent(state, row);
    } catch (error) {
      logRetry("pending event", error);
      continue;
    }
    await sweepEvent(state, event, "pending event");
  }
}

/**
 * Records the events webhooks missed. Stripe lists 30 days of them, newest
 * first, so a sweep stops an hour before the start of the last one that
 * finished; the first sweep of each day covers all 30, for events listed late.
 * An interrupted sweep resumes from the last page it completed.
 */
async function reconcileEvents(state: ServiceState) {
  const sync = state.db
    .prepare<
      [],
      {
        cursor: string | null;
        started_ms: bigint | null;
        swept_ms: bigint | null;
      }
    >("SELECT cursor,started_ms,swept_ms FROM billing_sync WHERE id=1")
    .get()!;
  const now = state.clock();
  // Begin again when the start is unknown, as an earlier release leaves it, or a
  // day old: Stripe rejects a cursor once it has dropped that event.
  const resumable = sync.started_ms !== null && now - sync.started_ms < DAY_MS;
  let cursor = resumable ? sync.cursor : null;
  const started = cursor === null ? now : sync.started_ms!;
  const swept = sync.swept_ms;
  const since =
    swept !== null && swept / DAY_MS === started / DAY_MS
      ? `&created[gte]=${max(0n, swept - SWEEP_OVERLAP_MS) / 1000n}`
      : "";
  for (let page = 0; page < 10; page++) {
    checkDeadline();
    const after = cursor === null ? "" : `&starting_after=${stripeId(cursor)}`;
    const events = await get(state, `events?limit=100${since}${after}`);
    if (!Array.isArray(events.data))
      throw new ApiError("provider_unavailable", "invalid event list");
    const last = await recordEvents(state, events.data);
    if (events.has_more !== true) {
      state.db
        .prepare(
          "UPDATE billing_sync SET cursor=NULL,started_ms=NULL,swept_ms=? WHERE id=1",
        )
        .run(started);
      break;
    }
    if (last === undefined)
      throw new ApiError(
        "provider_unavailable",
        "event page has no usable cursor",
      );
    cursor = last;
    state.db
      .prepare("UPDATE billing_sync SET cursor=?,started_ms=? WHERE id=1")
      .run(cursor, started);
  }
}

interface ListedEvent {
  event: StripeObject;
  id: string;
  kind: string;
  object: string;
  rejected: boolean;
}

/** Reads one listed event, or nothing when it has no identity to record. */
function listedEvent(value: unknown): ListedEvent | undefined {
  let event: StripeObject, id: string;
  try {
    event = stripeObject(value);
    id = stripeId(event.id);
  } catch (error) {
    logRetry("event without usable identity", error);
    return undefined;
  }
  const kind = typeof event.type === "string" ? event.type : "invalid";
  try {
    if (kind !== event.type)
      throw new ApiError("invalid_request", "missing event type");
    const object = eventObjectId(event, kind);
    return { event, id, kind, object, rejected: false };
  } catch (error) {
    logRetry("rejected event envelope", error);
    return { event, id, kind, object: "", rejected: true };
  }
}

/** Records and processes one page, returning the last usable event ID on it. */
async function recordEvents(state: ServiceState, page: unknown[]) {
  let last: string | undefined;
  for (const value of page) {
    checkDeadline();
    const listed = listedEvent(value);
    if (!listed) continue;
    const { event, id, kind, object, rejected } = listed;
    const { changes } = state.db
      .prepare(
        "INSERT OR IGNORE INTO billing_events(stripe_event_id,event_type,status,related_ids,created_at_ms) VALUES(?,?,?,?,?)",
      )
      .run(id, kind, rejected ? "rejected" : "pending", object, state.clock());
    last = id;
    // A known event is settled or left to reconcilePending. Trying it again here
    // would let a page of failing lookups use up every sweep.
    if (rejected || changes === 0) continue;
    await sweepEvent(state, event, "event");
  }
  return last;
}

export async function reconcilePurchases(state: ServiceState) {
  const purchases = state.db
    .prepare<
      [],
      {
        account_id: bigint;
        request_key: string;
        stripe_id: string | null;
        stripe_customer_id: string | null;
        search_cursor: string | null;
      }
    >(
      "SELECT c.account_id,c.request_key,c.stripe_id,a.stripe_customer_id,c.search_cursor FROM checkouts c JOIN accounts a ON a.id=c.account_id WHERE c.state IN ('pending','payment_pending') ORDER BY c.checked_at_ms,c.created_at_ms,c.request_key LIMIT 100",
    )
    .all();
  for (const row of purchases) {
    checkDeadline();
    const account = row.account_id,
      key = row.request_key;
    let release: () => void;
    try {
      release = acquireBilling(state, `account:${account}`);
    } catch {
      continue;
    }
    try {
      state.db
        .prepare(
          "UPDATE checkouts SET checked_at_ms=? WHERE account_id=? AND request_key=?",
        )
        .run(state.clock(), account, key);
      const customer = row.stripe_customer_id;
      if (customer === null) {
        transition(
          state.db,
          "checkouts",
          ["pending", "payment_pending"],
          "failed",
          {
            where: "account_id=? AND request_key=? AND created_at_ms<=?",
            params: [account, key, state.clock() - 23n * 3_600_000n],
          },
        );
        continue;
      }
      let known = row.stripe_id;
      if (known === null) {
        const suffix = row.search_cursor
          ? `&starting_after=${stripeId(row.search_cursor)}`
          : "";
        let list: StripeObject;
        try {
          list = await get(
            state,
            `checkout/sessions?customer=${stripeId(customer)}&limit=100${suffix}`,
          );
        } catch (error) {
          logRetry("reconciliation", error);
          continue;
        }
        const data = list.data;
        if (
          !Array.isArray(data) ||
          typeof list.has_more !== "boolean" ||
          (list.has_more && data.length === 0)
        )
          continue;
        try {
          for (const item of data) {
            stripeId(field(item, "id"));
            const metadata = field(item, "metadata");
            if (
              !metadata ||
              typeof metadata !== "object" ||
              Array.isArray(metadata)
            )
              throw new Error("invalid purchase metadata");
          }
        } catch (error) {
          logRetry("reconciliation", error);
          continue;
        }
        const found = data.find(
          (item) => field(item, "metadata", "savvy_key") === key,
        );
        known = found ? stripeId(field(found, "id")) : null;
        const next =
          list.has_more && known === null
            ? stripeId(field(data.at(-1), "id"))
            : null;
        state.db
          .prepare(
            "UPDATE checkouts SET search_cursor=? WHERE account_id=? AND request_key=?",
          )
          .run(next, account, key);
        if (known === null && !list.has_more)
          transition(
            state.db,
            "checkouts",
            ["pending", "payment_pending"],
            "failed",
            {
              where:
                "account_id=? AND request_key=? AND stripe_id IS NULL AND created_at_ms<=?",
              params: [account, key, state.clock() - 23n * 3_600_000n],
            },
          );
      }
      if (known === null) continue;
      state.db
        .prepare(
          "UPDATE checkouts SET stripe_id=? WHERE account_id=? AND request_key=?",
        )
        .run(known, account, key);
      let checkout: StripeObject;
      try {
        checkout = await get(state, `checkout/sessions/${stripeId(known)}`);
      } catch (error) {
        logRetry("reconciliation", error);
        continue;
      }
      try {
        await processEventInner(
          state,
          reconciliationEvent(state, "checkout.session.completed", known),
          false,
          account,
        );
      } catch (error) {
        logRetry("purchase", error);
      }
      if (typeof checkout.subscription === "string") {
        const subscription = stripeId(checkout.subscription);
        let current: StripeObject;
        try {
          current = await get(state, `subscriptions/${subscription}`);
        } catch (error) {
          logRetry("reconciliation", error);
          continue;
        }
        try {
          await processEventInner(
            state,
            reconciliationEvent(
              state,
              "customer.subscription.updated",
              subscription,
            ),
            false,
            account,
          );
        } catch (error) {
          logRetry("subscription", error);
        }
        if (typeof current.latest_invoice === "string") {
          try {
            await processEventInner(
              state,
              reconciliationEvent(
                state,
                "invoice.paid",
                stripeId(current.latest_invoice),
              ),
              false,
              account,
            );
          } catch (error) {
            logRetry("invoice", error);
          }
        }
      }
    } finally {
      release();
    }
  }
}

interface StoredSubscription {
  stripe_subscription_id: string;
  updated_at_ms: bigint;
}

/**
 * Re-reads subscriptions whose status was last applied too long ago. That is
 * `updated_at_ms`: a failed read, or an account read that only looked for a
 * renewal, moves `checked_at_ms`, which here only sets the order.
 */
async function reconcileSubscriptions(state: ServiceState) {
  const now = state.clock();
  const subscriptions = state.db
    .prepare<[bigint, bigint, bigint], StoredSubscription>(
      "SELECT stripe_subscription_id,updated_at_ms FROM subscriptions WHERE status NOT IN ('canceled','incomplete_expired') AND updated_at_ms<=CASE WHEN COALESCE(paid_through_ms,0)<=? THEN ? ELSE ? END ORDER BY checked_at_ms,id LIMIT 100",
    )
    .all(now, now - LAPSED_RECHECK_MS, now - RECHECK_MS);
  for (const row of subscriptions) {
    checkDeadline();
    await rereadSubscription(state, row);
  }
}

async function rereadSubscription(
  state: ServiceState,
  stored: StoredSubscription,
) {
  const subscription = stripeId(stored.stripe_subscription_id);
  state.db
    .prepare(
      "UPDATE subscriptions SET checked_at_ms=? WHERE stripe_subscription_id=?",
    )
    .run(state.clock(), subscription);
  const apply = async (phase: string, type: string, id: string) => {
    try {
      const event = reconciliationEvent(state, type, stripeId(id));
      await processEventInner(state, event, false);
      return true;
    } catch (error) {
      logRetry(phase, error);
      return false;
    }
  };
  let current: StripeObject;
  try {
    current = await get(state, `subscriptions/${subscription}`);
  } catch (error) {
    logRetry("reconciliation", error);
    return;
  }
  const invoice = current.latest_invoice;
  const invoiceRead =
    typeof invoice !== "string" ||
    (await apply("invoice", "invoice.paid", invoice));
  await apply("subscription", "customer.subscription.updated", subscription);
  // Applying the status marks the read complete, which needs the invoice too.
  if (!invoiceRead)
    state.db
      .prepare(
        "UPDATE subscriptions SET updated_at_ms=? WHERE stripe_subscription_id=?",
      )
      .run(stored.updated_at_ms, subscription);
}

export async function refreshRenewal(state: ServiceState, account: bigint) {
  if (!state.config.billing) return;
  await refreshOrganizationForAccount(state, account, { ifNeeded: true });
  let release: () => void;
  try {
    release = acquireBilling(state, `account:${account}`);
  } catch {
    return;
  }
  try {
    const row = state.db
      .prepare<[bigint, bigint, bigint], { stripe_subscription_id: string }>(
        "SELECT stripe_subscription_id FROM subscriptions WHERE account_id=? AND status NOT IN ('canceled','incomplete_expired') AND COALESCE(paid_through_ms,0)<=? AND checked_at_ms<=?-5000 ORDER BY checked_at_ms LIMIT 1",
      )
      .get(account, state.clock(), state.clock());
    if (!row) return;
    state.db
      .transaction(() =>
        reserveAttempt(
          state.db,
          account,
          "renewal",
          state.clock(),
          60_000n,
          6n,
        ),
      )
      .immediate();
    state.db
      .prepare(
        "UPDATE subscriptions SET checked_at_ms=? WHERE stripe_subscription_id=?",
      )
      .run(state.clock(), row.stripe_subscription_id);
    await withDeadline(10_000, (signal) =>
      billingDeadline.run(signal, async () => {
        const current = await get(
          state,
          `subscriptions/${stripeId(row.stripe_subscription_id)}`,
        );
        if (typeof current.latest_invoice === "string")
          await processEventInner(
            state,
            reconciliationEvent(
              state,
              "invoice.paid",
              stripeId(current.latest_invoice),
            ),
            false,
            account,
          );
      }),
    );
  } catch (error) {
    // Refresh failure never invents allowance; admission reads the ledger.
    logRetry("renewal", error);
  } finally {
    release();
  }
}
