import { Button, Input, Textarea, Alert, Select, Slider } from "./ui";
import { moveListboxFocus } from "./lib/listbox";
import { MeetingDetails } from "./MeetingDetails";
import { transcriptionModels } from "./lib/transcriptionModels";
import ConfirmDialog from "./ConfirmDialog";
import FolderAlert from "./FolderAlert";
import AudioCheck from "./AudioCheck";
import MeetingReadiness from "./MeetingReadiness";
import {
  briefReviewSections,
  briefMarkdownPreview,
  briefReviewPages,
} from "./lib/briefReview";
import ManagedAccount from "./ManagedAccount";
import ConnectedSources from "./ConnectedSources";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type SVGProps,
} from "react";
import { createPortal } from "react-dom";
import { convertFileSrc } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  BookOpen,
  ChevronDown,
  ChevronsUpDown,
  Check,
  Clock,
  Cpu,
  FileText,
  FolderOpen,
  Hand,
  History,
  Info,
  Mic,
  MicOff,
  Pause,
  Play,
  Plug,
  RotateCcw,
  Settings,
  Sparkles,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";
import { listClientDocuments, setClientDocumentSelection } from "./lib/api";
import "./App.css";
import { version as appVersion } from "../package.json";
import mascotListening from "./assets/mascot-states/savvy-listening-upload.png";
import mascotMuted from "./assets/mascot-states/savvy-muted-upload.png";
import mascotThinking from "./assets/mascot-states/savvy-thinking.png";
import {
  checkForUpdates,
  chooseClientFolder,
  chooseGuidanceFolder,
  deleteTranscriptionApiKey,
  deleteMeeting,
  generateBriefDraft,
  managedFundingSnapshot,
  cancelBriefDraft,
  getBriefProgress,
  type BriefStage,
  getAppPaths,
  getAppSettings,
  getAppStatus,
  getAudioLevel,
  getDashboard,
  getInputDevices,
  getMeetingHistory,
  getPreparationSnapshot,
  getOutputDevices,
  getRecommendationProviderStatus,
  getTranscriptionKeyStatus,
  openMeetingTranscript,
  openBriefDocument,
  openRecordingsFolder,
  pauseMeeting,
  requestRecommendation,
  revealPath,
  refreshBriefFromDocument,
  importBriefDocument,
  replaceBriefDocument,
  removeBrief,
  removeClientContext,
  resumeMeeting,
  setOverlayExpanded,
  setTranscriptionApiKey,
  setShortcutRecording,
  startMeeting,
  fetchRecordsEarly,
  refreshConnectedSources,
  stopMeeting,
  updateAppSettings,
} from "./lib/api";
import Onboarding from "./Onboarding";
import {
  isWindows,
  defaultListeningShortcut,
  formatShortcut,
  shortcutKey,
} from "./lib/platform";
import { requestPermissionDecision } from "./lib/permissions";
import {
  idleMeeting,
  reduceMeeting,
  type MeetingAction,
  type ThinkingState,
} from "./lib/meetingEvents";
import type {
  AppPaths,
  AppSettings,
  AudioDevice,
  ClientWorkspace,
  DashboardSnapshot,
  MeetingEvent,
  MeetingSession,
  MeetingHistoryItem,
  NegotiationBrief,
  PreparationSnapshot,
  ProviderHealth,
  Recommendation,
  RecommendationTrigger,
  TranscriptTurn,
  TranscriptionKeyStatus,
  ClientDocument,
  DocumentKind,
  SourceRefresh,
} from "./types";

type View =
  "prepare" | "general" | "models" | "advanced" | "meetings" | "about";

const MIN_RECOMMENDATION_DISPLAY_MS = 15_000;
const MAX_RECOMMENDATION_DISPLAY_MS = 30_000;
// Provider calls are capped at 30 s backend-side; this only catches a lost terminal event.
const THINKING_WATCHDOG_MS = 35_000;

/** Without Tauri there are no meeting events, so a command's reply is the only update. */
function liveCommandResult() {
  return window.__TAURI_INTERNALS__ ? "commandResult" : "session";
}
const THINKING_LABELS: Partial<Record<RecommendationTrigger, string>> = {
  question: "Answering their question",
  risk: "Checking a red line",
  manual: "Getting advice",
};
const CARD_TITLES: Partial<Record<RecommendationTrigger, string>> = {
  question: "Answer",
  risk: "Red line",
  manual: "Advice",
  opportunity: "Savvy noticed",
};
type ThinkingDisplay = Pick<ThinkingState, "trigger" | "phase"> | null;

function thinkingLabel(
  thinking: NonNullable<ThinkingDisplay>,
  hasNotes: boolean,
) {
  if (thinking.phase === "checking") {
    return hasNotes ? "Checking notes" : "Reading the conversation";
  }
  return THINKING_LABELS[thinking.trigger] ?? "Thinking";
}

function recommendationKey(recommendation: Recommendation) {
  return `${recommendation.id}:${recommendation.lifecycle}`;
}

const icons = {
  prepare: Sparkles,
  general: Hand,
  models: Cpu,
  advanced: Settings,
  meetings: History,
  about: Info,
};

function OpenAILogo(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 256 260" fill="currentColor">
      <path d="M239.184 106.203a64.716 64.716 0 0 0-5.576-53.103C219.452 28.459 191 15.784 163.213 21.74A65.586 65.586 0 0 0 52.096 45.22a64.716 64.716 0 0 0-43.23 31.36c-14.31 24.602-11.061 55.634 8.033 76.74a64.665 64.665 0 0 0 5.525 53.102c14.174 24.65 42.644 37.324 70.446 31.36a64.72 64.72 0 0 0 48.754 21.744c28.481.025 53.714-18.361 62.414-45.481a64.767 64.767 0 0 0 43.229-31.36c14.137-24.558 10.875-55.423-8.083-76.483Zm-97.56 136.338a48.397 48.397 0 0 1-31.105-11.255l1.535-.87 51.67-29.825a8.595 8.595 0 0 0 4.247-7.367v-72.85l21.845 12.636c.218.111.37.32.409.563v60.367c-.056 26.818-21.783 48.545-48.601 48.601Zm-104.466-44.61a48.345 48.345 0 0 1-5.781-32.589l1.534.921 51.722 29.826a8.339 8.339 0 0 0 8.441 0l63.181-36.425v25.221a.87.87 0 0 1-.358.665l-52.335 30.184c-23.257 13.398-52.97 5.431-66.404-17.803ZM23.549 85.38a48.499 48.499 0 0 1 25.58-21.333v61.39a8.288 8.288 0 0 0 4.195 7.316l62.874 36.272-21.845 12.636a.819.819 0 0 1-.767 0L41.353 151.53c-23.211-13.454-31.171-43.144-17.804-66.405v.256Zm179.466 41.695-63.08-36.63L161.73 77.86a.819.819 0 0 1 .768 0l52.233 30.184a48.6 48.6 0 0 1-7.316 87.635v-61.391a8.544 8.544 0 0 0-4.4-7.213Zm21.742-32.69-1.535-.922-51.619-30.081a8.39 8.39 0 0 0-8.492 0L99.98 99.808V74.587a.716.716 0 0 1 .307-.665l52.233-30.133a48.652 48.652 0 0 1 72.236 50.391v.205ZM88.061 139.097l-21.845-12.585a.87.87 0 0 1-.41-.614V65.685a48.652 48.652 0 0 1 79.757-37.346l-1.535.87-51.67 29.825a8.595 8.595 0 0 0-4.246 7.367l-.051 72.697Zm11.868-25.58 28.138-16.217 28.188 16.218v32.434l-28.086 16.218-28.188-16.218-.052-32.434Z" />
    </svg>
  );
}

function ClaudeLogo(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 256 257" fill="currentColor">
      <path d="m50.228 170.321 50.357-28.257.843-2.463-.843-1.361h-2.462l-8.426-.518-28.775-.778-24.952-1.037-24.175-1.296-6.092-1.297L0 125.796l.583-3.759 5.12-3.434 7.324.648 16.202 1.101 24.304 1.685 17.629 1.037 26.118 2.722h4.148l.583-1.685-1.426-1.037-1.101-1.037-25.147-17.045-27.22-18.017-14.258-10.37-7.713-5.25-3.888-4.925-1.685-10.758 7-7.713 9.397.649 2.398.648 9.527 7.323 20.35 15.75L94.817 91.9l3.889 3.24 1.555-1.102.195-.777-1.75-2.917-14.453-26.118-15.425-26.572-6.87-11.018-1.814-6.61c-.648-2.723-1.102-4.991-1.102-7.778l7.972-10.823L71.42 0 82.05 1.426l4.472 3.888 6.61 15.101 10.694 23.786 16.591 32.34 4.861 9.592 2.592 8.879.973 2.722h1.685v-1.556l1.36-18.211 2.528-22.36 2.463-28.776.843-8.1 4.018-9.722 7.971-5.25 6.222 2.981 5.12 7.324-.713 4.73-3.046 19.768-5.962 30.98-3.889 20.739h2.268l2.593-2.593 10.499-13.934 17.628-22.036 7.778-8.749 9.073-9.657 5.833-4.601h11.018l8.1 12.055-3.628 12.443-11.342 14.388-9.398 12.184-13.48 18.147-8.426 14.518.778 1.166 2.01-.194 30.46-6.481 16.462-2.982 19.637-3.37 8.88 4.148.971 4.213-3.5 8.62-20.998 5.184-24.628 4.926-36.682 8.685-.454.324.519.648 16.526 1.555 7.065.389h17.304l32.21 2.398 8.426 5.574 5.055 6.805-.843 5.184-12.962 6.611-17.498-4.148-40.83-9.721-14-3.5h-1.944v1.167l11.666 11.406 21.387 19.314 26.767 24.887 1.36 6.157-3.434 4.86-3.63-.518-23.526-17.693-9.073-7.972-20.545-17.304h-1.36v1.814l4.73 6.935 25.017 37.59 1.296 11.536-1.814 3.76-6.481 2.268-7.13-1.297-14.647-20.544-15.1-23.138-12.185-20.739-1.49.843-7.194 77.448-3.37 3.953-7.778 2.981-6.48-4.925-3.436-7.972 3.435-15.749 4.148-20.544 3.37-16.333 3.046-20.285 1.815-6.74-.13-.454-1.49.194-15.295 20.999-23.267 31.433-18.406 19.702-4.407 1.75-7.648-3.954.713-7.064 4.277-6.286 25.47-32.405 15.36-20.092 9.917-11.6-.065-1.686h-.583L44.07 198.125l-12.055 1.555-5.185-4.86.648-7.972 2.463-2.593 20.35-13.999-.064.065Z" />
    </svg>
  );
}

const reasoningProviders = [
  { value: "codex", label: "Codex", icon: OpenAILogo },
  { value: "claude", label: "Claude", icon: ClaudeLogo },
] as const;

