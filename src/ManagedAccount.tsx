import { Alert, Button, Input, Select } from "./ui";
import BrowserSignInLink from "./BrowserSignInLink";
import ConfirmDialog from "./ConfirmDialog";
import catalog from "../config/managed-catalog.json";
import { version } from "../package.json";
import { useCallback, useEffect, useState, useRef } from "react";
import {
  getAppSettings,
  updateAppSettings,
  managedAccount,
  managedBilling,
  managedSignInBegin,
  managedSignInCancel,
  managedSignInFinish,
  managedSignOut,
  managedSetFunding,
  managedOpenTeam,
  managedBalance,
} from "./lib/api";
import { isWindows } from "./lib/platform";
import type { ManagedAccount as Account, FundingChoice } from "./types";

function needsSeatUpdate(minimum: string) {
  const current = version.split(".").map(Number),
    required = minimum.split(".").map(Number);
  if (
    required.length !== 3 ||
    required.some((part) => !Number.isSafeInteger(part) || part < 0)
  )
    return true;
  for (let i = 0; i < 3; i++) {
    if (current[i] !== required[i]) return current[i] < required[i];
  }
  return false;
}

/** An overdue or canceled plan can outlast its paid period, so the date may be past. */
function paidAccess(end: number | null, nowMs: number) {
  if (!end) return "";
  return `Paid access ${end > nowMs ? "ends" : "ended"} ${new Date(end).toLocaleDateString()}.`;
}

/** Says what each of Stripe's subscription statuses means for the customer. */
function describeSubscription(
  subscription: NonNullable<Account["subscription"]>,
  periodEndMs: number | null,
  nowMs: number,
) {
  const end = subscription.paidThroughMs ?? periodEndMs;
  const access = paidAccess(end, nowMs);
  const canceled = subscription.cancelAtPeriodEnd ? "Renewal canceled." : "";
  const renewal =
    end && end > nowMs
      ? new Date(end).toLocaleDateString()
      : "on a date not yet confirmed";
  const settle = "Open Manage billing to settle the payment.";
  const sentences: Record<string, string[]> = {
    active: canceled
      ? [canceled, access]
      : [`Your monthly plan renews ${renewal}.`],
    trialing: ["Your monthly plan is on trial.", canceled],
    past_due: ["Payment overdue.", canceled, access, settle],
    unpaid: [
      "Payment failed, so your monthly plan is on hold.",
      canceled,
      access,
      settle,
    ],
    paused: ["Your monthly plan is paused and does not renew.", access],
    canceled: ["Renewal canceled.", access],
    incomplete: [
      "Your monthly plan has not started, because its first payment is not complete.",
      settle,
    ],
    incomplete_expired: [
      "Your monthly plan never started, because its first payment was not completed. You are not being charged.",
    ],
  };
  return (
    sentences[subscription.status] ?? [
      "Open Manage billing to check your monthly plan.",
    ]
  )
    .filter(Boolean)
    .join(" ");
}

