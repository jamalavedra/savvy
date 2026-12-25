import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import ConnectedSources from "./ConnectedSources";
import * as api from "./lib/api";
import type { ClientWorkspace, SourceRecord } from "./types";

afterEach(() => vi.restoreAllMocks());

it("connects, searches, and explicitly attaches a record to the current client", async () => {
  const client: ClientWorkspace = {
    id: "client-1",
    name: "Acme",
    folderPath: "/tmp/acme",
    indexStatus: "ready",
    documentCount: 0,
    lastIndexedAt: null,
    activeBriefId: null,
    excludedPaths: [],
    connectedSources: [],
  };
  const record: SourceRecord = {
    provider: "salesforce",
    kind: "account",
    accountId: "account-1",
    recordId: "record-1",
    title: "Acme",
    url: "https://example.test/acme",
    modifiedAt: null,
  };
  const connections = vi
    .spyOn(api, "sourceConnections")
    .mockResolvedValueOnce([
      { provider: "salesforce", accountId: null, connected: false },
    ])
    .mockResolvedValueOnce([
      { provider: "salesforce", accountId: null, connected: false },
    ])
    .mockResolvedValue([
      { provider: "salesforce", accountId: "account-1", connected: true },
    ]);
  const connect = vi
    .spyOn(api, "sourceConnect")
    .mockResolvedValue("https://connect.example.test/link");
  const search = vi
    .spyOn(api, "sourceSearch")
    .mockResolvedValue({ records: [record], nextCursor: null });
  const attach = vi.spyOn(api, "attachConnectedSource").mockResolvedValue({
    ...client,
    connectedSources: [
      {
        ...record,
        relativePath: "savvy-source-acme.md",
        contentHash: "hash",
        refreshedAt: "2026-10-16T00:00:00Z",
      },
    ],
  });
  const changed = vi.fn();
  render(
    <ConnectedSources
      client={client}
      disabled={false}
      refreshes={[]}
      onClientChange={changed}
    />,
  );
  await screen.findByRole("button", { name: "Connect" });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await waitFor(() => expect(connect).toHaveBeenCalledWith("salesforce"));
  expect(await screen.findByLabelText("Connection link")).toHaveValue(
    "https://connect.example.test/link",
  );
  await waitFor(() => expect(connections).toHaveBeenCalledTimes(2));
  fireEvent(window, new Event("focus"));
  await screen.findByRole("button", { name: "Disconnect" });
  fireEvent.change(screen.getByRole("textbox", { name: "Search records" }), {
    target: { value: "Acme" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await waitFor(() =>
    expect(search).toHaveBeenCalledWith(
      "salesforce",
      "account",
      "account-1",
      "Acme",
      undefined,
    ),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Attach Acme" }));
  await waitFor(() => expect(attach).toHaveBeenCalledWith(client.id, record));
  expect(changed).toHaveBeenCalledWith(
    expect.objectContaining({
      id: client.id,
      connectedSources: [
        expect.objectContaining({ recordId: record.recordId }),
      ],
    }),
  );
  expect(connections).toHaveBeenCalled();
});

it("explains how to replace a selection after reconnecting", async () => {
  vi.spyOn(api, "sourceConnections").mockResolvedValue([
    { provider: "notion", accountId: "new-account", connected: true },
  ]);
  render(
    <ConnectedSources
      client={{
        id: "client-1",
        name: "Acme",
        folderPath: "/tmp/acme",
        indexStatus: "ready",
        documentCount: 1,
        lastIndexedAt: null,
        activeBriefId: null,
        excludedPaths: [],
        connectedSources: [
          {
            provider: "notion",
            kind: "page",
            accountId: "old-account",
            recordId: "page-1",
            title: "Acme page",
            url: "https://notion.so/page-1",
            modifiedAt: null,
            relativePath: "savvy-source-notion-old.md",
            contentHash: "hash",
            refreshedAt: "2026-10-18T00:00:00Z",
          },
        ],
      }}
      disabled={false}
      refreshes={[
        {
          provider: "notion",
          kind: "page",
          accountId: "old-account",
          recordId: "page-1",
          title: "Acme page",
          relativePath: "savvy-source-notion-old.md",
          status: "failed",
          refreshedAt: "2026-10-18T00:00:00Z",
          savedCopyAvailable: true,
          error: "sign_in_required: connected account is no longer available",
        },
      ]}
      onClientChange={vi.fn()}
    />,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "search and attach the record again",
  );
});

it("blocks repeated and disabled form submissions and announces empty searches", async () => {
  vi.spyOn(api, "sourceConnections").mockResolvedValue([
    { provider: "salesforce", accountId: "account-1", connected: true },
  ]);
  let finish!: (result: { records: SourceRecord[]; nextCursor: null }) => void;
  const search = vi.spyOn(api, "sourceSearch").mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const props = {
    client: {
      id: "client-1",
      name: "Acme",
      folderPath: "/tmp/acme",
      indexStatus: "ready",
      documentCount: 0,
      lastIndexedAt: null,
      activeBriefId: null,
      excludedPaths: [],
      connectedSources: [],
    } as ClientWorkspace,
    disabled: false,
    refreshes: [],
    onClientChange: vi.fn(),
  };
  const view = render(<ConnectedSources {...props} />);
  const input = await screen.findByRole("textbox", { name: "Search records" });
  fireEvent.change(input, { target: { value: "Acme" } });
  const form = input.closest("form")!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(search).toHaveBeenCalledOnce();
  expect(input).toBeDisabled();
  expect(await screen.findByText("Searching records…")).toHaveAttribute(
    "role",
    "status",
  );
  finish({ records: [], nextCursor: null });
  expect(
    await screen.findByText("No records found. Try another search."),
  ).toHaveAttribute("role", "status");
  view.rerender(<ConnectedSources {...props} disabled />);
  expect(input).toBeDisabled();
  fireEvent.submit(form);
  expect(search).toHaveBeenCalledOnce();
});

it("omits Gong from new connections while retaining an existing selection", async () => {
  vi.spyOn(api, "sourceConnections").mockResolvedValue([]);
  const source = {
    provider: "gong",
    kind: "call",
    accountId: "old-account",
    recordId: "call-1",
    title: "Saved Gong call",
    url: "https://app.gong.io/call?id=call-1",
    modifiedAt: null,
    relativePath: "savvy-source-gong-old.md",
    contentHash: "hash",
    refreshedAt: "2026-10-18T00:00:00Z",
  };
  const client: ClientWorkspace = {
    id: "client-1",
    name: "Acme",
    folderPath: "/tmp/acme",
    indexStatus: "ready",
    documentCount: 1,
    lastIndexedAt: null,
    activeBriefId: null,
    excludedPaths: [],
    connectedSources: [source],
  };
  const remove = vi
    .spyOn(api, "removeConnectedSource")
    .mockResolvedValue({ ...client, connectedSources: [] });
  render(
    <ConnectedSources
      client={client}
      disabled={false}
      refreshes={[]}
      onClientChange={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "App" }));
  expect(
    screen.queryByRole("option", { name: "Gong" }),
  ).not.toBeInTheDocument();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.getByText("Saved Gong call")).toBeVisible();
  fireEvent.click(
    screen.getByRole("button", { name: "Remove selection Saved Gong call" }),
  );
  await waitFor(() => expect(remove).toHaveBeenCalledWith(client.id, source));
});

it("uses the shared chooser to switch apps and reset the available record type", async () => {
  vi.spyOn(api, "sourceConnections").mockResolvedValue([]);
  const client = (await api.getDashboard()).clients[0];
  render(
    <ConnectedSources
      client={client}
      disabled={false}
      refreshes={[]}
      onClientChange={vi.fn()}
    />,
  );
  const app = screen.getByRole("button", { name: "App" });
  fireEvent.click(app);
  fireEvent.click(screen.getByRole("option", { name: "HubSpot" }));
  expect(app).toHaveTextContent("HubSpot");
  const kind = screen.getByRole("button", { name: "Record type" });
  expect(kind).toHaveTextContent("Company");
  fireEvent.click(kind);
  fireEvent.click(screen.getByRole("option", { name: "Note" }));
  expect(kind).toHaveTextContent("Note");
  fireEvent.click(app);
  fireEvent.click(screen.getByRole("option", { name: "Gmail" }));
  expect(kind).toHaveTextContent("Thread");
});

it("drops the pagination cursor when the query changes", async () => {
  vi.spyOn(api, "sourceConnections").mockResolvedValue([
    { provider: "salesforce", accountId: "account-1", connected: true },
  ]);
  const record: SourceRecord = {
    provider: "salesforce",
    kind: "account",
    accountId: "account-1",
    recordId: "record-1",
    title: "Acme",
    url: "https://example.test/acme",
    modifiedAt: null,
  };
  const search = vi
    .spyOn(api, "sourceSearch")
    .mockResolvedValue({ records: [record], nextCursor: "page-2" });
  render(
    <ConnectedSources
      client={
        {
          id: "client-1",
          name: "Acme",
          folderPath: "/tmp/acme",
          indexStatus: "ready",
          documentCount: 0,
          lastIndexedAt: null,
          activeBriefId: null,
          excludedPaths: [],
          connectedSources: [],
        } as ClientWorkspace
      }
      disabled={false}
      refreshes={[]}
      onClientChange={vi.fn()}
    />,
  );
  const input = await screen.findByRole("textbox", { name: "Search records" });
  fireEvent.change(input, { target: { value: "Acme" } });
  fireEvent.submit(input.closest("form")!);
  const more = await screen.findByRole("button", { name: "More results" });
  fireEvent.click(more);
  await waitFor(() => expect(search).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(more).toBeEnabled());
  expect(screen.getAllByRole("button", { name: "Attach Acme" })).toHaveLength(
    1,
  );
  fireEvent.change(input, { target: { value: "Beta" } });
  expect(
    screen.queryByRole("button", { name: "More results" }),
  ).not.toBeInTheDocument();
  fireEvent.submit(input.closest("form")!);
  await waitFor(() => expect(search).toHaveBeenCalledTimes(3));
  expect(search).toHaveBeenLastCalledWith(
    "salesforce",
    "account",
    "account-1",
    "Beta",
    undefined,
  );
});

it.each(["Disconnect is pressed", "the connection expires"])(
  "drops the results of an account when %s",
  async (reason) => {
    const connection = (accountId: string | null) => [
      { provider: "salesforce", accountId, connected: accountId !== null },
    ];
    const connections = vi
      .spyOn(api, "sourceConnections")
      .mockResolvedValue(connection("account-1"));
    vi.spyOn(api, "sourceDisconnect").mockResolvedValue();
    vi.spyOn(api, "sourceSearch").mockResolvedValue({
      records: [],
      nextCursor: "page-2",
    });
    render(
      <ConnectedSources
        client={(await api.getDashboard()).clients[0]}
        disabled={false}
        refreshes={[]}
        onClientChange={vi.fn()}
      />,
    );
    const input = await screen.findByRole("textbox", {
      name: "Search records",
    });
    fireEvent.change(input, { target: { value: "Acme" } });
    fireEvent.submit(input.closest("form")!);
    const more = await screen.findByRole("button", { name: "More results" });

    connections.mockResolvedValue(connection(null));
    if (reason === "Disconnect is pressed")
      fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    else fireEvent.focus(window);
    await screen.findByRole("button", { name: "Connect" });
    expect(more).not.toBeInTheDocument();

    connections.mockResolvedValue(connection("account-2"));
    fireEvent.focus(window);
    await screen.findByRole("button", { name: "Disconnect" });
    expect(screen.queryByText(/No records found/)).not.toBeInTheDocument();
  },
);

it("removes a loading error once the list loads and keeps errors of actions until the app changes", async () => {
  let failLate!: (reason: Error) => void;
  const connections = vi
    .spyOn(api, "sourceConnections")
    .mockRejectedValueOnce(new Error("offline"))
    .mockReturnValueOnce(new Promise((_, reject) => (failLate = reject)))
    .mockResolvedValue([
      { provider: "salesforce", accountId: "account-1", connected: true },
    ]);
  vi.spyOn(api, "sourceSearch").mockRejectedValue(new Error("rate limited"));
  render(
    <ConnectedSources
      client={(await api.getDashboard()).clients[0]}
      disabled={false}
      refreshes={[]}
      onClientChange={vi.fn()}
    />,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent("offline");
  fireEvent.focus(window);
  fireEvent.focus(window);
  const input = await screen.findByRole("textbox", { name: "Search records" });
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  // The second request was sent before the network came back and ends last.
  await act(async () => failLate(new Error("timed out")));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();

  fireEvent.change(input, { target: { value: "Acme" } });
  fireEvent.submit(input.closest("form")!);
  expect(await screen.findByRole("alert")).toHaveTextContent("rate limited");
  await act(async () => fireEvent.focus(window));
  expect(connections).toHaveBeenCalledTimes(4);
  expect(screen.getByRole("alert")).toHaveTextContent("rate limited");
  fireEvent.click(screen.getByRole("button", { name: "App" }));
  fireEvent.click(screen.getByRole("option", { name: "Gmail" }));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});