function App() {
  const overlayWindow = new URLSearchParams(window.location.search).has(
    "overlay",
  );
  const [view, setView] = useState<View>("prepare");
  const [dashboard, setDashboard] = useState<DashboardSnapshot | null>(null);
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  const [dashboardAttempt, setDashboardAttempt] = useState(0);
  const [activeClientId, setActiveClientId] = useState<string | null>(null);
  const [loadedPreparation, setPreparation] =
    useState<PreparationSnapshot | null>(null);
  const [preparationRevision, setPreparationRevision] = useState(0);
  const [readingFolder, setReadingFolder] = useState(false);
  const folderRead = useRef(0);
  const [meetingObjective, setMeetingObjective] = useState("");
  const [pendingRemoval, setPendingRemoval] = useState<
    { kind: "client"; client: ClientWorkspace } | { kind: "brief" } | null
  >(null);
  const [contextSelection, setContextSelection] = useState<{
    clientId: string;
    excludedPaths: string[];
    error: string | null;
  } | null>(null);
  const contextSelectionInFlight = useRef(false);
  const preparationRead = useRef(0);
  const [busy, setBusy] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [sourceRefreshes, setSourceRefreshes] = useState<SourceRefresh[]>([]);
  const [staleDecision, setStaleDecision] = useState<{
    source: SourceRefresh;
    resolve: (useCopy: boolean) => void;
  } | null>(null);
  const [readinessOpen, setReadinessOpen] = useState(false);
  const [readinessBrief, setReadinessBrief] = useState<NegotiationBrief | null>(
    null,
  );
  const [reviewBriefId, setReviewBriefId] = useState<string | null>(null);
  const approvedBrief = useRef<{ id: string; content: string } | null>(null);
  const prepareSurface = useRef<HTMLDivElement>(null);
  const readinessReturnFocus = useRef<HTMLElement | null>(null);
  const briefJob = useRef<{
    clientId: string | null;
    requestId: string;
  } | null>(null);
  const [briefProgress, setBriefProgress] = useState<
    "generating" | "cancelling" | null
  >(null);
  const briefReturnFocus = useRef<HTMLElement | null>(null);
  const [briefStage, setBriefStage] = useState<BriefStage>("reading");
  useEffect(() => {
    if (!briefProgress) return;
    const job = briefJob.current;
    if (!job) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const stage = await getBriefProgress(job!.clientId, job!.requestId);
        if (!disposed && briefJob.current === job && stage)
          setBriefStage(stage);
      } catch {
        /* Retain the last observed stage; completion removes the job. */
      }
      if (!disposed) timer = setTimeout(() => void poll(), 250);
    }
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [briefProgress]);

  const [settingsBusy, setSettingsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [appSettings, setAppSettings] = useState<AppSettings | null>(null);
  const [shortcutProblem, setShortcutProblem] = useState<string | null>(null);
  // null while the check is in flight, so onboarding never flashes on startup.
  const [onboarding, setOnboarding] = useState<"new" | "done" | null>(null);
  const [version, setVersion] = useState(appVersion);
  const [meeting, setMeeting] = useState(idleMeeting);
  const [meetingBusy, setMeetingBusy] = useState(false);
  const meetingRef = useRef(idleMeeting);
  // Rust reports a failed request as an error and, in the same words, as an event.
  const adviceErrors = useRef(new Set<string>());
  const dispatchMeeting = useCallback(
    (action: MeetingAction) => {
      const previous = meetingRef.current;
      const next = reduceMeeting(previous, action);
      if (next === previous) return;
      meetingRef.current = next;
      setMeeting(next);
      if (next.session && next.session.id !== previous.session?.id) {
        setError(null);
      }
      const event = action.type === "event" ? action.event : null;
      if (event?.type === "recommendationFailed" && event.message) {
        adviceErrors.current.add(event.message);
      } else if (event?.type === "recommendationCompleted") {
        const failures = adviceErrors.current;
        setError((current) =>
          current &&
          (failures.has(current) || current.startsWith("Advice is unavailable"))
            ? null
            : current,
        );
      }
      if (!overlayWindow && previous.session && !next.session) {
        setView("meetings");
      }
    },
    [overlayWindow],
  );
  const handleStartRequest = useEffectEvent(() => {
    if (onboarding === "done" && meeting.session) {
      void endActiveMeeting();
      return;
    }
    // Tray and shortcut starts work while the window is hidden, and setup, the
    // readiness check and the reason a meeting cannot start yet all show there.
    if (window.__TAURI_INTERNALS__) {
      const mainWindow = getCurrentWindow();
      void mainWindow
        .show()
        .then(() => mainWindow.setFocus())
        .catch((reason) =>
          setError(reason instanceof Error ? reason.message : String(reason)),
        );
    }
    if (onboarding === "done") startActiveMeeting();
  });
  useEffect(() => {
    if (!meeting.thinking) return;
    const timer = window.setTimeout(
      () => dispatchMeeting({ type: "thinkingExpired" }),
      THINKING_WATCHDOG_MS,
    );
    return () => window.clearTimeout(timer);
  }, [meeting.thinking, dispatchMeeting]);

  // Orders dashboard reads against each other so a slow focus read cannot
  // restore a client list or brief that a later read already replaced.
  const dashboardRead = useRef(0);
  async function refreshDashboard() {
    const read = ++dashboardRead.current;
    try {
      const snapshot = await getDashboard();
      if (read !== dashboardRead.current) return;
      setDashboard(snapshot);
      setActiveClientId((current) =>
        current === null ||
        snapshot.clients.some((client) => client.id === current)
          ? current
          : (snapshot.clients[0]?.id ?? null),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  useEffect(() => {
    Promise.all([getAppStatus(), getAppSettings()])
      .then(([status, settings]) => {
        setAppSettings(settings);
        setVersion(status.version);
        setShortcutProblem(status.shortcutProblem ?? null);
        document.documentElement.dataset.platform = status.platform;
        if (!settings.onboardingCompleted) {
          setOnboarding("new");
          return;
        }
        // macOS can return a stale permission result after an update. Completed
        // setup stays completed; check actual capture access when starting a meeting.
        setOnboarding("done");
      })
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : String(reason)),
      );
  }, []);

  const clientRevision =
    dashboard?.clients.map((client) => client.id).join(",") ?? null;
  const preparation =
    loadedPreparation &&
    (loadedPreparation.client?.id ?? null) === activeClientId
      ? loadedPreparation
      : null;

  useEffect(() => {
    // The overlay shows no preparation, so only the main window scans documents.
    if (overlayWindow || clientRevision === null) return;
    let cancelled = false;
    const read = ++preparationRead.current;
    getPreparationSnapshot(activeClientId)
      .then((snapshot) => {
        if (!cancelled && read === preparationRead.current)
          setPreparation(snapshot);
      })
      .catch((reason: unknown) => {
        if (!cancelled && read === preparationRead.current) {
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [overlayWindow, activeClientId, clientRevision, preparationRevision]);

  const refreshOnFocus = useEffectEvent(() => {
    // Only the first read selects a client, so a focus repeats it until it works.
    if (dashboard) void refreshDashboard();
    else setDashboardAttempt((attempt) => attempt + 1);
  });
  useEffect(() => {
    let cancelled = false;
    const read = ++dashboardRead.current;
    getDashboard()
      .then((snapshot) => {
        if (cancelled || read !== dashboardRead.current) return;
        setDashboard(snapshot);
        setDashboardError(null);
        setActiveClientId(snapshot.clients[0]?.id ?? null);
      })
      .catch((reason: unknown) => {
        if (!cancelled)
          setDashboardError(
            reason instanceof Error ? reason.message : String(reason),
          );
      });
    const refresh = () => refreshOnFocus();
    if (!overlayWindow) window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", refresh);
    };
  }, [overlayWindow, dashboardAttempt]);

  useEffect(() => {
    document.documentElement.dataset.surface = overlayWindow
      ? "overlay"
      : "main";
  }, [overlayWindow]);

  useEffect(() => {
    document.documentElement.dataset.theme = appSettings?.theme ?? "system";
  }, [appSettings?.theme]);

  useEffect(() => {
    if (overlayWindow || window.__TAURI_INTERNALS__) return;
    const onShortcut = (event: KeyboardEvent) => {
      if (event.metaKey && event.shiftKey && event.key.toLowerCase() === "m") {
        event.preventDefault();
        handleStartRequest();
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, [overlayWindow]);

  useEffect(() => {
    if (!window.__TAURI_INTERNALS__) return;
    let cancelled = false;
    let unlisten: Array<() => void> = [];
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        Promise.all([
          listen<AppSettings>("savvy://settings-changed", (event) =>
            setAppSettings(event.payload),
          ),
          listen<string>("meeting://capture-error", (event) =>
            setError(event.payload),
          ),
          listen<MeetingEvent>("meeting://event", (event) =>
            dispatchMeeting({ type: "event", event: event.payload }),
          ),
          listen<string>("meeting://stopped", (event) =>
            dispatchMeeting({ type: "stopped", sessionId: event.payload }),
          ),
          listen<MeetingSession>("meeting://session", (event) =>
            dispatchMeeting({ type: "session", session: event.payload }),
          ),
          listen<string>("meeting://provider-error", (event) =>
            setError(event.payload),
          ),
          listen<{ sessionId: string; minutesLeft: number | null }>(
            "meeting://time-left",
            (event) => dispatchMeeting({ type: "timeLeft", ...event.payload }),
          ),
          listen<{ sessionId: string; message: string }>(
            "meeting://stream-recovered",
            ({ payload }) => {
              if (payload.sessionId !== meetingRef.current.cursor.sessionId)
                return;
              setError((current) =>
                current === payload.message ? null : current,
              );
            },
          ),
          ...(overlayWindow
            ? []
            : [
                listen("savvy://start-listening", handleStartRequest),
                listen("savvy://open-settings", () => setView("general")),
              ]),
        ]),
      )
      .then((listeners) => {
        if (cancelled) {
          listeners.forEach((listener) => listener());
          return;
        }
        unlisten = listeners;
        // Read after listening, so no transition between read and listen is lost.
        return getDashboard().then((snapshot) => {
          if (cancelled) return;
          dispatchMeeting({
            type: "seed",
            session: snapshot.activeSession,
            recommendation: snapshot.latestRecommendation,
          });
        });
      })
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : String(reason)),
      );
    return () => {
      cancelled = true;
      unlisten.forEach((listener) => listener());
    };
  }, [overlayWindow, dispatchMeeting]);

  const reviewedBrief =
    preparation?.brief?.id === reviewBriefId ? preparation.brief : null;

  const activeClient = useMemo(
    () =>
      dashboard?.clients.find((client) => client.id === activeClientId) ?? null,
    [activeClientId, dashboard],
  );

  async function saveAppSettings(
    patch: Partial<AppSettings>,
  ): Promise<boolean> {
    if (!appSettings) return false;
    setSettingsBusy(true);
    setError(null);
    try {
      setAppSettings(await updateAppSettings({ ...appSettings, ...patch }));
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      setSettingsBusy(false);
    }
  }

  async function addClient() {
    setBusy(true);
    setError(null);
    try {
      const client = await chooseClientFolder();
      if (!client) return;
      setDashboard((current) =>
        current
          ? {
              ...current,
              clients: [
                ...current.clients.filter((item) => item.id !== client.id),
                client,
              ],
            }
          : current,
      );
      setActiveClientId(client.id);
      setView("prepare");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function removeClient(client: ClientWorkspace) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await removeClientContext(client.id);
      await refreshDashboard();
      setPendingRemoval(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function completeOnboarding() {
    setOnboarding("done");
    try {
      const configured = await getAppSettings();
      setAppSettings(
        await updateAppSettings({ ...configured, onboardingCompleted: true }),
      );
    } catch (reason) {
      // Setup already happened; failing to record that must not block the app.
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function removeCurrentBrief() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await removeBrief(activeClient?.id ?? null);
      await refreshDashboard();
      setPreparationRevision((value) => value + 1);
      setPendingRemoval(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function saveContextSelection(
    clientId: string,
    excludedPaths: string[],
  ) {
    if (contextSelectionInFlight.current || busy) return;
    contextSelectionInFlight.current = true;
    const read = ++preparationRead.current;
    setPreparation(null);
    setContextSelection({ clientId, excludedPaths, error: null });
    try {
      const updated = await setClientDocumentSelection(clientId, excludedPaths);
      const snapshot = await getPreparationSnapshot(clientId);
      setDashboard((current) =>
        current
          ? {
              ...current,
              clients: current.clients.map((client) =>
                client.id === updated.id
                  ? // A choice changes no file, so an open list need not be read again.
                    { ...updated, lastIndexedAt: client.lastIndexedAt }
                  : client,
              ),
            }
          : current,
      );
      if (read === preparationRead.current) setPreparation(snapshot);
      setContextSelection(null);
    } catch (reason) {
      setContextSelection({ clientId, excludedPaths, error: String(reason) });
    } finally {
      contextSelectionInFlight.current = false;
    }
  }

  async function prepareBrief(
    instructions = appSettings?.briefGenerationPrompt,
  ) {
    if (contextSelection || contextSelectionInFlight.current) return;
    if (!instructions?.trim()) {
      setError(
        "The brief prompt is empty. Write one under Meeting options, then prepare the brief again.",
      );
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const funding =
        appSettings?.serviceMode === "managed"
          ? await managedFundingSnapshot()
          : undefined;
      if (
        instructions !== appSettings?.briefGenerationPrompt &&
        !(await saveAppSettings({ briefGenerationPrompt: instructions }))
      ) {
        return;
      }
      const job = {
        clientId: activeClient?.id ?? null,
        requestId: crypto.randomUUID(),
      };
      briefJob.current = job;
      briefReturnFocus.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setBriefStage("reading");
      setBriefProgress("generating");
      const brief = await generateBriefDraft(
        job.clientId,
        meetingObjective.trim()
          ? `${instructions}\n\nMeeting objective: ${meetingObjective.trim()}`
          : instructions,
        job.requestId,
        ...(funding ? ([funding] as const) : []),
      );
      setPreparation((current) => (current ? { ...current, brief } : current));
      setDashboard((current) =>
        current ? { ...current, activeBrief: brief } : current,
      );
      setReviewBriefId(brief.id);
      setView("prepare");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      briefJob.current = null;
      setBriefProgress(null);
      setBusy(false);
      requestAnimationFrame(() => {
        const target = briefReturnFocus.current;
        if (
          document.activeElement === document.body &&
          target?.isConnected &&
          target.getClientRects().length
        )
          target.focus();
      });
    }
  }

  async function cancelCurrentBrief() {
    const job = briefJob.current;
    if (!job || briefProgress === "cancelling") return;
    setBriefProgress("cancelling");
    try {
      await cancelBriefDraft(job.clientId, job.requestId);
    } catch (reason) {
      if (briefJob.current === job) {
        setBriefProgress("generating");
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    }
  }

  async function refreshCurrentBrief() {
    const brief = preparation?.brief;
    if (!brief) return;
    setBusy(true);
    setError(null);
    try {
      const refreshed = await refreshBriefFromDocument(brief.id);
      setReviewBriefId((current) =>
        current === brief.id ? refreshed.id : current,
      );
      setPreparation((current) =>
        current ? { ...current, brief: refreshed } : current,
      );
      setDashboard((current) =>
        current ? { ...current, activeBrief: refreshed } : current,
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function importCurrentBrief() {
    setBusy(true);
    setError(null);
    try {
      const selected = await importBriefDocument(activeClient?.id ?? null);
      if (selected) {
        setReviewBriefId(selected.id);
        setPreparation((current) =>
          current ? { ...current, brief: selected } : current,
        );
        setDashboard((current) =>
          current ? { ...current, activeBrief: selected } : current,
        );
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  function openBrief(briefId: string) {
    setError(null);
    void openBriefDocument(briefId).catch((reason) =>
      setError(reason instanceof Error ? reason.message : String(reason)),
    );
  }

  function openFolder(path: string) {
    setError(null);
    void revealPath(path).catch(() =>
      setError(
        `The folder is missing or cannot be opened: ${path}. Check that it was not moved and that its drive is connected.`,
      ),
    );
  }

  async function replaceCurrentBrief() {
    const brief = preparation?.brief;
    if (!brief) return;
    setBusy(true);
    setError(null);
    try {
      const selected = await replaceBriefDocument(brief.id);
      if (selected) {
        setReviewBriefId(selected.id);
        setPreparation((current) =>
          current ? { ...current, brief: selected } : current,
        );
        setDashboard((current) =>
          current ? { ...current, activeBrief: selected } : current,
        );
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  /** The folder may have changed since it was last read, perhaps days ago. */
  async function readClientFolder() {
    const read = ++folderRead.current;
    setReadingFolder(true);
    try {
      const { client } = await getPreparationSnapshot(activeClientId);
      setPreparation((current) =>
        current && current.client?.id === client?.id
          ? { ...current, client }
          : current,
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (read === folderRead.current) setReadingFolder(false);
    }
  }

  function startActiveMeeting() {
    if (
      meeting.session ||
      meetingBusy ||
      busy ||
      contextSelection ||
      contextSelectionInFlight.current
    )
      return;
    if (!preparation) {
      setError("Meeting context is still loading. Try again when it is ready.");
      return;
    }
    readinessReturnFocus.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setView("prepare");
    const selected =
      preparation.brief?.clientId === (activeClient?.id ?? null)
        ? preparation.brief
        : null;
    if (
      selected &&
      (approvedBrief.current?.id !== selected.id ||
        approvedBrief.current.content !== selected.documentContent)
    ) {
      setReviewBriefId(selected.id);
      setReadinessOpen(false);
    } else {
      setReadinessBrief(selected ? { ...selected } : null);
      setReadinessOpen(true);
      if (preparation.client) void readClientFolder();
      if (
        appSettings?.serviceMode === "managed" &&
        activeClient?.connectedSources?.length
      )
        // No message for a failure: the start fetches that record again and reports it.
        fetchRecordsEarly(activeClient.id).catch(() => undefined);
    }
  }

  async function beginActiveMeeting() {
    if (
      meeting.session ||
      meetingBusy ||
      busy ||
      contextSelection ||
      contextSelectionInFlight.current
    ) {
      return;
    }
    const brief = readinessBrief;
    setMeetingBusy(true);
    setError(null);
    try {
      const funding =
        appSettings?.serviceMode === "managed"
          ? await managedFundingSnapshot()
          : undefined;
      if (window.__TAURI_INTERNALS__ && appSettings) {
        // BYOK needs a transcription key; managed eligibility is checked by the
        // Rust preflight and, authoritatively, by the hosted service.
        if (appSettings.serviceMode !== "managed") {
          const keyStatus = await getTranscriptionKeyStatus();
          if (!keyStatus[appSettings.transcriptionProvider]) {
            const provider =
              appSettings.transcriptionProvider === "deepgram"
                ? "Deepgram"
                : "AssemblyAI";
            throw new Error(
              `Add a ${provider} API key in Models before starting.`,
            );
          }
        }
        if ((await getAppStatus()).platform === "macos") {
          const {
            checkMicrophonePermission,
            checkScreenRecordingPermission,
            requestMicrophonePermission,
            requestScreenRecordingPermission,
          } = await import("tauri-plugin-macos-permissions-api");
          if (!(await checkMicrophonePermission())) {
            const allowed = await requestPermissionDecision(
              requestMicrophonePermission,
              checkMicrophonePermission,
            );
            if (!allowed) {
              throw new Error(
                "Allow Savvy microphone access in System Settings, then press Start listening again.",
              );
            }
          }
          if (
            !appSettings.microphoneOnly &&
            !(await checkScreenRecordingPermission())
          ) {
            // Don't wait for a yes: once asked, macOS repeats its first answer until Savvy quits.
            // The capture tries for itself and warns if it isn't allowed.
            await requestScreenRecordingPermission();
          }
        }
      }
      const excludeSourcePaths: string[] = [];
      const staleSourcePaths: string[] = [];
      if (
        appSettings?.serviceMode === "managed" &&
        activeClient?.connectedSources?.length
      ) {
        const results = await refreshConnectedSources(activeClient.id);
        setSourceRefreshes(results);
        await refreshDashboard();
        for (const result of results) {
          if (result.status === "fresh") continue;
          const useCopy =
            result.refreshedAt && result.savedCopyAvailable === true
              ? await new Promise<boolean>((resolve) =>
                  setStaleDecision({ source: result, resolve }),
                )
              : false;
          if (!useCopy) {
            excludeSourcePaths.push(result.relativePath);
          } else {
            staleSourcePaths.push(result.relativePath);
          }
        }
      }
      const meetingBrief = brief;
      const session = await startMeeting(
        activeClient?.id ?? null,
        meetingBrief?.id ?? null,
        meetingBrief?.documentContent,
        excludeSourcePaths,
        staleSourcePaths,
        funding,
        meetingObjective.trim(),
      );
      dispatchMeeting({ type: liveCommandResult(), session });
      setReadinessOpen(false);
      if (meetingBrief) {
        setPreparation((current) =>
          current ? { ...current, brief: meetingBrief } : current,
        );
        setDashboard((current) =>
          current ? { ...current, activeBrief: meetingBrief } : current,
        );
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setMeetingBusy(false);
    }
  }

  async function endActiveMeeting() {
    const session = meeting.session;
    if (!session || meetingBusy) return;
    setMeetingBusy(true);
    setError(null);
    try {
      const completed = await stopMeeting(session.id);
      dispatchMeeting({ type: "session", session: completed });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setMeetingBusy(false);
    }
  }

  async function toggleMeetingPause() {
    const session = meeting.session;
    if (!session || meetingBusy) return;
    setMeetingBusy(true);
    setError(null);
    try {
      const updated =
        session.state === "paused"
          ? await resumeMeeting(session.id)
          : await pauseMeeting(session.id);
      dispatchMeeting({ type: liveCommandResult(), session: updated });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setMeetingBusy(false);
    }
  }

  async function forceRecommendation() {
    const session = meeting.session;
    if (!session || meetingBusy) return;
    dispatchMeeting({ type: "recommendationRequested" });
    setError(null);
    try {
      await requestRecommendation(session.id);
    } catch (reason) {
      dispatchMeeting({ type: "recommendationRequestFailed" });
      const message = reason instanceof Error ? reason.message : String(reason);
      adviceErrors.current.add(message);
      setError(message);
    }
  }

  if (!dashboard)
    return dashboardError ? (
      <div className="startup-error">
        <Alert tabIndex={0}>Could not load Savvy: {dashboardError}</Alert>
        <Button
          variant="primary"
          type="button"

          onClick={() => {
            setDashboardError(null);
            setDashboardAttempt((attempt) => attempt + 1);
          }}
        >
          Retry loading
        </Button>
      </div>
    ) : (
      <LoadingState />
    );

  // The overlay window is a separate surface and must never be fronted by setup.
  if (!overlayWindow && onboarding === "new" && appSettings) {
    return <Onboarding onComplete={() => void completeOnboarding()} />;
  }

  if (overlayWindow || (!window.__TAURI_INTERNALS__ && meeting.session)) {
    return (
      meeting.session && (
        <MeetingOverlay
          key={meeting.session.id}
          session={meeting.session}
          turns={meeting.turns}
          recommendation={meeting.recommendation}
          onTogglePause={toggleMeetingPause}
          onRequestRecommendation={forceRecommendation}
          onStop={endActiveMeeting}
          stopped={meeting.stopped}
          busy={meetingBusy}
          error={error}
          onDismissError={() => setError(null)}
          style={appSettings?.overlayStyle ?? "live"}
          position={appSettings?.overlayPosition ?? "bottom"}
          showTranscript={appSettings?.showLiveTranscript ?? false}
          hasNotes={Boolean(
            meeting.session.clientId ||
            meeting.session.briefId ||
            appSettings?.guidanceFolder,
          )}
          thinking={meeting.thinking}
          minutesLeft={meeting.minutesLeft}
        />
      )
    );
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-mark" aria-label="Savvy">
          <strong className="savvy-wordmark">savvy</strong>
        </div>
        <nav aria-label="Primary navigation">
          <NavButton
            active={view === "prepare"}
            icon={icons.prepare}
            label="Prepare"
            onClick={() => setView("prepare")}
          />
          <span className="nav-divider" />
          <NavButton
            active={view === "general"}
            icon={icons.general}
            label="General"
            onClick={() => setView("general")}
          />
          <NavButton
            active={view === "models"}
            icon={icons.models}
            label={
              appSettings?.serviceMode === "managed" ? "Account" : "Models"
            }
            onClick={() => setView("models")}
          />
          <NavButton
            active={view === "advanced"}
            icon={icons.advanced}
            label="Advanced"
            onClick={() => setView("advanced")}
          />
          <NavButton
            active={view === "meetings"}
            icon={icons.meetings}
            label="History"
            onClick={() => setView("meetings")}
          />
          <NavButton
            active={view === "about"}
            icon={icons.about}
            label="About"
            onClick={() => setView("about")}
          />
        </nav>
      </aside>

      <main className="workspace">
        {contextSelection && (
          <Alert
            className="error-banner"
            variant={contextSelection.error ? "error" : "info"}
          >
            <span>
              {contextSelection.error
                ? `Context selection was not confirmed. Save it before preparing a brief or starting a meeting. ${contextSelection.error}`
                : "Saving context selection…"}
            </span>
            {contextSelection.error && (
              <Button
                variant="secondary"

                onClick={() =>
                  void saveContextSelection(
                    contextSelection.clientId,
                    contextSelection.excludedPaths,
                  )
                }
              >
                Retry context selection
              </Button>
            )}
            {contextSelection.error && (
              <Button
                variant="plain"
                type="button"
                aria-label="Dismiss context selection"
                title="Dismiss"
                onClick={() => {
                  setContextSelection(null);
                  setPreparationRevision((value) => value + 1);
                }}
              >
                <X />
              </Button>
            )}
          </Alert>
        )}
        {error && (
          <Alert className="error-banner">
            <span>{error}</span>
            <Button
              variant="plain"
              type="button"
              aria-label="Dismiss alert"
              title="Dismiss"
              onClick={() => setError(null)}
            >
              <X />
            </Button>
          </Alert>
        )}
        <div className="page-scroll">
          {briefProgress && view === "prepare" && (
            <BriefGenerationProgress
              stage={briefStage}
              cancelling={briefProgress === "cancelling"}
              clientName={activeClient?.name ?? "General meeting"}
              onCancel={() => void cancelCurrentBrief()}
            />
          )}
          {view === "prepare" && reviewedBrief && !briefProgress && (
            <div hidden={readinessOpen}>
              <BriefReview
                key={reviewedBrief.id}
                brief={reviewedBrief}
                clientName={activeClient?.name ?? "General meeting"}
                busy={busy}
                onOpen={() => openBrief(reviewedBrief.id)}
                onRefresh={() => void refreshCurrentBrief()}
                onEdit={() => {
                  setReviewBriefId(null);
                  requestAnimationFrame(() =>
                    prepareSurface.current?.querySelector("h1")?.focus(),
                  );
                }}
                onReadiness={() => {
                  approvedBrief.current = {
                    id: reviewedBrief.id,
                    content: reviewedBrief.documentContent,
                  };
                  startActiveMeeting();
                }}
              />
            </div>
          )}
          {view === "prepare" && readinessOpen && appSettings ? (
            <MeetingReadiness
              settings={appSettings}
              clientName={activeClient?.name ?? "General meeting"}
              folder={
                preparation?.client
                  ? {
                      client: preparation.client,
                      reading: readingFolder,
                      onRead: () => void readClientFolder(),
                    }
                  : undefined
              }
              busy={busy || meetingBusy}
              onBack={() => {
                setReadinessOpen(false);
                requestAnimationFrame(() =>
                  readinessReturnFocus.current?.focus(),
                );
              }}
              onStart={() => void beginActiveMeeting()}
              onConfigure={() => {
                setReadinessOpen(false);
                setView("models");
              }}
            />
          ) : null}
          {view === "prepare" ? (
            <div
              ref={prepareSurface}
              hidden={
                Boolean(briefProgress) ||
                readinessOpen ||
                Boolean(reviewedBrief)
              }
            >
              <PrepareView
                key={`${activeClientId ?? "general"}:${appSettings?.briefGenerationPrompt ?? ""}`}
                dashboard={dashboard}
                activeClient={activeClient}
                preparation={preparation}
                onSelectClient={(id) => {
                  setActiveClientId(id);
                  setSourceRefreshes([]);
                }}
                onAddClient={addClient}
                sourcesOpen={sourcesOpen}
                onToggleSources={() => setSourcesOpen((open) => !open)}
                onOpenFolder={openFolder}
                onRemoveClient={(client) => {
                  setError(null);
                  setPendingRemoval({ kind: "client", client });
                }}
                onSelectionChange={saveContextSelection}
                onRetryFolder={() => {
                  setPreparation(null);
                  setPreparationRevision((value) => value + 1);
                }}
                sourceRefreshes={sourceRefreshes}
                onClientChange={(updated) => {
                  setDashboard((current) =>
                    current
                      ? {
                          ...current,
                          clients: current.clients.map((item) =>
                            item.id === updated.id ? updated : item,
                          ),
                        }
                      : current,
                  );
                  setPreparation((current) =>
                    current?.client?.id === updated.id
                      ? { ...current, client: updated }
                      : current,
                  );
                  setSourceRefreshes([]);
                }}
                objective={meetingObjective}
                onObjectiveChange={setMeetingObjective}
                generationPrompt={appSettings?.briefGenerationPrompt ?? ""}
                provider={
                  appSettings?.serviceMode === "managed"
                    ? "managed"
                    : (appSettings?.recommendationProvider ?? "codex")
                }
                transcriptionProvider={
                  appSettings?.transcriptionProvider ?? "deepgram"
                }
                transcriptionModel={appSettings?.transcriptionModel ?? "nova-3"}
                transcriptionLanguage={
                  appSettings?.transcriptionLanguage ?? "multi"
                }
                onPrepareBrief={prepareBrief}
                onImportBrief={importCurrentBrief}
                onReplaceBrief={replaceCurrentBrief}
                onOpenBrief={openBrief}
                onReviewBrief={() =>
                  setReviewBriefId(preparation?.brief?.id ?? null)
                }
                onRefreshBrief={refreshCurrentBrief}
                onRemoveBrief={() => {
                  setError(null);
                  setPendingRemoval({ kind: "brief" });
                }}
                onStartMeeting={startActiveMeeting}
                busy={busy || Boolean(contextSelection)}
                shortcut={
                  shortcutProblem
                    ? null
                    : (appSettings?.startListeningShortcut ?? "Command+Shift+M")
                }
                guidanceFolder={appSettings?.guidanceFolder ?? null}
                settingsBusy={settingsBusy}
                onSaveSettings={async (patch) => {
                  const saved = await saveAppSettings(patch);
                  if (saved) setPreparationRevision((value) => value + 1);
                  return saved;
                }}
              />
            </div>
          ) : view === "meetings" ? (
            <HistoryView key={meeting.session?.id ?? "idle"} />
          ) : (
            <SettingsView
              section={view}
              settings={appSettings}
              version={version}
              saving={settingsBusy}
              fundingBusy={busy || !!briefProgress || !!meeting.session}
              onOpenFolder={openFolder}
              onSave={saveAppSettings}
              shortcutProblem={shortcutProblem}
              onShortcutProblem={setShortcutProblem}
            />
          )}
        </div>
      </main>
      {pendingRemoval && (
        <ConfirmDialog
          title={
            pendingRemoval.kind === "client"
              ? "Remove client?"
              : "Unselect brief?"
          }
          confirm={busy ? "Removing…" : "Remove"}
          confirmVariant="danger"
          busy={busy}
          onCancel={() => setPendingRemoval(null)}
          onConfirm={() => {
            if (pendingRemoval.kind === "client")
              void removeClient(pendingRemoval.client);
            else void removeCurrentBrief();
          }}
        >
          <p>
            {pendingRemoval.kind === "client"
              ? `Remove ${pendingRemoval.client.name} from Savvy? This removes its local briefs and meeting history. The source folder and its files stay untouched.`
              : "The meeting will run on general guidelines only. The Markdown file stays on disk."}
          </p>
          {error && <Alert>{error}</Alert>}
        </ConfirmDialog>
      )}
      {staleDecision && (
        <ConfirmDialog
          key={staleDecision.source.relativePath}
          title="Source refresh failed"
          confirm="Use saved copy"
          cancelLabel="Exclude for this call"
          onCancel={() => {
            setStaleDecision(null);
            staleDecision.resolve(false);
          }}
          onConfirm={() => {
            setStaleDecision(null);
            staleDecision.resolve(true);
          }}
        >
          <p>
            {staleDecision.source.title} could not be refreshed:{" "}
            {staleDecision.source.error ?? staleDecision.source.status}. The
            saved copy from{" "}
            {new Date(staleDecision.source.refreshedAt!).toLocaleString()} will
            be marked stale if you use it in this meeting.
          </p>
        </ConfirmDialog>
      )}
      <AppFooter
        activity={briefProgress ? "Preparing brief" : undefined}
        settings={appSettings}
        version={version}
        saving={settingsBusy}
        onSave={saveAppSettings}
      />
    </div>
  );
}

function NavButton({
  active,
  icon,
  label,
  onClick,
}: {
  active: boolean;
  icon: LucideIcon;
  label: string;
  onClick: () => void;
}) {
  const Icon = icon;
  return (
    <Button
      variant="plain"
      className={`nav-button ${active ? "active" : ""}`}
      onClick={onClick}
      aria-current={active ? "page" : undefined}
    >
      <span className="nav-icon">
        <Icon width={24} height={24} />
      </span>
      <span>{label}</span>
    </Button>
  );
}

function PrepareView({
  dashboard,
  activeClient,
  preparation,
  onSelectClient,
  onAddClient,
  sourcesOpen,
  onToggleSources,
  onOpenFolder,
  onRemoveClient,
  onSelectionChange,
  onRetryFolder,
  sourceRefreshes,
  onClientChange,
  objective,
  onObjectiveChange,
  generationPrompt,
  provider,
  transcriptionProvider,
  transcriptionModel,
  transcriptionLanguage,
  onPrepareBrief,
  onImportBrief,
  onReplaceBrief,
  onOpenBrief,
  onRefreshBrief,
  onReviewBrief,
  onRemoveBrief,
  onStartMeeting,
  busy,
  shortcut,
  guidanceFolder,
  settingsBusy,
  onSaveSettings,
}: {
  dashboard: DashboardSnapshot;
  activeClient: ClientWorkspace | null;
  preparation: PreparationSnapshot | null;
  onSelectClient: (id: string | null) => void;
  onAddClient: () => void;
  sourcesOpen: boolean;
  onToggleSources: () => void;
  onOpenFolder: (path: string) => void;
  onRemoveClient: (client: ClientWorkspace) => void;
  onSelectionChange: (
    clientId: string,
    excludedPaths: string[],
  ) => Promise<void>;
  onRetryFolder: () => void;
  sourceRefreshes: SourceRefresh[];
  onClientChange: (client: ClientWorkspace) => void;
  objective: string;
  onObjectiveChange: (value: string) => void;
  generationPrompt: string;
  provider: AppSettings["recommendationProvider"] | "managed";
  transcriptionProvider: AppSettings["transcriptionProvider"];
  transcriptionModel: string;
  transcriptionLanguage: string;
  onPrepareBrief: (prompt?: string) => void;
  onImportBrief: () => void;
  onReplaceBrief: () => void;
  onOpenBrief: (briefId: string) => void;
  onRefreshBrief: () => void;
  onReviewBrief: () => void;
  onRemoveBrief: () => void;
  onStartMeeting: () => void;
  busy: boolean;
  shortcut: string | null;
  guidanceFolder: string | null;
  settingsBusy: boolean;
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<boolean>;
}) {
  const [prompt, setPrompt] = useState(generationPrompt);
  const [promptOpen, setPromptOpen] = useState(false);
  const [guidelinesOpen, setGuidelinesOpen] = useState(false);
  const [documentsOpen, setDocumentsOpen] = useState(false);
  const brief = preparation?.brief ?? null;
  const providerName =
    provider === "managed"
      ? "Savvy managed"
      : provider === "claude"
        ? "Claude"
        : "Codex";
  const selectedTranscriptionModel =
    transcriptionModels[transcriptionProvider].find(
      (model) => model.value === transcriptionModel,
    ) ?? transcriptionModels[transcriptionProvider][0];
  const meetingLanguageOptions = conversationLanguages.filter(
    ({ value }) =>
      value === "multi" ||
      Object.values(transcriptionModels).some((models) =>
        models.some((model) => model.languages.includes(value)),
      ),
  );
  const guidanceFolderName = guidanceFolder?.split(/[\\/]/).pop() ?? null;
  const selectedSourceCount = activeClient?.connectedSources?.length ?? 0;

  return (
    <div className="page-content prepare-page">
      <div className="page-title prepare-title">
        <div>
          <h1 tabIndex={-1}>Prepare for your meeting</h1>
          <p>Add context for useful briefs and live suggestions.</p>
        </div>
      </div>

      <section className="prepare-section">
        <h2 className="group-title">CONTEXT</h2>
        <div className="prepare-card">
          <div className="prepare-card-header">
            <MeetingContextSelector
              clients={dashboard.clients}
              // The scan's copy leaves out choices for files that are gone.
              selectedClient={preparation?.client ?? activeClient}
              disabled={busy}
              onSelect={onSelectClient}
              onAddClient={onAddClient}
            />
            {activeClient && <span className="prepare-tag">this client</span>}
            {activeClient && (
              <Button
                variant="plain"
                type="button"
                className="prepare-card-expand"
                aria-label={documentsOpen ? "Hide documents" : "Show documents"}
                aria-expanded={documentsOpen}
                aria-controls="client-documents-panel"
                onClick={() => setDocumentsOpen((value) => !value)}
              >
                <ChevronDown
                  className={`chevron ${documentsOpen ? "open" : ""}`}
                />
              </Button>
            )}
          </div>
          {/* The dashboard's copy of the client is older than the scan that just ran. */}
          {preparation?.client && (
            <FolderAlert
              client={preparation.client}
              disabled={busy || settingsBusy}
              onRetry={onRetryFolder}
            />
          )}
          {activeClient && documentsOpen && (
            <div id="client-documents-panel" className="prepare-card-body">
              <ClientDocumentList
                key={activeClient.id}
                client={activeClient}
                disabled={busy || settingsBusy}
                onSelectionChange={onSelectionChange}
              />
              <div className="prepare-card-actions">
                <Button
                  variant="secondary"

                  disabled={busy || settingsBusy}
                  onClick={() => onOpenFolder(activeClient.folderPath)}
                >
                  <FolderOpen /> Open client folder
                </Button>
                <Button
                  variant="danger"

                  disabled={busy || settingsBusy}
                  onClick={() => onRemoveClient(activeClient)}
                >
                  <Trash2 /> Remove client
                </Button>
              </div>
            </div>
          )}
        </div>
        {provider === "managed" && (
          <div className="prepare-card connected-sources-card">
            <Button
              variant="plain"
              className="prepare-card-header"
              aria-expanded={sourcesOpen}
              aria-controls="connected-sources-panel"
              onClick={onToggleSources}
            >
              <span className="tile-icon">
                <Plug />
              </span>
              <span className="prepare-card-title">
                <strong>Connect sources</strong>
                <small>
                  Salesforce, HubSpot, Gmail, Outlook, Notion and Google Drive
                </small>
              </span>
              {selectedSourceCount > 0 && (
                <span className="prepare-tag">
                  {selectedSourceCount} selected
                </span>
              )}
              <ChevronDown className={`chevron ${sourcesOpen ? "open" : ""}`} />
            </Button>
            {sourcesOpen && (
              <div
                id="connected-sources-panel"
                className="prepare-card-body connected-sources-panel"
              >
                {activeClient ? (
                  <ConnectedSources
                    key={activeClient.id}
                    client={activeClient}
                    disabled={busy || settingsBusy}
                    refreshes={sourceRefreshes}
                    onClientChange={onClientChange}
                  />
                ) : (
                  <>
                    <p>
                      Source records attach to a client. Select a client using
                      Meeting context above, or add a client folder to connect
                      sources.
                    </p>
                    <Button
                      disabled={busy || settingsBusy}
                      onClick={onAddClient}
                    >
                      Add client folder to connect sources
                    </Button>
                  </>
                )}
              </div>
            )}
          </div>
        )}
        <div className="prepare-card">
          <Button
            variant="plain"
            type="button"
            className="prepare-card-header"
            aria-expanded={guidelinesOpen}
            aria-controls="general-guidelines-panel"
            onClick={() => setGuidelinesOpen((value) => !value)}
          >
            <span className="tile-icon">
              <BookOpen />
            </span>
            <span className="prepare-card-title">
              <strong>General guidelines</strong>
              <small>
                {guidanceFolderName ?? "Reusable guidance used across meetings"}
              </small>
            </span>
            <span className="prepare-tag">every meeting</span>
            <ChevronDown
              className={`chevron ${guidelinesOpen ? "open" : ""}`}
            />
          </Button>
          {guidelinesOpen && (
            <div id="general-guidelines-panel" className="prepare-card-body">
              <GuidanceFolderSetting
                path={guidanceFolder}
                disabled={busy || settingsBusy}
                onOpen={onOpenFolder}
                onSave={onSaveSettings}
              />
            </div>
          )}
        </div>
      </section>

      <section className="prepare-section prepare-objective">
        <label htmlFor="meeting-objective">Meeting objective</label>
        <Input
          id="meeting-objective"
          value={objective}
          maxLength={2000}
          placeholder="What would you like to achieve?"
          disabled={busy}
          onChange={(event) => onObjectiveChange(event.target.value)}
        />
        <p>
          {provider === "managed"
            ? "Selected text is sent to Savvy’s AI service when you prepare a brief or start assistance."
            : `Selected text is sent through your ${providerName} provider when you prepare a brief or start assistance.`}
        </p>
      </section>
      <div className="prepare-main-actions">
        <Button
          variant="primary"

          disabled={busy || settingsBusy || !preparation}
          onClick={() => onPrepareBrief(prompt)}
        >
          Prepare brief
        </Button>
        <Button
          variant="secondary"

          onClick={onStartMeeting}
          disabled={busy || settingsBusy || !preparation}
          title={
            shortcut
              ? `Check readiness (${formatShortcut(shortcut)})`
              : undefined
          }
        >
          Check readiness
        </Button>
      </div>
      <details className="prepare-options">
        <summary>Meeting options</summary>
        <section className="prepare-section">
          <h2 className="group-title">BRIEF AND LANGUAGE</h2>
          <div className="prepare-card">
            <Button
              variant="plain"
              type="button"
              className="prepare-card-header"
              aria-expanded={promptOpen}
              aria-controls="brief-prompt-panel"
              onClick={() => setPromptOpen((value) => !value)}
            >
              <span className="prepare-card-title">
                <strong>Brief prompt</strong>
                <small>{prompt.trim() || "No instructions yet"}</small>
              </span>
              <span className="prepare-tag">this brief</span>
              <ChevronDown className={`chevron ${promptOpen ? "open" : ""}`} />
            </Button>
            {promptOpen && (
              <div id="brief-prompt-panel" className="prepare-card-body">
                <label htmlFor="brief-generation-prompt">
                  Generation prompt
                </label>
                <Textarea
                  id="brief-generation-prompt"
                  value={prompt}
                  disabled={busy}
                  onChange={(event) => setPrompt(event.target.value)}
                />
                <small>
                  Used when generating or regenerating the brief with{" "}
                  {providerName}.
                </small>
              </div>
            )}
          </div>
          <div className="prepare-card">
            <SettingSelect
              title="Conversation language"
              detail={`Used for transcripts and recommendations via ${
                provider === "managed"
                  ? "Deepgram Nova-3"
                  : `${
                      transcriptionProviders.find(
                        ({ value }) => value === transcriptionProvider,
                      )?.label ?? transcriptionProvider
                    } ${selectedTranscriptionModel.label}`
              }.`}
              value={transcriptionLanguage}
              options={meetingLanguageOptions}
              disabled={busy || settingsBusy}
              searchable
              onChange={(value) => {
                const currentSupports =
                  selectedTranscriptionModel.languages.includes(value);
                if (currentSupports) {
                  void onSaveSettings({ transcriptionLanguage: value });
                  return;
                }
                const compatible = Object.entries(transcriptionModels)
                  .flatMap(([provider, models]) =>
                    models.map((model) => ({ provider, model })),
                  )
                  .find(({ model }) => model.languages.includes(value));
                if (!compatible) return;
                void onSaveSettings({
                  transcriptionProvider:
                    compatible.provider as AppSettings["transcriptionProvider"],
                  transcriptionModel: compatible.model.value,
                  transcriptionLanguage: value,
                });
              }}
            />
          </div>
        </section>
      </details>

      {brief ? (
        <BriefPreview
          brief={brief}
          busy={busy}
          onOpen={() => onOpenBrief(brief.id)}
          onRefresh={onRefreshBrief}
          onReview={onReviewBrief}
          onReplace={onReplaceBrief}
          onRegenerate={() => onPrepareBrief(prompt)}
          onRemove={onRemoveBrief}
        />
      ) : (
        <BriefEmptyState
          busy={busy}
          providerName={providerName}
          onGenerate={() => onPrepareBrief(prompt)}
          onImport={onImportBrief}
        />
      )}
    </div>
  );
}

function MeetingContextSelector({
  clients,
  selectedClient,
  disabled,
  onSelect,
  onAddClient,
}: {
  clients: ClientWorkspace[];
  selectedClient: ClientWorkspace | null;
  disabled: boolean;
  onSelect: (id: string | null) => void;
  onAddClient: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const listId = useId();
  useLayoutEffect(() => {
    if (open)
      ref.current
        ?.querySelector<HTMLButtonElement>(
          '[role="option"][aria-selected="true"]',
        )
        ?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        trigger.current?.focus();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  return (
    <div
      className="meeting-context-selector"
      ref={ref}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <Button
        variant="plain"
        type="button"
        className="meeting-context-control"
        ref={trigger}
        aria-controls={open ? listId : undefined}
        onKeyDown={(event) => {
          if (["ArrowDown", "ArrowUp"].includes(event.key)) {
            event.preventDefault();
            setOpen(true);
          }
        }}
        disabled={disabled}
        aria-label="Meeting context"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="client-avatar">
          {selectedClient ? initials(selectedClient.name) : <Sparkles />}
        </span>
        <span className="setting-copy">
          <strong>{selectedClient?.name ?? "General guidelines only"}</strong>
          <small>
            {selectedClient
              ? documentSummary(selectedClient)
              : "No client folder required"}
          </small>
        </span>
        <ChevronsUpDown />
      </Button>
      {open && !disabled && (
        <div
          className="meeting-context-menu"
          // WebKit can blur the focused option before a button receives click.
          onMouseDown={(event) => event.preventDefault()}
        >
          <div
            id={listId}
            role="listbox"
            aria-label="Meeting context"
            onKeyDown={moveListboxFocus}
          >
            <Button
              variant="plain"
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={!selectedClient}
              className={!selectedClient ? "selected" : ""}
              onClick={() => {
                trigger.current?.focus();
                onSelect(null);
                setOpen(false);
              }}
            >
              <span className="client-avatar">
                <Sparkles />
              </span>
              <span className="setting-copy">
                <strong>General guidelines only</strong>
                <small>No client folder required</small>
              </span>
              {!selectedClient && <Check />}
            </Button>
            {clients.map((client) => (
              <Button
                variant="plain"
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={client.id === selectedClient?.id}
                className={client.id === selectedClient?.id ? "selected" : ""}
                key={client.id}
                onClick={() => {
                  trigger.current?.focus();
                  onSelect(client.id);
                  setOpen(false);
                }}
              >
                <span className="client-avatar">{initials(client.name)}</span>
                <span className="setting-copy">
                  <strong>{client.name}</strong>
                  <small>{client.documentCount} source documents</small>
                </span>
                {client.id === selectedClient?.id && <Check />}
              </Button>
            ))}
          </div>
          <Button
            variant="plain"
            type="button"
            className="add-context-option"
            onClick={() => {
              setOpen(false);
              onAddClient();
            }}
          >
            <span className="client-avatar">
              <FolderOpen />
            </span>
            <span className="setting-copy">
              <strong>Add client folder…</strong>
            </span>
          </Button>
        </div>
      )}
    </div>
  );
}

function documentSummary(client: ClientWorkspace) {
  const excluded = client.excludedPaths.length;
  if (excluded === 0) return `${client.documentCount} source documents`;
  return `${Math.max(client.documentCount - excluded, 0)} of ${client.documentCount} documents selected`;
}

const DOCUMENT_KIND_LABELS: Record<DocumentKind, string> = {
  pdf: "PDF",
  docx: "Word",
  pptx: "Slides",
  xlsx: "Spreadsheet",
  csv: "CSV",
  markdown: "Markdown",
  text: "Text",
  epub: "EPUB",
};

function ClientDocumentList({
  client,
  disabled,
  onSelectionChange,
}: {
  client: ClientWorkspace;
  disabled: boolean;
  onSelectionChange: (
    clientId: string,
    excludedPaths: string[],
  ) => Promise<void>;
}) {
  const [loadedDocuments, setDocuments] = useState<ClientDocument[] | null>(
    null,
  );
  const [loadAttempt, setLoadAttempt] = useState(0);
  const excludedPaths = new Set(client.excludedPaths);
  const documents =
    loadedDocuments?.map((document) => ({
      ...document,
      included:
        document.kind !== null && !excludedPaths.has(document.relativePath),
    })) ?? null;
  const [error, setError] = useState<string | null>(null);
  const [openFolders, setOpenFolders] = useState<Record<string, boolean>>({});
  useEffect(() => {
    let cancelled = false;
    listClientDocuments(client.id)
      .then((items) => {
        if (!cancelled) {
          setError(null);
          setDocuments(items);
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled)
          setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      cancelled = true;
    };
    // A folder that was indexed again may hold other files.
  }, [client.id, client.lastIndexedAt, loadAttempt]);

  async function applySelection(next: ClientDocument[]) {
    if (disabled) return;
    const excluded = next
      .filter((document) => document.kind !== null && !document.included)
      .map((document) => document.relativePath);
    await onSelectionChange(client.id, excluded);
  }

  const supported = (documents ?? []).filter(
    (document) => document.kind !== null,
  );
  const setAll = (included: boolean) =>
    void applySelection(
      (documents ?? []).map((document) =>
        document.kind === null ? document : { ...document, included },
      ),
    );
  const groups = groupDocuments(documents ?? [], client.name);
  return (
    <div className="document-list">
      <Button
        variant="plain"
        type="button"
        className="link-button"
        disabled={disabled}
        aria-disabled={!documents && !error}
        onClick={() => {
          if (disabled || (!documents && !error)) return;
          setDocuments(null);
          setError(null);
          setLoadAttempt((attempt) => attempt + 1);
        }}
      >
        {error ? "Retry reading documents" : "Refresh documents"}
      </Button>
      {error && <Alert className="document-list-note">{error}</Alert>}
      {!documents && !error && (
        <p className="document-list-note" role="status">
          Reading folder…
        </p>
      )}
      {documents?.length === 0 && !error && (
        <p className="document-list-note" role="status">
          No documents found in this folder. Add files, then refresh.
        </p>
      )}
      {documents && !error && (
        <>
          <div className="document-list-toolbar">
            <Button
              variant="plain"
              type="button"
              className="link-button"
              disabled={
                disabled || supported.every((document) => document.included)
              }
              onClick={() => setAll(true)}
            >
              Select all
            </Button>
            <Button
              variant="plain"
              type="button"
              className="link-button"
              disabled={
                disabled || supported.every((document) => !document.included)
              }
              onClick={() => setAll(false)}
            >
              Select none
            </Button>
            <span className="document-list-note">
              Unselected files stay in the folder
            </span>
          </div>
          {groups.map((group) => {
            const open = openFolders[group.key] ?? group.files.length <= 6;
            const groupSupported = group.files.filter(
              (file) => file.kind !== null,
            );
            const includedCount = groupSupported.filter(
              (file) => file.included,
            ).length;
            const allIncluded =
              groupSupported.length > 0 &&
              includedCount === groupSupported.length;
            const inGroup = new Set(
              group.files.map((file) => file.relativePath),
            );
            return (
              <div key={group.key} className="document-group">
                <div className="document-group-header">
                  <Input
                    type="checkbox"
                    aria-label={`${group.label} folder`}
                    checked={allIncluded}
                    // A choice being saved must not take the keyboard focus away.
                    aria-disabled={disabled}
                    disabled={groupSupported.length === 0}
                    ref={(element) => {
                      if (element) {
                        element.indeterminate =
                          includedCount > 0 && !allIncluded;
                      }
                    }}
                    onChange={(event) =>
                      void applySelection(
                        documents.map((item) =>
                          item.kind !== null && inGroup.has(item.relativePath)
                            ? { ...item, included: event.target.checked }
                            : item,
                        ),
                      )
                    }
                  />
                  <Button
                    variant="plain"
                    type="button"
                    className="document-group-toggle"
                    aria-expanded={open}
                    onClick={() =>
                      setOpenFolders((current) => ({
                        ...current,
                        [group.key]: !open,
                      }))
                    }
                  >
                    <ChevronDown className={`chevron ${open ? "open" : ""}`} />
                    <span className="document-group-name">{group.label}</span>
                    <span className="document-group-count">
                      {groupSupported.length === 0
                        ? `${group.files.length} not supported`
                        : `${includedCount} of ${groupSupported.length}`}
                    </span>
                  </Button>
                </div>
                {open &&
                  group.files.map((document) => {
                    const unsupported = document.kind === null;
                    return (
                      <label
                        key={document.relativePath}
                        className={`document-row ${unsupported ? "unsupported" : ""}`}
                        title={document.relativePath}
                      >
                        <Input
                          type="checkbox"
                          checked={document.included}
                          aria-disabled={disabled}
                          disabled={unsupported}
                          onChange={(event) =>
                            void applySelection(
                              documents.map((item) =>
                                item.relativePath === document.relativePath
                                  ? { ...item, included: event.target.checked }
                                  : item,
                              ),
                            )
                          }
                        />
                        <span className="document-name">
                          {document.relativePath.split(/[\\/]/).pop()}
                        </span>
                        <span className="document-kind">
                          {document.kind
                            ? DOCUMENT_KIND_LABELS[document.kind]
                            : "Not supported"}
                        </span>
                      </label>
                    );
                  })}
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}

/** One level of folders, the way Finder shows them: loose files first, then subfolders A–Z. */
function groupDocuments(documents: ClientDocument[], rootLabel: string) {
  const groups = new Map<string, ClientDocument[]>();
  for (const document of documents) {
    const slash = document.relativePath.search(/[\\/]/);
    const key = slash === -1 ? "" : document.relativePath.slice(0, slash);
    groups.set(key, [...(groups.get(key) ?? []), document]);
  }
  return [...groups.entries()]
    .sort(([left], [right]) =>
      left === "" ? -1 : right === "" ? 1 : left.localeCompare(right),
    )
    .map(([key, files]) => ({ key, label: key || rootLabel, files }));
}

function BriefGenerationProgress({
  stage,
  cancelling,
  clientName,
  onCancel,
}: {
  stage: BriefStage;
  cancelling: boolean;
  clientName: string;
  onCancel: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <section
      className="brief-generation-progress"
      aria-labelledby="brief-progress-heading"
    >
      <header>
        <h1 id="brief-progress-heading" ref={heading} tabIndex={-1}>
          Preparing your brief
        </h1>
        <p>{clientName}</p>
      </header>
      <div className="brief-progress-card" role="status">
        <div>
          <span className="brief-stage-label">
            {stage === "reading" ? <Clock /> : <Check />} Reading selected
            context
          </span>
          <span data-state={stage === "reading" ? "active" : "complete"}>
            {stage === "reading" ? "In progress" : "Complete"}
          </span>
        </div>
        <div>
          <span className="brief-stage-label">
            {stage === "saving" ? <Check /> : <Clock />} Drafting your brief
          </span>
          <span
            data-state={
              stage === "drafting"
                ? "active"
                : stage === "saving"
                  ? "complete"
                  : "waiting"
            }
          >
            {stage === "reading"
              ? "Waiting"
              : stage === "drafting"
                ? "In progress"
                : "Complete"}
          </span>
        </div>
        {stage === "saving" && <p>Saving your brief…</p>}
        <div className="brief-progress-placeholder" aria-hidden="true">
          <i />
          <i />
          <i />
        </div>
      </div>
      <p>
        {cancelling
          ? "Cancelling brief generation… Waiting for the current request to finish."
          : "You can cancel while this runs. Your meeting objective and selected context will be kept."}
      </p>
      <Button
        variant="secondary"
        type="button"

        aria-label="Cancel brief generation"
        disabled={cancelling || stage === "saving"}
        onClick={onCancel}
      >
        Cancel
      </Button>
    </section>
  );
}

function BriefEmptyState({
  busy,
  providerName,
  onGenerate,
  onImport,
}: {
  busy: boolean;
  providerName: string;
  onGenerate: () => void;
  onImport: () => void;
}) {
  return (
    <section className="brief-empty-state">
      <span className="brief-empty-icon">
        <FileText />
      </span>
      <div>
        <h2>Add a meeting brief</h2>
        <p>
          Generate one from your sources, or choose an existing Markdown file.
        </p>
      </div>
      <div className="brief-empty-actions">
        <Button variant="primary" disabled={busy} onClick={onGenerate}>
          <Sparkles /> Generate with {providerName}
        </Button>
        <Button variant="secondary" disabled={busy} onClick={onImport}>
          Choose Markdown file
        </Button>
      </div>
    </section>
  );
}

function BriefReview({
  brief,
  clientName,
  busy,
  onOpen,
  onRefresh,
  onEdit,
  onReadiness,
}: {
  brief: NegotiationBrief;
  clientName: string;
  busy: boolean;
  onOpen: () => void;
  onRefresh: () => void;
  onEdit: () => void;
  onReadiness: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const pages = useMemo(
    () => briefReviewPages(brief.documentContent),
    [brief.documentContent],
  );
  const [review, setReview] = useState({
    content: brief.documentContent,
    page: 0,
  });
  const page = review.content === brief.documentContent ? review.page : 0;
  const contentRegion = useRef<HTMLElement>(null);
  const sections = briefReviewSections(brief.documentContent);
  function changePage(next: number) {
    setReview({ content: brief.documentContent, page: next });
    contentRegion.current?.scrollTo?.(0, 0);
    contentRegion.current?.focus();
  }
  return (
    <div className="page-content brief-review-page">
      <div className="page-title">
        <h1 ref={heading} tabIndex={-1}>
          Your meeting brief
        </h1>
        <p>
          {clientName} · Prepared {formatBriefDate(brief.createdAt)}
        </p>
      </div>
      <section
        ref={contentRegion}
        className={`prepare-card brief-review-content${pages.length > 1 ? " paginated" : ""}`}
        aria-label="Meeting brief"
        tabIndex={0}
      >
        {pages.length > 1 ? (
          <pre
            style={{
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              font: "inherit",
            }}
          >
            {pages[page]}
          </pre>
        ) : sections ? (
          sections.map(({ title, content }) => (
            <div key={title}>
              <h2 className="group-title">{title}</h2>
              {renderBriefMarkdown(content)}
            </div>
          ))
        ) : brief.documentContent.trim() ? (
          renderBriefMarkdown(brief.documentContent)
        ) : (
          <p>
            Brief content is unavailable. Refresh the file or edit context to
            choose another brief.
          </p>
        )}
      </section>
      {pages.length > 1 && (
        <nav className="brief-review-links" aria-label="Brief pages">
          <Button
            variant="plain"
            className="link-button"
            disabled={busy || page === 0}
            onClick={() => changePage(page - 1)}
          >
            Previous page
          </Button>
          <span role="status">
            Page {page + 1} of {pages.length}. Review every page before
            continuing.
          </span>
          <Button
            variant="plain"
            className="link-button"
            disabled={busy || page === pages.length - 1}
            onClick={() => changePage(page + 1)}
          >
            Next page
          </Button>
        </nav>
      )}
      <p className="brief-policy-note">
        Runtime constraints use plain text under <code>## Red lines</code>,{" "}
        <code>## Prohibited claims</code> and{" "}
        <code>## Unauthorized commitments</code>. Other formatting is AI
        context.
      </p>
      <div className="brief-review-links">
        <Button
          variant="plain"
          className="link-button"
          disabled={busy || !brief.documentPath}
          onClick={onOpen}
        >
          Open full brief
        </Button>
        <Button
          variant="plain"
          className="link-button"
          disabled={busy || !brief.documentPath}
          onClick={onRefresh}
        >
          Refresh from file
        </Button>
      </div>
      <div className="onboarding-actions readiness-actions">
        <Button
          variant="plain"
          className="link-button"
          disabled={busy}
          onClick={onEdit}
        >
          Edit context
        </Button>
        <Button
          variant="primary"

          disabled={
            busy || !brief.documentContent.trim() || page !== pages.length - 1
          }
          onClick={onReadiness}
        >
          Check readiness
        </Button>
      </div>
    </div>
  );
}

function BriefPreview({
  brief,
  busy,
  onOpen,
  onRefresh,
  onReview,
  onReplace,
  onRegenerate,
  onRemove,
}: {
  brief: NegotiationBrief;
  busy: boolean;
  onOpen: () => void;
  onRefresh: () => void;
  onReview: () => void;
  onReplace: () => void;
  onRegenerate: () => void;
  onRemove: () => void;
}) {
  const hasFile = Boolean(brief.documentPath);
  return (
    <section className="prepare-card brief-card">
      <div className="prepare-card-header">
        <span className="tile-icon">
          <FileText />
        </span>
        <span className="prepare-card-title">
          <strong>
            {briefFileName(brief)}
            <span className="in-use-badge">In use</span>
          </strong>
          <small>
            {brief.title} · Version {brief.version} ·{" "}
            {formatBriefDate(brief.createdAt)}
          </small>
        </span>
        <span className="brief-header-actions">
          <Button
            variant="plain"
            type="button"
            className="link-button"
            disabled={busy || !hasFile}
            aria-label="Open in editor"
            onClick={onOpen}
          >
            Open
          </Button>
          <Button
            variant="plain"
            type="button"
            className="link-button"
            disabled={busy || !hasFile}
            onClick={onRefresh}
          >
            Refresh
          </Button>
        </span>
      </div>
      <div className="brief-markdown-preview">
        {renderBriefMarkdown(
          brief.documentContent || `# ${brief.title}\n\n${brief.objective}`,
        )}
      </div>
      <div className="prepare-card-body prepare-card-actions">
        <Button variant="primary" disabled={busy} onClick={onReview}>
          Review brief
        </Button>
        <Button
          variant="secondary"

          disabled={busy}
          onClick={onRegenerate}
        >
          <RotateCcw /> Regenerate
        </Button>
        <Button
          variant="secondary"

          disabled={busy}
          onClick={onReplace}
        >
          Choose another file
        </Button>
        <Button variant="danger" disabled={busy} onClick={onRemove}>
          <X /> Unselect brief
        </Button>
      </div>
    </section>
  );
}

function formatBriefDate(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const today = new Date().toDateString() === date.toDateString();
  const time = date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
  return today
    ? `today ${time}`
    : `${date.toLocaleDateString(undefined, { dateStyle: "medium" })} ${time}`;
}

function briefFileName(brief: NegotiationBrief) {
  return brief.documentPath?.split(/[\\/]/).pop() ?? "Markdown brief";
}

function renderBriefMarkdown(markdown: string) {
  const elements: React.ReactNode[] = [];
  const preview = briefMarkdownPreview(markdown);
  const lines = preview.markdown.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    if (heading) {
      const Tag = `h${heading[1].length}` as "h1" | "h2" | "h3";
      elements.push(<Tag key={index}>{heading[2]}</Tag>);
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^[-*]\s+/.test(lines[index].trim())) {
        items.push(lines[index].trim().replace(/^[-*]\s+/, ""));
        index += 1;
      }
      index -= 1;
      elements.push(
        <ul key={index}>
          {items.map((item, itemIndex) => (
            <li key={itemIndex}>{item}</li>
          ))}
        </ul>,
      );
      continue;
    }
    elements.push(<p key={index}>{line}</p>);
  }
  if (preview.truncated)
    elements.push(
      <p key="preview-limit" role="note">
        Preview limited to 20,000 characters and 200 lines. Open the full brief
        to read all content sent to your provider.
      </p>,
    );
  // Deliberately minimal: add a Markdown dependency only when real briefs need richer syntax.
  return elements;
}

function SettingsGroup({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="settings-group">
      <h2 className="group-title">{title}</h2>
      <div className="group-card">{children}</div>
    </section>
  );
}

function RecommendationPreview({
  recommendation,
  onDismiss,
  onKeep,
  autoDismiss,
}: {
  recommendation: Recommendation | null;
  onDismiss?: () => void;
  onKeep?: () => void;
  autoDismiss: boolean;
}) {
  const createdAt = recommendation?.createdAt;
  const expiresAt = recommendation?.expiresAt;
  const lifetime =
    createdAt && expiresAt && autoDismiss
      ? Math.min(
          MAX_RECOMMENDATION_DISPLAY_MS,
          Math.max(
            MIN_RECOMMENDATION_DISPLAY_MS,
            Date.parse(expiresAt) - Date.parse(createdAt),
          ),
        )
      : null;
  const expire = useEffectEvent(() => onDismiss?.());
  // CSS only draws the countdown: with reduced motion, every animation ends at once.
  useEffect(() => {
    if (lifetime === null) return;
    const timer = window.setTimeout(() => expire(), lifetime);
    return () => window.clearTimeout(timer);
  }, [lifetime]);
  return (
    <section className="recommendation-card">
      <div className="recommendation-top">
        <span className="recommendation-title">
          <i />{" "}
          {(recommendation && CARD_TITLES[recommendation.trigger]) ??
            "Live recommendation"}
        </span>
        {onDismiss && (
          <Button
            variant="plain"
            className={`recommendation-dismiss ${autoDismiss ? "auto-dismiss" : ""}`}
            type="button"
            onClick={autoDismiss ? onKeep : onDismiss}
            style={
              lifetime === null
                ? undefined
                : ({
                    "--recommendation-lifetime": `${lifetime}ms`,
                  } as CSSProperties)
            }
            aria-label={
              autoDismiss
                ? "Keep recommendation open"
                : "Dismiss recommendation"
            }
            title={
              autoDismiss
                ? "Keep recommendation open"
                : "Dismiss recommendation"
            }
          >
            <span>{autoDismiss ? "Keep" : "Dismiss"}</span>
            {autoDismiss ? <Pause /> : <X />}
          </Button>
        )}
      </div>
      <div className="say-block">
        <span>Say</span>
        <div className="recommendation-copy">
          <p>
            {recommendation?.say ??
              "Recommendations appear when the conversation reaches a meaningful decision point."}
          </p>
          {recommendation && (
            <small className="grounded-score">
              {Math.round(recommendation.groundingScore * 100)}% grounded
            </small>
          )}
        </div>
      </div>
      {recommendation?.avoid && (
        <div className="avoid-block">
          <span>Avoid</span>
          <p>{recommendation.avoid}</p>
        </div>
      )}
      {recommendation?.sources.map((source) => (
        <details className="source-citation" key={source.chunkId}>
          <summary className="source-button" title={source.relativePath}>
            <span className="source-path">⌁ {source.relativePath}</span>
            <span>View excerpt</span>
          </summary>
          <blockquote>
            <small>{source.locator.label}</small>
            <p>{source.excerpt}</p>
          </blockquote>
        </details>
      ))}
    </section>
  );
}

export function MeetingOverlay({
  session,
  stopped = false,
  turns,
  recommendation,
  onTogglePause,
  onRequestRecommendation,
  onStop,
  busy,
  error,
  onDismissError,
  style,
  position,
  showTranscript,
  thinking,
  hasNotes,
  minutesLeft = null,
}: {
  session: MeetingSession | null;
  stopped?: boolean;
  turns: TranscriptTurn[];
  recommendation: Recommendation | null;
  onTogglePause: () => void;
  onRequestRecommendation: () => void;
  onStop: () => void;
  busy: boolean;
  error: string | null;
  onDismissError?: () => void;
  style: AppSettings["overlayStyle"];
  position: AppSettings["overlayPosition"];
  showTranscript: boolean;
  thinking: ThinkingDisplay;
  hasNotes: boolean;
  minutesLeft?: number | null;
}) {
  const [elapsed, setElapsed] = useState(0);
  const [audioLevel, setAudioLevel] = useState(0);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [dismissedRecommendation, setDismissedRecommendation] = useState<
    string | null
  >(null);
  const [keptRecommendation, setKeptRecommendation] = useState<string | null>(
    null,
  );
  const transcriptRef = useRef<HTMLDivElement>(null);
  const sessionId = session?.id;
  const paused = stopped || session?.state === "paused";
  const mascot = thinking
    ? { image: mascotThinking, state: "thinking" }
    : paused
      ? { image: mascotMuted, state: "muted" }
      : { image: mascotListening, state: "listening" };
  const lastTurn = turns[turns.length - 1];
  const recentTurns = turns.slice(-12);
  const hasText = showTranscript && Boolean(lastTurn);
  const visibleRecommendation =
    recommendation &&
    recommendationKey(recommendation) !== dismissedRecommendation
      ? recommendation
      : null;
  const displayedError = error ?? captureError;
  const showExtension = Boolean(
    visibleRecommendation || displayedError || confirmingStop,
  );
  const open = style === "live" && (hasText || showExtension);
  // The card grows vertically whenever `.has-text` or `.ai-open` applies
  // (regardless of overlay style), so the native window must grow with it.
  const expanded = hasText || showExtension;

  // Grow the window before the card's open animation needs the room; shrink
  // only after the 440-460ms close animation has finished, so the card is
  // never clipped. The window otherwise stays wrapped tightly around the card
  // because its transparent regions still swallow clicks on macOS.
  useEffect(() => {
    if (expanded) {
      void setOverlayExpanded(true);
      return;
    }
    const timer = window.setTimeout(() => void setOverlayExpanded(false), 520);
    return () => window.clearTimeout(timer);
  }, [expanded]);

  useEffect(() => {
    if (!session || stopped) return;
    const update = () => {
      const timestamp = Date.now();
      setElapsed(
        Math.max(
          0,
          Math.floor((timestamp - Date.parse(session.startedAt)) / 1_000),
        ),
      );
    };
    update();
    const timer = window.setInterval(update, 1_000);
    return () => window.clearInterval(timer);
  }, [session, stopped]);

  useEffect(() => {
    if (!sessionId || paused) return;
    let stopped = false;
    let pending = false;
    let timer: number | undefined;
    const poll = async () => {
      if (stopped || pending || document.hidden) return;
      pending = true;
      try {
        const level = await getAudioLevel();
        if (!stopped) {
          setCaptureError(null);
          setAudioLevel(
            (current) => current * 0.6 + Math.min(1, level * 12) * 0.4,
          );
        }
      } catch (reason) {
        if (!stopped) {
          setAudioLevel(0);
          setCaptureError(String(reason));
        }
      } finally {
        pending = false;
        if (!stopped && !document.hidden)
          timer = window.setTimeout(() => void poll(), 80);
      }
    };
    const onVisibility = () => {
      window.clearTimeout(timer);
      if (!document.hidden) void poll();
    };
    timer = window.setTimeout(() => void poll(), 80);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [paused, sessionId]);

  useEffect(() => {
    if (hasText)
      transcriptRef.current?.scrollTo({
        top: transcriptRef.current.scrollHeight,
        behavior: "smooth",
      });
  }, [hasText, lastTurn?.text]);

  const elapsedLabel = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`;

  return (
    <main className={`ov-stage ${position}`}>
      <section
        className={`scard stream-card ${open ? "open" : ""} ${hasText ? "has-text" : ""} ${showExtension ? "ai-open" : ""} ${thinking ? "thinking" : ""} ${paused ? "paused" : ""}`}
      >
        <div className="stext" aria-live="polite">
          <div className="stext-clip">
            <div className="stext-cap" ref={transcriptRef}>
              <p>
                {recentTurns.map((turn, index) => (
                  <span className="transcript-fragment" key={turn.id}>
                    {(index === 0 ||
                      recentTurns[index - 1].channel !== turn.channel) && (
                      <span className="speaker-label">
                        {turn.channel === "other" ? (
                          "System audio"
                        ) : turn.channel === "selfSpeaker" ? (
                          "Microphone"
                        ) : (
                          <em>Transcribe</em>
                        )}
                      </span>
                    )}
                    <span className={turn.isFinal ? "committed" : "interim"}>
                      {turn.text}
                    </span>{" "}
                  </span>
                ))}
                <span className="scaret" />
              </p>
            </div>
          </div>
        </div>

        <div className="ai-extension">
          <div className="ai-extension-clip">
            {visibleRecommendation && (
              <RecommendationPreview
                key={recommendationKey(visibleRecommendation)}
                recommendation={visibleRecommendation}
                onDismiss={() =>
                  setDismissedRecommendation(
                    recommendationKey(visibleRecommendation),
                  )
                }
                onKeep={() =>
                  setKeptRecommendation(
                    recommendationKey(visibleRecommendation),
                  )
                }
                autoDismiss={
                  recommendationKey(visibleRecommendation) !==
                  keptRecommendation
                }
              />
            )}
            {confirmingStop && (
              <div className="stop-confirmation" role="alert">
                <p>
                  Stop this meeting? Savvy will stop capturing the transcript
                  and any further insights.
                </p>
                <div>
                  <Button
                    variant="plain"
                    type="button"
                    onClick={() => setConfirmingStop(false)}
                  >
                    Keep listening
                  </Button>
                  <Button
                    variant="plain"
                    type="button"
                    className="danger"
                    onClick={() => {
                      setConfirmingStop(false);
                      onStop();
                    }}
                  >
                    Stop meeting
                  </Button>
                </div>
              </div>
            )}
            {displayedError && (
              <Alert className="overlay-error">
                <span>{displayedError}</span>
                {error && (
                  <Button
                    variant="plain"
                    aria-label="Dismiss alert"
                    title="Dismiss"
                    onClick={onDismissError}
                  >
                    <X />
                  </Button>
                )}
              </Alert>
            )}
          </div>
        </div>

        <div className="overlay-status" role="status">
          <span className="overlay-status-copy">
            <img
              className={`mascot-state ${mascot.state}`}
              src={mascot.image}
              alt=""
              width="26"
              height="26"
              draggable="false"
            />
            <span className="overlay-status-label">
              {stopped
                ? "Meeting stopped"
                : thinking
                  ? thinkingLabel(thinking, hasNotes)
                  : paused
                    ? "Savvy is muted"
                    : "Savvy is listening"}
              {mascot.state === "listening" && minutesLeft !== null && (
                <>
                  <span className="time-left-dot"> · </span>
                  {minutesLeft} min left
                </>
              )}
            </span>
          </span>
          {lastTurn && (
            <Button
              variant="plain"
              className={`sx srecommend ${thinking ? "thinking" : ""}`}
              onClick={onRequestRecommendation}
              disabled={
                (thinking !== null && thinking.trigger !== "opportunity") ||
                busy ||
                stopped ||
                !session
              }
              aria-label="Get recommendation now"
              title="Get recommendation now"
            >
              <Sparkles />
              {!thinking && <span>Advice</span>}
            </Button>
          )}
        </div>

        <div
          className="sbase"
          onMouseDown={(event) => {
            if (
              event.button === 0 &&
              !(event.target as HTMLElement).closest("button") &&
              window.__TAURI_INTERNALS__
            ) {
              void getCurrentWindow().startDragging();
            }
          }}
        >
          <h1 className="sr-only">Live transcript</h1>
          <div className="sbase-l">
            <Button
              variant="plain"
              className="sx spause"
              onClick={onTogglePause}
              disabled={busy || stopped || !session}
              aria-label={paused ? "Unmute microphone" : "Mute microphone"}
              title={paused ? "Unmute microphone" : "Mute microphone"}
            >
              {paused ? <Mic /> : <MicOff />}
            </Button>
          </div>
          <div className="swave" aria-hidden="true">
            {[0.35, 0.55, 0.8, 1, 0.7, 0.9, 0.6, 0.45, 0.3].map(
              (weight, index) => (
                <i
                  key={index}
                  style={{
                    height: `${3 + (paused ? 0 : audioLevel) * weight * 15}px`,
                  }}
                />
              ),
            )}
          </div>
          <div className="sbase-r">
            <span className="stimer">{elapsedLabel}</span>
            <Button
              variant="plain"
              className="sx sstop"
              onClick={() => setConfirmingStop(true)}
              disabled={busy || !session}
              aria-label="Stop meeting"
              title="Stop meeting"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <rect
                  x="4"
                  y="4"
                  width="8"
                  height="8"
                  rx="1.2"
                  fill="currentColor"
                />
              </svg>
            </Button>
          </div>
        </div>
      </section>
    </main>
  );
}

function HistoryView() {
  const [selected, setSelected] = useState<MeetingHistoryItem | null>(null);
  const [meetings, setMeetings] = useState<MeetingHistoryItem[] | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<MeetingHistoryItem | null>(
    null,
  );
  const [deleting, setDeleting] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const reportError = (reason: unknown) =>
    setHistoryError(reason instanceof Error ? reason.message : String(reason));

  useEffect(() => {
    void getMeetingHistory()
      .then(setMeetings)
      .catch((reason: unknown) =>
        setHistoryError(
          reason instanceof Error ? reason.message : String(reason),
        ),
      );
  }, []);

  if (selected)
    return (
      <MeetingDetails
        key={selected.session.id}
        meeting={selected}
        onBack={() => {
          const id = selected.session.id;
          setSelected(null);
          requestAnimationFrame(() =>
            document.getElementById(`history-details-${id}`)?.focus(),
          );
        }}
      />
    );

  return (
    <div className="page-content">
      <section className="settings-group">
        <div className="history-heading">
          <h1 className="group-title" ref={heading} tabIndex={-1}>
            Meeting history
          </h1>
          <Button
            variant="secondary"

            onClick={() => void openRecordingsFolder().catch(reportError)}
          >
            <FolderOpen width={13} height={13} /> Open recordings
          </Button>
        </div>
        {historyError && !pendingDelete && (
          <Alert className="settings-error">{historyError}</Alert>
        )}
        <div className="group-card">
          {meetings === null ? (
            historyError ? null : (
              <div className="history-empty" role="status">
                Loading meetings…
              </div>
            )
          ) : meetings.length === 0 ? (
            <div className="history-empty">
              <span className="large-mark">
                <History width={23} height={23} />
              </span>
              <h2>Your recordings stay on this {isWindows() ? "PC" : "Mac"}</h2>
              <p>Completed meeting transcripts and insights appear here.</p>
            </div>
          ) : (
            meetings.map((meeting) => (
              <MeetingHistoryRow
                meeting={meeting}
                key={meeting.session.id}
                onDelete={() => {
                  setHistoryError(null);
                  setPendingDelete(meeting);
                }}
                onError={reportError}
                onOpen={() => {
                  setHistoryError(null);
                  setSelected(meeting);
                }}
              />
            ))
          )}
        </div>
      </section>
      {pendingDelete && (
        <ConfirmDialog
          title="Delete meeting?"
          confirmVariant="danger"
          confirm={deleting ? "Deleting…" : "Delete permanently"}
          busy={deleting}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => {
            if (deleting) return;
            setDeleting(true);
            setHistoryError(null);
            void deleteMeeting(pendingDelete.session.id)
              .then(() => {
                setMeetings(
                  (current) =>
                    current?.filter(
                      ({ session }) => session.id !== pendingDelete.session.id,
                    ) ?? [],
                );
                setPendingDelete(null);
                requestAnimationFrame(() => heading.current?.focus());
              })
              .catch(reportError)
              .finally(() => setDeleting(false));
          }}
        >
          <p>
            <strong>Are you sure?</strong> The recording, transcript, and
            insights will be permanently removed.
          </p>
          {historyError && (
            <Alert className="settings-error">{historyError}</Alert>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}

function MeetingHistoryRow({
  meeting,
  onDelete,
  onError,
  onOpen,
}: {
  meeting: MeetingHistoryItem;
  onDelete: () => void;
  onError: (reason: unknown) => void;
  onOpen: () => void;
}) {
  const started = new Date(meeting.session.startedAt);
  const ended = meeting.session.endedAt
    ? new Date(meeting.session.endedAt)
    : null;
  const duration = ended
    ? Math.max(0, Math.round((ended.getTime() - started.getTime()) / 60_000))
    : null;

  return (
    <article className="history-meeting">
      <header>
        <span>
          <strong>{meeting.clientName}</strong>
          <small>
            {started.toLocaleString()} · {duration ?? "—"} min ·{" "}
            {meeting.session.state}
          </small>
        </span>
        <div className="history-actions">
          <Button
            variant="secondary"

            id={`history-details-${meeting.session.id}`}
            onClick={onOpen}
          >
            View details
          </Button>
          <Button
            variant="secondary"
            className="history-transcript-button"
            onClick={() =>
              void openMeetingTranscript(meeting.session.id).catch(onError)
            }
          >
            <FolderOpen width={13} height={13} /> Show transcript file
          </Button>
          <Button
            variant="plain"
            className="history-meeting-delete"
            onClick={onDelete}
            aria-label="Delete meeting"
            title="Delete meeting"
          >
            <Trash2 width={13} />
          </Button>
        </div>
      </header>
      <MeetingAudioPlayer path={meeting.session.audioPath} />
    </article>
  );
}

function MeetingAudioPlayer({ path }: { path: string | null }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackError, setPlaybackError] = useState<string | null>(null);

  if (!path)
    return <small className="history-audio-missing">Audio unavailable</small>;
  const source = window.__TAURI_INTERNALS__ ? convertFileSrc(path) : path;

  function togglePlayback() {
    const player = audio.current;
    if (!player) return;
    if (player.paused) {
      document.querySelectorAll("audio").forEach((other) => {
        if (other !== player) other.pause();
      });
      setPlaybackError(null);
      void player
        .play()
        .catch(() =>
          setPlaybackError(
            "Could not play this recording. Try again or open the recordings folder.",
          ),
        );
    } else {
      player.pause();
    }
  }

  return (
    <div className="history-audio-player">
      <audio
        ref={audio}
        src={source}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
        onLoadedMetadata={(event) => setDuration(event.currentTarget.duration)}
      />
      <Button
        variant="plain"
        className="history-audio-play"
        onClick={togglePlayback}
        aria-label={playing ? "Pause recording" : "Play recording"}
      >
        {playing ? (
          <Pause width={13} fill="currentColor" />
        ) : (
          <Play width={13} fill="currentColor" />
        )}
      </Button>
      <span>{formatAudioTime(position)}</span>
      <Slider
        aria-label="Recording position"
        min={0}
        max={duration || 0}
        step="0.1"
        value={Math.min(position, duration || 0)}
        onChange={(event) => {
          const next = Number(event.target.value);
          if (audio.current) audio.current.currentTime = next;
          setPosition(next);
        }}
      />
      <span>{formatAudioTime(duration)}</span>
      {playbackError && (
        <Alert className="history-playback-error">{playbackError}</Alert>
      )}
    </div>
  );
}

function formatAudioTime(seconds: number) {
  if (!Number.isFinite(seconds)) return "0:00";
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

const codexModelOptions = [
  { value: "default", label: "Codex default" },
  { value: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
  { value: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
];

const claudeModelOptions = [
  { value: "claude-sonnet-5", label: "Claude Sonnet 5" },
  { value: "claude-opus-5", label: "Claude Opus 5" },
  { value: "claude-fable-5", label: "Claude Fable 5" },
];

const codexServiceTiers = [
  { value: "default", label: "Standard" },
  { value: "priority", label: "Fast" },
];

const claudeContextWindows = [
  { value: "200k", label: "200k" },
  { value: "1m", label: "1M" },
];

const transcriptionProviders = [
  { value: "deepgram", label: "Deepgram" },
  { value: "assemblyAi", label: "AssemblyAI" },
];

// Ordered by Whisper's training-data ranking, which is roughly descending
// speaker count. Savvy no longer uses Whisper, so this is now just a stable
// presentation order; it is filtered below by the selected transcription
// model's real capabilities.
const conversationLanguages = [
  { value: "multi", label: "Auto Detect" },
  { value: "en", label: "English" },
  { value: "zh-Hans", label: "Chinese (Simplified)" },
  { value: "zh-Hant", label: "Chinese (Traditional)" },
  { value: "yue", label: "Cantonese" },
  { value: "de", label: "German" },
  { value: "es", label: "Spanish" },
  { value: "ru", label: "Russian" },
  { value: "ko", label: "Korean" },
  { value: "fr", label: "French" },
  { value: "ja", label: "Japanese" },
  { value: "pt", label: "Portuguese" },
  { value: "tr", label: "Turkish" },
  { value: "pl", label: "Polish" },
  { value: "ca", label: "Catalan" },
  { value: "nl", label: "Dutch" },
  { value: "ar", label: "Arabic" },
  { value: "sv", label: "Swedish" },
  { value: "it", label: "Italian" },
  { value: "id", label: "Indonesian" },
  { value: "hi", label: "Hindi" },
  { value: "fi", label: "Finnish" },
  { value: "vi", label: "Vietnamese" },
  { value: "he", label: "Hebrew" },
  { value: "uk", label: "Ukrainian" },
  { value: "el", label: "Greek" },
  { value: "ms", label: "Malay" },
  { value: "cs", label: "Czech" },
  { value: "ro", label: "Romanian" },
  { value: "da", label: "Danish" },
  { value: "hu", label: "Hungarian" },
  { value: "ta", label: "Tamil" },
  { value: "no", label: "Norwegian" },
  { value: "th", label: "Thai" },
  { value: "ur", label: "Urdu" },
  { value: "hr", label: "Croatian" },
  { value: "bg", label: "Bulgarian" },
  { value: "lt", label: "Lithuanian" },
  { value: "la", label: "Latin" },
  { value: "mi", label: "Maori" },
  { value: "ml", label: "Malayalam" },
  { value: "cy", label: "Welsh" },
  { value: "sk", label: "Slovak" },
  { value: "te", label: "Telugu" },
  { value: "fa", label: "Persian" },
  { value: "lv", label: "Latvian" },
  { value: "bn", label: "Bengali" },
  { value: "sr", label: "Serbian" },
  { value: "az", label: "Azerbaijani" },
  { value: "sl", label: "Slovenian" },
  { value: "kn", label: "Kannada" },
  { value: "et", label: "Estonian" },
  { value: "mk", label: "Macedonian" },
  { value: "br", label: "Breton" },
  { value: "eu", label: "Basque" },
  { value: "is", label: "Icelandic" },
  { value: "hy", label: "Armenian" },
  { value: "ne", label: "Nepali" },
  { value: "mn", label: "Mongolian" },
  { value: "bs", label: "Bosnian" },
  { value: "kk", label: "Kazakh" },
  { value: "sq", label: "Albanian" },
  { value: "sw", label: "Swahili" },
  { value: "gl", label: "Galician" },
  { value: "mr", label: "Marathi" },
  { value: "pa", label: "Punjabi" },
  { value: "si", label: "Sinhala" },
  { value: "km", label: "Khmer" },
  { value: "sn", label: "Shona" },
  { value: "yo", label: "Yoruba" },
  { value: "so", label: "Somali" },
  { value: "af", label: "Afrikaans" },
  { value: "oc", label: "Occitan" },
  { value: "ka", label: "Georgian" },
  { value: "be", label: "Belarusian" },
  { value: "tg", label: "Tajik" },
  { value: "sd", label: "Sindhi" },
  { value: "gu", label: "Gujarati" },
  { value: "am", label: "Amharic" },
  { value: "yi", label: "Yiddish" },
  { value: "lo", label: "Lao" },
  { value: "uz", label: "Uzbek" },
  { value: "fo", label: "Faroese" },
  { value: "ht", label: "Haitian Creole" },
  { value: "ps", label: "Pashto" },
  { value: "tk", label: "Turkmen" },
  { value: "nn", label: "Nynorsk" },
  { value: "mt", label: "Maltese" },
  { value: "sa", label: "Sanskrit" },
  { value: "lb", label: "Luxembourgish" },
  { value: "my", label: "Myanmar" },
  { value: "bo", label: "Tibetan" },
  { value: "tl", label: "Tagalog" },
  { value: "mg", label: "Malagasy" },
  { value: "as", label: "Assamese" },
  { value: "tt", label: "Tatar" },
  { value: "haw", label: "Hawaiian" },
  { value: "ln", label: "Lingala" },
  { value: "ha", label: "Hausa" },
  { value: "ba", label: "Bashkir" },
  { value: "jw", label: "Javanese" },
  { value: "su", label: "Sundanese" },
];

function languageOptions(
  model: (typeof transcriptionModels)[AppSettings["transcriptionProvider"]][number],
) {
  return conversationLanguages.filter(({ value }) =>
    model.languages.includes(value),
  );
}

/** The listed devices, and the saved one when it is not among them. */
function deviceOptions(devices: AudioDevice[], saved: string | null) {
  const options = devices.map((device) => ({
    value: device.isDefault ? "" : device.name,
    label: device.name,
  }));
  if (!devices.length) options.push({ value: "", label: "System default" });
  if (saved && !devices.some((device) => device.name === saved))
    options.push({
      value: saved,
      label: devices.length ? `${saved} (disconnected)` : saved,
    });
  return options;
}

function SettingsView({
  section,
  settings,
  version,
  saving,
  fundingBusy,
  onOpenFolder,
  onSave,
  shortcutProblem,
  onShortcutProblem,
}: {
  section: View;
  settings: AppSettings | null;
  version: string;
  saving: boolean;
  fundingBusy: boolean;
  onOpenFolder: (path: string) => void;
  onSave: (patch: Partial<AppSettings>) => Promise<boolean>;
  shortcutProblem: string | null;
  onShortcutProblem: (problem: string | null) => void;
}) {
  const [configureProviders, setConfigureProviders] = useState(false);
  const [confirmSwitch, setConfirmSwitch] = useState(false);
  const [inputs, setInputs] = useState<AudioDevice[]>([]);
  const [outputs, setOutputs] = useState<AudioDevice[]>([]);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [paths, setPaths] = useState<AppPaths | null>(null);
  const [keyStatus, setKeyStatus] = useState<TranscriptionKeyStatus | null>(
    null,
  );
  const [providerHealth, setProviderHealth] = useState<ProviderHealth[]>([]);
  const [apiKey, setApiKey] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);

  useEffect(() => {
    if (section !== "general") return;
    let cancelled = false;
    // One list that cannot be read must not empty the other.
    void Promise.allSettled([getInputDevices(), getOutputDevices()]).then(
      ([microphones, players]) => {
        if (cancelled) return;
        const failed: string[] = [];
        if (microphones.status === "fulfilled") setInputs(microphones.value);
        else failed.push(`microphones (${microphones.reason})`);
        if (players.status === "fulfilled") setOutputs(players.value);
        else failed.push(`output devices (${players.reason})`);
        setDevicesError(
          failed.length
            ? `Could not list your ${failed.join(" and ")}. Leave this page and come back to try again.`
            : null,
        );
      },
    );
    return () => {
      cancelled = true;
    };
  }, [section]);

  useEffect(() => {
    if (
      section !== "models" ||
      (settings?.serviceMode === "managed" && !configureProviders)
    )
      return;
    let cancelled = false;
    void getTranscriptionKeyStatus()
      .then((status) => {
        if (!cancelled) setKeyStatus(status);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setKeyError(
            reason instanceof Error ? reason.message : String(reason),
          );
        }
      });
    void getRecommendationProviderStatus(configureProviders)
      .then((status) => {
        if (!cancelled) setProviderHealth(status);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [section, settings?.serviceMode, configureProviders]);

  useEffect(() => {
    if (section !== "about") return;
    let cancelled = false;
    getAppPaths()
      .then((nextPaths) => {
        if (!cancelled) setPaths(nextPaths);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [section]);

  if (!settings) return <LoadingState />;
  const selectedInput =
    inputs.find((device) =>
      settings.selectedMicrophone
        ? device.name === settings.selectedMicrophone
        : device.isDefault,
    ) ?? inputs[0];

  if (section === "general") {
    return (
      <div className="page-content preference-page">
        <SettingsGroup title="General">
          <PreferenceRow
            title="Start Listening"
            detail="The keyboard shortcut to start or stop listening."
          >
            <ShortcutEditor
              value={settings.startListeningShortcut}
              disabled={saving}
              onChange={(value) => onSave({ startListeningShortcut: value })}
              onProblem={onShortcutProblem}
            />
          </PreferenceRow>
          {shortcutProblem && (
            <Alert className="settings-error">{shortcutProblem}</Alert>
          )}
        </SettingsGroup>
        <AudioCheck
          key={JSON.stringify([
            settings.serviceMode,
            settings.selectedMicrophone,
            settings.selectedChannel,
            settings.selectedSystemOutputDevice,
            settings.microphoneOnly,
            settings.transcriptionProvider,
            settings.transcriptionModel,
            settings.transcriptionLanguage,
          ])}
          managed={settings.serviceMode === "managed"}
          microphoneOnly={settings.microphoneOnly}
        />
        <SettingsGroup title="Sound">
          {devicesError && (
            <Alert className="settings-error">{devicesError}</Alert>
          )}
          <ToggleSetting
            title="Microphone only"
            detail="Hear your microphone without capturing system audio. Change between meetings."
            checked={settings.microphoneOnly}
            disabled={saving}
            onChange={(microphoneOnly) => onSave({ microphoneOnly })}
          />
          <SettingSelect
            title="Microphone"
            detail="Uses the system default if your preferred microphone is disconnected."
            value={settings.selectedMicrophone ?? ""}
            disabled={saving}
            options={deviceOptions(inputs, settings.selectedMicrophone)}
            onChange={(value) =>
              onSave({
                selectedMicrophone: value || null,
                selectedChannel: null,
              })
            }
          />
          <SettingSelect
            title="Input Channel"
            detail="Choose one input channel or capture all available channels."
            value={settings.selectedChannel?.toString() ?? ""}
            disabled={saving || !selectedInput}
            options={[
              { value: "", label: "Average all channels" },
              ...Array.from(
                { length: selectedInput?.channels ?? 0 },
                (_, index) => ({
                  value: index.toString(),
                  label: `Channel ${index + 1}`,
                }),
              ),
            ]}
            onChange={(value) =>
              onSave({
                selectedChannel: value === "" ? null : Number(value),
              })
            }
          />
          {isWindows() && (
            <SettingSelect
              title="System Audio Output"
              detail="Choose the playback device your meeting app uses. Stop the meeting before changing it."
              value={settings.selectedSystemOutputDevice ?? ""}
              disabled={saving}
              options={deviceOptions(
                outputs,
                settings.selectedSystemOutputDevice,
              )}
              onChange={(value) =>
                onSave({ selectedSystemOutputDevice: value || null })
              }
            />
          )}
          <ToggleSetting
            title="Audio Feedback"
            detail="Play a short cue when listening starts and stops."
            checked={settings.audioFeedback}
            disabled={saving}
            onChange={(audioFeedback) => onSave({ audioFeedback })}
          />
          <SettingSelect
            title="Output Device"
            detail="Select the output device for listening cues."
            value={settings.selectedOutputDevice ?? ""}
            disabled={saving || !settings.audioFeedback}
            options={deviceOptions(outputs, settings.selectedOutputDevice)}
            onChange={(value) =>
              onSave({ selectedOutputDevice: value || null })
            }
          />
          <PreferenceRow
            title="Volume"
            detail="Adjust the volume of audio feedback sounds."
            disabled={!settings.audioFeedback}
          >
            <VolumeSlider
              volume={settings.audioFeedbackVolume}
              disabled={!settings.audioFeedback}
              saving={saving}
              onSave={(audioFeedbackVolume) => onSave({ audioFeedbackVolume })}
            />
          </PreferenceRow>
        </SettingsGroup>
      </div>
    );
  }

  if (section === "models") {
    if (settings.serviceMode === "managed" && !configureProviders)
      return (
        <div className="page-content preference-page">
          <ManagedAccount fundingBusy={fundingBusy} />
          <Button
            variant="secondary"

            onClick={() => setConfigureProviders(true)}
          >
            Configure your own providers
          </Button>
        </div>
      );
    const selectedProvider = settings.transcriptionProvider;
    const selectedTranscriptionModel =
      transcriptionModels[selectedProvider].find(
        (model) => model.value === settings.transcriptionModel,
      ) ?? transcriptionModels[selectedProvider][0];
    const configured = keyStatus?.[selectedProvider] ?? false;
    return (
      <div className="page-content preference-page">
        {confirmSwitch && (
          <ConfirmDialog
            title="Use your own providers?"
            confirm="Switch providers"
            onCancel={() => setConfirmSwitch(false)}
            onConfirm={() => {
              setConfirmSwitch(false);
              void onSave({ serviceMode: "byok" });
            }}
          >
            <p>
              Configure transcription and AI below before switching. End your
              meeting first. Your Savvy account and subscription stay active.
            </p>
          </ConfirmDialog>
        )}
        <SettingsGroup title="Provider path">
          <SettingSelect
            title="Service mode"
            detail="Change between meetings. Switching does not cancel billing or delete your keys."
            value={settings.serviceMode}
            options={[
              { value: "byok", label: "Use your own providers" },
              { value: "managed", label: "Savvy managed" },
            ]}
            onChange={(value) =>
              value === "byok" && settings.serviceMode === "managed"
                ? setConfirmSwitch(true)
                : onSave({ serviceMode: value as AppSettings["serviceMode"] })
            }
          />
        </SettingsGroup>
        <ManagedAccount fundingBusy={fundingBusy} />
        {settings.serviceMode === "managed" ? (
          <>
            <p>
              Savvy supplies Deepgram Nova-3 transcription and Fireworks GLM-5.3
              reasoning. Personal provider settings below apply only when you
              select your own providers.
            </p>
            <p>
              Connected sales apps use Composio to hold app credentials. Records
              you select in Prepare pass through Savvy's backend to this
              computer and remain as Markdown files in the client folder. Cited
              excerpts can reach Savvy's AI supplier during advice. Disconnect
              an app in Prepare to revoke access. Google and Microsoft may grant
              Composio broader mail, calendar, contact, and Drive permissions
              than Savvy's read-only connectors use; review the provider's
              consent screen before connecting.
            </p>
          </>
        ) : null}
        <SettingsGroup title="Live Transcript">
          <SettingSelect
            title="Transcription Provider"
            detail="Choose the service that turns microphone audio into live transcript text."
            value={selectedProvider}
            disabled={saving || keyBusy}
            options={transcriptionProviders}
            onChange={(value) => {
              const transcriptionProvider =
                value as AppSettings["transcriptionProvider"];
              const model = transcriptionModels[transcriptionProvider][0];
              setApiKey("");
              setKeyError(null);
              void onSave({
                transcriptionProvider,
                transcriptionModel: model.value,
                transcriptionLanguage: model.languages[0],
              });
            }}
          />
          <SettingSelect
            title="Transcription Model"
            detail="Choose the streaming speech-to-text model used during meetings."
            value={settings.transcriptionModel}
            disabled={saving || keyBusy}
            options={transcriptionModels[selectedProvider]}
            onChange={(transcriptionModel) => {
              const model = transcriptionModels[selectedProvider].find(
                (candidate) => candidate.value === transcriptionModel,
              );
              if (!model) return;
              void onSave({
                transcriptionModel,
                ...(!model.languages.includes(settings.transcriptionLanguage)
                  ? { transcriptionLanguage: model.languages[0] }
                  : {}),
              });
            }}
          />
          <SettingSelect
            title="Conversation Language"
            detail="Choose the primary language being spoken, or use automatic multilingual transcription."
            value={settings.transcriptionLanguage}
            disabled={saving || keyBusy}
            options={languageOptions(selectedTranscriptionModel)}
            searchable
            onChange={(transcriptionLanguage) =>
              onSave({ transcriptionLanguage })
            }
          />
          <PreferenceRow
            title="API Key"
            detail={`Checked directly with your provider before saving in ${isWindows() ? "Windows Credential Manager" : "macOS Keychain"}. No audio is sent during this check.`}
            disabled={keyBusy}
          >
            <span className="credential-control">
              <Input
                type="password"
                value={apiKey}
                disabled={keyBusy}
                aria-label={`${transcriptionProviders.find((item) => item.value === selectedProvider)?.label} API key`}
                placeholder={configured ? "Configured" : "Enter API key"}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setApiKey(event.target.value);
                  setKeyError(null);
                }}
              />
              <Button
                variant="plain"
                type="button"
                disabled={keyBusy || !apiKey.trim()}
                onClick={() => {
                  setKeyBusy(true);
                  setKeyError(null);
                  void setTranscriptionApiKey(selectedProvider, apiKey)
                    .then((status) => {
                      setKeyStatus(status);
                      setApiKey("");
                    })
                    .catch((reason: unknown) =>
                      setKeyError(
                        reason instanceof Error
                          ? reason.message
                          : String(reason),
                      ),
                    )
                    .finally(() => setKeyBusy(false));
                }}
              >
                Save
              </Button>
              {configured && (
                <Button
                  variant="plain"
                  type="button"
                  className="credential-remove"
                  disabled={keyBusy}
                  onClick={() => {
                    setKeyBusy(true);
                    setKeyError(null);
                    void deleteTranscriptionApiKey(selectedProvider)
                      .then((status) => {
                        setKeyStatus(status);
                        setApiKey("");
                      })
                      .catch((reason: unknown) =>
                        setKeyError(
                          reason instanceof Error
                            ? reason.message
                            : String(reason),
                        ),
                      )
                      .finally(() => setKeyBusy(false));
                  }}
                >
                  Remove
                </Button>
              )}
            </span>
          </PreferenceRow>
          {keyError && <Alert className="settings-error">{keyError}</Alert>}
        </SettingsGroup>
        <SettingsGroup title="Reasoning Models">
          <div
            className="reasoning-provider-picker"
            role="group"
            aria-label="Reasoning provider"
          >
            {reasoningProviders.map((provider) => {
              const health = providerHealth.find(
                (candidate) => candidate.provider === provider.value,
              );
              const ready = Boolean(
                health?.available && health.credentialPresent,
              );
              const Icon = provider.icon;
              return (
                <Button
                  variant="plain"
                  type="button"
                  className={
                    settings.recommendationProvider === provider.value
                      ? "selected"
                      : ""
                  }
                  disabled={saving || !ready}
                  title={health?.message ?? "Checking provider…"}
                  aria-label={`${provider.label}: ${health?.message ?? "Checking provider"}`}
                  aria-pressed={
                    settings.recommendationProvider === provider.value
                  }
                  key={provider.value}
                  onClick={() =>
                    onSave({
                      recommendationProvider:
                        provider.value as AppSettings["recommendationProvider"],
                    })
                  }
                >
                  <span className="reasoning-provider-icon">
                    <Icon
                      className={`provider-logo ${provider.value}`}
                      aria-hidden="true"
                    />
                    <span
                      className={`provider-status-dot ${health ? (ready ? "ready" : "error") : "checking"}`}
                      aria-hidden="true"
                    />
                  </span>
                  <span className="reasoning-provider-copy">
                    <strong>{provider.label}</strong>
                    <small>
                      {health?.message ?? "Checking provider status"}
                    </small>
                  </span>
                </Button>
              );
            })}
          </div>
          <SettingSelect
            title="Reasoning Model"
            detail={
              settings.recommendationProvider === "claude"
                ? "Choose the reasoning model used to generate live guidance."
                : "Choose the reasoning model used to generate live guidance. If your plan or Codex version doesn't include it, Savvy uses the one Codex recommends."
            }
            value={
              settings.recommendationProvider === "claude"
                ? settings.claudeModel
                : settings.codexModel
            }
            disabled={saving}
            options={
              settings.recommendationProvider === "claude"
                ? claudeModelOptions
                : codexModelOptions
            }
            onChange={(value) =>
              onSave(
                settings.recommendationProvider === "claude"
                  ? { claudeModel: value as AppSettings["claudeModel"] }
                  : { codexModel: value as AppSettings["codexModel"] },
              )
            }
          />
          {settings.recommendationProvider === "claude" ? (
            <SettingSelect
              title="Context Window"
              detail="Choose Claude's 200k or 1M context-window model variant."
              value={settings.claudeContextWindow}
              disabled={saving}
              options={claudeContextWindows}
              onChange={(value) =>
                onSave({
                  claudeContextWindow:
                    value as AppSettings["claudeContextWindow"],
                })
              }
            />
          ) : (
            <SettingSelect
              title="Service Tier"
              detail="Choose Standard or Fast processing for Codex reasoning."
              value={settings.codexServiceTier}
              disabled={saving}
              options={codexServiceTiers}
              onChange={(value) =>
                onSave({
                  codexServiceTier: value as AppSettings["codexServiceTier"],
                })
              }
            />
          )}
        </SettingsGroup>
      </div>
    );
  }

  if (section === "advanced") {
    return (
      <div className="page-content preference-page">
        <SettingsGroup title="App">
          <ToggleSetting
            title="Start Hidden"
            detail={
              isWindows()
                ? "Launch to the system tray. Requires Show Tray Icon."
                : "Launch to the menu bar without opening the window."
            }
            checked={settings.startHidden}
            disabled={saving}
            onChange={(startHidden) => onSave({ startHidden })}
          />
          <ToggleSetting
            title="Launch on Startup"
            detail="Automatically start Savvy when you log in."
            checked={settings.launchOnStartup}
            disabled={saving}
            onChange={(launchOnStartup) => onSave({ launchOnStartup })}
          />
          <ToggleSetting
            title="Show Tray Icon"
            detail={
              isWindows()
                ? "Show Savvy in the Windows system tray. Without it, closing the window quits Savvy."
                : "Show Savvy in the macOS menu bar."
            }
            checked={settings.showTrayIcon}
            disabled={saving}
            onChange={(showTrayIcon) => onSave({ showTrayIcon })}
          />
          <SettingSelect
            title="Overlay"
            detail="Choose between the compact listening pill and live recommendations."
            value={settings.overlayStyle}
            disabled={saving}
            options={[
              { value: "minimal", label: "Minimal" },
              { value: "live", label: "Live" },
            ]}
            onChange={(value) =>
              onSave({ overlayStyle: value as AppSettings["overlayStyle"] })
            }
          />
          <SettingSelect
            title="Overlay Position"
            detail="Choose where the recording overlay appears on screen."
            value={settings.overlayPosition}
            disabled={saving}
            options={[
              { value: "bottom", label: "Bottom" },
              { value: "top", label: "Top" },
            ]}
            onChange={(value) =>
              onSave({
                overlayPosition: value as AppSettings["overlayPosition"],
              })
            }
          />
          <ToggleSetting
            title="Show Live Transcript"
            detail="Show the latest transcript text above the meeting controls."
            checked={settings.showLiveTranscript}
            disabled={saving}
            onChange={(showLiveTranscript) => onSave({ showLiveTranscript })}
          />
        </SettingsGroup>
        <SettingsGroup title="Output">
          <SettingSelect
            title="Recommendation Output"
            detail="Show recommendations beside the live transcript."
            value="overlay"
            options={[{ value: "overlay", label: "Overlay" }]}
            onChange={() => undefined}
          />
          <SettingSelect
            title="Provider Failure"
            detail="Keeps recording and falls back to your brief's hard constraints if the reasoning provider is unavailable."
            value="local"
            options={[{ value: "local", label: "Local fallback" }]}
            onChange={() => undefined}
          />
        </SettingsGroup>
      </div>
    );
  }

  return (
    <div className="page-content preference-page">
      <SettingsGroup title="About">
        <SettingSelect
          title="Application Theme"
          detail="Choose whether Savvy follows your system theme or stays light or dark."
          value={settings.theme}
          disabled={saving}
          options={[
            { value: "system", label: "System" },
            { value: "light", label: "Light" },
            { value: "dark", label: "Dark" },
          ]}
          onChange={(value) => onSave({ theme: value as AppSettings["theme"] })}
        />
        <PreferenceValue
          title="Version"
          detail="Current version of Savvy."
          value={<span className="version-value">v{version}</span>}
        />
        <DirectorySetting
          title="App Data Directory"
          detail="Location where Savvy stores its data."
          path={paths?.appDataDirectory ?? "Loading…"}
          disabled={!paths}
          onOpen={onOpenFolder}
        />
        <DirectorySetting
          title="Log Directory"
          detail="Location where Savvy stores its log files."
          path={paths?.logDirectory ?? "Loading…"}
          disabled={!paths}
          onOpen={onOpenFolder}
        />
      </SettingsGroup>
    </div>
  );
}

function PreferenceRow({
  title,
  detail,
  disabled = false,
  children,
}: {
  title: string;
  detail: string;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={`setting-row preference-row ${disabled ? "disabled" : ""}`}>
      <span className="preference-label">
        <strong>{title}</strong>
        <InfoTooltip title={title} detail={detail} />
      </span>
      <span className="setting-value">{children}</span>
    </div>
  );
}

function DirectorySetting({
  title,
  detail,
  path,
  disabled,
  onOpen,
}: {
  title: string;
  detail: string;
  path: string;
  disabled: boolean;
  onOpen: (path: string) => void;
}) {
  return (
    <div
      className={`setting-row preference-row directory-setting ${disabled ? "disabled" : ""}`}
    >
      <span className="preference-label">
        <strong>{title}</strong>
        <InfoTooltip title={title} detail={detail} />
      </span>
      <span className="path-display">
        <code title={path}>{path}</code>
        <Button
          variant="plain"
          type="button"
          disabled={disabled}
          onClick={() => onOpen(path)}
        >
          Open
        </Button>
      </span>
    </div>
  );
}

function GuidanceFolderSetting({
  path,
  disabled,
  onOpen,
  onSave,
}: {
  path: string | null;
  disabled: boolean;
  onOpen: (path: string) => void;
  onSave: (patch: Partial<AppSettings>) => Promise<boolean>;
}) {
  const name = path?.split(/[\\/]/).pop() ?? null;
  return (
    <div className={`folder-row ${disabled ? "disabled" : ""}`}>
      <span className="tile-icon">
        <FolderOpen />
      </span>
      {path ? (
        <Button
          variant="plain"
          type="button"
          className="folder-row-path"
          disabled={disabled}
          title={`${path} — Reveal in ${isWindows() ? "File Explorer" : "Finder"}`}
          onClick={() => onOpen(path)}
        >
          <strong>{name}</strong>
          <small>{abbreviatePath(path)}</small>
        </Button>
      ) : (
        <span className="folder-row-path">
          <strong>No guidance folder</strong>
          <small>Choose a folder Savvy reads before every meeting.</small>
        </span>
      )}
      <Button
        variant="secondary"
        type="button"

        disabled={disabled}
        onClick={() =>
          void chooseGuidanceFolder().then((guidanceFolder) => {
            if (guidanceFolder) void onSave({ guidanceFolder });
          })
        }
      >
        {path ? "Change…" : "Choose…"}
      </Button>
      {path && (
        <Button
          variant="plain"
          type="button"
          className="icon-button"
          aria-label="Clear guidance folder"
          title="Clear guidance folder"
          disabled={disabled}
          onClick={() => void onSave({ guidanceFolder: null })}
        >
          <X />
        </Button>
      )}
    </div>
  );
}

/** `/Users/me/Projects/acme/library` → `~/Projects/acme`, trimmed from the middle when long. */
function abbreviatePath(path: string) {
  const parent = path
    .replace(/[\\/][^\\/]+$/, "")
    .replace(/^\/Users\/[^/]+/, "~");
  const parts = parent.split("/").filter(Boolean);
  if (parts.length <= 4) return parent;
  return [parts[0], parts[1], "…", parts[parts.length - 1]].join("/");
}

function InfoTooltip({ title, detail }: { title: string; detail: string }) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ top: 0, left: 0, width: 200 });
  const trigger = useRef<HTMLButtonElement>(null);
  const tooltip = useRef<HTMLSpanElement>(null);
  const id = useId();

  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.max(0, Math.min(200, window.innerWidth - 24));
      const height = tooltip.current?.offsetHeight ?? 60;
      const below = rect.bottom + 8;
      setPosition({
        top:
          below + height > window.innerHeight - 12
            ? Math.max(12, rect.top - height - 8)
            : below,
        left: Math.max(
          12,
          Math.min(
            rect.left + (rect.width - width) / 2,
            window.innerWidth - width - 12,
          ),
        ),
        width,
      });
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [open]);

  return (
    <span
      className="info-tooltip"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => {
        if (document.activeElement !== trigger.current) setOpen(false);
      }}
    >
      <Button
        variant="plain"
        ref={trigger}
        className="info-button"
        aria-label={`${title} information`}
        aria-describedby={open ? id : undefined}
        onClick={() => setOpen(true)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            setOpen(false);
          }
        }}
      >
        <Info width={14} height={14} strokeWidth={2} />
      </Button>
      {open &&
        createPortal(
          <span
            ref={tooltip}
            id={id}
            className="info-tooltip-bubble"
            role="tooltip"
            style={position}
          >
            {detail}
          </span>,
          document.body,
        )}
    </span>
  );
}

function SettingSelect({
  title,
  detail,
  value,
  options,
  disabled = false,
  searchable = false,
  onChange,
}: {
  title: string;
  detail: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  disabled?: boolean;
  searchable?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <PreferenceRow title={title} detail={detail} disabled={disabled}>
      <Select
        selectedValue={value}
        disabled={disabled}
        options={options}
        onSelect={onChange}
        label={title}
        searchable={searchable}
      />
    </PreferenceRow>
  );
}

function ToggleSetting({
  title,
  detail,
  checked,
  disabled,
  onChange,
}: {
  title: string;
  detail: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <PreferenceRow title={title} detail={detail} disabled={disabled}>
      <Button
        variant="plain"
        type="button"
        className={`toggle ${checked ? "on" : ""}`}
        role="switch"
        aria-label={title}
        aria-checked={checked}
        disabled={disabled}
        aria-disabled={disabled}
        onClick={() => {
          if (!disabled) onChange(!checked);
        }}
      >
        <i />
      </Button>
    </PreferenceRow>
  );
}

/**
 * Moves at once and saves when it rests. Each save writes the settings file, and
 * switching the slider off for that would end a drag and drop the keyboard focus.
 */
function VolumeSlider({
  volume,
  disabled,
  saving,
  onSave,
}: {
  volume: number;
  disabled: boolean;
  saving: boolean;
  onSave: (volume: number) => Promise<boolean>;
}) {
  const [moved, setMoved] = useState<number | null>(null);
  const shown = moved ?? volume;
  const save = useEffectEvent(() => {
    // A second save would start from settings that the first one is replacing.
    if (moved === null || saving) return;
    void onSave(moved).then(() =>
      setMoved((current) => (current === moved ? null : current)),
    );
  });
  useEffect(() => {
    if (moved === null || saving) return;
    const timer = window.setTimeout(() => save(), 400);
    return () => window.clearTimeout(timer);
  }, [moved, saving]);
  useEffect(() => () => save(), []);

  return (
    <label className="volume-control">
      <Slider
        min={0}
        max={1}
        step="0.05"
        value={shown}
        disabled={disabled}
        onChange={(event) => setMoved(Number(event.target.value))}
        aria-label="Volume"
      />
      <span>{Math.round(shown * 100)}%</span>
    </label>
  );
}

function ShortcutEditor({
  value,
  disabled,
  onChange,
  onProblem,
}: {
  value: string;
  disabled: boolean;
  onChange: (value: string) => Promise<boolean>;
  onProblem: (problem: string | null) => void;
}) {
  const [recording, setRecording] = useState(false);
  const controlRef = useRef<HTMLSpanElement>(null);
  const pressedKeys = useRef(new Set<string>());
  const pendingShortcut = useRef<string | null>(null);
  const saveShortcut = useEffectEvent((shortcut: string) => onChange(shortcut));

  const mounted = useRef(false);
  const suspended = useRef(false);
  const reportProblem = useCallback(
    (reason: unknown) =>
      onProblem(reason instanceof Error ? reason.message : String(reason)),
    [onProblem],
  );
  const activate = useCallback(
    () =>
      setShortcutRecording(false).then(() => onProblem(null), reportProblem),
    [onProblem, reportProblem],
  );
  const restore = useCallback(() => {
    if (!suspended.current) return;
    suspended.current = false;
    void activate();
  }, [activate]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      restore();
    };
  }, [restore]);

  // Listens before "Press keys…" is on screen, so a quick press is not lost.
  useLayoutEffect(() => {
    if (!recording) return;

    function resetCapture() {
      pressedKeys.current.clear();
      pendingShortcut.current = null;
      setRecording(false);
    }

    function cancelCapture() {
      resetCapture();
      restore();
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.repeat) return;
      event.preventDefault();
      pressedKeys.current.add(event.code || event.key);
      if (event.key === "Escape") {
        cancelCapture();
        return;
      }
      if (["Meta", "Control", "Alt", "Shift"].includes(event.key)) return;
      pendingShortcut.current = [
        event.metaKey ? "Command" : "",
        event.ctrlKey ? "Control" : "",
        event.altKey ? (isWindows() ? "Alt" : "Option") : "",
        event.shiftKey ? "Shift" : "",
        shortcutKey(event),
      ]
        .filter(Boolean)
        .join("+");
    }

    function handleKeyUp(event: KeyboardEvent) {
      event.preventDefault();
      pressedKeys.current.delete(event.code || event.key);
      if (pressedKeys.current.size > 0 || !pendingShortcut.current) return;
      const shortcut = pendingShortcut.current;
      resetCapture();
      void saveShortcut(shortcut)
        .finally(restore)
        .catch(() => undefined);
    }

    function handleClickOutside(event: MouseEvent) {
      if (!controlRef.current?.contains(event.target as Node)) cancelCapture();
    }

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("mousedown", handleClickOutside);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("mousedown", handleClickOutside);
    };
  }, [recording, restore]);

  return (
    <span className="shortcut-control" ref={controlRef}>
      <Button
        variant="plain"
        type="button"
        className={`shortcut-chip ${recording ? "recording" : ""}`}
        disabled={disabled}
        aria-label="Change start listening shortcut"
        onClick={() => {
          void setShortcutRecording(true)
            .then(() => {
              suspended.current = true;
              if (mounted.current) setRecording(true);
              else restore();
            })
            .catch(reportProblem);
        }}
      >
        {recording ? "Press keys…" : formatShortcut(value)}
      </Button>
      <Button
        variant="plain"
        type="button"
        className="reset-button"
        title="Reset shortcut"
        aria-label="Reset shortcut"
        disabled={disabled || recording}
        onClick={() => void onChange(defaultListeningShortcut()).then(activate)}
      >
        <RotateCcw width={13} height={13} />
      </Button>
    </span>
  );
}

function PreferenceValue({
  title,
  detail,
  value,
}: {
  title: string;
  detail: string;
  value: React.ReactNode;
}) {
  return (
    <PreferenceRow title={title} detail={detail}>
      <span className="preference-static">{value}</span>
    </PreferenceRow>
  );
}

type UpdateStatus = "idle" | "checking" | "up-to-date" | "available" | "failed";

const updateStatusLabels: Record<UpdateStatus, string> = {
  idle: "Check for updates",
  checking: "Checking…",
  "up-to-date": "Up to date",
  available: "Update available",
  failed: "Update check failed",
};

function AppFooter({
  activity,
  settings,
  version,
  saving,
  onSave,
}: {
  activity?: string;
  settings: AppSettings | null;
  version: string;
  saving: boolean;
  onSave: (patch: Partial<AppSettings>) => Promise<boolean>;
}) {
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>("idle");
  const updateCheckInFlight = useRef(false);

  async function handleUpdateCheck() {
    if (updateCheckInFlight.current) return;
    updateCheckInFlight.current = true;
    setUpdateStatus("checking");
    let outcome: UpdateStatus;
    try {
      outcome = (await checkForUpdates()) ? "available" : "up-to-date";
    } catch (error) {
      console.error("Update check failed:", error);
      outcome = "failed";
    }
    updateCheckInFlight.current = false;
    setUpdateStatus(outcome);
    window.setTimeout(() => setUpdateStatus("idle"), 3000);
  }

  useEffect(() => {
    if (!window.__TAURI_INTERNALS__) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen("savvy://check-updates", () => void handleUpdateCheck()),
      )
      .then((listener) => {
        if (cancelled) listener();
        else unlisten = listener;
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  return (
    <footer className="app-footer">
      {activity ? (
        <span className="model-state">
          <i /> {activity}
        </span>
      ) : settings?.serviceMode === "managed" ? (
        <span className="model-state">
          <i /> Savvy assistance
        </span>
      ) : settings ? (
        <Select
          compact
          label="Reasoning model"
          options={
            settings.recommendationProvider === "claude"
              ? claudeModelOptions
              : codexModelOptions
          }
          selectedValue={
            settings.recommendationProvider === "claude"
              ? settings.claudeModel
              : settings.codexModel
          }
          disabled={saving}
          onSelect={(value) =>
            void onSave(
              settings.recommendationProvider === "claude"
                ? { claudeModel: value as AppSettings["claudeModel"] }
                : { codexModel: value as AppSettings["codexModel"] },
            )
          }
        />
      ) : (
        <span className="model-state">
          <i /> Codex
        </span>
      )}
      <span className="footer-update">
        <Button
          variant="plain"
          type="button"
          aria-disabled={updateStatus !== "idle"}
          onClick={() => {
            if (updateStatus === "idle") void handleUpdateCheck();
          }}
        >
          {updateStatusLabels[updateStatus]}
        </Button>
        <span>•</span>
        <span>v{version}</span>
      </span>
    </footer>
  );
}

function LoadingState() {
  return (
    <div className="loading-state" role="status" aria-label="Loading">
      <span />
      <span />
      <span />
    </div>
  );
}

function initials(value: string) {
  return value
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();
}

export default App;
