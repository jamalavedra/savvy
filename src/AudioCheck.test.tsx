import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import AudioCheck from "./AudioCheck";
import * as api from "./lib/api";
import type { ManagedAccount } from "./types";
import { listen } from "@tauri-apps/api/event";
const CHECK_ONE = "00000000-0000-4000-8000-000000000001";
const CHECK_TWO = "00000000-0000-4000-8000-000000000002";
beforeEach(() => {
  vi.spyOn(crypto, "randomUUID")
    .mockReset()
    .mockReturnValueOnce(CHECK_ONE)
    .mockReturnValue(CHECK_TWO);
  native.invoke.mockReset().mockResolvedValue(CHECK_ONE);
});
const native = vi.hoisted(() => ({
  invoke: vi.fn().mockResolvedValue("check-1"),
  listener: undefined as undefined | ((event: { payload: unknown }) => void),
  unlisten: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name, callback) => {
    native.listener = callback;
    return native.unlisten;
  }),
}));
it("requires an explicit start, keeps signal separate from transcription, and stops on navigation", async () => {
  const { unmount } = render(<AudioCheck managed microphoneOnly />);
  const signal = await screen.findByRole("button", { name: "Check signal" });
  await waitFor(() => expect(signal).toBeEnabled());
  expect(native.invoke).not.toHaveBeenCalled();
  fireEvent.click(signal);
  expect(native.invoke).toHaveBeenCalledWith("audio_check_start", {
    transcribe: false,
    id: CHECK_ONE,
  });
  act(() =>
    native.listener?.({
      payload: {
        id: CHECK_ONE,
        status: "listening",
        microphoneLevel: 0.8,
        systemLevel: 0,
        message: "",
      },
    }),
  );
  expect(
    screen.queryByText(/real transcript was received/i),
  ).not.toBeInTheDocument();
  act(() =>
    native.listener?.({
      payload: {
        id: CHECK_ONE,
        status: "finished",
        microphoneLevel: 0,
        systemLevel: 0,
        message: "Transcription has not been tested.",
      },
    }),
  );
  expect(screen.getByRole("status")).toHaveTextContent(
    "Transcription has not been tested",
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Start transcription test" }),
  );
  expect(native.invoke).toHaveBeenLastCalledWith("audio_check_start", {
    transcribe: true,
    id: CHECK_TWO,
  });
  unmount();
  await act(async () => {});
  expect(native.invoke).toHaveBeenCalledWith("audio_check_stop", {
    id: CHECK_TWO,
  });
  expect(native.unlisten).toHaveBeenCalled();
});

it("cancels a native check whose start completes after navigation", async () => {
  let completeStart!: (id: string) => void;
  native.invoke.mockImplementation((command: string) =>
    command === "audio_check_start"
      ? new Promise<string>((resolve) => {
          completeStart = resolve;
        })
      : Promise.resolve(),
  );
  const { unmount } = render(<AudioCheck managed microphoneOnly />);
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Check signal" }));
  unmount();
  native.invoke.mockClear();
  await act(async () => completeStart("late-check"));
  expect(native.invoke).toHaveBeenCalledWith("audio_check_stop", {
    id: CHECK_ONE,
  });
});

it("honors Stop while the native start command is still pending", async () => {
  let completeStart!: (id: string) => void;
  native.invoke.mockImplementation((command: string) =>
    command === "audio_check_start"
      ? new Promise<string>((resolve) => {
          completeStart = resolve;
        })
      : Promise.resolve(),
  );
  const { unmount } = render(<AudioCheck managed microphoneOnly />);
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Check signal" }));
  fireEvent.click(screen.getByRole("button", { name: "Stop check" }));
  native.invoke.mockClear();
  await act(async () => completeStart("stopped-before-ready"));
  expect(native.invoke).toHaveBeenCalledWith("audio_check_stop", {
    id: CHECK_ONE,
  });
  unmount();
});

it("ignores completion events from an earlier audio check", async () => {
  const { unmount } = render(<AudioCheck managed microphoneOnly />);
  await act(async () => {});
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Check signal" }));
  });
  act(() =>
    native.listener?.({
      payload: {
        id: "previous-check",
        status: "passed",
        microphoneLevel: 0,
        systemLevel: 0,
        message: "A real transcript was received.",
      },
    }),
  );
  expect(screen.getByRole("status")).not.toHaveTextContent(
    "A real transcript was received.",
  );
  expect(
    screen.getByRole("button", { name: "Stop check" }),
  ).toBeInTheDocument();
  unmount();
});

