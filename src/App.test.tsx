import { version } from "../package.json";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App, { MeetingOverlay } from "./App";
import {
  meetingEventIsStale,
  mergeTranscriptTurn,
  reduceMeetingEvent,
  type GenerationCursor,
} from "./lib/meetingEvents";
import { resetBrowserDemoState } from "./lib/api";
import * as api from "./lib/api";
import { listen } from "@tauri-apps/api/event";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => undefined),
}));
const mainWindow = vi.hoisted(() => ({
  show: vi.fn(async () => undefined),
  setFocus: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => mainWindow,
}));
import { requestPermissionDecision } from "./lib/permissions";
import type { AppSettings, MeetingEvent, TranscriptTurn } from "./types";

/** Runs App against a stubbed native host whose meeting state arrives only through events. */
async function stubTauri(settings: Partial<AppSettings> = {}) {
  const snapshot = await api.getDashboard();
  const session = await api.startMeeting(null, null);
  resetBrowserDemoState();
  const preparation = await api.getPreparationSnapshot(null);
  vi.spyOn(api, "getDashboard").mockResolvedValue(snapshot);
  vi.spyOn(api, "getAppSettings").mockResolvedValue({
    ...(await api.getAppSettings()),
    ...settings,
  });
  vi.spyOn(api, "getAppStatus").mockResolvedValue({
    version: "0.1.3",
    platform: "macos",
  });
  vi.spyOn(api, "getPreparationSnapshot").mockResolvedValue(preparation);
  vi.spyOn(api, "getAudioLevel").mockResolvedValue(0);
  vi.spyOn(api, "setOverlayExpanded").mockResolvedValue(undefined);
  vi.mocked(listen).mockClear().mockResolvedValue(vi.fn());
  window.__TAURI_INTERNALS__ = {};
  return { snapshot, session };
}

async function emitTauri(name: string, payload: unknown) {
  await waitFor(() =>
    expect(listen).toHaveBeenCalledWith(name, expect.any(Function)),
  );
  act(() => {
    const calls = vi.mocked(listen).mock.calls;
    const handler = [...calls].reverse().find(([event]) => event === name)![1];
    handler({ event: name, id: 1, payload });
  });
}

function transcriptEvent(
  sessionId: string,
  sequence: number,
  text: string,
): MeetingEvent {
  return {
    type: "transcript",
    sessionId,
    sequence,
    interim: false,
    turn: {
      id: `${sessionId}-${sequence}`,
      sessionId,
      channel: "other",
      text,
      language: "en",
      startMs: sequence * 2_000,
      endMs: sequence * 2_000 + 1_000,
      isFinal: true,
      confidence: 0.9,
    },
  };
}

it("shows native provider validation errors without losing their message", async () => {
  const invoke = vi.fn().mockRejectedValueOnce({
    code: "invalid_key",
    message: "The provider rejected this API key.",
  });
  window.__TAURI_INTERNALS__ = { invoke };
  try {
    await expect(
      api.setTranscriptionApiKey("assemblyAi", "synthetic-key"),
    ).rejects.toThrow("The provider rejected this API key.");
    expect(invoke).toHaveBeenCalledWith(
      "set_transcription_api_key",
      {
        provider: "assemblyAi",
        apiKey: "synthetic-key",
      },
      undefined,
    );
  } finally {
    delete window.__TAURI_INTERNALS__;
  }
});