export default function ManagedAccount({
  compact = false,
  pricingOnly = false,
  fundingBusy = false,
}: {
  compact?: boolean;
  pricingOnly?: boolean;
  fundingBusy?: boolean;
}) {
  const [dismissedPurchase, setDismissedPurchase] = useState("");
  const accountHeading = useRef<HTMLHeadingElement>(null);
  const [showUsage, setShowUsage] = useState(false);
  const usageTrigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (showUsage) accountHeading.current?.focus();
  }, [showUsage]);
  const [showPlans, setShowPlans] = useState(false);
  const plansTrigger = useRef<HTMLButtonElement>(null);
  const plansHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (showPlans) plansHeading.current?.focus();
  }, [showPlans]);
  const [product, setProduct] = useState<"monthly" | "pack">("monthly");
  const [account, setAccount] = useState<Account | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState("");
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [confirmFunding, setConfirmFunding] = useState<FundingChoice | null>(
    null,
  );
  const refreshGeneration = useRef(0);
  const operationPending = useRef(false);
  const refresh = useCallback(async () => {
    if (operationPending.current) return;
    const generation = ++refreshGeneration.current;
    try {
      const next = await managedAccount();
      if (generation === refreshGeneration.current) {
        setAccount(next);
        setError("");
      }
    } catch (reason) {
      if (generation !== refreshGeneration.current) return;
      const message = String(reason);
      if (message.includes("sign_in_required")) {
        setAccount(null);
        setError("Sign in again to use Savvy managed.");
      } else if (message.includes("payment_pending"))
        setError("Payment is still processing. Refresh after confirmation.");
      // The desktop's words for a service that did not answer at all.
      else if (/could not reach the|sign-in service unavailable/.test(message))
        setError(
          "Savvy is offline. Reconnect to refresh your balance and use managed assistance.",
        );
      else
        setError(
          `Could not refresh your account: ${message.replace(/^\w+: /, "")}`,
        );
    } finally {
      if (generation === refreshGeneration.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    const onFocus = () => void refresh();
    const initial = window.setTimeout(onFocus, 0);
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(onFocus, compact ? 5000 : 60_000);
    return () => {
      window.clearTimeout(initial);
      refreshGeneration.current += 1;
      void managedSignInCancel().catch(() => undefined);
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [refresh, compact]);
  async function run(action: () => Promise<void>) {
    if (operationPending.current) return;
    operationPending.current = true;
    refreshGeneration.current += 1;
    setBusy(true);
    setError("");
    try {
      await action();
      operationPending.current = false;
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      operationPending.current = false;
      setBusy(false);
      setCode("");
    }
  }
  function openBilling() {
    void run(() =>
      managedBilling("portal").catch((reason) => {
        // The service has no billing account before the first checkout.
        if (!String(reason).includes("payment_pending")) throw reason;
        throw new Error(
          `You have not bought anything yet, so there is no billing to manage.${account?.organization ? " For seats, use Manage organization." : ""}`,
        );
      }),
    );
  }
  const offers = account?.catalog ?? catalog;
  const unbilled = account?.catalog === null;
  const pending = (product: string) =>
    account?.pendingPurchases?.some((purchase) => purchase.product === product);
  const balance = account ? managedBalance(account) : null;
  const organizationFunding = account?.funding?.kind === "organization";
  const teamSupported = account?.organization !== undefined;
  const fundingUnavailable =
    account?.funding?.kind === "unavailable" ||
    (organizationFunding &&
      (!account?.organization?.assignmentId ||
        !account?.organizationAllowance ||
        account.organization.id !==
          (account.funding as { organizationId: string }).organizationId));
  const remaining = balance
    ? balance.meetingMsAvailable + balance.meetingMsReserved
    : 0;
  const paymentPending =
    !!account?.paymentPending || !!account?.pendingPurchases?.length;
  const confirmedPurchase = account?.latestConfirmedPurchase;
  const purchaseKey = JSON.stringify([
    account?.identity?.issuer,
    account?.identity?.subject,
    account?.accountIdentity,
    confirmedPurchase?.attemptId,
  ]);
  const failedProduct =
    !paymentPending &&
    confirmedPurchase &&
    ["failed", "expired"].includes(confirmedPurchase.status) &&
    ["monthly", "pack"].includes(confirmedPurchase.product)
      ? (confirmedPurchase.product as "monthly" | "pack")
      : null;
  const recoveryVisible = !!failedProduct && dismissedPurchase !== purchaseKey;
  const noPersonalPlan =
    !!account &&
    !account.subscription &&
    account.meetingMsAvailable + account.meetingMsReserved === 0 &&
    account.briefsAvailable === 0 &&
    !paymentPending &&
    !account.pendingPurchases?.length &&
    !account.latestConfirmedPurchase;
  // A member whose seat pays needs no personal plan, also when the seat is used up.
  const noPlan = noPersonalPlan && !organizationFunding;
  const warning =
    account &&
    !noPlan &&
    (paymentPending && !organizationFunding && remaining <= 0
      ? "Assistance paused while payment is processing. Refresh after confirmation, then explicitly resume."
      : remaining <= 0
        ? organizationFunding
          ? "Organization assistance paused. Ask your owner about your seat allowance, or explicitly choose personal funding after ending this meeting."
          : "Assistance paused. Buy a pack, then explicitly resume your meeting."
        : remaining <= 120000
          ? "Two minutes or less remain."
          : remaining <= 600000
            ? "Ten minutes or less remain."
            : !organizationFunding &&
                account.monthlyMsTotal > 0 &&
                account.monthlyMsUsed >= account.monthlyMsTotal * 0.8
              ? "80% of your included meeting time has been used."
              : "");
  const computer = isWindows() ? "PC" : "Mac";
  // An error shows once: in the open dialog, else in the pricing block, else below.
  const dialogOpen = confirmSignOut || !!confirmFunding;
  const pricing = (
    <section
      className="settings-group managed-pricing"
      aria-label="Plans and pricing"
    >
      <fieldset disabled={busy}>
        <legend className="sr-only">Choose your allowance</legend>
        {(["monthly", "pack"] as const).map((option) => (
          <label
            key={option}
            className={`onboarding-provider managed-offer ${product === option ? "selected" : ""}`}
          >
            <Input
              type="radio"
              name="managed-offer"
              checked={product === option}
              onChange={() => setProduct(option)}
            />
            <span>
              <span className="managed-offer-title">
                <strong>
                  {option === "monthly" ? "Monthly plan" : "Hours pack"}
                </strong>
                <strong>
                  ${offers[option].amountCents / 100}
                  {option === "monthly" ? " / month" : " once"}
                </strong>
              </span>
              {offers[option].hours} meeting hours and {offers[option].briefs}{" "}
              briefs.
              <span className="managed-offer-terms">
                {option === "monthly"
                  ? "Renews monthly. Included time expires at the period end."
                  : "One payment. No scheduled expiry."}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      <p>
        Account creation is free. Checkout is a separate step, hosted by Stripe.
      </p>
      <Button
        variant="primary"
        disabled={
          loading || busy || account?.purchaseAvailability?.[product] === false
        }
        onClick={() =>
          void run(async () => {
            if (!account) {
              const authorization = await managedSignInBegin();
              setCode(authorization.authorizationUrl);
              setAccount(await managedSignInFinish(authorization));
            }
            const settings = await getAppSettings();
            await updateAppSettings({ ...settings, serviceMode: "managed" });
            await managedBilling(product);
          })
        }
      >
        {busy
          ? "Opening…"
          : pending(product)
            ? "Reopen pending checkout"
            : "Continue to checkout"}
      </Button>
      {busy && !account && <BrowserSignInLink url={code} />}
      {busy && !account && (
        <Button
          onClick={() =>
            void managedSignInCancel().catch((reason) =>
              setError(String(reason)),
            )
          }
        >
          Cancel sign-in
        </Button>
      )}
      {error && !dialogOpen && <Alert role="alert">{error}</Alert>}
      <p>
        Returning from checkout does not confirm payment. Refresh your account
        to check the result.
      </p>
    </section>
  );
  if (pricingOnly) return pricing;
  if (compact)
    return (
      <section aria-label="Managed assistance status">
        <Alert
          variant={error ? "error" : warning ? "warning" : "info"}
          role="status"
          aria-live="polite"
        >
          {error ||
            (fundingUnavailable
              ? "Your selected funding is unavailable. Review the payer in Account. Personal credit will not be used automatically."
              : "") ||
            warning ||
            (account
              ? `${Math.floor(remaining / 60000)} ${organizationFunding ? "organization" : "managed"} minutes and ${balance?.briefsAvailable ?? 0} briefs remain.`
              : loading
                ? "Loading your account…"
                : "Sign in to Savvy in Account before using managed assistance.")}
        </Alert>
        {organizationFunding ? null : unbilled ? (
          <p>This backend has no billing.</p>
        ) : (
          <>
            <Button
              disabled={busy || !account}
              onClick={() => void run(() => managedBilling("pack"))}
            >
              {pending("pack") ? "Retry pending hours pack" : "Buy hours pack"}
            </Button>
            <p>After buying, explicitly resume paused assistance.</p>
          </>
        )}
      </section>
    );
  return (
    <section
      aria-label="Savvy managed account"
      className={`settings-group managed-account ${noPlan ? "managed-empty-account" : ""}`}
    >
      <h2 ref={accountHeading} tabIndex={-1} className="group-title">
        {showUsage && account && !recoveryVisible
          ? "Plan and usage"
          : "Your account"}
      </h2>

      {loading && !account ? (
        <Alert variant="info" role="status">
          Loading your account…
        </Alert>
      ) : !account ? (
        <>
          <Button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const authorization = await managedSignInBegin();
                setCode(authorization.authorizationUrl);
                setAccount(await managedSignInFinish(authorization));
                setCode("");
              })
            }
          >
            Sign in to Savvy
          </Button>
          {busy && (
            <>
              <BrowserSignInLink url={code} />
              <Alert variant="info" role="status">
                Continue sign-in in your browser. Your meeting stays paused.
              </Alert>
              <Button
                onClick={() =>
                  void managedSignInCancel()
                    .then(() => setCode(""))
                    .catch((reason) => setError(String(reason)))
                }
              >
                Cancel sign-in
              </Button>
            </>
          )}
        </>
      ) : (
        <>
          <p>
            Signed in as{" "}
            {account.identity?.name ||
              account.identity?.email ||
              account.accountIdentity ||
              "Synthetic demo account"}
            {!noPlan && !recoveryVisible && !paymentPending && (
              <>
                . {Math.floor(remaining / 60000)} meeting minutes and{" "}
                {balance?.briefsAvailable ?? 0} briefs remain
                {organizationFunding
                  ? " on your organization seat"
                  : teamSupported
                    ? " personally"
                    : ""}
                .
              </>
            )}
          </p>
          {(teamSupported || organizationFunding || fundingUnavailable) && (
            <section
              aria-label="Assistance funding"
              className="managed-empty-card"
            >
              <h3 className="group-title">Pay for assistance with</h3>
              <Select
                label="Assistance funding"
                selectedValue={
                  account.funding?.kind === "unavailable"
                    ? "unavailable"
                    : organizationFunding
                      ? "organization"
                      : "personal"
                }
                disabled={busy || fundingBusy || account.fundingLocked}
                options={[
                  ...(account.funding?.kind === "unavailable"
                    ? [
                        {
                          value: "unavailable",
                          label: "Choose a payer",
                          disabled: true,
                        },
                      ]
                    : []),
                  { value: "personal", label: "Personal allowance" },
                  ...(account.organization || organizationFunding
                    ? [
                        {
                          value: "organization",
                          label:
                            account.organization?.name ??
                            "Unavailable organization seat",
                          disabled:
                            !account.organization?.assignmentId ||
                            !account.organizationAllowance,
                        },
                      ]
                    : []),
                ]}
                onSelect={(value) => {
                  if (value === "personal")
                    setConfirmFunding({ kind: "personal" });
                  else if (account.organization)
                    setConfirmFunding({
                      kind: "organization",
                      organizationId: account.organization.id,
                    });
                }}
              />
              <p>
                New briefs and meetings use this payer. Personal credit is never
                used automatically if a seat becomes unavailable.
              </p>
              {(fundingBusy || account.fundingLocked) && (
                <p>
                  End the meeting and finish or cancel pending briefs before
                  changing funding.
                </p>
              )}
              {fundingUnavailable && (
                <Alert variant="warning" role="alert">
                  {account.fundingError ??
                    "Your selected organization seat is unavailable. Ask the owner for a seat, or deliberately choose personal funding."}
                </Alert>
              )}
            </section>
          )}
          {teamSupported && (
            <section
              aria-label="Organization seat"
              className="managed-empty-card"
            >
              <h3 className="group-title">
                {account.organization?.name ?? "Organization seats"}
              </h3>
              {account.organization ? (
                <>
                  <p>
                    {account.organization.assignmentId
                      ? `Seat ${account.organization.seatNumber}`
                      : "You are a member without a paid seat. Ask the owner to assign one."}
                  </p>
                  {account.organizationAllowance && (
                    <p>
                      {Math.floor(
                        Math.max(
                          0,
                          account.organizationAllowance.totalMs -
                            account.organizationAllowance.usedMs -
                            account.organizationAllowance.reservedMs,
                        ) / 60000,
                      )}{" "}
                      seat minutes and{" "}
                      {Math.max(
                        0,
                        account.organizationAllowance.totalBriefs -
                          account.organizationAllowance.usedBriefs -
                          account.organizationAllowance.reservedBriefs,
                      )}{" "}
                      briefs available.
                      {account.organization.seatPeriodEndMs
                        ? ` Expires ${new Date(account.organization.seatPeriodEndMs).toLocaleDateString()}.`
                        : ""}
                    </p>
                  )}
                  <p>
                    The owner sees membership, seat assignment and aggregate
                    usage. Your files, connections and meeting content stay
                    private.
                  </p>
                  <p>
                    Seats require Savvy{" "}
                    {account.organization.minimumDesktopVersion} or later on Mac
                    and Windows.
                  </p>
                  {needsSeatUpdate(
                    account.organization.minimumDesktopVersion,
                  ) && (
                    <Alert variant="warning" role="status">
                      Update Savvy to use your team seat.{" "}
                      <a
                        href="https://github.com/jamalavedra/savvy/releases/latest"
                        target="_blank"
                        rel="noreferrer"
                      >
                        Get the latest desktop release
                      </a>
                      .
                    </Alert>
                  )}
                </>
              ) : (
                <p>
                  Buy seats for colleagues or manage an invitation in your
                  browser.
                </p>
              )}
              <Button disabled={busy} onClick={() => void run(managedOpenTeam)}>
                Manage organization
              </Button>
            </section>
          )}
          {!noPersonalPlan &&
            !recoveryVisible &&
            !paymentPending &&
            (account.allowances ? (
              <div className="managed-allowances">
                {(["monthly", "pack"] as const).map((kind) => {
                  const balance = account.allowances![kind];
                  const minutes = Math.floor(
                    (balance.meetingMsAvailable + balance.meetingMsReserved) /
                      60000,
                  );
                  const label =
                    kind === "monthly"
                      ? "Monthly remaining"
                      : "Purchased packs";
                  return (
                    <section
                      key={kind}
                      aria-label={label}
                      className="managed-empty-card"
                    >
                      <h3 className="group-title">{label}</h3>
                      <div className="managed-empty-balances">
                        <strong>
                          {Math.floor(minutes / 60)} h {minutes % 60} min
                        </strong>
                        <strong>{balance.briefsAvailable} briefs</strong>
                      </div>
                      <p>
                        {kind === "monthly"
                          ? "Included usage expires at the paid period end."
                          : "No scheduled expiry."}
                      </p>
                    </section>
                  );
                })}
              </div>
            ) : (
              <p>
                Monthly and pack breakdown is unavailable. The total balance
                above remains available.
              </p>
            ))}
          {account.subscription && !recoveryVisible && !paymentPending && (
            <p>
              {describeSubscription(
                account.subscription,
                account.periodEndMs,
                account.nowMs,
              )}{" "}
              Purchased packs remain available.
            </p>
          )}
          {paymentPending && (
            <section
              aria-label="Payment pending"
              className="managed-empty-card managed-payment-recovery"
            >
              <h3>
                {pending("pack") && !pending("monthly")
                  ? "Hours pack payment"
                  : pending("monthly") && !pending("pack")
                    ? "Monthly plan payment"
                    : "Payment confirmation"}
              </h3>
              <Alert variant="info" role="status">
                Payment pending.
              </Alert>
              <p>
                We are checking your payment. You can keep using any remaining
                allowance.
              </p>
              <p>
                {Math.floor(remaining / 60000)} meeting minutes and{" "}
                {balance?.briefsAvailable ?? 0} briefs remain.
              </p>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => void refresh()}
              >
                Refresh account
              </Button>
              {(["monthly", "pack"] as const).map((kind) =>
                pending(kind) ? (
                  <Button
                    key={kind}

                    disabled={
                      busy || account.purchaseAvailability?.[kind] === false
                    }
                    onClick={() => void run(() => managedBilling(kind))}
                  >
                    {kind === "monthly"
                      ? "Retry pending monthly plan"
                      : "Retry pending hours pack"}
                  </Button>
                ) : null,
              )}
              <p>
                Payment is confirmed by Savvy. Returning from the browser does
                not confirm it.
              </p>
            </section>
          )}
          {!noPlan && !recoveryVisible && !paymentPending && (
            <p>Updated {new Date(account.nowMs).toLocaleTimeString()}.</p>
          )}
          {warning && !recoveryVisible && (
            <Alert variant="warning" role="status" aria-live="polite">
              {warning}
            </Alert>
          )}
          {unbilled && <p>This backend has no billing.</p>}
          {!unbilled && !noPlan && !recoveryVisible && !paymentPending && (
            <>
              {!showUsage && !paymentPending && (
                <Button
                  ref={usageTrigger}
                  variant="primary"
                  onClick={() => setShowUsage(true)}
                >
                  Plan and usage
                </Button>
              )}
              {showUsage && (
                <section
                  aria-label="Hours pack offer"
                  className="managed-empty-card"
                >
                  <h3>Hours pack · ${offers.pack.amountCents / 100} once</h3>
                  <p>
                    {offers.pack.hours} meeting hours · {offers.pack.briefs}{" "}
                    briefs
                  </p>
                  <p>No scheduled expiry. Monthly allowance is used first.</p>
                </section>
              )}
              {(showUsage || paymentPending || failedProduct) && (
                <>
                  <Button
                    disabled={
                      busy ||
                      account.purchaseAvailability?.monthly === false ||
                      (!pending("monthly") &&
                        !!account.subscription &&
                        !["canceled", "incomplete_expired"].includes(
                          account.subscription.status,
                        ))
                    }
                    onClick={() => void run(() => managedBilling("monthly"))}
                  >
                    {pending("monthly")
                      ? "Retry pending monthly plan"
                      : "Monthly plan"}
                  </Button>
                  <Button
                    disabled={
                      busy || account.purchaseAvailability?.pack === false
                    }
                    onClick={() => void run(() => managedBilling("pack"))}
                  >
                    {pending("pack")
                      ? "Retry pending hours pack"
                      : "Buy hours pack"}
                  </Button>
                </>
              )}
              <Button disabled={busy} onClick={openBilling}>
                Manage billing
              </Button>
              {showUsage && (
                <Button
                  onClick={() => {
                    setShowUsage(false);
                    requestAnimationFrame(() => usageTrigger.current?.focus());
                  }}
                >
                  Back to account
                </Button>
              )}
              <p>
                Checkout can take time to confirm. Returning from the browser
                does not activate allowance.
              </p>
            </>
          )}
        </>
      )}
      {noPlan && (
        <>
          <div className="managed-empty-card">
            <p className="group-title">No plan yet</p>
            <div className="managed-empty-balances">
              <strong>0 meeting hours</strong>
              <strong>0 briefs</strong>
            </div>
            <p>Choose a plan when you are ready to use Savvy.</p>
          </div>
          {showPlans ? (
            <>
              <h3 ref={plansHeading} tabIndex={-1}>
                Plans and pricing
              </h3>
              {pricing}
              <Button
                onClick={() => {
                  setShowPlans(false);
                  requestAnimationFrame(() => plansTrigger.current?.focus());
                }}
              >
                Back to account
              </Button>
            </>
          ) : (
            <Button
              ref={plansTrigger}
              variant="primary"
              onClick={() => setShowPlans(true)}
            >
              View plans and pricing
            </Button>
          )}
          <p>
            You can browse local history and prepare your context without a
            purchase.
          </p>
        </>
      )}
      {failedProduct && recoveryVisible && (
        <section
          aria-label="Payment not completed"
          className="managed-empty-card managed-payment-recovery"
        >
          <h3>Payment not completed</h3>
          <Alert variant="info" role="status">
            This checkout attempt is closed. No time or briefs were added.
          </Alert>
          <p>
            Your existing allowance is unchanged. You can try again when you are
            ready.
          </p>
          <Button
            variant="primary"
            disabled={
              busy || account?.purchaseAvailability?.[failedProduct] === false
            }
            onClick={() => void run(() => managedBilling(failedProduct))}
          >
            Try checkout again
          </Button>
          <Button
            disabled={busy}
            onClick={() => {
              setDismissedPurchase(purchaseKey);
              accountHeading.current?.focus();
            }}
          >
            Back to account
          </Button>
        </section>
      )}
      {confirmSignOut && (
        <ConfirmDialog
          title="Sign out of Savvy?"
          confirm="Sign out"
          confirmVariant="danger"
          busy={busy}
          onCancel={() => setConfirmSignOut(false)}
          onConfirm={() =>
            void run(async () => {
              await managedSignOut();
              setShowUsage(false);
              setConfirmSignOut(false);
            })
          }
        >
          <p>
            End your meeting first. Local history stays on this {computer}.
            Signing out does not cancel your subscription.
          </p>
          {!unbilled && (
            <Button disabled={busy} onClick={openBilling}>
              Manage billing
            </Button>
          )}
          {error && <Alert role="alert">{error}</Alert>}
        </ConfirmDialog>
      )}
      {confirmFunding && (
        <ConfirmDialog
          title="Change assistance funding?"
          confirm="Use this payer"
          busy={busy}
          onCancel={() => setConfirmFunding(null)}
          onConfirm={() =>
            void run(async () => {
              await managedSetFunding(confirmFunding);
              setConfirmFunding(null);
            })
          }
        >
          <p>
            Future briefs and meetings will use{" "}
            {confirmFunding.kind === "personal"
              ? "your personal allowance"
              : "your assigned organization seat"}
            . Existing allowance stays with its current payer.
          </p>
          {error && (
            <Alert variant="error" role="alert">
              {error}
            </Alert>
          )}
        </ConfirmDialog>
      )}
      <Button disabled={busy} onClick={() => setConfirmSignOut(true)}>
        Sign out
      </Button>
      <p>Signing out or choosing your own providers does not cancel billing.</p>
      {!paymentPending && (
        <Button onClick={() => void refresh()}>Refresh account</Button>
      )}
      {!noPlan && !recoveryVisible && !paymentPending && (
        <details className="ui-disclosure managed-processing">
          <summary>Pricing and data processing</summary>
          <p>
            Audio passes through Savvy to Deepgram Nova-3 with training opt-out.
            Selected brief evidence and meeting context pass through Savvy to
            Fireworks GLM-5.3. Documents and history stay on this {computer}.
          </p>
          <p>
            {`$${offers.monthly.amountCents / 100} monthly includes ${offers.monthly.hours} meeting hours and ${offers.monthly.briefs} briefs. `}
            {`$${offers.pack.amountCents / 100} once includes ${offers.pack.hours} hours and ${offers.pack.briefs} briefs with no scheduled expiry. `}
            Included usage expires at the paid period end. Two audio sources
            count as one meeting clock. Pause stops usage. No automatic
            overages.
          </p>
        </details>
      )}
      {error && !dialogOpen && !(noPlan && showPlans) && (
        <Alert role="alert">{error}</Alert>
      )}
    </section>
  );
}