it("shows only the current returned transcript and finishes setup explicitly", async () => {
  const finish = vi.fn();
  render(<AudioCheck managed microphoneOnly onComplete={finish} />);
  await act(async () => {});
  fireEvent.click(
    screen.getByRole("button", { name: "Start transcription test" }),
  );
  act(() =>
    native.listener?.({
      payload: {
        id: CHECK_ONE,
        status: "passed",
        microphoneLevel: 0,
        systemLevel: 0,
        message: "A real transcript was received.",
        transcript: "Actual supplier words <script>",
      },
    }),
  );
  expect(
    screen.getByRole("region", { name: "Test transcript" }),
  ).toHaveTextContent("Actual supplier words <script>");
  expect(finish).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
  expect(finish).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Test again" }));
  expect(
    screen.queryByRole("region", { name: "Test transcript" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Finish setup" }),
  ).not.toBeInTheDocument();
});

it("distinguishes each detected source from silence and resets evidence on retry", async () => {
  render(<AudioCheck managed microphoneOnly={false} />);
  await act(async () => {});
  const mic = screen.getByLabelText("Microphone signal status");
  const system = screen.getByLabelText("System audio signal status");
  expect(mic).toHaveTextContent("Not checked");
  fireEvent.click(screen.getByRole("button", { name: "Check signal" }));
  const emit = (
    id: string,
    status: string,
    microphoneLevel: number,
    systemLevel: number,
  ) =>
    act(() =>
      native.listener?.({
        payload: { id, status, microphoneLevel, systemLevel, message: "" },
      }),
    );
  emit("stale-check", "listening", 1, 1);
  expect(mic).toHaveTextContent("No signal detected yet");
  emit(CHECK_ONE, "listening", 0, 0);
  expect(system).toHaveTextContent("No signal detected yet");
  emit(CHECK_ONE, "listening", 0.2, 0);
  expect(mic).toHaveTextContent(
    "Input detected. This does not test transcription.",
  );
  expect(system).toHaveTextContent("No signal detected yet");
  emit(CHECK_ONE, "finished", 0, 0);
  expect(mic).toHaveTextContent("Input detected");
  expect(system).toHaveTextContent("Check your input and permissions");
  expect(
    screen.queryByRole("button", { name: "Finish setup" }),
  ).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Check signal" }));
  expect(mic).toHaveTextContent("No signal detected yet");
  emit(CHECK_TWO, "listening", Number.NaN, 0.3);
  expect(mic).toHaveTextContent("No signal detected yet");
  expect(system).toHaveTextContent("Input detected");
});

it("saves microphone selection before capture and keeps the previous choice on failure", async () => {
  const settings = await api.getAppSettings();
  const devices = vi.spyOn(api, "getInputDevices").mockResolvedValue([
    { name: "System default", isDefault: true, channels: 1 },
    { name: "Built-in", isDefault: false, channels: 1 },
    { name: "USB", isDefault: false, channels: 2 },
  ]);
  const read = vi.spyOn(api, "getAppSettings").mockResolvedValue({
    ...settings,
    selectedMicrophone: null,
    selectedChannel: null,
  });
  let complete!: (value: typeof settings) => void;
  const save = vi.spyOn(api, "updateAppSettings").mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const { unmount } = render(
    <AudioCheck managed microphoneOnly configureInput onComplete={vi.fn()} />,
  );
  await act(async () => {});
  const mic = screen.getByRole("button", { name: "Microphone" });
  fireEvent.click(screen.getByRole("button", { name: "Check signal" }));
  act(() =>
    native.listener?.({
      payload: {
        id: CHECK_ONE,
        status: "listening",
        microphoneLevel: 0.5,
        systemLevel: 0,
        message: "",
      },
    }),
  );
  act(() =>
    native.listener?.({
      payload: {
        id: CHECK_ONE,
        status: "finished",
        microphoneLevel: 0,
        systemLevel: 0,
        message: "",
      },
    }),
  );
  expect(screen.getByLabelText("Microphone signal status")).toHaveTextContent(
    "Input detected",
  );
  native.invoke.mockClear();

  fireEvent.click(mic);
  expect(
    screen.getAllByRole("option").map((option) => option.textContent),
  ).toEqual(["System default", "Built-in", "USB"]);
  fireEvent.click(screen.getByRole("option", { name: "USB" }));
  await act(async () => {});
  expect(save).toHaveBeenCalledWith({
    ...settings,
    selectedMicrophone: "USB",
    selectedChannel: null,
  });
  expect(mic).toHaveTextContent("System default");
  expect(screen.getByRole("button", { name: "Explore Savvy" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Check signal" })).toBeDisabled();
  expect(native.invoke).not.toHaveBeenCalledWith(
    "audio_check_start",
    expect.anything(),
  );
  await act(async () =>
    complete({ ...settings, selectedMicrophone: "USB", selectedChannel: null }),
  );
  expect(mic).toHaveTextContent("USB");
  expect(screen.getByLabelText("Microphone signal status")).toHaveTextContent(
    "Not checked",
  );
  fireEvent.click(screen.getByText("Input options"));
  expect(screen.getByRole("button", { name: "Input channel" })).toBeVisible();
  save.mockRejectedValueOnce(new Error("Cannot save input"));
  fireEvent.click(mic);
  fireEvent.click(screen.getByRole("option", { name: "Built-in" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Cannot save input",
  );
  expect(mic).toHaveTextContent("USB");
  fireEvent.click(screen.getByRole("button", { name: "Check signal" }));
  expect(mic).toBeDisabled();
  unmount();
  devices.mockRestore();
  read.mockRestore();
  save.mockRestore();
});

it("asks for a microphone when the computer has none", async () => {
  // The native list starts with the system default even without any device.
  const systemDefault = {
    name: "System default",
    isDefault: true,
    channels: 1,
  };
  const devices = vi
    .spyOn(api, "getInputDevices")
    .mockResolvedValue([systemDefault]);
  onTestFinished(() => devices.mockRestore());
  render(<AudioCheck managed microphoneOnly configureInput />);
  expect(await screen.findByText(/^No microphones found/)).toBeVisible();
  devices.mockResolvedValue([
    systemDefault,
    { name: "USB", isDefault: false, channels: 1 },
  ]);
  fireEvent.click(screen.getByText("Input options"));
  await act(async () =>
    fireEvent.click(
      screen.getByRole("button", { name: "Refresh microphones" }),
    ),
  );
  expect(screen.queryByText(/^No microphones found/)).not.toBeInTheDocument();
});

it.each([false, true])(
  "advances only after input and waits for signal cleanup (microphoneOnly=%s)",
  async (microphoneOnly) => {
    render(
      <AudioCheck
        managed
        microphoneOnly={microphoneOnly}
        configureInput
        onComplete={vi.fn()}
      />,
    );
    await act(async () => {});
    expect(
      screen.getByRole("heading", { name: "Check your microphone" }),
    ).toHaveFocus();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "Start transcription test" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Check signal" }));
    const emit = (status: string, mic: number, system: number) =>
      act(() =>
        native.listener?.({
          payload: {
            id: CHECK_ONE,
            status,
            microphoneLevel: mic,
            systemLevel: system,
            message: "",
          },
        }),
      );
    emit("listening", 0.3, 0);
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    if (!microphoneOnly) {
      expect(
        screen.getByRole("heading", { name: "Check meeting audio" }),
      ).toHaveFocus();
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
      expect(
        screen.queryByLabelText("Microphone signal status"),
      ).not.toBeInTheDocument();
      emit("listening", 0, 0.2);
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    }
    expect(native.invoke).toHaveBeenLastCalledWith("audio_check_stop", {
      id: CHECK_ONE,
    });
    expect(
      screen.getByRole("heading", { name: "Check transcription" }),
    ).toHaveFocus();
    expect(
      screen.getByRole("button", { name: "Start transcription test" }),
    ).toBeDisabled();
    emit("cancelled", 0, 0);
    expect(
      screen.getByRole("button", { name: "Start transcription test" }),
    ).toBeEnabled();
    expect(native.invoke).not.toHaveBeenCalledWith("audio_check_start", {
      id: CHECK_TWO,
      transcribe: true,
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Start transcription test" }),
    );
    expect(native.invoke).toHaveBeenLastCalledWith("audio_check_start", {
      id: CHECK_TWO,
      transcribe: true,
    });
  },
);

it("recovers from a failed event subscription without starting capture", async () => {
  vi.mocked(listen).mockRejectedValueOnce(
    new Error("event bridge unavailable"),
  );
  render(<AudioCheck managed microphoneOnly />);
  expect(
    await screen.findByRole("button", { name: "Reconnect audio checks" }),
  ).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent(
    "event bridge unavailable",
  );
  expect(screen.getByRole("button", { name: "Check signal" })).toBeDisabled();
  fireEvent.click(
    screen.getByRole("button", { name: "Reconnect audio checks" }),
  );
  await act(async () => {});
  expect(
    screen.queryByRole("button", { name: "Reconnect audio checks" }),
  ).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Check signal" })).toBeEnabled();
  expect(screen.getByRole("status")).toHaveTextContent(
    "Audio has not been checked",
  );
  expect(native.invoke).not.toHaveBeenCalled();
});

it("opens either audio permission pane without claiming a successful check", async () => {
  window.__TAURI_INTERNALS__ = {};
  try {
    render(<AudioCheck managed microphoneOnly={false} />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Check signal" }));
    act(() =>
      native.listener?.({
        payload: {
          id: CHECK_ONE,
          status: "failed",
          microphoneLevel: 0,
          systemLevel: 0,
          message: "Capture unavailable",
        },
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Open meeting audio settings" }),
    );
    expect(native.invoke).toHaveBeenLastCalledWith("open_audio_settings", {
      system: true,
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Open microphone settings" }),
    );
    expect(native.invoke).toHaveBeenLastCalledWith("open_audio_settings", {
      system: false,
    });
    expect(screen.getByRole("status")).toHaveTextContent("Capture unavailable");
  } finally {
    delete window.__TAURI_INTERNALS__;
  }
});

it.each([
  ["Check signal", 0, "macos"],
  ["Check signal", 0, "windows"],
  ["Check signal", 0.3, "macos"],
  // This one only asks the customer to speak, so silent meeting audio is fine.
  ["Start transcription test", 0.3, "macos"],
])(
  "offers permission recovery after an undetected signal, %s with level %s on %s",
  async (name, microphoneLevel, platform) => {
    window.__TAURI_INTERNALS__ = {};
    document.documentElement.dataset.platform = platform;
    try {
      render(<AudioCheck managed microphoneOnly={name === "Check signal"} />);
      await act(async () => {});
      fireEvent.click(screen.getByRole("button", { name }));
      for (const status of ["listening", "finished"]) {
        act(() =>
          native.listener?.({
            payload: {
              id: CHECK_ONE,
              status,
              microphoneLevel: status === "listening" ? microphoneLevel : 0,
              systemLevel: 0,
              message:
                "Signal check finished. Transcription has not been tested.",
            },
          }),
        );
      }
      const recovery = screen.queryByRole("button", {
        name: "Open microphone settings",
      });
      if (microphoneLevel === 0) {
        expect(recovery).toBeEnabled();
        const settings =
          platform === "windows" ? "Windows Settings" : "System Settings";
        expect(
          screen.getAllByText(new RegExp(`permissions in ${settings}, then`)),
        ).toHaveLength(2);
        fireEvent.click(recovery!);
        expect(native.invoke).toHaveBeenLastCalledWith("open_audio_settings", {
          system: false,
        });
      } else {
        expect(recovery).toBeNull();
      }
      expect(screen.queryByLabelText("Test transcript")).toBeNull();
      expect(screen.queryByRole("button", { name: "Stop check" })).toBeNull();
    } finally {
      delete document.documentElement.dataset.platform;
      delete window.__TAURI_INTERNALS__;
    }
  },
);

it("blames permissions in setup only for the source that was tested", async () => {
  render(<AudioCheck managed={false} microphoneOnly={false} configureInput />);
  await act(async () => {});
  window.__TAURI_INTERNALS__ = {};
  onTestFinished(() => {
    delete window.__TAURI_INTERNALS__;
  });
  const recovery = () =>
    screen.queryByRole("button", { name: "Open microphone settings" });
  fireEvent.click(screen.getByRole("button", { name: "Check signal" }));
  emitCheck(CHECK_ONE, { status: "listening", systemLevel: 0 });
  emitCheck(CHECK_ONE, { status: "finished" });
  expect(screen.getByLabelText("Microphone signal status")).toHaveTextContent(
    "Input detected",
  );
  expect(recovery()).toBeNull();

  // Nobody was asked to play a sound yet.
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  const system = screen.getByLabelText("System audio signal status");
  expect(system).toHaveTextContent("Not checked");
  expect(recovery()).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Check signal" }));
  emitCheck(CHECK_TWO, { status: "finished" });
  expect(system).toHaveTextContent("No signal detected");
  expect(recovery()).toBeVisible();
});

it.each(["Check signal", "Start transcription test"])(
  "shows permission recovery when %s is refused before capture starts",
  async (name) => {
    window.__TAURI_INTERNALS__ = {};
    try {
      native.invoke.mockRejectedValueOnce(
        "Allow Savvy microphone access in System Settings, then quit and reopen Savvy before checking audio again.",
      );
      render(<AudioCheck managed microphoneOnly />);
      await act(async () => {});
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name })),
      );
      expect(screen.getByRole("status")).toHaveTextContent(
        "Allow Savvy microphone access",
      );
      expect(screen.getByRole("status")).toHaveTextContent("quit and reopen");
      expect(
        screen.getByRole("button", { name: "Open microphone settings" }),
      ).toBeEnabled();
      expect(screen.queryByRole("button", { name: "Stop check" })).toBeNull();
      expect(screen.queryByLabelText("Test transcript")).toBeNull();
      expect(native.invoke).toHaveBeenCalledTimes(1);
    } finally {
      delete window.__TAURI_INTERNALS__;
    }
  },
);

it("removes a subscription that completes after navigation exactly once", async () => {
  let complete!: (remove: () => void) => void;
  vi.mocked(listen).mockImplementationOnce(
    () =>
      new Promise<() => void>((resolve) => {
        complete = resolve;
      }),
  );
  const remove = vi.fn();
  const { unmount } = render(<AudioCheck managed microphoneOnly />);
  unmount();
  await act(async () => complete(remove));
  expect(remove).toHaveBeenCalledOnce();
});

it("groups labeled local meters separately from provider consent and shows instructions only while checking", async () => {
  render(<AudioCheck managed microphoneOnly={false} />);
  await act(async () => {});
  const card = screen.getByRole("region", { name: "Audio checks" });
  expect(
    within(card).getByRole("heading", { name: "Local signal" }),
  ).toBeVisible();
  expect(
    within(card).getByRole("heading", { name: "Provider transcription" }),
  ).toBeVisible();
  expect(
    screen.getByRole("meter", { name: "Microphone signal" }),
  ).toHaveAttribute("value", "0");
  expect(
    screen.getByRole("meter", { name: "System audio signal" }),
  ).toHaveAttribute("value", "0");
  expect(screen.getByText("Up to 30 seconds")).toBeVisible();
  expect(
    screen.getByText(/This sends audio to your selected provider/),
  ).toHaveTextContent("uses your managed meeting allowance");
  expect(
    screen.queryByText("Say: I am ready for my meeting."),
  ).not.toBeInTheDocument();
  expect(native.invoke).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: "Start transcription test" }),
  );
  expect(screen.getByText("Say: I am ready for my meeting.")).toBeVisible();
});

it("keeps signal meter values finite and within their advertised range", async () => {
  render(<AudioCheck managed microphoneOnly={false} />);
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Check signal" }));
  act(() =>
    native.listener?.({
      payload: {
        id: CHECK_ONE,
        status: "listening",
        microphoneLevel: Number.NaN,
        systemLevel: 2,
        message: "",
      },
    }),
  );
  expect(
    screen.getByRole("meter", { name: "Microphone signal" }),
  ).toHaveAttribute("value", "0");
  expect(
    screen.getByRole("meter", { name: "System audio signal" }),
  ).toHaveAttribute("value", "1");
  act(() =>
    native.listener?.({
      payload: {
        id: CHECK_ONE,
        status: "listening",
        microphoneLevel: -0.4,
        systemLevel: 0.25,
        message: "",
      },
    }),
  );
  expect(
    screen.getByRole("meter", { name: "Microphone signal" }),
  ).toHaveAttribute("value", "0");
  expect(
    screen.getByRole("meter", { name: "System audio signal" }),
  ).toHaveAttribute("value", "0.25");
});

const noTime = {
  meetingMsAvailable: 0,
  organizationAllowance: null,
} as ManagedAccount;
const withTime = { ...noTime, meetingMsAvailable: 36_000_000 };

function emitCheck(
  id: string,
  payload: { status: string; message?: string; systemLevel?: number },
) {
  act(() =>
    native.listener?.({
      payload: {
        id,
        microphoneLevel: 0.3,
        systemLevel: 0.2,
        message: "",
        ...payload,
      },
    }),
  );
}

/** Passes the signal checks of a setup whose service answers with this balance. */
async function reachLastStep(
  answer: () => Promise<ManagedAccount | null>,
  managed = true,
) {
  const read = vi.spyOn(api, "managedAccount").mockImplementation(answer);
  onTestFinished(() => read.mockRestore());
  const finish = vi.fn();
  render(
    <AudioCheck
      managed={managed}
      microphoneOnly={false}
      configureInput
      onComplete={finish}
    />,
  );
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Check signal" }));
  emitCheck(CHECK_ONE, { status: "listening" });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "Continue" })),
  );
  emitCheck(CHECK_ONE, { status: "cancelled" });
  return finish;
}

it("finishes setup without a transcription test when no meeting time is left", async () => {
  const finish = await reachLastStep(async () => noTime);
  expect(
    screen.getByRole("heading", { name: "Check transcription later" }),
  ).toHaveFocus();
  expect(screen.getByText(/needs meeting time/)).toHaveTextContent(
    "run it from General",
  );
  expect(
    screen.getAllByRole("button").map((button) => button.textContent),
  ).toEqual(["Finish setup", "Choose a different input"]);
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
  expect(finish).toHaveBeenCalledOnce();
});

it.each<[string, () => Promise<ManagedAccount | null>, boolean?]>([
  ["meeting time is left", async () => withTime],
  [
    "a team seat has meeting time",
    async () => ({
      ...noTime,
      organizationAllowance: {
        totalMs: 36_000_000,
        usedMs: 0,
        reservedMs: 0,
        totalBriefs: 20,
        usedBriefs: 0,
        reservedBriefs: 0,
      },
    }),
  ],
  ["the customer uses their own providers", async () => noTime, false],
  [
    "a payment settles during the signal checks",
    vi.fn(async () => withTime).mockResolvedValueOnce(noTime),
  ],
  ["the service cannot be reached", () => Promise.reject(new Error("offline"))],
  ["the balance is missing", async () => ({}) as ManagedAccount],
  ["nobody is signed in", async () => null],
  ["the balance is still loading", () => new Promise(() => {})],
])(
  "keeps the transcription test in setup when %s",
  async (_, answer, managed) => {
    await reachLastStep(answer, managed);
    expect(
      screen.getByRole("heading", { name: "Check transcription" }),
    ).toHaveFocus();
    expect(
      screen.getByRole("button", { name: "Start transcription test" }),
    ).toBeEnabled();
  },
);

it("brings the transcription test back when the customer returns with a plan", async () => {
  await reachLastStep(async () => noTime);
  const answers: ((account: ManagedAccount) => void)[] = [];
  vi.mocked(api.managedAccount).mockImplementation(
    () => new Promise((resolve) => answers.push(resolve)),
  );
  screen.getByRole("button", { name: "Finish setup" }).focus();
  fireEvent.focus(window);
  fireEvent.focus(window);
  await act(async () => answers[1](withTime));
  // The first answer was asked for before the payment and arrives last.
  await act(async () => answers[0](noTime));
  expect(
    screen.getByRole("heading", { name: "Check transcription" }),
  ).toHaveFocus();
  expect(
    screen.getByRole("button", { name: "Start transcription test" }),
  ).toBeEnabled();
});

it("leaves a transcription test on screen once it has started", async () => {
  await reachLastStep(() => Promise.reject(new Error("offline")));
  fireEvent.click(
    screen.getByRole("button", { name: "Start transcription test" }),
  );
  vi.mocked(api.managedAccount).mockResolvedValue(noTime);
  await act(async () => fireEvent.focus(window));
  expect(screen.getByRole("button", { name: "Stop check" })).toBeEnabled();
});

it.each([
  "quota_exhausted: no meeting time remains; buy an hours pack to continue",
  "quota_exhausted: no meeting time remains on your organization seat",
  "transcription failed: quota_exhausted",
])(
  "explains missing meeting time instead of blaming permissions (%s)",
  async (message) => {
    window.__TAURI_INTERNALS__ = {};
    onTestFinished(() => {
      delete window.__TAURI_INTERNALS__;
    });
    const { rerender } = render(<AudioCheck managed microphoneOnly />);
    await act(async () => {});
    fireEvent.click(
      screen.getByRole("button", { name: "Start transcription test" }),
    );
    emitCheck(CHECK_ONE, { status: "failed", message });
    expect(screen.getByRole("status")).toHaveTextContent(
      /needs meeting time, and none is left\. Check your balance in Account\.$/,
    );
    expect(screen.queryByText(/quit and reopen Savvy/)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Start transcription test" }),
    ).toBeEnabled();
    // Own providers have no meeting time that could run out.
    rerender(<AudioCheck managed={false} microphoneOnly />);
    expect(screen.getByRole("status")).toHaveTextContent(message);
    expect(screen.getByText(/quit and reopen Savvy/)).toBeVisible();
  },
);