it("sends the reviewed content hash through the native start command and rejects missing review", async () => {
  const invoke = vi.fn().mockResolvedValue({ id: "test-session" });
  window.__TAURI_INTERNALS__ = { invoke };
  const expected =
    "01b76b0399cd35e10d594373c72656a3ff97533a26798293fb689aab604ff9b7";
  const digest = vi
    .fn()
    .mockResolvedValue(
      Uint8Array.from(expected.match(/../g)!, (value) =>
        Number.parseInt(value, 16),
      ).buffer,
    );
  vi.stubGlobal("crypto", { subtle: { digest } });
  try {
    const reviewed = "Reviewed brief\nNo discount\nCatalà";
    await api.startMeeting(
      "client",
      "brief",
      reviewed,
      [],
      [],
      undefined,
      "Agree on dates",
    );
    expect(invoke).toHaveBeenCalledWith(
      "start_meeting",
      {
        clientId: "client",
        briefId: "brief",
        expectedBriefHash: expected,
        objective: "Agree on dates",
        excludeSourcePaths: [],
        staleSourcePaths: [],
      },
      undefined,
    );
    expect(digest).toHaveBeenCalledWith(
      "SHA-256",
      new TextEncoder().encode(reviewed),
    );
    await expect(api.startMeeting("client", "brief")).rejects.toThrow(
      "Review the brief",
    );
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally {
    delete window.__TAURI_INTERNALS__;
    vi.unstubAllGlobals();
  }
});

describe("App", () => {
  beforeEach(() => {
    resetBrowserDemoState();
    window.history.replaceState({}, "", "/");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete window.__TAURI_INTERNALS__;
    delete document.documentElement.dataset.platform;
    window.history.replaceState({}, "", "/");
  });

  it("uses Windows shortcuts and lets users select system audio separately from feedback", async () => {
    vi.mocked(listen).mockResolvedValue(vi.fn());
    vi.spyOn(api, "getAppStatus").mockResolvedValue({
      version,
      platform: "windows",
    });
    const settings = await api.getAppSettings();
    vi.spyOn(api, "getAppSettings").mockResolvedValue({
      ...settings,
      startListeningShortcut: "Control+Alt+M",
    });
    vi.spyOn(api, "getOutputDevices").mockResolvedValue([
      { name: "System default", isDefault: true, channels: 2 },
      { name: "Meeting headphones", isDefault: false, channels: 2 },
    ]);
    const save = vi.spyOn(api, "updateAppSettings");
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "General" }));
    expect(
      await screen.findByRole("button", {
        name: "Change start listening shortcut",
      }),
    ).toHaveTextContent("Ctrl+Alt+M");
    fireEvent.click(screen.getByRole("button", { name: "Reset shortcut" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ startListeningShortcut: "Control+Shift+M" }),
      ),
    );
    // The dropdown ignores clicks until the shortcut is saved.
    const output = screen.getByRole("button", { name: "System Audio Output" });
    await waitFor(() => expect(output).toBeEnabled());
    fireEvent.click(output);
    fireEvent.click(
      await screen.findByRole("option", { name: "Meeting headphones" }),
    );
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          selectedSystemOutputDevice: "Meeting headphones",
          selectedOutputDevice: null,
        }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Models" }));
    fireEvent.focus(
      await screen.findByRole("button", { name: "API Key information" }),
    );
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Windows Credential Manager",
    );
  });

  it("shows managed assistance instead of a personal-provider model selector", async () => {
    const settings = await api.getAppSettings();
    await api.updateAppSettings({
      ...settings,
      serviceMode: "managed",
      transcriptionProvider: "assemblyAi",
      transcriptionModel: "u3-rt-pro",
      onboardingCompleted: true,
    });
    const view = render(<App />);
    await waitFor(() =>
      expect(view.container.querySelector(".app-footer")).toHaveTextContent(
        "Savvy assistance",
      ),
    );
    expect(
      screen.queryByRole("button", { name: "Reasoning model" }),
    ).not.toBeInTheDocument();
    fireEvent.focus(
      screen.getByRole("button", { name: "Conversation language information" }),
    );
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "via Deepgram Nova-3.",
    );
    view.unmount();

    await api.updateAppSettings({
      ...settings,
      serviceMode: "byok",
      onboardingCompleted: true,
    });
    render(<App />);
    expect(
      await screen.findByRole("button", { name: "Reasoning model" }),
    ).toHaveTextContent("GPT-6.2 Sol");
  });

  it.each([false, true])(
    "recovers dashboard initialization in overlay=%s",
    async (overlay) => {
      const snapshot = await api.getDashboard();
      if (overlay) window.history.replaceState({}, "", "/?overlay=1");
      let resolve!: (value: typeof snapshot) => void;
      const load = vi
        .spyOn(api, "getDashboard")
        .mockRejectedValueOnce(new Error("Storage temporarily unavailable"))
        .mockRejectedValueOnce(new Error("Still unavailable"))
        .mockImplementationOnce(
          () =>
            new Promise((yes) => {
              resolve = yes;
            }),
        );
      render(<App />);
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Storage temporarily unavailable",
      );
      fireEvent.click(screen.getByRole("button", { name: "Retry loading" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Still unavailable",
      );
      fireEvent.click(screen.getByRole("button", { name: "Retry loading" }));
      expect(
        screen.queryByRole("button", { name: "Retry loading" }),
      ).not.toBeInTheDocument();
      expect(screen.getByLabelText("Loading")).toBeVisible();
      await act(async () => resolve(snapshot));
      expect(load).toHaveBeenCalledTimes(3);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      if (overlay) {
        expect(screen.queryByLabelText("Loading")).not.toBeInTheDocument();
        expect(document.querySelector(".ov-stage")).toBeNull();
      } else {
        expect(
          await screen.findByRole("button", { name: "Regenerate" }),
        ).toBeVisible();
      }
    },
  );

  it.each(["cancelled", "completed"] as const)(
    "keeps the brief busy until native cleanup and handles %s",
    async (outcome) => {
      const completed = await api.generateBriefDraft(null, "Completed request");
      let resolve!: (brief: typeof completed) => void;
      let reject!: (error: Error) => void;
      const generation = vi.spyOn(api, "generateBriefDraft").mockImplementation(
        () =>
          new Promise((yes, no) => {
            resolve = yes;
            reject = no;
          }),
      );
      const cancel = vi.spyOn(api, "cancelBriefDraft").mockResolvedValue();
      const progress = vi
        .spyOn(api, "getBriefProgress")
        .mockResolvedValue("reading");
      render(<App />);
      fireEvent.click(
        await screen.findByRole("button", { name: "Regenerate" }),
      );
      const button = await screen.findByRole("button", {
        name: "Cancel brief generation",
      });
      expect(
        screen.queryByText("Complete", { exact: true }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("heading", { name: "Preparing your brief" }),
      ).toHaveFocus();
      progress.mockResolvedValue("drafting");
      await screen.findByText("Complete", { exact: true });
      fireEvent.click(button);
      await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
      const [clientId, , requestId] = generation.mock.calls[0];
      expect(requestId).toEqual(expect.any(String));
      expect(cancel).toHaveBeenCalledWith(clientId, requestId);
      expect(button).toBeDisabled();
      expect(
        screen.getByRole("button", { name: "Regenerate", hidden: true }),
      ).toBeDisabled();
      await act(async () => {
        if (outcome === "cancelled")
          reject(new Error("brief_cancelled: Brief generation was cancelled."));
        else resolve(completed);
      });
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "Cancel brief generation" }),
        ).not.toBeInTheDocument(),
      );
      if (outcome === "completed") {
        expect(
          screen.getByRole("heading", { name: "Your meeting brief" }),
        ).toHaveFocus();
        fireEvent.click(screen.getByRole("button", { name: "Edit context" }));
      }
      expect(screen.getByRole("button", { name: "Regenerate" })).toBeEnabled();
      if (outcome === "cancelled")
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Brief generation was cancelled.",
        );
      else expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  it("reviews refreshed source, retains it after file failure and never starts from review", async () => {
    const snapshot = await api.getDashboard();
    const brief = snapshot.activeBrief;
    if (!brief) throw new Error("Expected demo brief");
    const refresh = vi
      .spyOn(api, "refreshBriefFromDocument")
      .mockResolvedValue({
        ...brief,
        id: `${brief.id}-refreshed`,
        objective: "Obsolete structured objective",
        documentContent:
          "## Objective\nCurrent file objective\n## Questions to ask\n- Current question?\n## Risks\n- Current guardrail",
      });
    const start = vi.spyOn(api, "startMeeting");
    const open = vi
      .spyOn(api, "openBriefDocument")
      .mockRejectedValue(new Error("File is missing"));
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Review brief" }),
    );
    expect(
      screen.getByRole("heading", { name: "Your meeting brief" }),
    ).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Refresh from file" }));
    const content = () =>
      within(screen.getByRole("region", { name: "Meeting brief" }));
    await waitFor(() =>
      expect(content().getByText("Current file objective")).toBeVisible(),
    );
    expect(content().getByText("Current question?")).toBeVisible();
    expect(content().getByText("Current guardrail")).toBeVisible();
    expect(
      content().queryByText("Obsolete structured objective"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open full brief" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "File is missing",
    );
    expect(open).toHaveBeenCalledWith(`${brief.id}-refreshed`);
    refresh.mockRejectedValue(new Error("Cannot read file"));
    fireEvent.click(screen.getByRole("button", { name: "Refresh from file" }));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Cannot read file"),
    );
    expect(content().getByText("Current file objective")).toBeVisible();
    expect(start).not.toHaveBeenCalled();
    screen.getByRole("button", { name: "Check readiness" }).focus();
    fireEvent.click(screen.getByRole("button", { name: "Check readiness" }));
    await screen.findByRole("button", { name: "Start meeting" });
    expect(start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Check readiness" }),
      ).toHaveFocus(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit context" }));
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "Prepare for your meeting" }),
      ).toHaveFocus(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Open in editor" }));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("File is missing"),
    );
  });

  it("uses the meeting objective for this brief without changing the reusable prompt", async () => {
    const settings = await api.getAppSettings();
    const generate = vi
      .spyOn(api, "generateBriefDraft")
      .mockRejectedValue(new Error("Supplier unavailable"));
    const start = vi.spyOn(api, "startMeeting");
    render(<App />);
    const objective = await screen.findByLabelText("Meeting objective");
    fireEvent.change(objective, {
      target: { value: "Agree on renewal dates" },
    });
    const prepare = screen.getByRole("button", {
      name: "Prepare brief",
    });
    await waitFor(() => expect(prepare).toBeEnabled());
    fireEvent.click(prepare);
    await waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
    expect(generate.mock.calls[0][1]).toBe(
      `${settings.briefGenerationPrompt}\n\nMeeting objective: Agree on renewal dates`,
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Meeting objective")).toHaveValue(
        "Agree on renewal dates",
      ),
    );
    expect((await api.getAppSettings()).briefGenerationPrompt).toBe(
      settings.briefGenerationPrompt,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Prepare brief" }),
    );
    await waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
    expect(generate.mock.calls[1][1]).toBe(generate.mock.calls[0][1]);
    expect(start).not.toHaveBeenCalled();
  });

  it("says when a folder cannot be opened", async () => {
    const open = vi
      .spyOn(api, "revealPath")
      .mockRejectedValue("No such file or directory (os error 2)");
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Show documents" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Open client folder" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The folder is missing or cannot be opened: /Clients/Northstar Health.",
    );
    fireEvent.click(screen.getByRole("button", { name: /General guidelines/ }));
    fireEvent.click(screen.getByTitle(/^\/Guidance/));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("opened: /Guidance."),
    );
    fireEvent.click(screen.getByRole("button", { name: "About" }));
    open.mockResolvedValue();
    const [openButton] = await screen.findAllByRole("button", { name: "Open" });
    await waitFor(() => expect(openButton).toBeEnabled());
    fireEvent.click(openButton);
    expect(open).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("explains that an empty brief prompt has to be filled in", async () => {
    const generate = vi.spyOn(api, "generateBriefDraft");
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: /Brief prompt/ }),
    );
    fireEvent.change(screen.getByLabelText("Generation prompt"), {
      target: { value: "" },
    });
    const prepare = screen.getByRole("button", { name: "Prepare brief" });
    await waitFor(() => expect(prepare).toBeEnabled());
    fireEvent.click(prepare);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The brief prompt is empty.",
    );
    expect(generate).not.toHaveBeenCalled();
  });

  it("does not claim to generate a brief while a file is being chosen", async () => {
    const preparation = await api.getPreparationSnapshot("demo-client");
    vi.spyOn(api, "getPreparationSnapshot").mockResolvedValue({
      ...preparation,
      brief: null,
    });
    vi.spyOn(api, "importBriefDocument").mockReturnValue(
      new Promise(() => undefined),
    );
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Choose Markdown file" }),
    );
    expect(
      screen.getByRole("button", { name: "Generate with Codex" }),
    ).toBeDisabled();
  });

  it("announces document read failure and retries without losing keyboard focus", async () => {
    const dashboard = await api.getDashboard();
    const documents = await api.listClientDocuments(dashboard.clients[0].id);
    let finish!: (value: typeof documents) => void;
    const read = vi
      .spyOn(api, "listClientDocuments")
      .mockRejectedValueOnce(new Error("Folder temporarily unreadable"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const save = vi.spyOn(api, "setClientDocumentSelection");
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Show documents" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Folder temporarily unreadable",
    );
    const retry = screen.getByRole("button", {
      name: "Retry reading documents",
    });
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Reading folder…")).toHaveAttribute(
      "role",
      "status",
    );
    expect(retry).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(retry);
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => finish(documents));
    expect(
      screen.queryByText("Folder temporarily unreadable"),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh documents" })).toBe(
      retry,
    );
    expect(retry).toHaveFocus();
    expect(
      screen.getByRole("checkbox", { name: /msa-2024-signed\.pdf/ }),
    ).toBeChecked();
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps confirmed exclusions while a refreshed document list is delayed or stale", async () => {
    const dashboard = await api.getDashboard();
    const documents = await api.listClientDocuments(dashboard.clients[0].id);
    let finish!: (value: typeof documents) => void;
    const read = vi
      .spyOn(api, "listClientDocuments")
      .mockResolvedValueOnce(documents)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Show documents" }),
    );
    const selection = await screen.findByRole("checkbox", {
      name: /q2-usage-export\.csv/,
    });
    fireEvent.click(selection);
    await waitFor(() => expect(selection).not.toBeChecked());
    fireEvent.click(screen.getByRole("button", { name: "Refresh documents" }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(selection).not.toBeChecked();
    await act(async () => finish(documents));
    expect(
      screen.getByRole("checkbox", { name: /q2-usage-export\.csv/ }),
    ).not.toBeChecked();
  });

  it("keeps the document list, its folders and the focus while a choice is saved", async () => {
    const { clients } = await api.getDashboard();
    const documents = await api.listClientDocuments(clients[0].id);
    const read = vi
      .spyOn(api, "listClientDocuments")
      .mockResolvedValue(documents);
    let finish!: () => void;
    // The native side stores a new index time with every scan of the folder.
    vi.spyOn(api, "setClientDocumentSelection").mockImplementation(
      (_id, excludedPaths) =>
        new Promise((resolve) => {
          finish = () =>
            resolve({ ...clients[0], excludedPaths, lastIndexedAt: "later" });
        }),
    );
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Show documents" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: /^Notes/ }));
    const choice = screen.getByRole("checkbox", { name: /q2-usage-export/ });
    choice.focus();
    fireEvent.click(choice);
    // A disabled checkbox would lose the keyboard focus for good.
    expect(choice).toBeEnabled();
    expect(choice).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("checkbox", { name: /msa-2024/ }));
    await act(async () => finish());
    await waitFor(() => expect(choice).not.toBeChecked());
    expect(choice).toHaveFocus();
    expect(screen.getByRole("checkbox", { name: /msa-2024/ })).toBeChecked();
    expect(read).toHaveBeenCalledTimes(1);

    read.mockResolvedValue([
      ...documents,
      { relativePath: "Finance/q3.csv", kind: "csv", included: true },
    ]);
    vi.spyOn(api, "getDashboard").mockResolvedValue({
      ...(await api.getDashboard()),
      clients: [{ ...clients[0], lastIndexedAt: "indexed again" }],
    });
    fireEvent(window, new Event("focus"));
    expect(await screen.findByRole("checkbox", { name: /q3/ })).toBeChecked();
    expect(choice).toHaveFocus();
    expect(screen.getByRole("button", { name: /^Notes/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("groups documents by folder when their paths use backslashes", async () => {
    vi.spyOn(api, "listClientDocuments").mockResolvedValue([
      { relativePath: "Finance\\q2.csv", kind: "csv", included: true },
      { relativePath: "Finance\\2026\\q1.csv", kind: "csv", included: true },
    ]);
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Show documents" }),
    );
    expect(
      await screen.findByRole("checkbox", { name: "Finance folder" }),
    ).toBeChecked();
    expect(screen.getByText("q2.csv")).toBeVisible();
    expect(screen.getByText("q1.csv")).toBeVisible();
  });

  it("counts only switched-off files that the last scan still found", async () => {
    const dashboard = await api.getDashboard();
    const preparation = await api.getPreparationSnapshot("demo-client");
    const client = { ...dashboard.clients[0], documentCount: 2 };
    vi.spyOn(api, "getDashboard").mockResolvedValue({
      ...dashboard,
      clients: [{ ...client, excludedPaths: ["deleted.md"] }],
    });
    vi.spyOn(api, "getPreparationSnapshot").mockResolvedValue({
      ...preparation,
      client: { ...client, excludedPaths: [] },
    });
    render(<App />);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Meeting context" }),
      ).toHaveTextContent("2 source documents"),
    );
  });

  it("blocks assistance across navigation while context selection is pending or failed, then retries", async () => {
    const saveOriginal = api.setClientDocumentSelection;
    let reject!: (reason: Error) => void;
    const save = vi
      .spyOn(api, "setClientDocumentSelection")
      .mockImplementationOnce(
        () =>
          new Promise((_, no) => {
            reject = no;
          }),
      );
    const generate = vi.spyOn(api, "generateBriefDraft");
    const start = vi.spyOn(api, "startMeeting");
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Show documents" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Select none" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(
      screen.getByRole("button", { name: "Prepare brief" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Check readiness" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("checkbox", { name: /msa-2024-signed\.pdf/ }),
    ).toBeChecked();
    await act(async () => reject(new Error("Selection could not be saved")));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Selection could not be saved",
    );
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    fireEvent.keyDown(window, { key: "m", metaKey: true, shiftKey: true });
    expect(
      screen.queryByRole("button", { name: "Start meeting" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Prepare" }));
    expect(
      screen.getByRole("button", { name: "Prepare brief" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Check readiness" }),
    ).toBeDisabled();
    save.mockImplementation(saveOriginal);
    fireEvent.click(
      screen.getByRole("button", { name: "Retry context selection" }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Prepare brief" }),
      ).toBeEnabled(),
    );
    expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
    expect(
      screen.queryByRole("button", { name: "Retry context selection" }),
    ).not.toBeInTheDocument();
    expect(generate).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("lets the rep dismiss a failed context selection and keep the saved one", async () => {
    const save = vi
      .spyOn(api, "setClientDocumentSelection")
      .mockRejectedValueOnce(new Error("Selection could not be saved"));
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Show documents" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Select none" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Selection could not be saved",
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss context selection" }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Prepare brief" }),
      ).toBeEnabled(),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: /msa-2024-signed\.pdf/ }),
    ).toBeChecked();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("ignores a stale preparation read after confirming a new document selection", async () => {
    const dashboard = await api.getDashboard();
    const snapshot = await api.getPreparationSnapshot(dashboard.clients[0].id);
    let resolveOld!: (value: typeof snapshot) => void;
    vi.spyOn(api, "getPreparationSnapshot")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockResolvedValue(snapshot);
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Show documents" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Select none" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Prepare brief" }),
      ).toBeEnabled(),
    );
    expect(screen.getByRole("button", { name: "Review brief" })).toBeVisible();
    await act(async () => resolveOld({ ...snapshot, brief: null }));
    expect(screen.getByRole("button", { name: "Review brief" })).toBeVisible();
  });

  it("names the file that stops a client folder from being read, until a retry succeeds", async () => {
    const { clients } = await api.getDashboard();
    const preparation = await api.getPreparationSnapshot(clients[0].id);
    const indexProblem = "Contracts/signed.pdf has no readable text.";
    vi.spyOn(api, "getPreparationSnapshot")
      .mockResolvedValueOnce({
        ...preparation,
        client: { ...clients[0], indexStatus: "failed", indexProblem },
      })
      .mockResolvedValue(preparation);
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      `Savvy could not read the ${clients[0].name} folder`,
    );
    expect(alert).toHaveTextContent(indexProblem);
    expect(alert.closest(".prepare-card")).toHaveTextContent(clients[0].name);
    fireEvent.click(
      within(alert).getByRole("button", { name: "Retry reading folder" }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Prepare brief" }),
      ).toBeEnabled(),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("reads the client folder again before a meeting and never uses older documents silently", async () => {
    const { clients } = await api.getDashboard();
    const ready = {
      ...(await api.getPreparationSnapshot(clients[0].id)),
      brief: null,
    };
    const failed = {
      ...ready,
      client: {
        ...clients[0],
        indexStatus: "failed" as const,
        indexProblem: "Notes/plan.txt has no readable text.",
      },
    };
    let finish!: (value: typeof ready) => void;
    vi.spyOn(api, "getPreparationSnapshot")
      .mockResolvedValueOnce(ready)
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const start = vi.spyOn(api, "startMeeting");
    render(<App />);
    const check = await screen.findByRole("button", {
      name: "Check readiness",
    });
    await waitFor(() => expect(check).toBeEnabled());
    fireEvent.click(check);

    const documents = () => screen.getByText("Client documents").nextSibling;
    const startButton = await screen.findByRole("button", {
      name: "Start meeting",
    });
    expect(documents()).toHaveTextContent("Checking…");
    expect(startButton).toBeDisabled();
    // The folder was fine when the window opened, but no longer is.
    await act(async () => finish(failed));
    expect(documents()).toHaveTextContent("Not up to date");
    const alert = within(
      document.querySelector<HTMLElement>(".meeting-readiness")!,
    ).getByRole("alert");
    expect(alert).toHaveTextContent("has not picked up recent changes");
    expect(alert).toHaveTextContent("Notes/plan.txt has no readable text.");
    expect(startButton).toBeEnabled();

    fireEvent.click(
      within(alert).getByRole("button", { name: "Retry reading folder" }),
    );
    expect(documents()).toHaveTextContent("Checking…");
    await act(async () => finish(ready));
    expect(documents()).toHaveTextContent("Up to date");
    expect(alert).not.toBeInTheDocument();
    fireEvent.click(startButton);
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  });

  it("does not open readiness or drop the selected brief while preparation is loading", async () => {
    const snapshot = await api.getDashboard();
    const preparation = await api.getPreparationSnapshot(
      snapshot.clients[0].id,
    );
    let finish!: (value: typeof preparation) => void;
    vi.spyOn(api, "getPreparationSnapshot").mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const start = vi.spyOn(api, "startMeeting");
    render(<App />);
    const button = await screen.findByRole("button", {
      name: "Check readiness",
    });
    expect(button).toBeDisabled();
    fireEvent.keyDown(window, { key: "m", metaKey: true, shiftKey: true });
    expect(
      screen.queryByRole("button", { name: "Start meeting" }),
    ).not.toBeInTheDocument();
    expect(start).not.toHaveBeenCalled();
    await act(async () => finish(preparation));
    await waitFor(() => expect(button).toBeEnabled());
    expect(start).not.toHaveBeenCalled();
  });

  it("requires every source page and resets approval when the file changes", async () => {
    const snapshot = await api.getDashboard();
    const preparation = await api.getPreparationSnapshot(
      snapshot.clients[0].id,
    );
    if (!preparation.brief) throw new Error("Expected fixture brief");
    const brief = {
      ...preparation.brief,
      documentContent: "x".repeat(12000) + "Unseen tail instruction",
    };
    vi.spyOn(api, "getPreparationSnapshot").mockResolvedValue({
      ...preparation,
      brief,
    });
    vi.spyOn(api, "refreshBriefFromDocument").mockResolvedValue({
      ...brief,
      documentContent: brief.documentContent + " changed",
    });
    const start = vi.spyOn(api, "startMeeting");
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Review brief" }),
    );
    const readiness = () =>
      screen.getByRole("button", { name: "Check readiness" });
    expect(readiness()).toBeDisabled();
    expect(
      screen.queryByText("Unseen tail instruction"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(screen.getByText("Unseen tail instruction")).toBeVisible();
    expect(screen.getByRole("region", { name: "Meeting brief" })).toHaveFocus();
    expect(readiness()).toBeEnabled();
    fireEvent.click(readiness());
    await screen.findByRole("button", { name: "Start meeting" });
    expect(start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh from file" }));
    await waitFor(() => expect(readiness()).toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "Edit context" }));
    fireEvent.keyDown(window, { key: "m", metaKey: true, shiftKey: true });
    await screen.findByRole("heading", { name: "Your meeting brief" });
    expect(
      screen.queryByRole("button", { name: "Start meeting" }),
    ).not.toBeInTheDocument();
    expect(readiness()).toBeDisabled();
    expect(start).not.toHaveBeenCalled();
  });

  it("ignores a stale dashboard read that resolves after a newer one", async () => {
    vi.mocked(listen).mockResolvedValue(vi.fn());
    const current = await api.getDashboard();
    const read = vi.spyOn(api, "getDashboard").mockResolvedValue(current);
    render(<App />);
    await screen.findByRole("button", { name: "General" });
    const initialReads = read.mock.calls.length;

    let resolveStale!: (snapshot: typeof current) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolveStale = done;
        }),
    );
    fireEvent(window, new Event("focus"));
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(initialReads + 2));
    await act(async () => resolveStale({ ...current, clients: [] }));

    expect(
      screen.getByRole("button", { name: "Meeting context" }),
    ).toHaveTextContent("Northstar Health");
  });

  it.each(["pending", "failed"])(
    "still selects the client when the window gets focus while the first read is %s",
    async (first) => {
      const snapshot = await api.getDashboard();
      const read = vi.spyOn(api, "getDashboard").mockResolvedValue(snapshot);
      if (first === "pending")
        read.mockReturnValueOnce(new Promise(() => undefined));
      else read.mockRejectedValueOnce(new Error("Storage is busy"));
      render(<App />);
      if (first === "failed") await screen.findByRole("alert");
      fireEvent(window, new Event("focus"));
      expect(
        await screen.findByRole("button", { name: "Meeting context" }),
      ).toHaveTextContent("Northstar Health");
    },
  );

  it("keeps a stopped meeting stopped when an older dashboard read resolves later", async () => {
    vi.mocked(listen).mockResolvedValue(vi.fn());
    const idle = await api.getDashboard();
    const read = vi.spyOn(api, "getDashboard").mockResolvedValue(idle);
    const start = vi.spyOn(api, "startMeeting");
    render(<App />);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Check readiness" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Check readiness" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Check readiness" }),
    );
    const startButton = await screen.findByRole("button", {
      name: "Start meeting",
    });
    await waitFor(() => expect(startButton).toBeEnabled());
    fireEvent.click(startButton);
    await screen.findByRole("button", { name: "Stop meeting" });
    const live = { ...idle, activeSession: await start.mock.results[0].value };
    const initialReads = read.mock.calls.length;

    let resolveStale!: (snapshot: typeof live) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolveStale = done;
        }),
    );
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(initialReads + 1));
    fireEvent.click(screen.getByRole("button", { name: "Stop meeting" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Stop meeting" })[0]);
    await screen.findByText("Meeting history");
    await act(async () => resolveStale(live));

    expect(
      screen.queryByRole("button", { name: "Stop meeting" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Meeting history")).toBeVisible();
  });

  it("ignores a second stop, including from the tray, while one is in flight", async () => {
    const { session } = await stubTauri();
    let resolveStop!: (value: typeof session) => void;
    const stop = vi.spyOn(api, "stopMeeting").mockImplementation(
      () =>
        new Promise((done) => {
          resolveStop = done;
        }),
    );
    render(<App />);
    await screen.findByRole("button", { name: "General" });
    await emitTauri("meeting://session", session);
    await emitTauri("savvy://start-listening", null);
    await emitTauri("savvy://start-listening", null);
    expect(stop).toHaveBeenCalledTimes(1);
    await act(async () => resolveStop({ ...session, state: "completed" }));
    expect(await screen.findByText("Meeting history")).toBeVisible();
    await emitTauri("savvy://start-listening", null);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("recovers a running meeting after a reload so the tray still stops it", async () => {
    const { snapshot, session } = await stubTauri();
    vi.mocked(api.getDashboard).mockResolvedValue({
      ...snapshot,
      activeSession: session,
    });
    const stop = vi
      .spyOn(api, "stopMeeting")
      .mockResolvedValue({ ...session, state: "completed" });
    const read = vi.mocked(api.getDashboard);
    render(<App />);
    await screen.findByRole("button", { name: "General" });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await emitTauri("savvy://start-listening", null);
    await waitFor(() => expect(stop).toHaveBeenCalledWith(session.id));
  });

  it("shows the window when the shortcut or tray cannot start a meeting yet", async () => {
    await stubTauri();
    mainWindow.show.mockClear();
    vi.mocked(api.getPreparationSnapshot).mockReturnValue(
      new Promise(() => undefined),
    );
    render(<App />);
    await screen.findByRole("button", { name: "General" });
    await emitTauri("savvy://start-listening", null);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Meeting context is still loading.",
    );
    expect(mainWindow.show).toHaveBeenCalledOnce();
  });

  it("lets Stop run again after a stop fails", async () => {
    const { session } = await stubTauri();
    const stop = vi
      .spyOn(api, "stopMeeting")
      .mockRejectedValueOnce(new Error("stop failed"))
      .mockResolvedValue({ ...session, state: "completed" });
    render(<App />);
    await screen.findByRole("button", { name: "General" });
    await emitTauri("meeting://session", session);
    await emitTauri("savvy://start-listening", null);
    expect(await screen.findByText("stop failed")).toBeVisible();
    await emitTauri("savvy://start-listening", null);
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(2));
  });

  it("drops a late event from the previous meeting without touching the current one", async () => {
    const { session } = await stubTauri({ showLiveTranscript: true });
    const next = { ...session, id: "next-meeting" };
    window.history.replaceState({}, "", "/?overlay=1");
    render(<App />);
    await emitTauri("meeting://session", session);
    await emitTauri("meeting://event", transcriptEvent(session.id, 1, "First"));
    expect(await screen.findByText("First")).toBeVisible();
    await emitTauri("meeting://session", { ...session, state: "completed" });
    expect(document.querySelector(".ov-stage")).toBeNull();

    await emitTauri("meeting://session", next);
    await emitTauri("meeting://event", transcriptEvent(next.id, 1, "Second"));
    await emitTauri("meeting://event", transcriptEvent(session.id, 9, "Late"));
    expect(screen.getByText("Second")).toBeVisible();
    expect(screen.queryByText("Late")).not.toBeInTheDocument();
    expect(screen.queryByText("First")).not.toBeInTheDocument();
    await emitTauri("meeting://event", transcriptEvent(next.id, 2, "Third"));
    expect(screen.getByText("Third")).toBeVisible();
  });

  it("pins the brief at readiness even if preparation refreshes before start", async () => {
    const snapshot = await api.getDashboard();
    const client = snapshot.clients[0];
    const preparation = await api.getPreparationSnapshot(client.id);
    if (!preparation.brief) throw new Error("Expected fixture brief");
    const read = vi
      .spyOn(api, "getPreparationSnapshot")
      .mockResolvedValue(preparation);
    const dashboard = vi.spyOn(api, "getDashboard").mockResolvedValue(snapshot);
    const start = vi.spyOn(api, "startMeeting");
    render(<App />);
    await screen.findByRole("button", { name: "Review brief" });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Check readiness" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Check readiness" }));
    await screen.findByRole("heading", { name: "Your meeting brief" });
    expect(
      screen.queryByRole("button", { name: "Start meeting" }),
    ).not.toBeInTheDocument();
    expect(start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Check readiness" }));
    const startButton = await screen.findByRole("button", {
      name: "Start meeting",
    });
    read.mockResolvedValue({
      ...preparation,
      brief: {
        ...preparation.brief,
        documentContent: "Changed after readiness",
      },
    });
    dashboard.mockResolvedValue({
      ...snapshot,
      clients: [...snapshot.clients, { ...client, id: "another-client" }],
    });
    fireEvent(window, new Event("focus"));
    // The refreshed brief is on the page, hidden behind the checklist.
    await screen.findAllByText("Changed after readiness");
    await waitFor(() => expect(startButton).toBeEnabled());
    fireEvent.click(startButton);
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith(
        client.id,
        preparation.brief?.id,
        preparation.brief?.documentContent,
        [],
        [],
        undefined,
        "",
      ),
    );
  });

  it.each([
    { savedCopyAvailable: true, useStale: false },
    { savedCopyAvailable: true, useStale: true },
    { savedCopyAvailable: false, useStale: false },
  ])(
    "uses stale-source choices only for an available saved copy ($savedCopyAvailable, $useStale)",
    async ({ savedCopyAvailable, useStale }) => {
      const snapshot = await api.getDashboard();
      const client = {
        ...snapshot.clients[0],
        connectedSources: [
          {
            provider: "salesforce",
            kind: "account",
            accountId: "connected-1",
            recordId: "crm-1",
            title: "Acme",
            url: "",
            modifiedAt: null,
            relativePath: "savvy-source-salesforce-1.md",
            contentHash: "hash",
            refreshedAt: "2026-10-01T00:00:00Z",
          },
        ],
      };
      api.setManagedDemoScenario("active");
      const settings = await api.getAppSettings();
      const preparation = await api.getPreparationSnapshot(client.id);
      vi.spyOn(api, "getDashboard").mockResolvedValue({
        ...snapshot,
        clients: [client],
      });
      vi.spyOn(api, "getAppSettings").mockResolvedValue({
        ...settings,
        serviceMode: "managed",
      });
      vi.spyOn(api, "getPreparationSnapshot").mockResolvedValue({
        ...preparation,
        client,
      });
      vi.spyOn(api, "refreshConnectedSources").mockResolvedValue([
        {
          provider: "salesforce",
          kind: "account",
          accountId: "connected-1",
          recordId: "crm-1",
          title: "Acme",
          relativePath: "savvy-source-salesforce-1.md",
          status: "failed",
          refreshedAt: "2026-10-01T00:00:00Z",
          savedCopyAvailable,
          error: "Composio unavailable",
        },
      ]);
      const start = vi.spyOn(api, "startMeeting");
      render(<App />);
      await screen.findByRole("button", { name: "Review brief" });
      fireEvent.click(screen.getByRole("button", { name: "Check readiness" }));
      await screen.findByRole("heading", { name: "Your meeting brief" });
      fireEvent.click(screen.getByRole("button", { name: "Check readiness" }));
      const startButton = await screen.findByRole("button", {
        name: "Start meeting",
      });
      await waitFor(() => expect(startButton).toBeEnabled());
      fireEvent.click(startButton);
      if (savedCopyAvailable) {
        const choice = await screen.findByRole("dialog", {
          name: "Source refresh failed",
        });
        expect(choice).toHaveTextContent("Composio unavailable");
        expect(start).not.toHaveBeenCalled();
        fireEvent.click(
          within(choice).getByRole("button", {
            name: useStale ? "Use saved copy" : "Exclude for this call",
          }),
        );
      }
      await waitFor(() =>
        expect(start).toHaveBeenCalledWith(
          client.id,
          expect.any(String),
          expect.any(String),
          useStale ? [] : ["savvy-source-salesforce-1.md"],
          useStale ? ["savvy-source-salesforce-1.md"] : [],
          { kind: "personal" },
          "",
        ),
      );
      if (!savedCopyAvailable) {
        expect(
          screen.queryByRole("dialog", { name: "Source refresh failed" }),
        ).not.toBeInTheDocument();
        expect(
          screen.queryByRole("button", { name: "Use saved copy" }),
        ).not.toBeInTheDocument();
      }
    },
  );

  describe("connected records before a start", () => {
    /** Renders the app for a client with this many records and opens the checklist. */
    async function openChecklist({
      serviceMode = "managed" as AppSettings["serviceMode"],
      records = 1,
      shortcut = false,
    } = {}) {
      const snapshot = await api.getDashboard();
      const client = {
        ...snapshot.clients[0],
        connectedSources: Array.from({ length: records }, () => ({
          provider: "hubspot",
          kind: "deal",
          accountId: "connected-1",
          recordId: "crm-1",
          title: "Acme",
          url: "",
          modifiedAt: null,
          relativePath: "savvy-source-hubspot-1.md",
          contentHash: "hash",
          refreshedAt: "2026-10-01T00:00:00Z",
        })),
      };
      api.setManagedDemoScenario("active");
      const settings = await api.getAppSettings();
      const preparation = await api.getPreparationSnapshot(client.id);
      vi.spyOn(api, "getDashboard").mockResolvedValue({
        ...snapshot,
        clients: [client],
      });
      vi.spyOn(api, "getAppSettings").mockResolvedValue({
        ...settings,
        serviceMode,
      });
      vi.spyOn(api, "getPreparationSnapshot").mockResolvedValue({
        ...preparation,
        client,
        brief: null,
      });
      const early = vi.spyOn(api, "fetchRecordsEarly");
      const refresh = vi
        .spyOn(api, "refreshConnectedSources")
        .mockResolvedValue([]);
      const start = vi.spyOn(api, "startMeeting");
      const open = async () => {
        const check = await screen.findByRole("button", {
          name: "Check readiness",
        });
        await waitFor(() => expect(check).toBeEnabled());
        if (shortcut)
          fireEvent.keyDown(window, {
            key: "m",
            metaKey: true,
            shiftKey: true,
          });
        else fireEvent.click(check);
        const button = await screen.findByRole("button", {
          name: "Start meeting",
        });
        await waitFor(() => expect(button).toBeEnabled());
        return button;
      };
      return { client, early, refresh, start, open };
    }

    it.each([
      { serviceMode: "managed" as const, records: 1, fetched: 1 },
      {
        serviceMode: "managed" as const,
        records: 1,
        fetched: 1,
        shortcut: true,
      },
      { serviceMode: "managed" as const, records: 0, fetched: 0 },
      { serviceMode: "byok" as const, records: 1, fetched: 0 },
    ])(
      "fetches them with the checklist and saves them at the start (%o)",
      async ({ fetched, ...options }) => {
        const { client, early, refresh, start, open } =
          await openChecklist(options);
        early.mockRejectedValue("offline");
        render(<App />);
        await screen.findByRole("button", { name: "Check readiness" });
        expect(early).not.toHaveBeenCalled();
        const button = await open();
        expect(early.mock.calls).toEqual(fetched ? [[client.id]] : []);
        expect(refresh).not.toHaveBeenCalled();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        fireEvent.click(button);
        fireEvent.click(button);
        await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
        expect(refresh).toHaveBeenCalledTimes(fetched);
      },
    );

    it("leaves every control usable while they are on their way", async () => {
      const { early, start, open } = await openChecklist();
      early.mockReturnValue(new Promise(() => undefined));
      const choose = vi.spyOn(api, "setClientDocumentSelection");
      render(<App />);
      fireEvent.click(
        await screen.findByRole("button", { name: "Show documents" }),
      );
      await open();
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
      fireEvent.click(
        await screen.findByRole("checkbox", { name: /msa-2024-signed\.pdf/ }),
      );
      await waitFor(() => expect(choose).toHaveBeenCalledTimes(1));
      const button = await open();
      fireEvent.click(button);
      await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    });
  });

  it("keeps an idle overlay unmounted and applies saved settings from the main window", async () => {
    const snapshot = await api.getDashboard();
    const settings = await api.getAppSettings();
    const preparation = await api.getPreparationSnapshot(null);
    vi.spyOn(api, "getDashboard").mockResolvedValue(snapshot);
    vi.spyOn(api, "getAppSettings").mockResolvedValue(settings);
    vi.spyOn(api, "getAppStatus").mockResolvedValue({
      version: "0.1.1",
      platform: "macos",
    });
    vi.spyOn(api, "getPreparationSnapshot").mockResolvedValue(preparation);
    const meter = vi.spyOn(api, "getAudioLevel");
    vi.mocked(listen).mockClear().mockResolvedValue(vi.fn());
    window.__TAURI_INTERNALS__ = {};
    window.history.replaceState({}, "", "/?overlay=1");
    const view = render(<App />);
    await waitFor(() =>
      expect(listen).toHaveBeenCalledWith(
        "savvy://settings-changed",
        expect.any(Function),
      ),
    );
    const handler = vi
      .mocked(listen)
      .mock.calls.find(([name]) => name === "savvy://settings-changed")![1];
    act(() =>
      handler({
        event: "savvy://settings-changed",
        id: 1,
        payload: { ...settings, theme: "dark" },
      }),
    );
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(view.container.querySelector(".ov-stage")).toBeNull();
    expect(meter).not.toHaveBeenCalled();
    view.unmount();
  });

  it.each([false, true])(
    "scans documents at launch from the main window only, overlay=%s",
    async (overlay) => {
      await stubTauri();
      if (overlay) window.history.replaceState({}, "", "/?overlay=1");
      await act(async () => {
        render(<App />);
      });
      expect(screen.queryByLabelText("Loading")).not.toBeInTheDocument();
      expect(api.getPreparationSnapshot).toHaveBeenCalledTimes(overlay ? 0 : 1);
    },
  );

  it("clears only the recovered stream warning for the current meeting", async () => {
    const { session } = await stubTauri();
    render(<App />);
    const message = "Live microphone transcription interrupted; reconnecting.";
    await emitTauri("meeting://session", session);
    await emitTauri("meeting://provider-error", message);
    expect(screen.getByText(message)).toBeVisible();
    await emitTauri("meeting://stream-recovered", {
      sessionId: "previous-meeting",
      message,
    });
    expect(screen.getByText(message)).toBeVisible();
    await emitTauri("meeting://stream-recovered", {
      sessionId: session.id,
      message: "Live system audio transcription interrupted; reconnecting.",
    });
    expect(screen.getByText(message)).toBeVisible();
    await emitTauri("meeting://stream-recovered", {
      sessionId: session.id,
      message,
    });
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    await emitTauri("meeting://capture-error", "Microphone disconnected");
    await emitTauri("meeting://stream-recovered", {
      sessionId: session.id,
      message,
    });
    expect(screen.getByText("Microphone disconnected")).toBeVisible();
  });

  it("clears an advice error once advice arrives and lets the rep dismiss other errors", async () => {
    const { snapshot, session } = await stubTauri();
    window.history.replaceState({}, "", "/?overlay=1");
    render(<App />);
    await emitTauri("meeting://session", session);
    const finish = (
      generationId: number,
      outcome:
        | { type: "recommendationFailed"; message: string }
        | { type: "recommendationCompleted" },
    ) =>
      emitTauri("meeting://event", {
        sessionId: session.id,
        sequence: generationId,
        generationId,
        transcriptRevision: generationId,
        recommendation: snapshot.latestRecommendation,
        ...outcome,
      });
    const unavailable = "Codex unavailable: usage limit reached";
    await emitTauri("meeting://provider-error", unavailable);
    await finish(1, { type: "recommendationFailed", message: unavailable });
    await finish(2, {
      type: "recommendationFailed",
      message: "opportunity scan failed",
    });
    expect(screen.getByRole("alert")).toHaveTextContent(unavailable);
    await finish(3, { type: "recommendationCompleted" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await emitTauri(
      "meeting://provider-error",
      "Advice is unavailable: no assistant is signed in.",
    );
    await finish(4, { type: "recommendationCompleted" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    const audio = "System audio unavailable; your microphone still works.";
    await emitTauri("meeting://provider-error", audio);
    await finish(5, { type: "recommendationCompleted" });
    expect(screen.getByRole("alert")).toHaveTextContent(audio);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss alert" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("lets the rep inspect every cited local source during a meeting", async () => {
    const snapshot = await api.getDashboard();
    const recommendation = snapshot.latestRecommendation!;
    const sources = [
      { ...recommendation.sources[0], excerpt: "CRM approval is ORBIT-731." },
      {
        ...recommendation.sources[0],
        chunkId: "drive-chunk",
        relativePath: "savvy-source-googledrive.md",
        excerpt: "The pilot city is Zaragoza.",
      },
    ];
    render(
      <MeetingOverlay
        session={await api.startMeeting(null, null)}
        turns={[]}
        recommendation={{ ...recommendation, sources }}
        onTogglePause={vi.fn()}
        onRequestRecommendation={vi.fn()}
        onStop={vi.fn()}
        busy={false}
        error={null}
        style="live"
        position="bottom"
        showTranscript={false}
        thinking={null}
        hasNotes={false}
      />,
    );
    for (const source of sources) {
      expect(screen.getByText(source.excerpt)).not.toBeVisible();
      fireEvent.click(screen.getByText(`⌁ ${source.relativePath}`));
      expect(screen.getByText(source.excerpt)).toBeVisible();
    }
  });

  it("bounds microphone polling and stops it on visibility changes, pause, and unmount", async () => {
    const session = await api.startMeeting(null, null);
    const props = {
      session,
      turns: [],
      recommendation: null,
      onTogglePause: vi.fn(),
      onRequestRecommendation: vi.fn(),
      onStop: vi.fn(),
      busy: false,
      error: null,
      style: "live" as const,
      position: "bottom" as const,
      showTranscript: false,
      thinking: null,
      hasNotes: false,
    };
    vi.useFakeTimers();
    let resolveLevel!: (value: number) => void;
    const meter = vi.spyOn(api, "getAudioLevel").mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLevel = resolve;
      }),
    );
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const view = render(<MeetingOverlay {...props} />);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(meter).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveLevel(0.1);
    });
    hidden.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(meter).toHaveBeenCalledTimes(1);
    meter.mockRejectedValueOnce(new Error("Microphone disconnected"));
    hidden.mockReturnValue(false);
    await act(async () => {
      fireEvent(document, new Event("visibilitychange"));
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Microphone disconnected",
    );
    meter.mockResolvedValue(0.1);
    await act(() => vi.advanceTimersByTimeAsync(80));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    view.rerender(
      <MeetingOverlay {...props} session={{ ...session, state: "paused" }} />,
    );
    const calls = meter.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(meter).toHaveBeenCalledTimes(calls);
    view.rerender(<MeetingOverlay {...props} stopped />);
    expect(screen.getByText("Meeting stopped")).toBeVisible();
    const clock = document.querySelector(".stimer")!;
    const stoppedAt = clock.textContent!;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(clock).toHaveTextContent(stoppedAt);
    expect(
      screen.getByRole("button", { name: "Unmute microphone" }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Stop meeting" })).toBeEnabled();
    view.unmount();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(meter).toHaveBeenCalledTimes(calls);
  });

  it("tombstones cancelled opportunity results", () => {
    expect(
      meetingEventIsStale(
        {
          type: "recommendationCompleted",
          sessionId: "meeting",
          sequence: 4,
          generationId: 4,
          transcriptRevision: 8,
          recommendation: {} as never,
        },
        {
          sessionId: "meeting",
          sequence: 3,
          generationId: 4,
          terminalGenerationId: 4,
        },
      ),
    ).toBe(true);
  });

  it("accepts a completed recommendation overtaken by transcript events", () => {
    expect(
      meetingEventIsStale(
        {
          type: "recommendationCompleted",
          sessionId: "meeting",
          sequence: 4,
          generationId: 1,
          transcriptRevision: 2,
          recommendation: {} as never,
        },
        { sessionId: "meeting", sequence: 5, generationId: 1 },
      ),
    ).toBe(false);
  });

  describe("reduceMeetingEvent", () => {
    const cursor: GenerationCursor = {
      sessionId: "meeting",
      generationId: 1,
      sequence: 3,
      terminalGenerationId: 1,
    };
    const started = (
      trigger: "question" | "opportunity" | "manual",
      generationId = 2,
    ) =>
      ({
        type: "recommendationStarted",
        sessionId: "meeting",
        sequence: 4,
        generationId,
        transcriptRevision: 9,
        trigger,
        local: null,
      }) as const;

    it("shows a scan as checking notes without touching the current card", () => {
      const effect = reduceMeetingEvent(cursor, started("opportunity"));
      expect(effect.kind).toBe("started");
      if (effect.kind !== "started") return;
      expect(effect.thinking).toEqual({
        trigger: "opportunity",
        generationId: 2,
        phase: "checking",
      });
      expect(effect.card).toBeUndefined();
      expect(effect.cursor.generationId).toBe(2);
    });

    it("starts explicit triggers in the checking phase with their local card", () => {
      const effect = reduceMeetingEvent(cursor, started("question"));
      expect(effect.kind).toBe("started");
      if (effect.kind !== "started") return;
      expect(effect.thinking).toEqual({
        trigger: "question",
        generationId: 2,
        phase: "checking",
      });
      expect(effect.card).toBeNull();
    });

    it("moves to the thinking phase on the model's first token, once per generation", () => {
      const running = reduceMeetingEvent(cursor, started("question"));
      if (running.kind !== "started") throw new Error("expected start");
      const thinkingEvent = {
        type: "recommendationThinking",
        sessionId: "meeting",
        sequence: 5,
        generationId: 2,
        transcriptRevision: 9,
      } as const;
      const effect = reduceMeetingEvent(running.cursor, thinkingEvent);
      expect(effect.kind).toBe("phase");
      if (effect.kind !== "phase") return;
      expect(effect.generationId).toBe(2);
      expect(effect.cursor.generationId).toBe(2);
      expect(
        reduceMeetingEvent(effect.cursor, { ...thinkingEvent, generationId: 1 })
          .kind,
      ).toBe("ignored");
    });

    it("ends thinking on any terminal event, including cancellation", () => {
      const running = reduceMeetingEvent(cursor, started("question"));
      if (running.kind !== "started") throw new Error("expected start");
      const effect = reduceMeetingEvent(running.cursor, {
        type: "recommendationCancelled",
        sessionId: "meeting",
        sequence: 5,
        generationId: 2,
        transcriptRevision: 9,
      });
      expect(effect.kind).toBe("finished");
      if (effect.kind !== "finished") return;
      expect(effect.recommendation).toBeNull();
      expect(effect.cursor.terminalGenerationId).toBe(2);
      expect(
        reduceMeetingEvent(effect.cursor, started("question", 2)).kind,
      ).toBe("ignored");
    });

    it("starts a fresh generation cursor for a meeting it has not seen", () => {
      const effect = reduceMeetingEvent(cursor, {
        type: "transcript",
        sessionId: "other",
        sequence: 1,
        turn: {} as never,
        interim: false,
      });
      expect(effect.kind).toBe("transcript");
      if (effect.kind !== "transcript") return;
      expect(effect.cursor).toEqual({
        sessionId: "other",
        generationId: 0,
        sequence: 1,
        terminalGenerationId: 0,
      });
    });
  });

  it("keeps completed transcript phrases while replacing interim speech", () => {
    const turn = (id: string, text: string, isFinal: boolean) =>
      ({ id, text, isFinal, channel: "other" }) as never;
    const turns = mergeTranscriptTurn(
      [turn("final", "hello", true), turn("old", "how", false)],
      turn("new", "how are you", false),
    );
    expect(turns.map(({ text }) => text)).toEqual(["hello", "how are you"]);
  });

  it("bounds live transcript history by count and UTF-8 bytes while retaining recent turns", () => {
    const turn = (index: number, text = "word"): TranscriptTurn => ({
      id: String(index),
      sessionId: "meeting",
      channel: "unknown",
      text,
      language: "en",
      startMs: index,
      endMs: index + 1,
      isFinal: true,
      confidence: 1,
    });
    let turns: TranscriptTurn[] = [];
    for (let index = 0; index < 1000; index++) {
      turns = mergeTranscriptTurn(turns, turn(index));
    }
    expect(turns).toHaveLength(256);
    expect(turns[0].id).toBe("744");
    expect(turns[turns.length - 1]?.id).toBe("999");
    turns = [];
    for (let index = 0; index < 100; index++) {
      turns = mergeTranscriptTurn(turns, turn(index, "語".repeat(2000)));
    }
    expect(
      turns.reduce(
        (bytes, item) => bytes + new TextEncoder().encode(item.text).length,
        0,
      ),
    ).toBeLessThanOrEqual(256 * 1024);
    expect(turns[turns.length - 1]?.id).toBe("99");
    expect(turns[0].id).not.toBe("0");
    expect(mergeTranscriptTurn(turns, turn(100, "語".repeat(3000)))).toEqual(
      turns,
    );
    const longSpeech = "word ".repeat(1000);
    expect(
      mergeTranscriptTurn(
        [{ ...turn(1, longSpeech), channel: "selfSpeaker" }],
        { ...turn(2, longSpeech + "different"), channel: "other" },
      ),
    ).toHaveLength(2);
  });

  it("keeps system audio and removes its microphone echo", () => {
    const turn = (
      id: string,
      channel: "selfSpeaker" | "other",
      text: string,
      startMs: number,
    ) =>
      ({
        id,
        sessionId: "meeting",
        channel,
        text,
        startMs,
        endMs: startMs + 2_000,
        isFinal: true,
      }) as never;
    const microphone = turn(
      "microphone",
      "selfSpeaker",
      "I can start from my end",
      1_000,
    );
    const system = turn("system", "other", "I can start from my end.", 1_800);
    expect(mergeTranscriptTurn([microphone], system)).toEqual([system]);

    const local = turn("local", "selfSpeaker", "My separate update", 2_000);
    expect(mergeTranscriptTurn([local], system)).toHaveLength(2);

    const sentence = turn(
      "sentence",
      "selfSpeaker",
      "I think that the plan you described makes a lot of sense but we should not sign before March",
      1_000,
    );
    const reply = turn("reply", "other", "That makes sense.", 3_500);
    expect(mergeTranscriptTurn([sentence], reply)).toEqual([sentence, reply]);
    expect(mergeTranscriptTurn([reply], sentence)).toEqual([sentence, reply]);
  });

  it("keeps a reply that repeats the other side's words, but not a late echo", () => {
    const turn = (
      channel: "selfSpeaker" | "other",
      text: string,
      startMs: number,
      endMs: number,
    ) =>
      ({
        id: channel,
        sessionId: "meeting",
        channel,
        text,
        startMs,
        endMs,
        isFinal: true,
      }) as never;
    const theirs = turn("other", "Two weeks is fine.", 9_000, 10_700);
    const reply = "Two weeks is fine, great.";
    expect(
      mergeTranscriptTurn([theirs], turn("selfSpeaker", reply, 12_300, 16_000)),
    ).toHaveLength(2);
    expect(
      mergeTranscriptTurn([theirs], turn("selfSpeaker", reply, 12_100, 16_000)),
    ).toEqual([theirs]);
  });

  it("does not repeat a finalized prefix in cumulative interim speech", () => {
    const final: TranscriptTurn = {
      id: "final",
      sessionId: "meeting",
      channel: "selfSpeaker",
      text: "This is a test of the recommendation engine.",
      language: "en",
      startMs: 1_000,
      endMs: 3_000,
      isFinal: true,
      confidence: 0.9,
    };
    const interim = {
      ...final,
      id: "interim",
      text: "This is a test of the recommendation engine working correctly",
      endMs: 4_000,
      isFinal: false,
    };

    expect(
      mergeTranscriptTurn([final], interim).map(({ text }) => text),
    ).toEqual([final.text, "working correctly"]);
  });

  it("polls until macOS reports a permission grant", async () => {
    vi.useFakeTimers();
    try {
      const check = vi
        .fn<() => Promise<boolean>>()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      const result = requestPermissionDecision(vi.fn(), check);

      await vi.advanceTimersByTimeAsync(500);
      await expect(result).resolves.toBe(true);
      expect(check).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      name: "asking macOS for system audio",
      microphoneOnly: false,
      allowed: false,
      expected: ["check_screen_recording", "request_screen_recording"],
    },
    {
      name: "not asking when it is allowed",
      microphoneOnly: false,
      allowed: true,
      expected: ["check_screen_recording"],
    },
    {
      name: "not asking with microphone only",
      microphoneOnly: true,
      allowed: false,
      expected: [],
    },
  ])(
    "starts a meeting at once, $name",
    async ({ microphoneOnly, allowed, expected }) => {
      const { session } = await stubTauri({ microphoneOnly });
      const steps: string[] = [];
      window.__TAURI_INTERNALS__ = {
        invoke: async (command: string) => {
          const step = command.replace(/^.*\||_permission$/g, "");
          steps.push(step);
          return step === "check_microphone" || allowed;
        },
      };
      vi.spyOn(api, "getTranscriptionKeyStatus").mockResolvedValue({
        deepgram: true,
        assemblyAi: false,
      });
      vi.spyOn(api, "getRecommendationProviderStatus").mockResolvedValue([
        {
          provider: "codex",
          available: true,
          credentialPresent: true,
          message: "Authenticated",
        },
      ]);
      vi.spyOn(api, "startMeeting").mockImplementation(async () => {
        steps.push("start_meeting");
        return session;
      });
      render(<App />);
      fireEvent.click(
        await screen.findByRole("button", { name: "Meeting context" }),
      );
      fireEvent.click(
        screen.getByRole("option", { name: /General guidelines only/ }),
      );
      const check = screen.getByRole("button", { name: "Check readiness" });
      await waitFor(() => expect(check).toBeEnabled());
      fireEvent.click(check);
      const start = await screen.findByRole("button", {
        name: "Start meeting",
      });
      await waitFor(() => expect(start).toBeEnabled());

      steps.length = 0;
      fireEvent.click(start);
      await waitFor(() => expect(steps).toContain("start_meeting"));
      expect(steps).toEqual(["check_microphone", ...expected, "start_meeting"]);
    },
  );

  it("shows one grounded preparation workspace", async () => {
    render(<App />);
    expect(
      await screen.findByRole("heading", { name: "Prepare for your meeting" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Prepare" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getAllByText("General guidelines")).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Conversation language" }),
    ).toHaveTextContent("Auto Detect");
    fireEvent.click(screen.getByRole("button", { name: "Show documents" }));
    expect(
      await screen.findByRole("checkbox", { name: /msa-2024-signed\.pdf/ }),
    ).toBeChecked();
    const unsupported = screen.getByRole("checkbox", {
      name: /roadmap\.sketch/,
    });
    expect(unsupported).toBeDisabled();
    expect(unsupported).not.toBeChecked();
    const finance = screen.getByRole("checkbox", { name: "Finance folder" });
    expect(finance).toBeChecked();
    fireEvent.click(
      screen.getByRole("checkbox", { name: /q2-usage-export\.csv/ }),
    );
    expect(
      await screen.findByText("23 of 24 documents selected"),
    ).toBeVisible();
    await waitFor(() => expect(finance).not.toBeChecked());
    expect(screen.getByText("0 of 1")).toBeVisible();
    fireEvent.click(finance);
    expect(await screen.findByText("24 source documents")).toBeVisible();
    expect(
      screen.getByRole("button", { name: /Open client folder/ }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: /Remove client/ })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /General guidelines/ }));
    expect(screen.getByRole("button", { name: "Change…" })).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Clear guidance folder" }),
    ).toBeVisible();
    expect(screen.getByText("Guidance", { selector: "small" })).toBeVisible();
    expect(screen.queryByText("Live recommendation")).not.toBeInTheDocument();
    expect(
      (await screen.findAllByText("Enterprise renewal")).length,
    ).toBeGreaterThan(0);
    expect(screen.getByLabelText("Savvy")).toHaveTextContent("savvy");
  });

  it("names the Windows file manager on the guidance folder", async () => {
    vi.spyOn(api, "getAppStatus").mockResolvedValue({
      version,
      platform: "windows",
    });
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: /^General guidelines/ }),
    );
    expect(
      screen.getByTitle("/Guidance — Reveal in File Explorer"),
    ).toBeVisible();
  });

  it("opens the live meeting surface without development controls", async () => {
    render(<App />);
    expect(
      await screen.findByRole("heading", { name: "Prepare for your meeting" }),
    ).toBeVisible();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Check readiness" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Check readiness" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Check readiness" }),
    );
    const startButton = await screen.findByRole("button", {
      name: "Start meeting",
    });
    await waitFor(() => expect(startButton).toBeEnabled());
    fireEvent.click(startButton);
    expect(
      await screen.findByRole("heading", { name: "Live transcript" }),
    ).toBeVisible();
    expect(document.querySelectorAll(".swave i")).toHaveLength(9);
    expect(document.querySelector(".scard")).not.toHaveClass("ai-open");
    expect(screen.getByText("Savvy is listening")).toBeVisible();
    expect(document.querySelector(".mascot-state.listening")).toBeVisible();
    expect(screen.queryByText("Live recommendation")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Get recommendation now" }),
    ).not.toBeInTheDocument();

    expect(screen.queryByLabelText("Transcript turn")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));
    expect(
      await screen.findByRole("button", { name: "Unmute microphone" }),
    ).toBeVisible();
    expect(document.querySelector(".mascot-state.muted")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Unmute microphone" }));
    expect(
      await screen.findByRole("button", { name: "Mute microphone" }),
    ).toBeVisible();
    expect(document.querySelector(".mascot-state.listening")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Stop meeting" }));
    expect(
      screen.getByText(/Savvy will stop capturing the transcript/),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Keep listening" }),
    ).toBeVisible();
    fireEvent.click(screen.getAllByRole("button", { name: "Stop meeting" })[0]);
    expect(await screen.findByText("Meeting history")).toBeVisible();
  });

  it("says what it is thinking about and disables Advice meanwhile", () => {
    render(
      <MeetingOverlay
        session={
          {
            id: "meeting",
            state: "recording",
            startedAt: new Date().toISOString(),
          } as never
        }
        turns={[
          {
            id: "turn",
            channel: "other",
            text: "We discussed the implementation timeline.",
            isFinal: true,
          } as never,
        ]}
        recommendation={null}
        onTogglePause={() => undefined}
        onRequestRecommendation={() => undefined}
        onStop={() => undefined}
        busy={false}
        error={null}
        style="live"
        position="bottom"
        showTranscript={false}
        thinking={{ trigger: "question", phase: "thinking" }}
        hasNotes
      />,
    );

    expect(screen.getByText("Answering their question")).toBeVisible();
    expect(document.querySelector(".mascot-state.thinking")).toBeVisible();
    const advice = screen.getByRole("button", {
      name: "Get recommendation now",
    });
    expect(advice).toBeDisabled();
    expect(advice).not.toHaveTextContent("Advice");
  });

  it("says it is reading the conversation when there are no notes to check", () => {
    const overlay = (hasNotes: boolean) => (
      <MeetingOverlay
        session={{ id: "meeting", state: "recording" } as never}
        turns={[]}
        recommendation={null}
        onTogglePause={() => undefined}
        onRequestRecommendation={() => undefined}
        onStop={() => undefined}
        busy={false}
        error={null}
        style="live"
        position="bottom"
        showTranscript={false}
        thinking={{ trigger: "opportunity", phase: "checking" }}
        hasNotes={hasNotes}
      />
    );
    const { rerender } = render(overlay(false));
    expect(screen.getByText("Reading the conversation")).toBeVisible();
    rerender(overlay(true));
    expect(screen.getByText("Checking notes")).toBeVisible();
  });

  it("says how much managed time is left, once and only while listening", async () => {
    const { session } = await stubTauri({ serviceMode: "managed" });
    window.history.replaceState({}, "", "/?overlay=1");
    render(<App />);
    await emitTauri("meeting://session", session);
    const status = await screen.findByRole("status");
    const timeLeft = (minutesLeft: number | null, sessionId = session.id) =>
      emitTauri("meeting://time-left", { sessionId, minutesLeft });
    expect(status).toHaveTextContent(/^Savvy is listening$/);
    await timeLeft(10);
    expect(status).toHaveTextContent(/^Savvy is listening · 10 min left$/);
    await timeLeft(null);
    expect(status).toHaveTextContent(/^Savvy is listening$/);
    await timeLeft(2, "another-meeting");
    expect(status).toHaveTextContent(/^Savvy is listening$/);

    await timeLeft(2);
    expect(status).toHaveTextContent(/^Savvy is listening · 2 min left$/);
    await emitTauri("meeting://session", { ...session, state: "paused" });
    await timeLeft(2);
    expect(status).toHaveTextContent(/^Savvy is muted$/);
    await emitTauri("meeting://session", session);
    expect(status).toHaveTextContent(/^Savvy is listening$/);
  });

  it("starts a meeting with general guidelines and the typed objective but no client brief", async () => {
    const start = vi.spyOn(api, "startMeeting");
    render(<App />);
    const context = await screen.findByRole("button", {
      name: "Meeting context",
    });
    fireEvent.click(context);
    fireEvent.click(
      screen.getByRole("option", { name: /General guidelines only/ }),
    );
    expect(await screen.findByText("General guidelines only")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Meeting objective"), {
      target: { value: " Agree on dates " },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Check readiness" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Check readiness" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Start meeting" }),
    );
    expect(await screen.findByText("Savvy is listening")).toBeVisible();
    expect(start).toHaveBeenCalledWith(
      null,
      null,
      undefined,
      [],
      [],
      undefined,
      "Agree on dates",
    );
  });

  it("removes a recommendation when its Keep countdown completes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { snapshot, session } = await stubTauri();
    window.history.replaceState({}, "", "/?overlay=1");
    render(<App />);
    await emitTauri("meeting://session", session);
    await emitTauri("meeting://event", {
      type: "recommendationCompleted",
      sessionId: session.id,
      sequence: 1,
      generationId: 1,
      transcriptRevision: 1,
      recommendation: {
        ...snapshot.latestRecommendation!,
        sessionId: session.id,
      },
    } satisfies MeetingEvent);

    const keep = await screen.findByRole("button", {
      name: "Keep recommendation open",
    });
    expect(keep).toHaveTextContent("Keep");
    expect(keep.getAttribute("style")).toContain(
      "--recommendation-lifetime: 30000ms",
    );
    expect(screen.getByText("Say").closest(".say-block")).toHaveTextContent(
      "87% grounded",
    );
    expect(document.querySelector(".recommendation-top")).not.toHaveTextContent(
      "87% grounded",
    );

    // With reduced motion, the countdown's animation ends at once.
    fireEvent.animationEnd(keep, {
      animationName: "recommendation-expiry",
    });
    await act(() => vi.advanceTimersByTimeAsync(28_000));
    expect(screen.getByText("Live recommendation")).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.queryByText("Live recommendation")).not.toBeInTheDocument();
    window.history.replaceState({}, "", "/");
  });

  it("can keep a recommendation until it is manually dismissed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { snapshot, session } = await stubTauri();
    window.history.replaceState({}, "", "/?overlay=1");
    render(<App />);
    await emitTauri("meeting://session", session);
    await emitTauri("meeting://event", {
      type: "recommendationCompleted",
      sessionId: session.id,
      sequence: 1,
      generationId: 1,
      transcriptRevision: 1,
      recommendation: {
        ...snapshot.latestRecommendation!,
        sessionId: session.id,
      },
    } satisfies MeetingEvent);

    fireEvent.click(
      await screen.findByRole("button", { name: "Keep recommendation open" }),
    );
    const dismiss = screen.getByRole("button", {
      name: "Dismiss recommendation",
    });
    expect(dismiss).toHaveTextContent("Dismiss");
    expect(dismiss).not.toHaveClass("auto-dismiss");
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    expect(screen.getByText("Live recommendation")).toBeVisible();
    fireEvent.click(dismiss);
    expect(screen.queryByText("Live recommendation")).not.toBeInTheDocument();
    window.history.replaceState({}, "", "/");
  });

  it("leaves a pinned or dismissed warning alone when questions repeat it", async () => {
    const { snapshot, session } = await stubTauri();
    window.history.replaceState({}, "", "/?overlay=1");
    render(<App />);
    await emitTauri("meeting://session", session);
    const start = (generationId: number, trigger: "risk" | "question") =>
      emitTauri("meeting://event", {
        type: "recommendationStarted",
        sessionId: session.id,
        sequence: generationId,
        generationId,
        transcriptRevision: generationId,
        trigger,
        local: {
          ...snapshot.latestRecommendation!,
          id: `warning-${generationId}`,
          sessionId: session.id,
          trigger: "risk",
          sourceTurnIds: ["red-line-turn"],
          lifecycle: "local",
        },
      } satisfies MeetingEvent);

    await start(1, "risk");
    fireEvent.click(
      await screen.findByRole("button", { name: "Keep recommendation open" }),
    );
    await start(2, "question");
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss recommendation" }),
    );
    await start(3, "question");
    expect(document.querySelector(".recommendation-card")).toBeNull();
    window.history.replaceState({}, "", "/");
  });

  it("keeps history and its modal available after local file or deletion failure", async () => {
    vi.spyOn(api, "openMeetingTranscript").mockRejectedValue(
      new Error("Transcript file is missing"),
    );
    vi.spyOn(api, "openRecordingsFolder").mockRejectedValue(
      new Error("Recordings folder is unavailable"),
    );
    let rejectDeletion!: (error: Error) => void;
    const remove = vi.spyOn(api, "deleteMeeting").mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectDeletion = reject;
        }),
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "History" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Show transcript file" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Transcript file is missing",
    );
    fireEvent.click(screen.getByRole("button", { name: "Open recordings" }));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Recordings folder is unavailable",
      ),
    );
    const trigger = screen.getByRole("button", { name: "Delete meeting" });
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    const modal = screen.getByRole("dialog", { name: "Delete meeting?" });
    expect(screen.getByRole("button", { name: "Deleting…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    fireEvent(modal, new Event("cancel", { cancelable: true }));
    expect(modal).toBeVisible();
    await act(async () =>
      rejectDeletion(new Error("Could not remove recording")),
    );
    expect(await within(modal).findByRole("alert")).toHaveTextContent(
      "Could not remove recording",
    );
    expect(remove).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(trigger).toHaveFocus();
    expect(
      screen.getByRole("button", { name: "Show transcript file" }),
    ).toBeVisible();
  });

  it("keeps meeting history compact and can delete the whole meeting", async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "History" }));
    expect(
      await screen.findByRole("button", { name: "Show transcript file" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Play recording" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Delete meeting" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Delete meeting" }));
    expect(
      screen.getByRole("dialog", { name: "Delete meeting?" }),
    ).toBeVisible();
    expect(screen.getByText("Are you sure?")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete meeting" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    expect(
      await screen.findByText("Your recordings stay on this Mac"),
    ).toBeVisible();
  });

  it("onboards a new install and does not repeat it afterwards", async () => {
    resetBrowserDemoState({ onboardingCompleted: false });
    const { unmount } = render(<App />);

    // A fresh install lands on setup, not the workspace.
    expect(
      await screen.findByRole("dialog", { name: "Set up Savvy" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "Prepare for your meeting" }),
    ).not.toBeInTheDocument();

    fireEvent.click(
      await screen.findByRole("button", { name: "Use your own providers" }),
    );
    expect(
      await screen.findByRole("button", { name: "Skip for now" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Skip for now" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Set up later" }),
    );
    await screen.findByRole("heading", {
      name: "To get started, let Savvy hear the meeting.",
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Set up later" }),
    );

    expect(
      await screen.findByRole("heading", { name: "Prepare for your meeting" }),
    ).toBeVisible();
    unmount();

    // Completion is persisted, so a relaunch goes straight to the workspace.
    render(<App />);
    expect(
      await screen.findByRole("heading", { name: "Prepare for your meeting" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("dialog", { name: "Set up Savvy" }),
    ).not.toBeInTheDocument();
  }, 15_000);

  it.each(["client", "brief"] as const)(
    "requires explicit confirmation before removing a %s",
    async (kind) => {
      const remove = vi.spyOn(
        api,
        kind === "client" ? "removeClientContext" : "removeBrief",
      );
      render(<App />);
      fireEvent.click(
        await screen.findByRole("button", { name: "Meeting context" }),
      );
      fireEvent.click(await screen.findByRole("option", { name: /Northstar/ }));
      if (kind === "client")
        fireEvent.click(
          await screen.findByRole("button", { name: "Show documents" }),
        );
      const trigger = await screen.findByRole("button", {
        name: kind === "client" ? "Remove client" : "Unselect brief",
      });
      for (const cancel of ["button", "escape"]) {
        trigger.focus();
        fireEvent.click(trigger);
        const dialog = await screen.findByRole("dialog", {
          name: kind === "client" ? "Remove client?" : "Unselect brief?",
        });
        expect(
          within(dialog).getByRole("button", { name: "Cancel" }),
        ).toHaveFocus();
        expect(remove).not.toHaveBeenCalled();
        if (cancel === "button")
          fireEvent.click(
            within(dialog).getByRole("button", { name: "Cancel" }),
          );
        else fireEvent(dialog, new Event("cancel", { cancelable: true }));
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(trigger).toHaveFocus();
        expect(remove).not.toHaveBeenCalled();
      }
      fireEvent.click(trigger);
      fireEvent.click(
        within(await screen.findByRole("dialog")).getByRole("button", {
          name: "Remove",
        }),
      );
      await waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
      );
      expect(remove).toHaveBeenCalledTimes(1);
      expect(
        (
          await api.getPreparationSnapshot(
            kind === "client" ? null : "demo-client",
          )
        ).brief,
      ).toBeNull();
    },
    15_000,
  );

  it.each([false, true])(
    "restores shortcut registration across unmount, resolved=%s",
    async (resolved) => {
      let activate!: () => void;
      const capture = vi
        .spyOn(api, "setShortcutRecording")
        .mockImplementation((active) =>
          active
            ? new Promise<void>((done) => {
                activate = done;
              })
            : Promise.resolve(),
        );
      const view = render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "General" }));
      fireEvent.click(
        await screen.findByRole("button", {
          name: "Change start listening shortcut",
        }),
      );
      if (resolved) await act(async () => activate());
      view.unmount();
      if (!resolved) await act(async () => activate());
      expect(capture.mock.calls.filter(([active]) => !active)).toHaveLength(1);
    },
  );

  it("keeps the shortcut suspended across re-renders and restores it once after save", async () => {
    vi.mocked(listen).mockResolvedValue(vi.fn());
    const capture = vi
      .spyOn(api, "setShortcutRecording")
      .mockResolvedValue(undefined);
    let settle!: () => void;
    vi.spyOn(api, "updateAppSettings").mockImplementation(
      (settings) =>
        new Promise((done) => {
          settle = () => done(settings as never);
        }),
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "General" }));
    const chip = () =>
      screen.getByRole("button", { name: "Change start listening shortcut" });
    await act(async () => {
      fireEvent.click(chip());
    });
    await waitFor(() => expect(chip()).toHaveTextContent("Press keys…"));
    const restores = () => capture.mock.calls.filter(([active]) => !active);

    await act(async () => {
      fireEvent(window, new Event("focus"));
    });
    expect(chip()).toHaveTextContent("Press keys…");
    expect(restores()).toHaveLength(0);

    fireEvent.keyDown(window, { key: "K", code: "KeyK", metaKey: true });
    fireEvent.keyUp(window, { key: "K", code: "KeyK", metaKey: true });
    await waitFor(() => expect(chip()).not.toHaveTextContent("Press keys…"));
    expect(restores()).toHaveLength(0);
    await act(async () => settle());
    await waitFor(() => expect(restores()).toHaveLength(1));
  });

  const command = { metaKey: true, shiftKey: true };
  const control = { ctrlKey: true, shiftKey: true };
  it.each([
    ["macos", "Option+K", { key: "˚", code: "KeyK", altKey: true }],
    ["macos", "Command+Shift+/", { key: "?", code: "Slash", ...command }],
    ["macos", "Command+Shift+F5", { key: "F5", code: "F5", ...command }],
    // A French keyboard types A where a US keyboard has Q. macOS registers the place.
    ["macos", "Command+Shift+Q", { key: "A", code: "KeyQ", ...command }],
    [
      "windows",
      "Control+Shift+1",
      { key: "!", code: "Digit1", keyCode: 49, ...control },
    ],
    // Windows registers the letter, and on a Spanish keyboard the code of its Ñ key.
    [
      "windows",
      "Control+Shift+A",
      { key: "A", code: "KeyQ", keyCode: 65, ...control },
    ],
    [
      "windows",
      "Control+Shift+`",
      { key: "Ñ", code: "Semicolon", keyCode: 192, ...control },
    ],
  ])(
    "records the pressed key on %s as %s",
    async (platform, shortcut, press) => {
      vi.mocked(listen).mockResolvedValue(vi.fn());
      vi.spyOn(api, "getAppStatus").mockResolvedValue({ version, platform });
      const save = vi.spyOn(api, "updateAppSettings");
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "General" }));
      const chip = await screen.findByRole("button", {
        name: "Change start listening shortcut",
      });
      fireEvent.click(chip);
      await waitFor(() => expect(chip).toHaveTextContent("Press keys…"));
      fireEvent.keyDown(window, press);
      fireEvent.keyUp(window, press);
      await waitFor(() =>
        expect(save).toHaveBeenCalledWith(
          expect.objectContaining({ startListeningShortcut: shortcut }),
        ),
      );
    },
  );

  it("records a key pressed the moment it asks for one", async () => {
    vi.mocked(listen).mockResolvedValue(vi.fn());
    const save = vi.spyOn(api, "updateAppSettings");
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "General" }));
    const chip = await screen.findByRole("button", {
      name: "Change start listening shortcut",
    });
    const press = { key: "F5", code: "F5", ctrlKey: true };
    const asked = new MutationObserver(() => {
      fireEvent.keyDown(window, press);
      fireEvent.keyUp(window, press);
      asked.disconnect();
    });
    asked.observe(chip, { characterData: true, subtree: true });
    fireEvent.click(chip);
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ startListeningShortcut: "Control+F5" }),
      ),
    );
  });

  it("says that another program holds the shortcut until a different one works", async () => {
    vi.mocked(listen).mockResolvedValue(vi.fn());
    const shortcutProblem = "This shortcut does not work.";
    vi.spyOn(api, "getAppStatus").mockResolvedValue({
      version,
      platform: "windows",
      shortcutProblem,
    });
    const capture = vi
      .spyOn(api, "setShortcutRecording")
      .mockRejectedValueOnce("The settings are busy.")
      .mockResolvedValue(undefined);
    render(<App />);
    const check = await screen.findByRole("button", {
      name: "Check readiness",
    });
    expect(check).not.toHaveAttribute("title");
    fireEvent.click(screen.getByRole("button", { name: "General" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(shortcutProblem);

    // A click that cannot start recording says why.
    const chip = screen.getByRole("button", {
      name: "Change start listening shortcut",
    });
    fireEvent.click(chip);
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "The settings are busy.",
      ),
    );
    fireEvent.click(chip);
    await waitFor(() => expect(chip).toHaveTextContent("Press keys…"));
    const press = { key: "K", code: "KeyK", keyCode: 75, ...control };
    fireEvent.keyDown(window, press);
    fireEvent.keyUp(window, press);
    await waitFor(() => expect(capture).toHaveBeenLastCalledWith(false));
    await waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Prepare" }));
    expect(
      screen.getByRole("button", { name: "Check readiness" }),
    ).toHaveAttribute("title", "Check readiness (Ctrl+Shift+K)");
  });

  it("restores the shortcut once when capture is cancelled with Escape", async () => {
    vi.mocked(listen).mockResolvedValue(vi.fn());
    const capture = vi
      .spyOn(api, "setShortcutRecording")
      .mockResolvedValue(undefined);
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "General" }));
    const chip = () =>
      screen.getByRole("button", { name: "Change start listening shortcut" });
    await act(async () => {
      fireEvent.click(chip());
    });
    await waitFor(() => expect(chip()).toHaveTextContent("Press keys…"));

    fireEvent.keyDown(window, { key: "Escape", code: "Escape" });

    await waitFor(() => expect(chip()).not.toHaveTextContent("Press keys…"));
    await waitFor(() =>
      expect(capture.mock.calls.filter(([active]) => !active)).toHaveLength(1),
    );
  });

  it("groups the general settings into labelled sections", async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "General" }));

    expect(await screen.findByText("Start Listening")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Microphone" }),
    ).toHaveTextContent("System default");
    expect(
      screen.getByRole("button", { name: "Change start listening shortcut" }),
    ).toHaveTextContent("⌘ ⇧ M");
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Change start listening shortcut" }),
      );
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", {
          name: "Change start listening shortcut",
        }),
      ).toHaveTextContent("Press keys…"),
    );
    fireEvent.keyDown(window, {
      key: "Meta",
      code: "MetaLeft",
      metaKey: true,
    });
    fireEvent.keyDown(window, {
      key: "K",
      code: "KeyK",
      metaKey: true,
      shiftKey: true,
    });
    fireEvent.keyUp(window, {
      key: "K",
      code: "KeyK",
      metaKey: true,
      shiftKey: true,
    });
    fireEvent.keyUp(window, { key: "Meta", code: "MetaLeft" });
    await waitFor(
      () =>
        expect(
          screen.getByRole("button", {
            name: "Change start listening shortcut",
          }),
        ).toHaveTextContent("⌘ ⇧ K"),
      { timeout: 3_000 },
    );
    const startListeningInfo = screen.getByRole("button", {
      name: "Start Listening information",
    });
    fireEvent.mouseEnter(startListeningInfo.parentElement!);
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "The keyboard shortcut to start or stop listening.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Models" }));
    expect(
      await screen.findByRole("button", {
        name: /Codex: Codex CLI .* Authenticated/,
      }),
    ).toBeEnabled();
    expect(screen.getByText("Reasoning Models")).toBeVisible();
    const claudeProvider = screen.getByRole("button", {
      name: /Claude: Claude Code .* Authenticated/,
    });
    expect(claudeProvider).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Transcription Provider" }),
    ).toHaveTextContent("Deepgram");
    expect(
      screen.getByRole("button", { name: "Transcription Model" }),
    ).toHaveTextContent("Nova-3");
    fireEvent.click(
      screen.getByRole("button", { name: "Conversation Language" }),
    );
    fireEvent.click(screen.getByRole("option", { name: "Catalan" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Conversation Language" }),
      ).toHaveTextContent("Catalan"),
    );
    expect(screen.getByLabelText("Deepgram API key")).toHaveAttribute(
      "type",
      "password",
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Transcription Provider" }),
    );
    fireEvent.click(screen.getByRole("option", { name: "AssemblyAI" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Transcription Model" }),
      ).toHaveTextContent("Universal-3 Pro Streaming"),
    );
    expect(
      screen.getByRole("button", { name: "Conversation Language" }),
    ).toHaveTextContent("Auto Detect");
    fireEvent.click(
      screen.getByRole("button", { name: "Conversation Language" }),
    );
    fireEvent.click(screen.getByRole("option", { name: "Spanish" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Conversation Language" }),
      ).toHaveTextContent("Spanish"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Prepare" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Conversation language" }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "Search languages" }),
      {
        target: { value: "Catalan" },
      },
    );
    fireEvent.click(screen.getByRole("option", { name: "Catalan" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Conversation language" }),
      ).toHaveTextContent("Catalan"),
    );
    const languageInfo = screen.getByRole("button", {
      name: "Conversation language information",
    });
    fireEvent.focus(languageInfo);
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "via Deepgram Nova-3",
    );
    fireEvent.blur(languageInfo);
    fireEvent.click(screen.getByRole("button", { name: "Models" }));
    expect(
      await screen.findByRole("button", { name: "Transcription Provider" }),
    ).toHaveTextContent("Deepgram");
    expect(
      screen.getAllByRole("button", { name: "Reasoning model" })[0],
    ).toHaveTextContent("GPT-6.2 Sol");
    fireEvent.click(screen.getByRole("button", { name: "Reasoning Model" }));
    expect(
      screen.getAllByRole("option").map((option) => option.textContent),
    ).toEqual(["Codex default", "GPT-6.2 Sol", "GPT-6.1 Terra"]);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(
      screen.getByRole("button", { name: "Service Tier" }),
    ).toHaveTextContent("Standard");
    fireEvent.click(
      screen.getByRole("button", {
        name: /Claude: Claude Code .* Authenticated/,
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Reasoning Model" }),
      ).toHaveTextContent("Claude Sonnet 5"),
    );
    expect(
      screen.getByRole("button", { name: "Context Window" }),
    ).toHaveTextContent("200k");

    fireEvent.click(screen.getByRole("button", { name: "Prepare" }));
    expect(
      await screen.findByRole("button", { name: "Open in editor" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Edit" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Approve" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Check readiness" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect((await screen.findAllByText(/Version 4/)).length).toBeGreaterThan(0);
    expect(screen.getByText("CONTEXT")).toBeVisible();
    fireEvent.click(screen.getByText("Meeting options"));
    expect(screen.getByText("BRIEF AND LANGUAGE")).toBeVisible();
    const customize = screen.getByRole("button", { name: /Brief prompt/ });
    fireEvent.click(customize);
    expect(customize).toHaveAttribute("aria-controls", "brief-prompt-panel");
    expect(customize).toHaveAttribute("aria-expanded", "true");
    const prompt = screen.getByLabelText("Generation prompt");
    expect(prompt.closest(".prepare-card-body")).toHaveAttribute(
      "id",
      "brief-prompt-panel",
    );
    expect((prompt as HTMLTextAreaElement).value).toContain("source-grounded");
    fireEvent.change(prompt, { target: { value: "Focus on delivery risk." } });
    fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));
    expect(
      (await screen.findAllByText(/savvy-brief-v4.md/)).length,
    ).toBeGreaterThan(0);
    // The app opens the finished brief, so wait for it before leaving the page.
    await screen.findByRole("heading", { name: "Your meeting brief" });

    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(await screen.findByText("Start Hidden")).toBeVisible();
    expect(screen.getByText("Show Tray Icon")).toBeVisible();
    expect(screen.getByRole("button", { name: "Overlay" })).toHaveTextContent(
      "Live",
    );
    expect(screen.getByText("Show Live Transcript")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "About" }));
    expect(
      await screen.findByRole("button", { name: "Application Theme" }),
    ).toHaveTextContent("System");
    expect(screen.getByText("App Data Directory")).toBeVisible();
    expect(screen.getByText("Log Directory")).toBeVisible();
    expect(screen.getAllByRole("button", { name: "Open" })).toHaveLength(2);
    expect(screen.getAllByText(`v${version}`)).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(
      await screen.findByRole("button", { name: "Up to date" }),
    ).toHaveAttribute("aria-disabled", "true");
  }, 15_000);
  it("shows managed source connections independently of collapsed documents", async () => {
    const settings = await api.getAppSettings();
    vi.spyOn(api, "getAppSettings").mockResolvedValue({
      ...settings,
      serviceMode: "managed",
    });
    render(<App />);
    const sources = await screen.findByRole("button", {
      name: /Connect sources/,
    });
    const documents = screen.getByRole("button", { name: "Show documents" });
    expect(sources).toHaveAttribute("aria-expanded", "false");
    expect(documents).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("button", { name: "App" }),
    ).not.toBeInTheDocument();
    fireEvent.click(sources);
    expect(sources).toHaveAttribute("aria-expanded", "true");
    expect(documents).toHaveAttribute("aria-expanded", "false");
    const app = await screen.findByRole("button", { name: "App" });
    fireEvent.click(app);
    const providers = screen.getByRole("listbox", { name: "App" });
    expect(
      within(providers)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual([
      "Salesforce",
      "HubSpot",
      "Gmail",
      "Outlook",
      "Notion",
      "Google Drive",
    ]);
    expect(screen.getByRole("button", { name: "Connect" })).toBeVisible();
  });

  it("keeps the source entry visible without a client and requires an explicit client folder", async () => {
    const settings = await api.getAppSettings();
    vi.spyOn(api, "getAppSettings").mockResolvedValue({
      ...settings,
      serviceMode: "managed",
    });
    const dashboard = await api.getDashboard();
    vi.spyOn(api, "getDashboard").mockResolvedValue({
      ...dashboard,
      clients: [],
      activeBrief: null,
    });
    const client = {
      ...dashboard.clients[0],
      id: "new-client",
      name: "Chosen client",
    };
    const choose = vi
      .spyOn(api, "chooseClientFolder")
      .mockResolvedValue(client);
    const connect = vi.spyOn(api, "sourceConnect");
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: /Connect sources/ }),
    );
    expect(screen.getByText(/Source records attach to a client/)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "App" }),
    ).not.toBeInTheDocument();
    expect(choose).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Add client folder to connect sources",
      }),
    );
    expect(choose).toHaveBeenCalledOnce();
    expect(await screen.findByRole("button", { name: "App" })).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Meeting context" }),
    ).toHaveTextContent("Chosen client");
    expect(connect).not.toHaveBeenCalled();
  });

  it("keeps connected-app setup out of the personal-provider workspace", async () => {
    render(<App />);
    await screen.findByRole("heading", { name: "Prepare for your meeting" });
    expect(
      screen.queryByRole("button", { name: /Connect sources/ }),
    ).not.toBeInTheDocument();
  });

  it("opens the client picker when WebKit does not focus buttons on mouse-down", async () => {
    const choose = vi.spyOn(api, "chooseClientFolder").mockResolvedValue(null);
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Meeting context" }),
    );
    const add = screen.getByRole("button", { name: "Add client folder…" });
    if (fireEvent.mouseDown(add))
      fireEvent.blur(document.activeElement!, { relatedTarget: null });
    fireEvent.mouseUp(add);
    fireEvent.click(add);
    expect(choose).toHaveBeenCalledOnce();
  });

  it("supports keyboard selection and keeps the client creation action outside the listbox", async () => {
    render(<App />);
    const trigger = await screen.findByRole("button", {
      name: "Meeting context",
    });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const list = screen.getByRole("listbox", { name: "Meeting context" });
    const options = within(list).getAllByRole("option");
    expect(
      options.find((option) => option.getAttribute("aria-selected") === "true"),
    ).toHaveFocus();
    expect(
      within(list).queryByRole("button", { name: /Add client folder/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Add client folder/ }),
    ).toBeVisible();
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(options[0]).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(options[options.length - 1]).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(
      screen.queryByRole("listbox", { name: "Meeting context" }),
    ).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("moves from searchable select text to options and restores its trigger focus", async () => {
    render(<App />);
    await screen.findByRole("heading", { name: "Prepare for your meeting" });
    const trigger = screen.getByRole("button", {
      name: "Conversation language",
    });
    fireEvent.click(trigger);
    const search = screen.getByRole("textbox", { name: "Search languages" });
    const list = screen.getByRole("listbox", { name: "Conversation language" });
    expect(within(list).queryByRole("textbox")).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: "Catalan" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    const option = screen.getByRole("option", { name: "Catalan" });
    expect(option).toHaveFocus();
    fireEvent.click(option);
    await waitFor(() => expect(trigger).toHaveTextContent("Catalan"));
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    fireEvent.change(
      screen.getByRole("textbox", { name: "Search languages" }),
      { target: { value: "no such language" } },
    );
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent(
      "No matching options",
    );
    fireEvent.keyDown(
      screen.getByRole("textbox", { name: "Search languages" }),
      { key: "Escape" },
    );
    expect(trigger).toHaveFocus();
  });

  it("associates keyboard help with a viewport-safe tooltip and dismisses it with Escape", async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "General" }));
    const info = screen.getByRole("button", {
      name: "Start Listening information",
    });
    act(() => info.focus());
    const tooltip = screen.getByRole("tooltip");
    expect(info).toHaveAttribute("aria-describedby", tooltip.id);
    expect(tooltip.parentElement).toBe(document.body);
    fireEvent.mouseLeave(info.parentElement!);
    expect(screen.getByRole("tooltip")).toBeVisible();
    expect(Number.parseFloat(tooltip.style.left)).toBeGreaterThanOrEqual(12);
    fireEvent.keyDown(info, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("clears audio check results and stops capture when the selected input changes", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const unlisten = vi.fn();
    vi.mocked(listen).mockClear();
    vi.mocked(listen).mockResolvedValue(unlisten);
    vi.spyOn(api, "getInputDevices").mockResolvedValue([
      { name: "System default", isDefault: true, channels: 1 },
      { name: "Desk microphone", isDefault: false, channels: 1 },
    ]);
    vi.spyOn(api, "updateAppSettings").mockImplementation(
      async (settings) => settings,
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "General" }));
    const check = await screen.findByRole("button", { name: "Check signal" });
    await waitFor(() => expect(check).toBeEnabled());
    window.__TAURI_INTERNALS__ = { invoke };
    expect(invoke).not.toHaveBeenCalled();
    fireEvent.click(check);
    const started = invoke.mock.calls.find(
      ([name]) => name === "audio_check_start",
    )![1] as { id: string };
    const report = vi
      .mocked(listen)
      .mock.calls.find(([name]) => name === "audio-check://status")![1];
    act(() =>
      report({
        event: "audio-check://status",
        id: 1,
        payload: {
          id: started.id,
          status: "listening",
          microphoneLevel: 0.8,
          systemLevel: 0,
          message: "Listening",
        },
      }),
    );
    expect(screen.getByLabelText("Microphone signal status")).toHaveTextContent(
      "Input detected",
    );
    fireEvent.click(screen.getByRole("button", { name: "Microphone" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "Desk microphone" }),
    );
    await waitFor(() =>
      expect(
        invoke.mock.calls.find(([name]) => name === "audio_check_stop")?.[1],
      ).toEqual({ id: started.id }),
    );
    expect(screen.getByLabelText("Microphone signal status")).toHaveTextContent(
      "Not checked",
    );
    expect(
      invoke.mock.calls.filter(([name]) => name === "audio_check_start"),
    ).toHaveLength(1);
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it("lists the microphones although the output devices cannot be read, and says so", async () => {
    vi.spyOn(api, "getInputDevices").mockResolvedValue([
      { name: "System default", isDefault: true, channels: 1 },
      { name: "Desk microphone", isDefault: false, channels: 1 },
    ]);
    vi.spyOn(api, "getOutputDevices").mockRejectedValue(
      "audio device is unavailable",
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "General" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not list your output devices (audio device is unavailable).",
    );
    fireEvent.click(screen.getByRole("button", { name: "Microphone" }));
    expect(
      await screen.findByRole("option", { name: "Desk microphone" }),
    ).toBeVisible();
  });

  it("names the preferred microphone while it is unplugged", async () => {
    vi.spyOn(api, "getAppSettings").mockResolvedValue({
      ...(await api.getAppSettings()),
      selectedMicrophone: "USB microphone",
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "General" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Microphone" }),
      ).toHaveTextContent("USB microphone (disconnected)"),
    );
  });

  it("moves the volume slider at once and saves when it rests", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(api, "getAppSettings").mockResolvedValue({
      ...(await api.getAppSettings()),
      audioFeedback: true,
    });
    let finish!: () => void;
    const save = vi
      .spyOn(api, "updateAppSettings")
      .mockImplementation(async (settings) => settings)
      .mockImplementationOnce(
        (settings) =>
          new Promise((resolve) => {
            finish = () => resolve(settings);
          }),
      );
    const lastSaved = () => save.mock.lastCall?.[0].audioFeedbackVolume;
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "General" }));
    const slider = screen.getByRole("slider", { name: "Volume" });
    const move = (value: string) =>
      fireEvent.change(slider, { target: { value } });
    for (const value of ["0.55", "0.6", "0.65"]) move(value);
    expect(slider).toHaveValue("0.65");
    expect(save).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(save).toHaveBeenCalledTimes(1);
    expect(lastSaved()).toBe(0.65);

    expect(slider).toBeEnabled();
    move("0.7");
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect(slider).toHaveValue("0.7");
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(save).toHaveBeenCalledTimes(2);
    expect(lastSaved()).toBe(0.7);

    move("0.2");
    fireEvent.click(screen.getByRole("button", { name: "About" }));
    expect(save).toHaveBeenCalledTimes(3);
    expect(lastSaved()).toBe(0.2);
  });

  it("disables setting switches while their save is pending", async () => {
    const settings = await api.getAppSettings();
    let finish!: (value: typeof settings) => void;
    vi.spyOn(api, "updateAppSettings").mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "General" }));
    const toggle = screen.getByRole("switch", { name: "Microphone only" });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeDisabled());
    await act(async () => {
      finish({ ...settings, microphoneOnly: !settings.microphoneOnly });
    });
    await waitFor(() => expect(toggle).toBeEnabled());
  });

  it("reports a recording playback failure and leaves playback available to retry", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockRejectedValueOnce(
      new Error("Playback unavailable"),
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "History" }));
    const play = await screen.findByRole("button", { name: "Play recording" });
    fireEvent.click(play);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not play this recording",
    );
    expect(play).toBeEnabled();
    expect(
      screen.getByRole("heading", { name: "Meeting history", level: 1 }),
    ).toBeVisible();
  });
});
