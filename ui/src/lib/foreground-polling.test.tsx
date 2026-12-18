// @vitest-environment jsdom
import { QueryClientProvider, QueryObserver, type QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HeartbeatRun } from "@paperclipai/shared";
import { RunLogPoll, readLogPage } from "../components/transcript/run-log-poll";
import { LogViewer } from "../components/run-log/LogViewer";
import { ApiError } from "../api/client";
import { heartbeatsApi } from "../api/heartbeats";
import { useLiveRunTranscripts } from "../components/transcript/useLiveRunTranscripts";
import { createConnectivityStore } from "./connectivity";
import { createAppQueryClient } from "./query-client";

vi.mock("../context/LiveUpdatesProvider", () => ({
  useTranscriptLiveStream: () => ({ healthy: false, epoch: 0 }),
}));
vi.mock("../adapters", () => ({
  getUIAdapter: vi.fn(), buildTranscript: () => [], onAdapterChange: () => () => {},
}));
vi.mock("../api/instanceSettings", () => ({ instanceSettingsApi: { getGeneral: async () => ({}) } }));
vi.mock("../api/heartbeats", () => ({ heartbeatsApi: { log: vi.fn(), events: async () => [], workspaceOperations: async () => [] } }));

let client: QueryClient;
let root: Root;
const unsubscribe: (() => void)[] = [];
let focused: boolean;
let hidden: boolean;
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

function focus(value: boolean) {
  focused = value;
  window.dispatchEvent(new Event(value ? "focus" : "blur"));
}

beforeEach(() => {
  vi.useFakeTimers();
  focused = true;
  hidden = false;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => hidden ? "hidden" : "visible");
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  client = createAppQueryClient({ connectivity: createConnectivityStore({ browserOnline: true }) });
  client.mount();
  root = createRoot(document.createElement("div"));
});

