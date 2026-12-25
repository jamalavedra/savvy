import { Alert, Button, Input } from "./ui";
import { useEffect, useRef, useState } from "react";
import AudioCheck from "./AudioCheck";
import FolderAlert from "./FolderAlert";
import {
  getAppStatus,
  getRecommendationProviderStatus,
  getTranscriptionKeyStatus,
  managedAccount,
  managedBalance,
} from "./lib/api";
import type { AppSettings, ClientWorkspace } from "./types";

type Reading = {
  microphone: string;
  system: string;
  transcription: string;
  assistance: string;
  allowance: number | null;
  eligible: boolean;
  assistanceAvailable: boolean;
};

export default function MeetingReadiness({
  settings,
  clientName,
  folder,
  busy,
  onBack,
  onStart,
  onConfigure,
}: {
  settings: AppSettings;
  clientName: string;
  /** The client folder that the meeting uses. A general meeting has none. */
  folder?: { client: ClientWorkspace; reading: boolean; onRead: () => void };
  busy: boolean;
  onBack: () => void;
  onStart: () => void;
  onConfigure: () => void;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const [reading, setReading] = useState<Reading | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [audioOpen, setAudioOpen] = useState(false);
  const [allowUnavailableAI, setAllowUnavailableAI] = useState(false);
  const native = Boolean(window.__TAURI_INTERNALS__);
  const managed = settings.serviceMode === "managed";
  useEffect(() => title.current?.focus(), []);
  useEffect(() => {
    let disposed = false;
    async function check() {
      setReading(null);
      setError(null);
      setAllowUnavailableAI(false);
      if (!native) {
        setReading({
          microphone: "Not checked",
          system: "Not checked",
          transcription: "Synthetic demo",
          assistance: "Synthetic demo",
          allowance: null,
          eligible: true,
          assistanceAvailable: true,
        });
        return;
      }
      try {
        const result: Reading = {
          microphone: "Not checked",
          system: "Not checked",
          transcription: "Not checked",
          assistance: "Not checked",
          allowance: null,
          eligible: true,
          assistanceAvailable: true,
        };
        if ((await getAppStatus()).platform === "macos") {
          const { checkMicrophonePermission, checkScreenRecordingPermission } =
            await import("tauri-plugin-macos-permissions-api");
          const [mic, system] = await Promise.all([
            checkMicrophonePermission(),
            settings.microphoneOnly
              ? Promise.resolve(false)
              : checkScreenRecordingPermission(),
          ]);
          result.microphone = mic
            ? "Permission granted"
            : "Permission required";
          result.system = system ? "Permission granted" : "Permission required";
        }
        if (managed) {
          const account = await managedAccount();
          if (!account)
            throw new Error("Sign in to Savvy to check your allowance.");
          result.allowance = managedBalance(account).meetingMsAvailable;
          result.eligible = result.allowance > 0;
          result.transcription = result.eligible
            ? "Allowance available"
            : "No allowance";
          result.assistance = "Savvy assistance selected";
        } else {
          const [keys, provider] = await Promise.all([
            getTranscriptionKeyStatus(),
            getRecommendationProviderStatus(),
          ]);
          result.eligible = keys[settings.transcriptionProvider];
          result.transcription = result.eligible
            ? "API key configured"
            : "API key required";
          // A meeting falls back to the other tool when the selected one is not ready.
          result.assistanceAvailable = provider.some(
            (item) => item.available && item.credentialPresent,
          );
          result.assistance = result.assistanceAvailable
            ? "Provider available"
            : provider.some((item) => item.available)
              ? "Provider sign-in required"
              : "Provider unavailable";
        }
        if (!disposed) setReading(result);
      } catch (reason) {
        if (!disposed)
          setError(reason instanceof Error ? reason.message : String(reason));
      }
    }
    void check();
    return () => {
      disposed = true;
    };
  }, [
    native,
    managed,
    settings.microphoneOnly,
    settings.transcriptionProvider,
    revision,
  ]);

  const pending = error ? "Not verified" : "Checking…";
  return (
    <div className="page-content prepare-page meeting-readiness">
      <div className="page-title">
        <h1 tabIndex={-1} ref={title}>
          {clientName}
        </h1>
        <p>{managed ? "Savvy assistance" : "Your own providers"}</p>
      </div>
      <h2 className="group-title">Before you start</h2>
      <dl className="prepare-card readiness-checks" aria-live="polite">
        <div>
          <dt>Microphone</dt>
          <dd>{reading?.microphone ?? pending}</dd>
        </div>
        <div>
          <dt>Meeting audio</dt>
          <dd>
            {settings.microphoneOnly
              ? "Microphone only"
              : (reading?.system ?? pending)}
          </dd>
        </div>
        <div>
          <dt>Transcription</dt>
          <dd>{reading?.transcription ?? pending}</dd>
        </div>
        <div>
          <dt>AI assistance</dt>
          <dd>{reading?.assistance ?? pending}</dd>
        </div>
        {folder && (
          <div>
            <dt>Client documents</dt>
            <dd>
              {folder.reading
                ? "Checking…"
                : folder.client.indexStatus === "failed"
                  ? "Not up to date"
                  : "Up to date"}
            </dd>
          </div>
        )}
      </dl>
      {error && <Alert role="alert">Could not check readiness: {error}</Alert>}
      {folder && !folder.reading && (
        <FolderAlert
          client={folder.client}
          disabled={busy}
          onRetry={folder.onRead}
        />
      )}
      <p>
        {reading?.allowance != null &&
          `${Math.floor(reading.allowance / 60000)} minutes available. `}
        {native ? (
          <>
            Permissions do not confirm signal or transcription. Use Check audio
            to test. While listening, audio goes to{" "}
            {managed
              ? "Savvy's transcription service"
              : "your selected transcription provider"}
            .
            {managed
              ? " Start meeting first checks your brief and selected context with Savvy's AI supplier, without using allowance."
              : " Press Start meeting to begin listening."}
          </>
        ) : (
          "This browser demo does not capture audio or connect to real providers."
        )}
      </p>
      <div className="onboarding-actions">
        <Button
          disabled={busy || audioOpen}
          onClick={() => {
            setRevision((value) => value + 1);
            folder?.onRead();
          }}
        >
          Recheck
        </Button>
        <Button disabled={busy || audioOpen} onClick={onConfigure}>
          Account and providers
        </Button>
        {native && (
          <Button
            disabled={busy}
            onClick={() => setAudioOpen((value) => !value)}
          >
            {audioOpen ? "Close audio check" : "Check audio"}
          </Button>
        )}
      </div>
      {reading && !reading.assistanceAvailable && (
        <label className="ui-choice">
          <Input
            type="checkbox"
            checked={allowUnavailableAI}
            disabled={busy}
            onChange={(event) => setAllowUnavailableAI(event.target.checked)}
          />{" "}
          Start with AI assistance unavailable.
        </label>
      )}
      {audioOpen && (
        <AudioCheck
          managed={managed}
          microphoneOnly={settings.microphoneOnly}
        />
      )}
      <div className="onboarding-actions readiness-actions">
        <Button disabled={busy} onClick={onBack}>
          Back
        </Button>
        <Button
          variant="primary"
          disabled={
            busy ||
            audioOpen ||
            folder?.reading ||
            !reading?.eligible ||
            (!reading.assistanceAvailable && !allowUnavailableAI)
          }
          onClick={onStart}
        >
          {busy ? "Starting…" : "Start meeting"}
        </Button>
      </div>
    </div>
  );
}
