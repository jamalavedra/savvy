import { Alert, Button, Input, Select } from "./ui";
import { useEffect, useRef, useState } from "react";
import {
  attachConnectedSource,
  removeConnectedSource,
  sourceConnect,
  sourceConnections,
  sourceDisconnect,
  sourceSearch,
  SOURCE_PROVIDERS,
  type SourceConnection,
} from "./lib/api";
import type { ClientWorkspace, SourceRecord, SourceRefresh } from "./types";

const CONSENT_NOTICES: Record<string, string> = {
  gmail:
    "Google currently asks to let Composio send and permanently delete all Gmail messages and read contacts and profile data. Savvy only reads threads you select.",
  googledrive:
    "Google currently asks to let Composio edit and delete all Drive files. Savvy only reads documents you select.",
  outlook:
    "Microsoft currently asks to let Composio send and delete mail and edit calendars, contacts, and mailbox settings. Savvy only reads threads you select.",
};

export default function ConnectedSources({
  client,
  disabled,
  refreshes,
  onClientChange,
}: {
  client: ClientWorkspace;
  disabled: boolean;
  refreshes: SourceRefresh[];
  onClientChange: (client: ClientWorkspace) => void;
}) {
  const [connections, setConnections] = useState<SourceConnection[]>([]);
  const [provider, setProvider] = useState<string>(SOURCE_PROVIDERS[0].id);
  const [kind, setKind] = useState<string>(SOURCE_PROVIDERS[0].kinds[0]);
  const [query, setQuery] = useState("");
  const [records, setRecords] = useState<SourceRecord[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const operationPending = useRef(false);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [connectUrl, setConnectUrl] = useState("");
  const connection = connections.find((item) => item.provider === provider);
  const accountId = connection?.accountId ?? null;
  const availableKinds = SOURCE_PROVIDERS.find((item) => item.id === provider)
    ?.kinds ?? ["account"];

  function clearResults() {
    setRecords([]);
    setSearched(false);
    setCursor(null);
    setError(null);
  }
  // Results and their next page belong to the account that was searched.
  const [resultsAccount, setResultsAccount] = useState(accountId);
  if (resultsAccount !== accountId) {
    setResultsAccount(accountId);
    clearResults();
  }

  useEffect(() => {
    let latest = 0;
    const reload = () => {
      const request = ++latest;
      void sourceConnections()
        .then((items) => {
          if (request !== latest) return;
          setConnections(items);
          setLoadError(null);
        })
        .catch((reason) => {
          if (request === latest) setLoadError(String(reason));
        });
    };
    reload();
    window.addEventListener("focus", reload);
    return () => {
      latest += 1;
      window.removeEventListener("focus", reload);
    };
  }, []);

  async function run(action: () => Promise<void>) {
    if (disabled || operationPending.current) return;
    operationPending.current = true;
    setWorking(true);
    setError(null);
    setLoadError(null);
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      operationPending.current = false;
      setWorking(false);
    }
  }
  async function search(next?: string | null) {
    if (
      disabled ||
      operationPending.current ||
      !connection?.accountId ||
      !query.trim()
    )
      return;
    setSearching(true);
    await run(async () => {
      const result = await sourceSearch(
        provider,
        kind,
        connection.accountId!,
        query.trim(),
        next,
      );
      setRecords((current) => {
        const shown = next ? current : [];
        // Outlook pages by message, so a later page can repeat a thread.
        const added = result.records.filter(
          ({ recordId }) => !shown.some((item) => item.recordId === recordId),
        );
        return [...shown, ...added];
      });
      setCursor(result.nextCursor);
      setSearched(true);
    });
    setSearching(false);
  }
  const attached = new Set(
    (client.connectedSources ?? []).map(
      (source) =>
        `${source.provider}:${source.kind}:${source.accountId}:${source.recordId}`,
    ),
  );
  return (
    <section className="connected-sources" aria-label="Connected sources">
      <h3>Connected sources</h3>
      <p>
        Connect an app, then choose the records for this client. Savvy saves a
        local Markdown copy.
      </p>
      {!connection?.connected && CONSENT_NOTICES[provider] && (
        <p>{CONSENT_NOTICES[provider]}</p>
      )}
      <div className="connected-source-controls">
        <label>
          App{" "}
          <Select
            label="App"
            selectedValue={provider}
            options={SOURCE_PROVIDERS.map(({ id: value, label }) => ({
              value,
              label,
            }))}
            disabled={disabled || working}
            onSelect={(next) => {
              setProvider(next);
              setKind(
                SOURCE_PROVIDERS.find((item) => item.id === next)?.kinds[0] ??
                  "account",
              );
              clearResults();
              setConnectUrl("");
            }}
          />
        </label>
        <label>
          Record type{" "}
          <Select
            label="Record type"
            selectedValue={kind}
            options={availableKinds.map((value) => ({
              value,
              label: value.charAt(0).toUpperCase() + value.slice(1),
            }))}
            disabled={disabled || working}
            onSelect={(value) => {
              setKind(value);
              clearResults();
            }}
          />
        </label>
        {connection?.connected ? (
          <Button
            disabled={disabled || working}
            onClick={() =>
              void run(async () => {
                await sourceDisconnect(provider);
                setConnections(await sourceConnections());
                setConnectUrl("");
              })
            }
          >
            Disconnect
          </Button>
        ) : (
          <Button
            disabled={disabled || working}
            onClick={() =>
              void run(async () => {
                setConnectUrl(await sourceConnect(provider));
                setConnections(await sourceConnections());
              })
            }
          >
            Connect
          </Button>
        )}
      </div>
      {connectUrl && !connection?.connected && (
        <details className="ui-disclosure">
          <summary>Browser didn’t open?</summary>
          <label>
            Copy this connection link into your browser
            <Input
              aria-label="Connection link"
              readOnly
              value={connectUrl}
              onFocus={(event) => event.currentTarget.select()}
            />
          </label>
        </details>
      )}
      {connection?.status && connection.status !== "DISCONNECTED" && (
        <Alert variant="info" role="status">
          Connection: {connection.status.toLowerCase().replace(/_/g, " ")}
        </Alert>
      )}
      {connection?.connected && (
        <form
          className="connected-source-controls"
          onSubmit={(event) => {
            event.preventDefault();
            void search();
          }}
        >
          <label>
            Search records{" "}
            <Input
              value={query}
              disabled={disabled || working}
              maxLength={120}
              onChange={(event) => {
                setQuery(event.target.value);
                setSearched(false);
                setCursor(null);
              }}
            />
          </label>
          <Button type="submit" disabled={disabled || working || !query.trim()}>
            {searching ? "Searching…" : "Search"}
          </Button>
        </form>
      )}
      {searching && <Alert variant="info">Searching records…</Alert>}
      {connection?.connected &&
        searched &&
        !working &&
        records.length === 0 &&
        !error && (
          <Alert variant="info">No records found. Try another search.</Alert>
        )}
      {records.length > 0 && (
        <ul className="connected-source-list">
          {records.map((record) => (
            <li key={`${record.provider}:${record.kind}:${record.recordId}`}>
              <span>{record.title}</span>
              <Button
                aria-label={`${attached.has(`${record.provider}:${record.kind}:${record.accountId}:${record.recordId}`) ? "Attached" : "Attach"} ${record.title}`}
                disabled={
                  disabled ||
                  working ||
                  attached.has(
                    `${record.provider}:${record.kind}:${record.accountId}:${record.recordId}`,
                  )
                }
                onClick={() =>
                  void run(async () =>
                    onClientChange(
                      await attachConnectedSource(client.id, record),
                    ),
                  )
                }
              >
                {attached.has(
                  `${record.provider}:${record.kind}:${record.accountId}:${record.recordId}`,
                )
                  ? "Attached"
                  : "Attach"}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {cursor && (
        <Button
          disabled={disabled || working}
          onClick={() => void search(cursor)}
        >
          More results
        </Button>
      )}
      {(client.connectedSources ?? []).length > 0 && (
        <>
          <h4>Selected for this client</h4>
          <p>
            Removing a selection stops refreshes. Its local copy stays in the
            client folder and can still be cited until you remove the file.
          </p>
          <ul className="connected-source-list">
            {(client.connectedSources ?? []).map((source) => {
              const status = refreshes.find(
                (item) =>
                  item.provider === source.provider &&
                  item.kind === source.kind &&
                  item.accountId === source.accountId &&
                  item.recordId === source.recordId,
              );
              return (
                <li
                  key={`${source.provider}:${source.kind}:${source.accountId}:${source.recordId}`}
                >
                  <div className="connected-source-copy">
                    {source.title}{" "}
                    <small>
                      {source.provider} ·{" "}
                      {status
                        ? `${status.status} ${status.refreshedAt ? new Date(status.refreshedAt).toLocaleString() : "never refreshed"}`
                        : source.refreshedAt
                          ? `Refreshed ${new Date(source.refreshedAt).toLocaleString()}`
                          : "Not refreshed"}
                    </small>
                    {status?.error && (
                      <Alert>
                        {status.error.startsWith("sign_in_required:")
                          ? "This selection belongs to a disconnected account. Reconnect the app, search and attach the record again, then remove this selection."
                          : status.error}
                      </Alert>
                    )}
                  </div>
                  <Button
                    aria-label={`Remove selection ${source.title}`}
                    disabled={disabled || working}
                    onClick={() =>
                      void run(async () =>
                        onClientChange(
                          await removeConnectedSource(client.id, source),
                        ),
                      )
                    }
                  >
                    Remove selection
                  </Button>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {(error ?? loadError) && <Alert role="alert">{error ?? loadError}</Alert>}
    </section>
  );
}