afterEach(async () => {
  await act(async () => root.unmount());
  unsubscribe.splice(0).forEach(stop => stop());
  client.unmount();
  client.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function observe(queryKey: string[], queryFn = vi.fn(async () => 1), interval = 2000) {
  const observer = new QueryObserver(client, { queryKey, queryFn, refetchInterval: interval });
  unsubscribe.push(observer.subscribe(() => {}));
  return queryFn;
}

it("pauses visible blurred decisions reads and resumes once per key", async () => {
  const badge = observe(["attention", "c"], undefined, 60_000);
  observe(["attention", "c"], badge, 60_000);
  const interaction = observe(["issues", "interactions", "i"]);
  await advance(0);
  focus(false);
  await advance(60_000);
  expect([badge.mock.calls.length, interaction.mock.calls.length]).toEqual([1, 1]);
  await client.invalidateQueries({ queryKey: ["attention"] });
  expect(badge).toHaveBeenCalledTimes(2);
  focus(true);
  await advance(0);
  focus(true);
  await advance(0);
  expect([badge.mock.calls.length, interaction.mock.calls.length]).toEqual([3, 2]);
});

it("refreshes final subtask costs once when polling stops during visible blur", async () => {
  const read = vi.fn(async () => 1);
  const options = { queryKey: ["issues", "cost-summary", "parent"], queryFn: read };
  const costs = new QueryObserver(client, { ...options, refetchInterval: 5000 });
  unsubscribe.push(costs.subscribe(() => {}));
  await advance(0);
  read.mockClear();

  focus(false);
  costs.setOptions({ ...options, refetchInterval: false });
  await advance(60_000);
  expect(read).not.toHaveBeenCalled();

  focus(true);
  await advance(0);
  expect(read).toHaveBeenCalledTimes(1);
  focus(false);
  focus(true);
  await advance(60_000);
  expect(read).toHaveBeenCalledTimes(1);
});

it("holds hidden lists and summaries until visible and focused", async () => {
  const list = observe(["issues", "c"]);
  const summary = observe(["issues", "c", "summaries"]);
  await advance(0);
  hidden = true;
  document.dispatchEvent(new Event("visibilitychange"));
  await advance(6000);
  focus(false);
  hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  await advance(3000);
  expect([list.mock.calls.length, summary.mock.calls.length]).toEqual([1, 1]);
  focus(true);
  await advance(0);
  expect([list.mock.calls.length, summary.mock.calls.length]).toEqual([2, 2]);
});

it("backs off slow reads without overlap through focus and resets after fast success", async () => {
  let finish!: (value: number) => void;
  const read = observe(["attention", "c"], vi.fn(async () => 1)
    .mockImplementationOnce(() => new Promise<number>(resolve => { finish = resolve; })));
  await advance(6000);
  focus(false);
  focus(true);
  expect(read).toHaveBeenCalledTimes(1);
  finish(1);
  await advance(3999);
  expect(read).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(read).toHaveBeenCalledTimes(2);
  await advance(2000);
  expect(read).toHaveBeenCalledTimes(3);
});

it("doubles timeout abort and server error delays to sixty seconds", async () => {
  const read = observe(["issues", "interactions", "i"], vi.fn(async () => 1)
    .mockRejectedValueOnce(new ApiError("timeout", 408, null))
    .mockRejectedValueOnce(new DOMException("abort", "AbortError"))
    .mockRejectedValue(new ApiError("unavailable", 503, null)));
  await advance(0);
  for (const delay of [4000, 8000, 16000, 32000, 60000, 60000]) {
    const before = read.mock.calls.length;
    await advance(delay - 1);
    expect(read).toHaveBeenCalledTimes(before);
    await advance(1);
    expect(read).toHaveBeenCalledTimes(before + 1);
  }
});

function Logs({ status = "running" }: { status?: string }) {
  const runs = Array.from({ length: 10 }, (_, index) => ({ id: String(index), status, adapterType: "process" }));
  useLiveRunTranscripts({ runs });
  return null;
}

async function renderLogs(status?: string) {
  await act(async () => root.render(<QueryClientProvider client={client}><Logs status={status} /></QueryClientProvider>));
}

it("limits ten simultaneous transcript reads to three", async () => {
  const log = vi.mocked(heartbeatsApi.log).mockReset().mockImplementation(() => new Promise(() => {}));
  await renderLogs();
  expect(log).toHaveBeenCalledTimes(3);
});

it("pauses ten live fallback logs for a blurred minute and catches up once", async () => {
  const log = vi.mocked(heartbeatsApi.log).mockReset().mockImplementation(async runId =>
    ({ runId, content: "", store: "local", logRef: runId }));
  await renderLogs();
  expect(log).toHaveBeenCalledTimes(10);
  await act(async () => focus(false));
  await act(async () => advance(60_000));
  expect(log).toHaveBeenCalledTimes(10);
  await act(async () => focus(true));
  expect(log).toHaveBeenCalledTimes(20);
  await renderLogs("succeeded");
  log.mockClear();
  await act(async () => advance(60_000));
  expect(log).not.toHaveBeenCalled();
});

it("coalesces invalidations during a poll into one trailing live refresh", async () => {
  let finish!: (value: number) => void;
  const queryKey = ["attention", "c"];
  const read = observe(queryKey, vi.fn(async () => 1).mockResolvedValueOnce(1)
    .mockImplementationOnce(() => new Promise<number>(resolve => { finish = resolve; })));
  await advance(2000);
  expect(read).toHaveBeenCalledTimes(2);
  const updates = [client.invalidateQueries({ queryKey }), client.invalidateQueries({ queryKey })];
  await advance(0);
  expect(read).toHaveBeenCalledTimes(2);
  finish(2);
  await Promise.all(updates);
  expect(read).toHaveBeenCalledTimes(3);
});

it("shares the same log page between mounted transcript consumers", async () => {
  const log = vi.mocked(heartbeatsApi.log).mockReset().mockImplementation(async runId =>
    ({ runId, content: "", store: "local", logRef: runId }));
  await act(async () => root.render(<QueryClientProvider client={client}><Logs /><Logs /></QueryClientProvider>));
  expect(log).toHaveBeenCalledTimes(10);
  await act(async () => focus(false));
  await act(async () => focus(true));
  expect(log).toHaveBeenCalledTimes(20);
});

it("holds queued fallback pages on blur and keeps timed out logs in backoff", async () => {
  const log = vi.mocked(heartbeatsApi.log).mockReset().mockImplementation(async runId =>
    ({ runId, content: "", store: "local", logRef: runId }));
  await renderLogs();
  log.mockClear().mockImplementation(() => new Promise(() => {}));
  await act(async () => advance(30_000));
  expect(log).toHaveBeenCalledTimes(3);
  await act(async () => focus(false));
  await act(async () => advance(15_000));
  expect(log).toHaveBeenCalledTimes(3);
  log.mockImplementation(async runId => ({ runId, content: "", store: "local", logRef: runId }));
  await act(async () => focus(true));
  expect(log).toHaveBeenCalledTimes(10);
  const first = () => log.mock.calls.filter(([id]) => id === "0").length;
  await act(async () => advance(59_999));
  expect(first()).toBe(1);
  await act(async () => advance(1));
  expect(first()).toBe(2);
});

it("retries the first interaction read before a conditional interval exists", async () => {
  const read = vi.fn(async () => 1).mockRejectedValueOnce(new ApiError("timeout", 408, null));
  const observer = new QueryObserver(client, {
    queryKey: ["issues", "interactions", "decision"],
    queryFn: read,
    refetchInterval: query => query.state.data ? 2000 : false,
  });
  unsubscribe.push(observer.subscribe(() => {}));
  await advance(1001);
  expect(read).toHaveBeenCalledTimes(2);
});

it("keeps a live log deadline across hidden tab cleanup", async () => {
  const log = vi.mocked(heartbeatsApi.log).mockReset().mockRejectedValue(new Error("timeout"));
  await renderLogs();
  expect(log).toHaveBeenCalledTimes(10);
  for (const value of [true, false]) {
    hidden = value;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  }
  await act(async () => advance(59_999));
  expect(log).toHaveBeenCalledTimes(10);
  await act(async () => advance(1));
  expect(log).toHaveBeenCalledTimes(20);
});

it("measures log latency from admission instead of queue entry", async () => {
  const log = vi.mocked(heartbeatsApi.log).mockReset().mockImplementation(runId =>
    new Promise(resolve => window.setTimeout(() => resolve({ runId, content: "", store: "local", logRef: runId }), 2000)));
  await renderLogs();
  await act(async () => advance(38_000));
  expect(log).toHaveBeenCalledTimes(20);
});

it("holds LogViewer continuation pages on blur", async () => {
  const run = { id: "live", status: "running", logRef: "live" } as HeartbeatRun;
  const page = { runId: run.id, content: "", store: "local", logRef: "live" } as const;
  const log = vi.mocked(heartbeatsApi.log).mockReset()
    .mockResolvedValueOnce(page)
    .mockImplementationOnce(async () => {
      focus(false);
      return { ...page, content: " ", nextOffset: 1 };
    })
    .mockResolvedValue(page);
  await act(async () => root.render(
    <QueryClientProvider client={client}><LogViewer run={run} adapterType="process" /></QueryClientProvider>,
  ));
  await act(async () => advance(2000));
  expect(log).toHaveBeenCalledTimes(2);
  await act(async () => focus(true));
  expect(log).toHaveBeenCalledTimes(3);
});

it("honors a conditional poll deadline on visibility restore", async () => {
  const read = vi.fn(async () => 1).mockResolvedValueOnce(1).mockRejectedValueOnce(new ApiError("timeout", 408, null));
  const observer = new QueryObserver(client, {
    queryKey: ["issues", "interactions", "conditional"],
    queryFn: read,
    staleTime: 0,
    refetchInterval: query => query.state.data ? 2000 : false,
  });
  unsubscribe.push(observer.subscribe(() => {}));
  await advance(2000);
  for (const value of [true, false]) {
    hidden = value;
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    await advance(1);
  }
  expect(read).toHaveBeenCalledTimes(2);
  await advance(3998);
  expect(read).toHaveBeenCalledTimes(3);
});

it("admits explicit gap repairs after backoff while blurred", async () => {
  const clock = new RunLogPoll();
  clock.schedule(2000, true, vi.fn());
  clock.clear();
  focus(false);
  const log = vi.mocked(heartbeatsApi.log).mockReset().mockImplementation(async runId =>
    ({ runId, content: "", store: "local", logRef: runId }));
  const controller = new AbortController();
  const repair = readLogPage("gap", 0, 100, controller.signal, { clock }).catch(() => {});
  await advance(3999);
  expect(log).not.toHaveBeenCalled();
  await advance(1);
  controller.abort();
  await repair;
  expect(log).toHaveBeenCalledTimes(1);
});
