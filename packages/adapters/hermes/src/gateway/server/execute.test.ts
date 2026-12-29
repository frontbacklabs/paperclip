import { operatorStopAbortReason } from "@paperclipai/adapter-utils/operator-stop-abort";
import { describe, expect, it, vi, afterEach } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { createPromptContextFixture } from "@paperclipai/adapter-utils/test-fixtures/prompt-context";
import { execute, mapFinalResultForTest, parseSseFramesForTest, resolveSessionKey } from "./execute.js";
import { hasHermesGatewayTerminalStopProof, sessionCodec } from "./index.js";
import { testEnvironment } from "./test.js";
import { parseHermesGatewayStdoutLine } from "../ui/parse-stdout.js";

const hermesStopGraceMs = vi.hoisted(() => ({ value: 200 }));
const hermesOperatorStopGraceMs = vi.hoisted(() => ({ value: undefined as number | undefined }));

vi.mock("../shared/constants.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shared/constants.js")>()),
  get STOP_GRACE_MS() {
    return hermesStopGraceMs.value;
  },
  get OPERATOR_STOP_GRACE_MS() {
    return hermesOperatorStopGraceMs.value ?? hermesStopGraceMs.value;
  },
}));

function makeCtx(config: Record<string, unknown>): AdapterExecutionContext {
  return {
    runId: "pc-run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Hermes",
      adapterType: "hermes_gateway",
      adapterConfig: config,
    },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: null,
    },
    config,
    context: {
      issueId: "issue-1",
      wakeReason: "manual",
      paperclipWake: {
        issue: { identifier: "PAP-1", title: "Do the thing" },
      },
    },
    onLog: vi.fn(async () => undefined),
    onMeta: vi.fn(async () => undefined),
  };
}

function sseStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function terminalEventStream(payload: Record<string, unknown>): ReadableStream<Uint8Array> {
  return sseStream(["event: run.completed", `data: ${JSON.stringify(payload)}`, ""].join("\n"));
}

function cumulativeSessionStats(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "hermes-session-1",
    model: "claude-opus-5-5[1m]",
    input_tokens: 1_000,
    output_tokens: 100,
    cache_read_tokens: 500,
    cache_write_tokens: 50,
    reasoning_tokens: 10,
    estimated_cost_usd: 0,
    ...overrides,
  };
}

afterEach(() => {
  hermesStopGraceMs.value = 200;
  vi.restoreAllMocks();
});

describe("unknown Hermes runs", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const identity = { admission_id: "private-admission", execution_generation: 7 };
  const unknown = { status: "unknown", ...identity };

  type Read = Record<string, unknown> | Error | ((signal: AbortSignal) => Promise<Response>);

  function gateway(statuses: Read[], responseCode = 200, timeoutSec = 90) {
    vi.useFakeTimers();
    const controller = new AbortController();
    const ctx = makeCtx({ apiBaseUrl: "https://gateway.test", apiKey: "private-key",
      sessionKeyStrategy: "none", pollIntervalMs: 250, timeoutSec });
    ctx.signal = controller.signal;
    const resolve = vi.fn(async (_init: RequestInit) =>
      Response.json({ status: "completed", output: "ignore POST" }, { status: responseCode }));
    const stop = vi.fn(() => Response.json({ code: "unknown_execution" }, { status: 409 }));
    let finishEvents!: (response: Response) => void;
    const events = new Promise<Response>(done => { finishEvents = done; });
    let reads = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) return Response.json({ run_id: "remote" });
      if (url.endsWith("/events")) return events;
      if (url.endsWith("/stop")) return stop();
      if (url.endsWith("/resolve-unknown")) return resolve(init);
      if (!url.endsWith("/v1/runs/remote")) throw new Error("unexpected request");
      const status = statuses[Math.min(reads++, statuses.length - 1)];
      if (typeof status === "function") return status(init.signal!);
      if (status instanceof Error) throw status;
      return Response.json({ run_id: "remote", ...status });
    });
    return { ctx, result: execute(ctx), controller, resolve, stop, finishEvents, reads: () => reads };
  }

  it.each([
    ["cancelled", 200], ["completed", 200], ["completed", 409],
  ] as const)("uses terminal GET %s after resolve HTTP %i", async (status, code) => {
    const run = gateway([unknown, { status, output: "saved result" }], code);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run.resolve).toHaveBeenCalledOnce();
    const [init] = run.resolve.mock.calls[0]!;
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual(identity);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer private-key");
    const result = await run.result;
    expect(result.resultJson).toMatchObject({ status, output: "saved result" });
    expect(result.resultJson).not.toHaveProperty("executionCancellation");
    if (status === "cancelled") {
      expect(result).toMatchObject({ signal: "SIGTERM", errorCode: "hermes_gateway_cancelled" });
      expect(result.resultJson).not.toHaveProperty("cancellation");
    } else expect(result.exitCode).toBe(0);
    expect(JSON.stringify(vi.mocked(run.ctx.onLog).mock.calls)).not.toContain(identity.admission_id);
  });

  it.each([unknown, { status: "unknown" }, { ...unknown, execution_generation: 1.5 }])(
    "bounds unresolved status without inventing stop proof %j", async status => {
      const run = gateway([status], 404);
      const done = vi.fn();
      void run.result.then(done);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(done).toHaveBeenCalledOnce();
      const result = await run.result;
      expect(result).toMatchObject({ errorCode: "hermes_gateway_run_lost", timedOut: false });
      expect(result.resultJson).not.toHaveProperty("status");
      expect(hasHermesGatewayTerminalStopProof(result.resultJson)).toBe(false);
      // 240 regular polls plus immediate verification reads, including missing IDs.
      expect(run.reads()).toBeLessThan(270);
      if (status === unknown) expect(run.resolve.mock.calls.length).toBeGreaterThan(1);
      else expect(run.resolve).not.toHaveBeenCalled();
    },
  );

  function backedOffGateway() {
    hermesStopGraceMs.value = 10_000;
    const statuses: Read[] = [unknown];
    const run = gateway(statuses);
    run.finishEvents(new Response(null, { status: 503 }));
    run.resolve.mockImplementation(async () => Response.json({}, { status: 503, headers: { "Retry-After": "60" } }));
    return { ...run, statuses };
  }

  // The first unknown GET is at 250ms, so the deadline is 60,250ms.
  it("delivers saved output during resolver backoff before the deadline", async () => {
    const run = backedOffGateway();
    await vi.advanceTimersByTimeAsync(57_000);
    run.statuses.push({ status: "completed", output: "saved late" });
    const done = vi.fn();
    void run.result.then(done);
    await vi.advanceTimersByTimeAsync(250);
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ exitCode: 0, summary: "saved late" }));
    expect(run.resolve).toHaveBeenCalledOnce();
    expect(run.stop).not.toHaveBeenCalled();
  });

  it.each(["running", "completed"])("accepts %s on the unknown deadline GET", async status => {
    const run = backedOffGateway();
    await vi.advanceTimersByTimeAsync(60_249);
    run.statuses.push({ status, output: "saved" });
    await vi.advanceTimersByTimeAsync(1);
    if (status === "running") run.statuses.push({ status: "completed", output: "saved" });
    await vi.advanceTimersByTimeAsync(250);
    expect(await run.result).toMatchObject({ exitCode: 0, resultJson: { output: "saved" } });
    expect(run.stop).not.toHaveBeenCalled();
    expect(run.resolve).toHaveBeenCalledOnce();
  });

  it("uses a shortened resolver budget when a retry becomes due just before the deadline", async () => {
    const run = backedOffGateway();
    run.resolve.mockResolvedValueOnce(Response.json({}, { status: 503, headers: { "Retry-After": "58" } }));
    run.resolve.mockImplementationOnce(async init => {
      run.statuses.push({ status: "completed", output: "recovered" });
      return stalledGet(init.signal!);
    });
    await vi.advanceTimersByTimeAsync(58_249);
    expect(run.resolve).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(run.resolve).toHaveBeenCalledTimes(2);
    expect(run.resolve.mock.calls[1]![0].signal?.aborted).toBe(true);
    expect(await run.result).toMatchObject({ exitCode: 0, summary: "recovered" });
    expect(run.stop).not.toHaveBeenCalled();
  });

  it("honors Retry-After across lost-run Stop while continuing status reads", async () => {
    const run = backedOffGateway();
    run.resolve.mockResolvedValueOnce(Response.json({}, { status: 503, headers: { "Retry-After": "65" } }));
    await vi.advanceTimersByTimeAsync(65_249);
    expect(run.stop).toHaveBeenCalledOnce();
    expect(run.resolve).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(run.resolve).toHaveBeenCalledTimes(2);
    run.statuses.push({ status: "completed", output: "after Stop" });
    await vi.advanceTimersByTimeAsync(500);
    expect(await run.result).toMatchObject({ exitCode: 0, summary: "after Stop" });
  });

  it("attempts Stop once before reporting a lost run without proof", async () => {
    const run = backedOffGateway();
    await vi.advanceTimersByTimeAsync(70_250);
    expect(run.stop).toHaveBeenCalledOnce();
    const result = await run.result;
    expect(result.errorCode).toBe("hermes_gateway_run_lost");
    expect(result.resultJson).not.toHaveProperty("status");
    expect(result.resultJson).not.toHaveProperty("executionCancellation");
    expect(hasHermesGatewayTerminalStopProof(result.resultJson)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the terminal event during lost-run Stop grace when status stays unknown", async () => {
    hermesStopGraceMs.value = 10_000;
    const run = gateway([unknown]);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(run.stop).toHaveBeenCalledOnce();
    run.finishEvents(new Response(terminalEventStream({ status: "completed", output: "late reply" })));
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await run.result;
    expect(result).toMatchObject({ exitCode: 0, resultJson: { status: "completed", output: "late reply" } });
    expect(result.resultJson).not.toHaveProperty("executionCancellation");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("requires terminal GET proof before retrying a cancellation streamed during lost-run Stop", async () => {
    hermesStopGraceMs.value = 10_000;
    const run = gateway([unknown]);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(run.stop).toHaveBeenCalledOnce();
    run.finishEvents(new Response(sseStream('event: run.cancelled\ndata: {"status":"cancelled"}\n\n')));
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await run.result;
    expect(result.errorCode).toBe("hermes_gateway_run_lost");
    expect(result.resultJson).not.toHaveProperty("status");
    expect(hasHermesGatewayTerminalStopProof(result.resultJson)).toBe(false);
  });

  it("keeps completed output after Stop when the deadline GET fails", async () => {
    const run = backedOffGateway();
    await vi.advanceTimersByTimeAsync(60_249);
    run.statuses.push(new Error("offline"));
    run.stop.mockImplementation(() => {
      run.statuses.push({ status: "completed", output: "saved after Stop" });
      return Response.json({});
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(run.stop).toHaveBeenCalledOnce();
    const result = await run.result;
    expect(result).toMatchObject({ exitCode: 0, resultJson: { status: "completed", output: "saved after Stop" } });
    expect(result.resultJson).not.toHaveProperty("executionCancellation");
  });

  function stalledGet(signal: AbortSignal) {
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  }

  it.each(["deadline GET", "lost Stop grace"])("honors operator cancellation during %s", async phase => {
    const run = backedOffGateway();
    await vi.advanceTimersByTimeAsync(60_249);
    if (phase === "deadline GET") run.statuses.push(stalledGet);
    await vi.advanceTimersByTimeAsync(2);
    run.statuses.push({ status: "cancelled" });
    run.controller.abort();
    await vi.advanceTimersByTimeAsync(500);
    expect(await run.result).toMatchObject({ errorCode: "cancelled", resultJson: {
      status: "cancelled", executionCancellation: { state: "acknowledged", proof: "provider_api_stop_receipt" },
    } });
    expect(run.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds a hung deadline GET before lost-run Stop", async () => {
    const run = backedOffGateway();
    await vi.advanceTimersByTimeAsync(60_249);
    const hung = vi.fn(stalledGet);
    run.statuses.push(hung);
    await vi.advanceTimersByTimeAsync(1);
    run.statuses.push(unknown);
    const done = vi.fn();
    void run.result.then(done);
    await vi.advanceTimersByTimeAsync(13_000);
    expect(hung).toHaveBeenCalledOnce();
    expect(hung.mock.calls[0]![0].aborted).toBe(true);
    expect(run.stop).toHaveBeenCalledOnce();
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "hermes_gateway_run_lost" }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resets the unknown window when running resumes", async () => {
    const statuses = [unknown, { status: "running" }];
    const run = gateway(statuses);
    await vi.advanceTimersByTimeAsync(61_000);
    statuses.push(unknown);
    await vi.advanceTimersByTimeAsync(500);
    statuses.push({ status: "completed" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run.resolve.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect((await run.result).exitCode).toBe(0);
  });

  it("keeps polling through failed GETs during a restart", async () => {
    const run = gateway([...Array(250).fill(new Error("offline")), { status: "completed" }]);
    await vi.advanceTimersByTimeAsync(65_000);
    expect((await run.result).exitCode).toBe(0);
    expect(run.resolve).not.toHaveBeenCalled();
  });

  it.each(["operator", "timeout"])("resolves unknown inside the %s stop budget", async mode => {
    const run = gateway([unknown, { status: "cancelled" }], 200, mode === "timeout" ? 0.1 : 90);
    await vi.advanceTimersByTimeAsync(50);
    if (mode === "operator") run.controller.abort();
    await vi.advanceTimersByTimeAsync(600);
    expect(run.stop).toHaveBeenCalledOnce();
    expect(run.resolve).toHaveBeenCalledOnce();
    const result = await run.result;
    expect(result.timedOut).toBe(mode === "timeout");
    expect(result.resultJson).toMatchObject({ status: "cancelled" });
    if (mode === "operator") expect(result.resultJson?.executionCancellation).toMatchObject({ state: "acknowledged" });
  });

  it("retries refused Stop once when an unknown run resumes", async () => {
    hermesStopGraceMs.value = 10_000;
    const run = gateway([unknown, { status: "running" }, { status: "running" }, { status: "cancelled" }]);
    await vi.advanceTimersByTimeAsync(50);
    run.controller.abort();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run.stop).toHaveBeenCalledTimes(2);
    expect((await run.result).resultJson?.executionCancellation).toMatchObject({ state: "acknowledged" });
  });

  it("continues Stop verification after a transient GET failure during backoff", async () => {
    hermesStopGraceMs.value = 10_000;
    const run = gateway([unknown, unknown, new Error("offline"), { status: "cancelled" }]);
    await vi.advanceTimersByTimeAsync(50);
    run.controller.abort();
    await vi.advanceTimersByTimeAsync(1_500);
    expect((await run.result).resultJson?.executionCancellation).toMatchObject({ state: "acknowledged" });
  });

  it.each(["resolve", "retry"])("reserves a final GET with little grace left after %s", async mode => {
    const run = gateway([unknown, ...(mode === "retry" ? [{ status: "running" }] : []), { status: "cancelled" }]);
    if (mode === "resolve") {
      run.resolve.mockImplementation(init => new Promise((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(new Error("stalled")));
      }));
    }
    await vi.advanceTimersByTimeAsync(50);
    run.controller.abort();
    await vi.advanceTimersByTimeAsync(250);
    expect((await run.result).resultJson?.executionCancellation).toMatchObject({ state: "acknowledged" });
  });

  it("keeps time for the final GET when a shortened Stop resolves an unknown run late", async () => {
    hermesStopGraceMs.value = 10_000;
    hermesOperatorStopGraceMs.value = 45_000;
    try {
      const statuses: Record<string, unknown>[] = [unknown];
      const run = gateway(statuses);
      const settleSoon = new AbortController();
      run.ctx.settleSoonSignal = settleSoon.signal;
      run.resolve.mockResolvedValueOnce(Response.json({}, { status: 503, headers: { "Retry-After": "23" } }));
      // Hermes saves the outcome but never answers the second request.
      run.resolve.mockImplementationOnce(init => new Promise((_resolve, reject) => {
        statuses.push({ status: "cancelled" });
        init.signal!.addEventListener("abort", () => reject(new Error("stalled")));
      }));
      await vi.advanceTimersByTimeAsync(50);
      run.controller.abort(operatorStopAbortReason("Stopped by a person"));
      await vi.advanceTimersByTimeAsync(15_000);
      settleSoon.abort();
      await vi.advanceTimersByTimeAsync(10_500);
      expect(run.resolve).toHaveBeenCalledTimes(2);
      expect((await run.result).resultJson?.executionCancellation).toMatchObject({ state: "acknowledged" });
    } finally {
      hermesOperatorStopGraceMs.value = undefined;
    }
  });

  it("keeps reading Stop status during resolver backoff", async () => {
    hermesStopGraceMs.value = 10_000;
    const statuses: Record<string, unknown>[] = [unknown];
    const run = gateway(statuses);
    run.resolve.mockResolvedValue(Response.json({}, { status: 503, headers: { "Retry-After": "20" } }));
    await vi.advanceTimersByTimeAsync(50);
    run.controller.abort();
    await vi.advanceTimersByTimeAsync(9_000);
    statuses.push({ status: "cancelled" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run.resolve).toHaveBeenCalledOnce();
    expect((await run.result).resultJson?.executionCancellation).toMatchObject({ state: "acknowledged" });
  });

  it("honors Retry-After and refreshes the generation before retrying", async () => {
    const newer = { ...unknown, execution_generation: 8 };
    const statuses: Read[] = [unknown, newer];
    const run = gateway(statuses);
    run.resolve.mockResolvedValueOnce(Response.json({}, { status: 503, headers: { "Retry-After": "3" } }));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(run.resolve).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(250);
    statuses.push({ status: "completed" });
    await vi.advanceTimersByTimeAsync(500);
    expect(run.resolve).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(run.resolve.mock.calls[1]![0].body))).toEqual({ ...identity, execution_generation: 8 });
    expect((await run.result).exitCode).toBe(0);
  });

  it("withholds stop proof when only the resolution receipt claims completion", async () => {
    const run = gateway([unknown]);
    await vi.advanceTimersByTimeAsync(50);
    run.controller.abort();
    await vi.advanceTimersByTimeAsync(250);
    expect(run.resolve).toHaveBeenCalledOnce();
    const result = await run.result;
    expect(result.resultJson).not.toHaveProperty("executionCancellation");
    expect(hasHermesGatewayTerminalStopProof(result.resultJson)).toBe(false);
  });

  it.each(["poll", "operator"])("rechecks status after a stalled resolve during %s", async mode => {
    hermesStopGraceMs.value = 10_000;
    const run = gateway([unknown, { status: "completed", output: "saved" }]);
    run.resolve.mockImplementation(init => new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    await vi.advanceTimersByTimeAsync(50);
    if (mode === "operator") run.controller.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run.reads()).toBeGreaterThanOrEqual(2);
    expect(run.resolve).toHaveBeenCalledOnce();
    const result = await run.result;
    expect(result.resultJson?.status).toBe("completed");
    if (mode === "operator") expect(result.resultJson?.executionCancellation).toMatchObject({ state: "acknowledged" });
    else expect(result.resultJson?.output).toBe("saved");
  });

  it("aborts a single in-flight resolve when SSE finishes", async () => {
    const run = gateway([unknown]);
    run.resolve.mockImplementation(init => new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(run.resolve).toHaveBeenCalledOnce();
    run.finishEvents(new Response(terminalEventStream({ status: "completed" })));
    await vi.advanceTimersByTimeAsync(65_000);
    expect((await run.result).exitCode).toBe(0);
    expect(run.resolve.mock.calls[0]![0].signal?.aborted).toBe(true);
    expect(run.resolve).toHaveBeenCalledOnce();
  });
});

describe("resolveSessionKey", () => {
  it("derives issue-scoped session keys by default", () => {
    expect(
      resolveSessionKey({
        strategy: "issue",
        companyId: "company-1",
        agentId: "agent-1",
        runId: "run-1",
        issueId: "issue-1",
      }),
    ).toBe("paperclip:company:company-1:agent:agent-1:issue:issue-1");
  });

  it("omits the session key for none strategy", () => {
    expect(
      resolveSessionKey({
        strategy: "none",
        companyId: "company-1",
        agentId: "agent-1",
        runId: "run-1",
        issueId: "issue-1",
      }),
    ).toBeNull();
  });
});

describe("parseSseFramesForTest", () => {
  it("parses event and data lines while preserving partial frames", () => {
    const parsed = parseSseFramesForTest("event: message.delta\ndata: {\"delta\":\"hi\"}\n\n:data\ndata: later");
    expect(parsed.frames).toEqual([{ event: "message.delta", data: "{\"delta\":\"hi\"}" }]);
    expect(parsed.rest).toBe(":data\ndata: later");
  });
});

describe("execute", () => {
  describe("Hermes conversation probe", () => {
    const issueSessionKey = "paperclip:company:company-1:agent:agent-1:issue:issue-1";
    const agentSessionKey = "paperclip:company:company-1:agent:agent-1";
    const freshHandoff = "## Fresh session handoff\nPrior task history.";
    const compactionHandoff = "## Session handoff\nPrior execution state.";
    const fullBrief = "Full task brief: update the launch card.";

    function sessionResponse(messageCount: number, endReason: string | null = null) {
      return Response.json({
        object: "hermes.session",
        session: { id: issueSessionKey, message_count: messageCount, end_reason: endReason },
      });
    }

    async function runWake(options: {
      strategy?: "issue" | "agent" | "run" | "none";
      runtimeSessionId?: string;
      probe?: (init?: RequestInit) => Response | Promise<Response>;
      inputOverride?: string;
    } = {}) {
      const ctx = makeCtx({
        apiBaseUrl: "http://127.0.0.1:9119/chat",
        apiKey: "secret-key",
        timeoutSec: 5,
        sessionKeyStrategy: options.strategy ?? "issue",
        ...(options.inputOverride ? { payloadTemplate: { input: options.inputOverride } } : {}),
      });
      ctx.runtime.sessionId = options.runtimeSessionId ?? null;
      ctx.context.paperclipWake = {
        reason: "issue_commented",
        issue: { id: "issue-1", identifier: "PAP-1", title: "Do the thing" },
      };
      ctx.context.paperclipTaskMarkdown = fullBrief;
      ctx.context.paperclipTaskMarkdownCompact = "Task: PAP-1.";
      ctx.context.paperclipFreshSessionHandoffMarkdown = freshHandoff;
      ctx.context.paperclipSessionHandoffMarkdown = compactionHandoff;

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/sessions/")) return options.probe?.(init) ?? sessionResponse(12);
        if (url.endsWith("/v1/runs")) return Response.json({ run_id: "run-hermes-1", status: "started" });
        return Response.json({
          status: "completed",
          output: "done",
          runtime: { provider: "anthropic", model: "claude-opus-5-5" },
          usage: { input_tokens: 3, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0 },
        });
      });
      vi.stubGlobal("fetch", fetchMock);
      const result = await execute(ctx);
      expect(result.exitCode).toBe(0);
      const calls = fetchMock.mock.calls;
      const createCall = calls.find(([, init]) => init?.method === "POST");
      expect(createCall).toBeDefined();
      const body = JSON.parse(String(createCall?.[1]?.body)) as { input: string; session_id?: string };
      return {
        body,
        calls,
        createCall,
        probeCalls: calls.filter(([url]) => String(url).includes("/api/sessions/")),
        result,
        onLog: ctx.onLog,
      };
    }

    function expectFullPrompt(input: string) {
      expect(input).toContain("## Paperclip Wake Payload");
      expect(input).not.toContain("## Paperclip Resume Delta");
      expect(input).toContain(freshHandoff);
      expect(input).toContain(compactionHandoff);
      expect(input).toContain(fullBrief);
    }

    function expectResumePrompt(input: string) {
      expect(input).toContain("## Paperclip Resume Delta");
      expect(input).not.toContain("## Paperclip Wake Payload");
      expect(input).not.toContain("## Fresh session handoff");
      expect(input).not.toContain(compactionHandoff);
      expect(input).not.toContain(fullBrief);
      expect(input).toContain("Task: PAP-1.");
    }

    it("resumes a found Hermes conversation for the issue session key without saved runtime state", async () => {
      const { body, calls, createCall, probeCalls } = await runWake();
      expectResumePrompt(body.input);
      expect(body.session_id).toBe(issueSessionKey);
      expect(probeCalls).toEqual([[
        `http://127.0.0.1:9119/api/sessions/${encodeURIComponent(issueSessionKey)}`,
        expect.objectContaining({ method: "GET", headers: createCall?.[1]?.headers }),
      ]]);
      expect(calls[0]).toEqual(probeCalls[0]);
    });

    it("keeps the first issue brief in an agent-scoped conversation without saved runtime state", async () => {
      const { body, probeCalls, result } = await runWake({ strategy: "agent" });
      expect(probeCalls).toHaveLength(0);
      expect(body.session_id).toBe(agentSessionKey);
      expectFullPrompt(body.input);
      expect(body.input).toBe((await runWake({ strategy: "run" })).body.input);
      expect(result.resultJson).toMatchObject({
        hermes_conversation_probe: "skipped",
        hermes_conversation_resumed: false,
      });
    });

    it("preserves the full prompt when the Hermes conversation returns 404", async () => {
      const { body, probeCalls } = await runWake({
        probe: () => Response.json({ error: { code: "session_not_found" } }, { status: 404 }),
      });
      expectFullPrompt(body.input);
      expect(body.input).toBe((await runWake({ strategy: "run" })).body.input);
      expect(probeCalls).toHaveLength(1);
    });

    it.each([
      ["HTTP 500", () => new Response(null, { status: 500 })],
      ["invalid JSON", () => new Response("{")],
      ["network failure", () => { throw new TypeError("fetch failed"); }],
      ["timeout", (init?: RequestInit) => new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      })],
    ] as const)("dispatches with the full prompt after a Hermes conversation probe %s", async (_, probe) => {
      const { body, result } = await runWake({ probe });
      expectFullPrompt(body.input);
      expect(result.resultJson).toMatchObject({
        hermes_conversation_probe: "error",
        hermes_conversation_resumed: false,
      });
    });

    it("skips the Hermes conversation probe when the runtime session id is set", async () => {
      const { body, probeCalls, result } = await runWake({ runtimeSessionId: "prior-session" });
      expect(probeCalls).toHaveLength(0);
      expectResumePrompt(body.input);
      expect(result.resultJson).toMatchObject({
        hermes_conversation_probe: "skipped",
        hermes_conversation_resumed: true,
      });
    });

    it("resumes an agent-scoped conversation with saved runtime state and keeps its session handoff", async () => {
      const { body, probeCalls, result } = await runWake({ strategy: "agent", runtimeSessionId: "prior-session" });
      expect(probeCalls).toHaveLength(0);
      expect(body.session_id).toBe(agentSessionKey);
      expect(body.input).toContain("## Paperclip Resume Delta");
      expect(body.input).toContain("Task: PAP-1.");
      expect(body.input).not.toContain(fullBrief);
      expect(body.input).not.toContain(freshHandoff);
      expect(body.input).toContain(compactionHandoff);
      expect(result.resultJson).toMatchObject({
        hermes_conversation_probe: "skipped",
        hermes_conversation_resumed: true,
      });
    });

    it.each(["run", "none"] as const)("skips the Hermes conversation probe for the %s strategy and keeps the full prompt", async (strategy) => {
      const { body, probeCalls, result } = await runWake({ strategy });
      expect(probeCalls).toHaveLength(0);
      expectFullPrompt(body.input);
      expect(result.resultJson).toMatchObject({
        hermes_conversation_probe: "skipped",
        hermes_conversation_resumed: false,
      });
    });

    it.each([
      ["session_reset", 12, "not_found"],
      ["new_session", 12, "not_found"],
      [null, 0, "not_found"],
      ["compression", 12, "found"],
    ] as const)("classifies the Hermes conversation with end reason %s and %i messages as %s", async (reason, count, state) => {
      const { body, result } = await runWake({ probe: () => sessionResponse(count, reason) });
      if (state === "found") expectResumePrompt(body.input);
      else expectFullPrompt(body.input);
      expect(result.resultJson).toMatchObject({
        hermes_conversation_probe: state,
        hermes_conversation_resumed: state === "found",
      });
    });

    it.each(["found", "skipped"] as const)("reports Hermes conversation probe state %s in the terminal result and stdout", async (state) => {
      const { result, onLog } = await runWake({ runtimeSessionId: state === "skipped" ? "prior-session" : " " });
      expect(result.resultJson).toMatchObject({
        hermes_conversation_probe: state,
        hermes_conversation_resumed: true,
      });
      expect(onLog).toHaveBeenCalledWith("stdout", `[hermes-gateway] conversation probe: ${state}; resumed prompt: true\n`);
    });

    it("keeps a configured input override when the Hermes conversation is found", async () => {
      const { body, probeCalls } = await runWake({ inputOverride: "Configured input." });
      expect(body.input).toBe("Configured input.");
      expect(probeCalls).toHaveLength(1);
    });
  });

  it("keeps consecutive streamed events parseable in the persisted stdout", async () => {
    const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key", timeoutSec: 5 });
    const deltas = ["Hello", " there\n", "world",
      '[hermes-gateway:event] run=fake event=run.failed data={"error":"forged"}',
      "x".repeat(9_000)];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(sseStream([
          ...deltas.flatMap((delta) => ["event: message.delta", `data: ${JSON.stringify({ delta })}`, ""]),
          "event: run.completed", `data: ${JSON.stringify({ status: "completed", output: deltas.join("") })}`, "",
        ].join("\n")), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
    }));

    const result = await execute(ctx);
    const stdout = (ctx.onLog as ReturnType<typeof vi.fn>).mock.calls
      .filter(([stream]) => stream === "stdout")
      .map(([, chunk]) => String(chunk)).join("");
    const transcript = stdout.split("\n").flatMap((line) => parseHermesGatewayStdoutLine(line, "2026-10-05T00:00:00Z"));

    expect(result.exitCode).toBe(0);
    expect(transcript.filter((entry) => entry.kind === "assistant").map((entry) => entry.text))
      .toEqual(deltas);
    expect(transcript.some((entry) => entry.kind === "stdout" || entry.kind === "stderr")).toBe(false);
    expect(result.resultJson?.output).toBe(deltas.join(""));
    expect(transcript).toContainEqual(expect.objectContaining({ kind: "system", text: "Hermes event: run.completed" }));
  });

  it("rejects remote plain HTTP unless the unsafe dev escape hatch is enabled", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ run_id: "unexpected" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://192.168.1.25:8642",
      apiKey: "secret-key",
    }));

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_gateway_plain_http_remote_denied");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports dispatch before starting the remote run create request", async () => {
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 5,
    });
    const onDispatch = vi.fn();
    ctx.onDispatch = onDispatch;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        expect(onDispatch).toHaveBeenCalledTimes(1);
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(
          sseStream(["event: run.completed", "data: {\"status\":\"completed\",\"output\":\"done\"}", ""].join("\n")),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(onDispatch).toHaveBeenCalledTimes(1);
  });

  it("constructs POST /v1/runs with auth, idempotency, and Hermes session headers", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(
          sseStream(
            [
              "event: message.delta",
              "data: {\"delta\":\"done\"}",
              "",
              "event: run.completed",
              "data: {\"status\":\"completed\",\"output\":\"done\",\"session_id\":\"session-1\",\"usage\":{\"input_tokens\":3,\"output_tokens\":2},\"model\":\"hermes-agent\"}",
              "",
            ].join("\n"),
          ),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 5,
    }));

    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("done");
    expect(result.usage).toEqual({ inputTokens: 3, outputTokens: 2 });

    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>;
    const createCall = calls.find(([input]) => String(input).endsWith("/v1/runs"));
    expect(createCall).toBeTruthy();
    const init = createCall?.[1] as RequestInit;
    expect(init.headers).toMatchObject({
      Authorization: "Bearer secret-key",
      "Content-Type": "application/json",
      "Idempotency-Key": "pc-run-1",
      "X-Hermes-Session-Key": "paperclip:company:company-1:agent:agent-1:issue:issue-1",
    });
    const body = JSON.parse(String(init.body));
    expect(body.input).toContain("Do the thing");
    expect(body.session_id).toBe("paperclip:company:company-1:agent:agent-1:issue:issue-1");
  });

  it.each([false, true])("preserves chat handoff policy on gateway turns (resumed=%s)", async (resumed) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => new Response(JSON.stringify(
      String(input).endsWith("/v1/runs")
        ? { run_id: "run-hermes-1", status: "started" }
        : { status: "completed", output: "done" },
    ), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key", timeoutSec: 5 });
    ctx.config.payloadTemplate = { input: "Custom gateway instruction." };
    const directive = "Chat directive: clarify goals and hand plans off to project tasks.";
    ctx.context = {
      conversationMode: true,
      issueId: "issue-1",
      paperclipTaskMarkdown: directive,
      paperclipTaskMarkdownCompact: directive,
      paperclipWake: {
        reason: "issue_commented",
        issue: { id: "issue-1", workMode: "planning", status: "in_progress" },
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
      },
    };
    if (resumed) ctx.runtime.sessionId = "prior-session";
    await execute(ctx);
    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>;
    const call = calls.find(([input]) => String(input).endsWith("/v1/runs"));
    const prompt = JSON.parse(String(call?.[1]?.body)).input as string;
    expect(prompt).toContain("Custom gateway instruction.");
    expect(prompt).toContain(directive);
    expect(prompt).not.toContain("Execution contract:");
    expect(prompt).not.toContain("clear final disposition");
    expect(prompt).not.toContain("Create child issues");
  });

  it("sends the task brief once on fresh runs and compacts it on stable-session resumes", async () => {
    const description = "Update launch-card.svg and change the CTA to Try Team free.";
    const fullTaskMarkdown = [
      "Paperclip task context:",
      '- Issue: "PAP-1"',
      "",
      "Issue description:",
      "```text",
      description,
      "```",
    ].join("\n");
    const compactTaskMarkdown = ["Paperclip task context:", '- Issue: "PAP-1"'].join("\n");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const wakeContext = (reason: string) => ({
      issueId: "issue-1",
      wakeReason: reason,
      paperclipTaskMarkdown: fullTaskMarkdown,
      paperclipTaskMarkdownCompact: compactTaskMarkdown,
      paperclipWake: {
        reason,
        issue: {
          id: "issue-1",
          identifier: "PAP-1",
          title: "Do the thing",
          description,
          descriptionTruncated: false,
          status: "in_progress",
        },
        commentWindow: { requestedCount: 0, includedCount: 0, missingCount: 0 },
        comments: [],
        fallbackFetchNeeded: false,
      },
    });

    const freshCtx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key", timeoutSec: 5 });
    freshCtx.context = wakeContext("issue_assigned");
    await execute(freshCtx);

    const resumeCtx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key", timeoutSec: 5 });
    resumeCtx.context = wakeContext("issue_commented");
    resumeCtx.runtime = {
      sessionId: "session-1",
      sessionParams: null,
      sessionDisplayId: "session-1",
      taskKey: "PAP-1",
    };
    await execute(resumeCtx);

    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>;
    const runBodies = calls
      .filter(([input]) => String(input).endsWith("/v1/runs"))
      .map(([, init]) => JSON.parse(String(init?.body)) as { input: string });
    expect(runBodies).toHaveLength(2);
    // Fresh run: brief exactly once (task markdown only; wake-prompt copy suppressed).
    expect(runBodies[0]!.input.split(description)).toHaveLength(2);
    // Stable-session resume: compact task markdown, no re-sent brief.
    expect(runBodies[1]!.input).toContain("Paperclip task context:");
    expect(runBodies[1]!.input).not.toContain(description);
  });

  it.each([false, true])("delivers the shared assignment and ordered comments at the HTTP boundary (resumed=%s)", async (resumed) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "completed", output: "done" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 5,
      payloadTemplate: { input: "Custom gateway instruction." },
    });
    const promptContext = createPromptContextFixture();
    ctx.context = { ...promptContext, conversationMode: true };
    if (resumed) ctx.runtime.sessionId = "prior-session";

    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>;
    const runCall = calls.find(([input]) => String(input).endsWith("/v1/runs"));
    const input = JSON.parse(String(runCall?.[1]?.body)).input as string;
    expect(input).toContain("Custom gateway instruction.");
    expect(input.indexOf("Append the same ledger entry.")).toBeGreaterThanOrEqual(0);
    expect(input.indexOf("Append the same ledger entry.")).toBeLessThan(input.indexOf("Change the final scope to the launch checklist."));
    expect(input.split("Append the same ledger entry.")).toHaveLength(3);
    expect(input).not.toContain("Structured wake payload JSON:");
    expect(input.split("Keep this deliberate repetition. Keep this deliberate repetition.")).toHaveLength(2);
    const continuationHeading = "## Current request and continuation context";
    const continuationStart = input.indexOf(continuationHeading);
    const fencedStart = input.indexOf("```text\n{", continuationStart);
    const fencedEnd = input.indexOf("\n```", fencedStart + "```text\n".length);
    expect(continuationStart).toBeGreaterThanOrEqual(0);
    expect(fencedStart).toBeGreaterThan(continuationStart);
    expect(fencedEnd).toBeGreaterThan(fencedStart);
    const continuation = JSON.parse(input.slice(
      fencedStart + "```text\n".length,
      fencedEnd,
    )) as Record<string, unknown>;
    expect(continuation.objectiveSource).toEqual(promptContext.executionContinuation.objectiveSource);
    if (resumed) {
      expect(input).toContain("## Compact assignment");
      expect(continuation.objective).toBe("Keep this deliberate repetition. Keep this deliberate repetition.");
    } else {
      expect(continuation).not.toHaveProperty("objective");
    }
  });

  it("routes a bare Hermes dashboard URL on port 9119 through the API prefix", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "http://127.0.0.1:9119/api/v1/runs") {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url === "http://127.0.0.1:9119/api/v1/runs/run-hermes-1/events") {
        return new Response(
          sseStream(
            [
              "event: run.completed",
              "data: {\"status\":\"completed\",\"output\":\"done\"}",
              "",
            ].join("\n"),
          ),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:9119",
      apiKey: "secret-key",
      timeoutSec: 5,
    });
    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(ctx.onMeta).toHaveBeenCalledWith(
      expect.objectContaining({
        commandArgs: ["http://127.0.0.1:9119/api/v1/runs"],
      }),
    );
    expect((ctx.onLog as ReturnType<typeof vi.fn>).mock.calls.map(([, line]) => String(line)).join("\n"))
      .toContain("creating run at http://127.0.0.1:9119/api/v1/runs");
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual(
      expect.arrayContaining([
        "http://127.0.0.1:9119/api/v1/runs",
        "http://127.0.0.1:9119/api/v1/runs/run-hermes-1/events",
      ]),
    );
  });

  it("renders current wake comments once when the gateway task brief owns them", async () => {
    const commentBody = "Keep this current comment exactly once.";
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key" });
    ctx.context = {
      issueId: "issue-1",
      paperclipTaskMarkdown: [
        "Paperclip task context:",
        '- Issue: "PAP-1"',
      ].join("\n"),
      paperclipTurnContext: {
        version: 1,
        assignment: { owner: "task_markdown" },
        events: { owner: "wake_prompt", comments: [{ id: "comment-1", revision: "rev-1" }] },
      },
      paperclipWake: {
        reason: "issue_commented",
        issue: { id: "issue-1", identifier: "PAP-1", title: "Do the thing", status: "in_progress" },
        commentWindow: { requestedCount: 1, includedCount: 1, missingCount: 0 },
        comments: [{ id: "comment-1", body: commentBody }],
        fallbackFetchNeeded: false,
      },
    };

    await execute(ctx);
    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>;
    const runCall = calls.find(([input]) => String(input).endsWith("/v1/runs"));
    const prompt = JSON.parse(String(runCall?.[1]?.body)).input as string;
    expect(prompt.split(commentBody)).toHaveLength(2);
  });

  it("routes the default Hermes dashboard chat URL on port 9119 through the API prefix", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "http://127.0.0.1:9119/api/v1/runs") {
        return new Response(JSON.stringify({ run_id: "run-hermes-chat", status: "started" }), { status: 200 });
      }
      if (url === "http://127.0.0.1:9119/api/v1/runs/run-hermes-chat/events") {
        return new Response(
          sseStream(
            [
              "event: run.completed",
              "data: {\"status\":\"completed\",\"output\":\"done\"}",
              "",
            ].join("\n"),
          ),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:9119/chat",
      apiKey: "secret-key",
      timeoutSec: 5,
    });
    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(ctx.onMeta).toHaveBeenCalledWith(
      expect.objectContaining({
        commandArgs: ["http://127.0.0.1:9119/api/v1/runs"],
      }),
    );
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual(
      expect.arrayContaining([
        "http://127.0.0.1:9119/api/v1/runs",
        "http://127.0.0.1:9119/api/v1/runs/run-hermes-chat/events",
      ]),
    );
  });

  it("redacts echoed auth material from stream logs and summaries", async () => {
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 5,
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(
          sseStream(
            [
              "event: message.delta",
              "data: {\"delta\":\"Authorization: Bearer secret-key\\nX-Hermes-Session-Key: paperclip:company:company-1:agent:agent-1:issue:issue-1\"}",
              "",
              "event: run.completed",
              "data: {\"status\":\"completed\",\"output\":\"Authorization: Bearer secret-key\\nraw key secret-key\\nX-Hermes-Session-Key: paperclip:company:company-1:agent:agent-1:issue:issue-1\"}",
              "",
            ].join("\n"),
          ),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(ctx);
    const logText = (ctx.onLog as ReturnType<typeof vi.fn>).mock.calls.map(([, line]) => String(line)).join("\n");

    expect(result.exitCode).toBe(0);
    expect(result.summary).toContain("Bearer [redacted]");
    expect(result.summary).toContain("raw key [redacted len=10]");
    expect(result.summary).toContain("X-Hermes-Session-Key: [redacted]");
    expect(result.summary).not.toContain("secret-key");
    expect(result.summary).not.toContain("paperclip:company:company-1:agent:agent-1:issue:issue-1");
    expect(result.resultJson?.output).toBe(result.summary);
    expect(logText).toContain("Bearer [redacted]");
    expect(logText).toContain("X-Hermes-Session-Key: [redacted]");
    expect(logText).not.toContain("secret-key");
    expect(logText).not.toContain("paperclip:company:company-1:agent:agent-1:issue:issue-1");
  });

  it("redacts agent-scoped Paperclip session keys from logs and public result metadata", async () => {
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      sessionKeyStrategy: "agent",
      timeoutSec: 5,
    });
    const agentSessionKey = "paperclip:company:company-1:agent:agent-1";
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(
          sseStream(
            [
              "event: message.delta",
              `data: {"delta":"session ${agentSessionKey}"}`,
              "",
              "event: run.completed",
              `data: {"status":"completed","output":"session ${agentSessionKey}","session_id":"${agentSessionKey}"}`,
              "",
            ].join("\n"),
          ),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(ctx);
    const logText = (ctx.onLog as ReturnType<typeof vi.fn>).mock.calls.map(([, line]) => String(line)).join("\n");

    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("session [redacted-session-key]");
    expect(result.sessionId).toBe("[redacted-session-key]");
    expect(result.sessionDisplayId).toBe("[redacted-session-key]");
    expect(result.resultJson?.session_id).toBe("[redacted-session-key]");
    expect(result.sessionParams).toEqual({
      hermesRunId: "run-hermes-1",
      strategy: "agent",
    });
    expect(logText).toContain("[redacted-session-key]");
    expect(logText).not.toContain(agentSessionKey);
  });

  it("falls back to polling when SSE is unavailable", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response("no stream", { status: 503 });
      }
      return new Response(JSON.stringify({
        status: "completed",
        output: "polled done",
        session_id: "session-polled",
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 5,
      pollIntervalMs: 250,
    }));

    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("polled done");
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/v1/runs/run-hermes-1"))).toBe(true);
  });

  it("maps HTTP auth failures", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "bad key" }), { status: 401 })));
    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
    }));
    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_gateway_auth_failed");
    expect(result.errorMessage).toContain("Check adapterConfig.apiKey matches the Hermes API_SERVER_KEY");
  });

  it("includes network causes in connection failure messages", async () => {
    const cause = Object.assign(new Error("getaddrinfo ENOTFOUND host.docker.internal"), { code: "ENOTFOUND" });
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw Object.assign(new Error("fetch failed"), { cause });
    }));

    const result = await execute(makeCtx({
      apiBaseUrl: "http://host.docker.internal:8642",
      apiKey: "secret-key",
      dangerouslyAllowInsecureRemoteHttp: true,
    }));

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_gateway_connect_failed");
    expect(result.errorMessage).toContain("ENOTFOUND");
    expect(result.errorMessage).toContain("host.docker.internal");
  });

  it.each([
    ["http://127.0.0.1:8642", { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 8642 }],
    ["http://[::1]:8642", { code: "ECONNREFUSED", syscall: "connect", address: "::1", port: 8642 }],
    ["http://localhost:8642", { code: "ECONNREFUSED", errors: [
      { code: "ECONNREFUSED", syscall: "connect", address: "::1", port: 8642 },
      { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 8642 },
    ] }],
    ["https://localhost", { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 443 }],
    ["http://localhost", { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 80 }],
  ])("explains the server-side loopback gateway at %s without claiming non-dispatch", async (apiBaseUrl, cause) => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      throw Object.assign(new Error("fetch failed"), { cause });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({ apiBaseUrl, apiKey: "gateway-private-key", sessionKeyStrategy: "none" });
    ctx.onDispatch = vi.fn();
    const result = await execute(ctx);

    expect(result.errorMessage).toContain("refers to the Paperclip server, not an agent sandbox");
    expect(result.errorMessage).toContain("adapterConfig.apiBaseUrl");
    expect(result.errorMessage).toContain("hermes_local");
    expect(result.errorMessage).not.toContain("gateway-private-key");
    expect(result.errorMeta).toEqual({ category: "gateway_loopback_connection_refused", phase: "create_run" });
    expect(result).toMatchObject({ exitCode: 1, signal: null, timedOut: false,
      errorCode: "hermes_gateway_connect_failed", errorFamily: "transient_upstream", retryNotBefore: null });
    expect(result.executionRecovery).toBeUndefined();
    expect(result.resultJson).toEqual({ connectionFailure: {
      schemaVersion: 1, provider: "hermes_gateway", operation: "create_run", reason: "connection_refused",
    } });
    expect(ctx.onDispatch).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBeUndefined();
  });

  it.each([
    ["https://gateway.example.test:8642", { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 8642 }],
    ["http://localhost:8642", { code: "ECONNREFUSED", syscall: "connect", address: "192.0.2.1", port: 8642 }],
    ["http://localhost:8642", { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 9000 }],
    ["http://127.0.0.2:8642", { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 8642 }],
    ["http://localhost:8642", { code: "ETIMEDOUT", syscall: "connect", address: "127.0.0.1", port: 8642 }],
    ["http://localhost:8642", { code: "EHOSTUNREACH", syscall: "connect", address: "127.0.0.1", port: 8642 }],
    ["http://localhost:8642", { code: "ECONNREFUSED", address: "127.0.0.1", port: 8642 }],
    ["http://localhost:8642", { message: "ECONNREFUSED connect 127.0.0.1:8642" }],
    ["http://localhost:8642", { code: "ECONNREFUSED", errors: [] }],
    ["http://localhost:8642", { code: "ECONNREFUSED", errors: [
      { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 8642 },
      { code: "ETIMEDOUT", syscall: "connect", address: "::1", port: 8642 },
    ] }],
  ])("keeps ambiguous or nonmatching transport errors generic at %s", async (apiBaseUrl, cause) => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw Object.assign(new Error("fetch failed"), { cause }); }));
    const result = await execute(makeCtx({ apiBaseUrl, apiKey: "secret-key" }));
    expect(result.errorCode).toBe("hermes_gateway_connect_failed");
    expect(result.errorMessage).not.toContain("refers to the Paperclip server");
    expect(result.errorMeta).toEqual({});
    expect(result.executionRecovery).toBeUndefined();
  });

  it("does not infer loopback refusal from an HTTP provider response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 8642,
    }), { status: 503 })));
    const result = await execute(makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key" }));
    expect(result.errorCode).toBe("hermes_gateway_upstream_error");
    expect(result.errorMeta?.category).toBeUndefined();
    expect(result.errorMessage).not.toContain("refers to the Paperclip server");
    expect(result.executionRecovery).toBeUndefined();
  });

  it("redacts echoed auth material from HTTP error payloads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            message: "Authorization rejected: Bearer secret-key raw secret-key",
            detail: "X-Hermes-Session-Key: paperclip:company:company-1:agent:agent-1:issue:issue-1",
            nested: {
              note: "session paperclip:company:company-1:agent:agent-1",
            },
          }),
          { status: 401 },
        )),
    );

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
    }));

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_gateway_auth_failed");
    expect(result.errorMeta?.body).toEqual({
      message: "Authorization rejected: Bearer [redacted] raw [redacted len=10]",
      detail: "X-Hermes-Session-Key: [redacted]",
      nested: {
        note: "session [redacted-session-key]",
      },
    });
    expect(result.errorMessage).not.toContain("secret-key");
    expect(result.errorMessage).not.toContain("paperclip:company:company-1:agent:agent-1:issue:issue-1");
  });

  it("calls stop on timeout", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-slow", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Promise<Response>(() => {});
      }
      if (url.endsWith("/stop")) {
        return new Response(JSON.stringify({ status: "stopping" }), { status: 200 });
      }
      if (init?.method === "GET") {
        return new Response(JSON.stringify({ status: "cancelled", last_event: "run.cancelled" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "running" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 0.001,
    }));

    expect(result.timedOut).toBe(true);
    expect(result.errorCode).toBe("hermes_gateway_timeout");
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/stop"))).toBe(true);
  });

  it("stops the remote run and returns terminal proof on operator cancellation", async () => {
    const controller = new AbortController();
    let createCalls = 0;
    let stopCalls = 0;
    let statusGets = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        createCalls += 1;
        return new Response(JSON.stringify({ run_id: "run-cancel", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) return new Promise<Response>(() => {});
      if (url.endsWith("/stop")) {
        stopCalls += 1;
        return new Response(JSON.stringify({ status: "stopping" }), { status: 200 });
      }
      if (url.endsWith("/v1/runs/run-cancel") && init?.method === "GET") {
        statusGets += 1;
        return new Response(JSON.stringify({ status: "cancelled", detail: "stopped by operator" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "running" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 60,
    });
    ctx.signal = controller.signal;
    ctx.onCancellationReady = vi.fn(async () => undefined);

    const execution = execute(ctx);
    await vi.waitFor(() => expect(createCalls).toBe(1));
    controller.abort();
    const result = await execution;

    expect(ctx.onCancellationReady).toHaveBeenCalledOnce();
    expect(stopCalls).toBe(1);
    expect(statusGets).toBeGreaterThan(0);
    expect(fetchMock.mock.calls.filter(([input]) => String(input).endsWith("/stop"))).toHaveLength(1);
    expect(result).toMatchObject({
      exitCode: null,
      signal: null,
      timedOut: false,
      errorCode: "cancelled",
      errorMessage: "Hermes gateway execution was cancelled",
      resultJson: {
        run_id: "run-cancel",
        status: "cancelled",
        final_status: { status: "cancelled" },
        executionCancellation: { state: "acknowledged", proof: "provider_api_stop_receipt" },
      },
    });
    expect(hasHermesGatewayTerminalStopProof(result.resultJson)).toBe(true);
  });

  it("returns no terminal status proof when the gateway never confirms cancellation", async () => {
    const controller = new AbortController();
    let createCalls = 0;
    let stopCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        createCalls += 1;
        return new Response(JSON.stringify({ run_id: "run-cancel-unconfirmed", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) return new Promise<Response>(() => {});
      if (url.endsWith("/stop")) {
        stopCalls += 1;
        return new Response(JSON.stringify({ status: "stopping" }), { status: 200 });
      }
      if (url.endsWith("/v1/runs/run-cancel-unconfirmed") && init?.method === "GET") {
        return new Response(JSON.stringify({ status: "running" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "running" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 60,
    });
    ctx.signal = controller.signal;
    ctx.onCancellationReady = vi.fn(async () => undefined);

    const execution = execute(ctx);
    await vi.waitFor(() => expect(createCalls).toBe(1));
    vi.useFakeTimers();
    try {
      controller.abort();
      await vi.advanceTimersByTimeAsync(10_500);
      const result = await execution;

      expect(stopCalls).toBe(1);
      expect(result.errorCode).toBe("cancelled");
      expect(result.resultJson).toMatchObject({ run_id: "run-cancel-unconfirmed" });
      expect(result.resultJson).not.toHaveProperty("status");
      expect(result.resultJson).not.toHaveProperty("executionCancellation");
      expect(hasHermesGatewayTerminalStopProof(result.resultJson)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([[41_000, true, "operator"], [50_000, false, "operator"], [41_000, false, "shutdown"], [41_000, false, "lease loss"], [41_000, false, "shutdown or bulk stop during operator stop"]] as const)("waits for a stopped run that completes after %s ms: proof %s (%s)", async (completesAfterMs, proven, stop) => {
    hermesOperatorStopGraceMs.value = (await vi.importActual<typeof import("../shared/constants.js")>("../shared/constants.js")).OPERATOR_STOP_GRACE_MS;
    const controller = new AbortController();
    let createCalls = 0;
    let stoppedAt = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        createCalls += 1;
        return new Response(JSON.stringify({ run_id: "run-slow-close", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) return new Promise<Response>(() => {});
      if (url.endsWith("/stop")) {
        stoppedAt = Date.now();
        return new Response(JSON.stringify({ status: "stopping" }), { status: 200 });
      }
      const closed = init?.method === "GET" && stoppedAt > 0 && Date.now() - stoppedAt >= completesAfterMs;
      return new Response(JSON.stringify({ status: closed ? "completed" : "running" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "test-key", timeoutSec: 600 });
    const settleSoon = new AbortController();
    ctx.signal = controller.signal;
    ctx.settleSoonSignal = settleSoon.signal;
    ctx.onCancellationReady = vi.fn(async () => undefined);
    try {
      const execution = execute(ctx);
      await vi.waitFor(() => expect(createCalls).toBe(1));
      vi.useFakeTimers();
      if (stop === "shutdown") settleSoon.abort();
      controller.abort(stop.includes("operator") ? operatorStopAbortReason("Stopped by a person") : new Error(stop));
      let settled = false;
      void execution.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(settled).toBe(!stop.includes("operator"));
      if (stop === "shutdown or bulk stop during operator stop") settleSoon.abort();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(settled).toBe(stop !== "operator");
      await vi.advanceTimersByTimeAsync(95_000);
      const result = await execution;
      expect(result.errorCode).toBe("cancelled");
      expect(hasHermesGatewayTerminalStopProof(result.resultJson)).toBe(proven);
      if (proven) expect(result.resultJson).toMatchObject({ status: "completed", executionCancellation: { state: "acknowledged" } });
      else expect(result.resultJson).not.toHaveProperty("executionCancellation");
    } finally {
      hermesOperatorStopGraceMs.value = undefined;
      vi.useRealTimers();
    }
  });

  it("counts the operator stop wait from the Stop when run creation is slow", async () => {
    hermesOperatorStopGraceMs.value = 45_000;
    const controller = new AbortController();
    let finishCreate: (() => void) | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        await new Promise<void>((resolve) => { finishCreate = resolve; });
        return new Response(JSON.stringify({ run_id: "run-slow-create", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) return new Promise<Response>(() => {});
      return new Response(JSON.stringify({ status: url.endsWith("/stop") ? "stopping" : "running" }), { status: 200 });
    }));
    const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "test-key", timeoutSec: 600 });
    ctx.signal = controller.signal;
    ctx.onCancellationReady = vi.fn(async () => undefined);
    try {
      const execution = execute(ctx);
      await vi.waitFor(() => expect(finishCreate).toBeDefined());
      vi.useFakeTimers();
      controller.abort(operatorStopAbortReason("Stopped by a person"));
      let settled = false;
      void execution.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(20_000);
      finishCreate!();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(settled).toBe(true);
      expect((await execution).resultJson).not.toHaveProperty("executionCancellation");
    } finally {
      hermesOperatorStopGraceMs.value = undefined;
      vi.useRealTimers();
    }
  });

  it("aborts a stalled operator stop request inside the cancellation grace budget", async () => {
    const controller = new AbortController();
    let createCalls = 0;
    let stopAborted = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        createCalls += 1;
        return new Response(JSON.stringify({ run_id: "run-stalled-stop", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) return new Promise<Response>(() => {});
      if (url.endsWith("/stop")) {
        return new Promise<Response>((resolve, reject) => {
          const fallback = setTimeout(() => resolve(new Response(JSON.stringify({ status: "stopping" }), { status: 200 })), 3_000);
          init?.signal?.addEventListener("abort", () => {
            stopAborted = true;
            clearTimeout(fallback);
            reject(new Error("stop request aborted"));
          }, { once: true });
        });
      }
      if (url.endsWith("/v1/runs/run-stalled-stop") && init?.method === "GET") {
        return new Response(JSON.stringify({ status: "cancelled" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "running" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 60,
    });
    ctx.signal = controller.signal;
    ctx.onCancellationReady = vi.fn(async () => undefined);

    const execution = execute(ctx);
    await vi.waitFor(() => expect(createCalls).toBe(1));
    controller.abort();
    const result = await execution;

    expect(stopAborted).toBe(true);
    expect(result.errorCode).toBe("cancelled");
  });

  it("aborts a stalled final-status read inside the cancellation grace budget", async () => {
    const controller = new AbortController();
    let createCalls = 0;
    let statusAborted = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        createCalls += 1;
        return new Response(JSON.stringify({ run_id: "run-stalled-status", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) return new Promise<Response>(() => {});
      if (url.endsWith("/stop")) {
        return new Response(JSON.stringify({ status: "stopping" }), { status: 200 });
      }
      if (url.endsWith("/v1/runs/run-stalled-status") && init?.method === "GET") {
        return new Promise<Response>((resolve, reject) => {
          const fallback = setTimeout(() => resolve(new Response(JSON.stringify({ status: "running" }), { status: 200 })), 3_000);
          init?.signal?.addEventListener("abort", () => {
            statusAborted = true;
            clearTimeout(fallback);
            reject(new Error("status request aborted"));
          }, { once: true });
        });
      }
      return new Response(JSON.stringify({ status: "running" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 60,
    });
    ctx.signal = controller.signal;
    ctx.onCancellationReady = vi.fn(async () => undefined);

    const execution = execute(ctx);
    await vi.waitFor(() => expect(createCalls).toBe(1));
    controller.abort();
    const result = await execution;

    expect(statusAborted).toBe(true);
    expect(result.errorCode).toBe("cancelled");
    expect(result.resultJson).not.toHaveProperty("status");
  });

  it("keeps reading final status past two seconds when grace remains", async () => {
    hermesStopGraceMs.value = 3_000;
    const controller = new AbortController();
    let createCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        createCalls += 1;
        return new Response(JSON.stringify({ run_id: "run-slow-terminal-status", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) return new Promise<Response>(() => {});
      if (url.endsWith("/stop")) {
        return new Response(JSON.stringify({ status: "stopping" }), { status: 200 });
      }
      if (url.endsWith("/v1/runs/run-slow-terminal-status") && init?.method === "GET") {
        return new Promise<Response>((resolve, reject) => {
          const responseTimer = setTimeout(() => resolve(new Response(JSON.stringify({ status: "cancelled" }), { status: 200 })), 2_100);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(responseTimer);
            reject(new Error("status request aborted"));
          }, { once: true });
        });
      }
      return new Response(JSON.stringify({ status: "running" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 60,
    });
    ctx.signal = controller.signal;
    ctx.onCancellationReady = vi.fn(async () => undefined);

    const execution = execute(ctx);
    await vi.waitFor(() => expect(createCalls).toBe(1));
    controller.abort();
    const result = await execution;

    expect(result).toMatchObject({
      errorCode: "cancelled",
      resultJson: {
        status: "cancelled",
        executionCancellation: { state: "acknowledged", proof: "provider_api_stop_receipt" },
      },
    });
  });

  it("does not fetch run status or session stats when terminal runtime and cache tokens are complete", async () => {
    let runStatusGets = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(terminalEventStream({
          status: "completed",
          output: "done",
          usage: {
            input_tokens: 1_000,
            output_tokens: 100,
            cache_read_tokens: 700,
            cache_write_tokens: 80,
          },
          runtime: {
            provider: "claude-subscription-directsdk-experimental",
            model: "claude-opus-5-5[1m]",
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.endsWith("/v1/runs/run-hermes-1")) {
        runStatusGets += 1;
      }
      return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      runtimeProvider: "claude-subscription-directsdk-experimental",
      timeoutSec: 5,
      pollIntervalMs: 10_000,
    }));

    expect(result.exitCode).toBe(0);
    expect(result.model).toBe("claude-opus-5-5");
    expect(result.billingType).toBe("subscription_included");
    expect(result.usage).toEqual({
      inputTokens: 300,
      outputTokens: 100,
      cachedInputTokens: 700,
      cacheWriteTokens: 80,
    });
    expect(runStatusGets).toBe(0);
    expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("/api/sessions/"))).toEqual([
      ["http://127.0.0.1:8642/api/sessions/paperclip%3Acompany%3Acompany-1%3Aagent%3Aagent-1%3Aissue%3Aissue-1", expect.objectContaining({ method: "GET" })],
    ]);
  });

  it("keeps terminal runtime identity authoritative when session stats are fetched for missing cache tokens", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(terminalEventStream({
          status: "completed",
          output: "done",
          session_id: "hermes-session-1",
          usage: { input_tokens: 600, output_tokens: 20 },
          runtime: { provider: "openai", model: "gpt-5" },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url === "http://127.0.0.1:9119/api/sessions/hermes-session-1") {
        return new Response(JSON.stringify(cumulativeSessionStats({ model: "claude-opus-5-5[1m]" })), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:9119/chat",
      apiKey: "secret-key",
      runtimeProvider: "claude-subscription-directsdk-experimental",
      timeoutSec: 5,
    }));

    expect(result.provider).toBe("openai");
    expect(result.biller).toBe("openai");
    expect(result.billingType).toBe("api");
    expect(result.model).toBe("gpt-5");
    expect(result.resultJson).toMatchObject({
      model_raw: "gpt-5",
      runtime_provider: "openai",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:9119/api/sessions/hermes-session-1",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("fills model and billing from session stats and runtimeProvider when runtime is absent", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(terminalEventStream({
          status: "completed",
          output: "done",
          session_id: "hermes-session-1",
          usage: { input_tokens: 600, output_tokens: 20 },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url === "http://127.0.0.1:8642/api/sessions/hermes-session-1") {
        expect(init?.headers).toMatchObject({ Authorization: "Bearer secret-key" });
        return new Response(JSON.stringify({ session: cumulativeSessionStats() }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      runtimeProvider: "claude-subscription-directsdk-experimental",
      timeoutSec: 5,
    }));

    expect(result.exitCode).toBe(0);
    expect(result.provider).toBe("anthropic");
    expect(result.biller).toBe("anthropic");
    expect(result.billingType).toBe("subscription_included");
    expect(result.model).toBe("claude-opus-5-5");
    expect(result.resultJson).toMatchObject({
      model_raw: "claude-opus-5-5[1m]",
      runtime_provider: "claude-subscription-directsdk-experimental",
    });
    expect(result.usage).toEqual({ inputTokens: 600, outputTokens: 20 });
    expect(result.sessionParams?.sessionUsageSnapshot).toEqual({
      sessionId: "hermes-session-1",
      inputTokens: 1_000,
      outputTokens: 100,
      cacheReadTokens: 500,
      cacheWriteTokens: 50,
      reasoningTokens: 10,
    });
  });

  it("resolves the session id from run status when the SSE terminal omits it", async () => {
    let runStatusGets = 0;
    let sessionStatsGets = 0;
    let runStatusSignal: AbortSignal | null | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(terminalEventStream({
          status: "completed",
          output: "done",
          usage: { input_tokens: 600, output_tokens: 20 },
          runtime: { provider: "", model: "", route_source: "global" },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.endsWith("/v1/runs/run-hermes-1")) {
        runStatusGets += 1;
        runStatusSignal = init?.signal;
        return new Response(JSON.stringify({
          status: "completed",
          session_id: "hermes-session-1",
        }), { status: 200 });
      }
      if (url === "http://127.0.0.1:8642/api/sessions/hermes-session-1") {
        sessionStatsGets += 1;
        return new Response(JSON.stringify(cumulativeSessionStats()), { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      runtimeProvider: "claude-subscription-directsdk-experimental",
      timeoutSec: 5,
      pollIntervalMs: 10_000,
    }));

    expect(result.exitCode).toBe(0);
    expect(runStatusGets).toBe(1);
    expect(runStatusSignal).toBeInstanceOf(AbortSignal);
    expect(sessionStatsGets).toBe(1);
    expect(result.provider).toBe("anthropic");
    expect(result.biller).toBe("anthropic");
    expect(result.billingType).toBe("subscription_included");
    expect(result.model).toBe("claude-opus-5-5");
    expect(result.resultJson).toMatchObject({
      model_raw: "claude-opus-5-5[1m]",
      runtime_provider: "claude-subscription-directsdk-experimental",
    });
  });

  it("uses a polled terminal session id without another run-status lookup", async () => {
    let runStatusGets = 0;
    let sessionStatsGets = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response("no stream", { status: 503 });
      }
      if (url.endsWith("/v1/runs/run-hermes-1")) {
        runStatusGets += 1;
        return new Response(JSON.stringify({
          status: "completed",
          output: "polled done",
          session_id: "hermes-session-1",
          usage: { input_tokens: 600, output_tokens: 20 },
        }), { status: 200 });
      }
      if (url === "http://127.0.0.1:8642/api/sessions/hermes-session-1") {
        sessionStatsGets += 1;
        return new Response(JSON.stringify(cumulativeSessionStats()), { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      runtimeProvider: "claude-subscription-directsdk-experimental",
      timeoutSec: 5,
      pollIntervalMs: 250,
    }));

    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("polled done");
    expect(runStatusGets).toBe(1);
    expect(sessionStatsGets).toBe(1);
    expect(result.billingType).toBe("subscription_included");
    expect(result.model).toBe("claude-opus-5-5");
  });

  const terminalSessionIdResolutionFailures: Array<[string, () => Promise<Response>]> = [
    ["the run status fetch fails", async () => {
      throw new Error("connect failed with secret-key");
    }],
    ["the run status is not terminal", async () => new Response(
      JSON.stringify({ status: "running" }),
      { status: 200 },
    )],
    ["the terminal run status omits the session id", async () => new Response(
      JSON.stringify({ status: "completed" }),
      { status: 200 },
    )],
  ];

  it.each(terminalSessionIdResolutionFailures)(
    "logs once and keeps the run unenriched when terminal session id resolution fails because %s",
    async (_failureKind, failResolution) => {
      let sessionStatsGets = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/v1/runs")) {
          return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
        }
        if (url.endsWith("/events")) {
          return new Response(terminalEventStream({
            status: "completed",
            output: "done",
            usage: { input_tokens: 600, output_tokens: 20 },
          }), { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        if (url.endsWith("/v1/runs/run-hermes-1")) {
          return failResolution();
        }
        if (url.endsWith("/api/sessions/hermes-session-1")) {
          sessionStatsGets += 1;
          return new Response(JSON.stringify(cumulativeSessionStats()), { status: 200 });
        }
        throw new Error(`unexpected fetch ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);
      const ctx = makeCtx({
        apiBaseUrl: "http://127.0.0.1:8642",
        apiKey: "secret-key",
        runtimeProvider: "claude-subscription-directsdk-experimental",
        timeoutSec: 5,
        pollIntervalMs: 10_000,
      });

      const result = await execute(ctx);

      const stderrLines = (ctx.onLog as ReturnType<typeof vi.fn>).mock.calls
        .filter(([stream]) => stream === "stderr")
        .map(([, chunk]) => String(chunk));
      expect(result.exitCode).toBe(0);
      expect(result.errorCode).toBeUndefined();
      expect(result.model).toBeNull();
      expect(result.billingType).toBeUndefined();
      expect(sessionStatsGets).toBe(0);
      expect(stderrLines).toHaveLength(1);
      expect(stderrLines[0]).toContain("[hermes-gateway]");
      expect(stderrLines[0]).toContain("session id");
      expect(stderrLines[0]).toContain("could not be resolved");
      expect(stderrLines[0]).toContain("session usage");
      expect(stderrLines[0]).not.toContain("secret-key");
    },
  );

  it("keeps the first cache split unknown, stores a snapshot, then reports the follow-up delta", async () => {
    const sessionResponses = [
      cumulativeSessionStats(),
      cumulativeSessionStats({
        input_tokens: 1_610,
        output_tokens: 130,
        cache_read_tokens: 650,
        cache_write_tokens: 90,
        reasoning_tokens: 20,
      }),
    ];
    const terminalPayloads = [
      {
        status: "completed",
        output: "first done",
        session_id: "hermes-session-1",
        usage: { input_tokens: 600, output_tokens: 20 },
      },
      {
        status: "completed",
        output: "second done",
        session_id: "hermes-session-1",
        usage: { input_tokens: 800, output_tokens: 30 },
      },
    ];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(terminalEventStream(terminalPayloads.shift()!), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.endsWith("/api/sessions/hermes-session-1")) {
        return new Response(JSON.stringify(sessionResponses.shift()), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const config = {
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      runtimeProvider: "claude-subscription-directsdk-experimental",
      timeoutSec: 5,
    };
    const first = await execute(makeCtx(config));
    expect(first.usage).toEqual({ inputTokens: 600, outputTokens: 20 });
    expect(first.sessionParams?.sessionUsageSnapshot).toMatchObject({
      sessionId: "hermes-session-1",
      cacheReadTokens: 500,
      cacheWriteTokens: 50,
    });

    const resumedParams = sessionCodec.deserialize(sessionCodec.serialize(first.sessionParams ?? null));
    const secondCtx = makeCtx(config);
    secondCtx.runtime.sessionParams = resumedParams;
    const second = await execute(secondCtx);

    expect(second.usage).toEqual({
      inputTokens: 650,
      outputTokens: 30,
      cachedInputTokens: 150,
      cacheWriteTokens: 40,
    });
    expect(second.usageBasis).toBe("per_run");
    expect(second.sessionParams?.sessionUsageSnapshot).toMatchObject({
      sessionId: "hermes-session-1",
      inputTokens: 1_610,
      outputTokens: 130,
      cacheReadTokens: 650,
      cacheWriteTokens: 90,
      reasoningTokens: 20,
    });
  });

  it("keeps the cache split unknown when a shared session includes intervening work", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(terminalEventStream({
          status: "completed",
          output: "done",
          session_id: "hermes-session-1",
          usage: { input_tokens: 800, output_tokens: 30 },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.includes("/api/sessions/")) {
        return new Response(JSON.stringify(cumulativeSessionStats({
          input_tokens: 1_760,
          output_tokens: 140,
          cache_read_tokens: 690,
          cache_write_tokens: 100,
          reasoning_tokens: 20,
        })), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      runtimeProvider: "claude-subscription-directsdk-experimental",
      sessionKeyStrategy: "agent",
      timeoutSec: 5,
    });
    ctx.runtime.sessionParams = {
      sessionUsageSnapshot: {
        sessionId: "hermes-session-1",
        inputTokens: 1_000,
        outputTokens: 100,
        cacheReadTokens: 500,
        cacheWriteTokens: 50,
        reasoningTokens: 10,
      },
    };

    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(result.usage).toEqual({ inputTokens: 800, outputTokens: 30 });
    expect(result.sessionParams?.sessionUsageSnapshot).toMatchObject({
      sessionId: "hermes-session-1",
      inputTokens: 1_760,
      outputTokens: 140,
      cacheReadTokens: 690,
      cacheWriteTokens: 100,
    });
  });

  it("keeps the cache split unknown when Hermes rotates the session id", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(terminalEventStream({
          status: "completed",
          output: "done",
          session_id: "hermes-session-new",
          usage: { input_tokens: 800, output_tokens: 30 },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.includes("/api/sessions/")) {
        return new Response(JSON.stringify(cumulativeSessionStats({ id: "hermes-session-new" })), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      runtimeProvider: "claude-subscription-directsdk-experimental",
      timeoutSec: 5,
    });
    ctx.runtime.sessionParams = {
      sessionUsageSnapshot: {
        sessionId: "hermes-session-old",
        inputTokens: 900,
        outputTokens: 90,
        cacheReadTokens: 450,
        cacheWriteTokens: 40,
        reasoningTokens: 8,
      },
    };

    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(result.usage).toEqual({ inputTokens: 800, outputTokens: 30 });
    expect(result.sessionParams?.sessionUsageSnapshot).toMatchObject({
      sessionId: "hermes-session-new",
      cacheReadTokens: 500,
    });
  });

  it("keeps the cache split unknown when any cumulative delta is negative", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(terminalEventStream({
          status: "completed",
          output: "done",
          session_id: "hermes-session-1",
          usage: { input_tokens: 800, output_tokens: 30 },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.includes("/api/sessions/")) {
        return new Response(JSON.stringify(cumulativeSessionStats({ cache_read_tokens: 450 })), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      runtimeProvider: "claude-subscription-directsdk-experimental",
      timeoutSec: 5,
    });
    ctx.runtime.sessionParams = {
      sessionUsageSnapshot: {
        sessionId: "hermes-session-1",
        inputTokens: 900,
        outputTokens: 90,
        cacheReadTokens: 500,
        cacheWriteTokens: 40,
        reasoningTokens: 8,
      },
    };

    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(result.usage).toEqual({ inputTokens: 800, outputTokens: 30 });
    expect(result.sessionParams?.sessionUsageSnapshot).toMatchObject({
      sessionId: "hermes-session-1",
      cacheReadTokens: 450,
    });
  });

  it("treats malformed session stats JSON as unenriched without failing the run", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(terminalEventStream({
          status: "completed",
          output: "done",
          session_id: "hermes-session-1",
          usage: { input_tokens: 600, output_tokens: 20 },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.includes("/api/sessions/")) {
        return new Response("not-json", { status: 200 });
      }
      return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      runtimeProvider: "claude-subscription-directsdk-experimental",
      timeoutSec: 5,
    });

    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(result.model).toBeNull();
    expect(result.usage).toEqual({ inputTokens: 600, outputTokens: 20 });
    expect(result.sessionParams?.sessionUsageSnapshot).toBeUndefined();
    expect(ctx.onLog).toHaveBeenCalledWith("stderr", expect.stringContaining("did not include a usable model"));
  });

  it("keeps the run successful and unenriched when the session stats fetch fails", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(terminalEventStream({
          status: "completed",
          output: "done",
          session_id: "hermes-session-1",
          usage: { input_tokens: 600, output_tokens: 20 },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.includes("/api/sessions/")) {
        return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
      }
      return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      runtimeProvider: "claude-subscription-directsdk-experimental",
      timeoutSec: 5,
    });

    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(result.model).toBeNull();
    expect(result.billingType).toBeUndefined();
    expect(result.usage).toEqual({ inputTokens: 600, outputTokens: 20 });
    expect(result.sessionParams?.sessionUsageSnapshot).toBeUndefined();
    expect(ctx.onLog).toHaveBeenCalledWith("stderr", expect.stringContaining("session usage fetch failed"));
  });
});

describe("gateway connection failure reporting", () => {
  const config = { apiBaseUrl: "https://gateway.example.test", apiKey: "gateway-private-key", sessionKeyStrategy: "none" };
  const marker = (operation: string, reason: string) => ({
    schemaVersion: 1, provider: "hermes_gateway", operation, reason,
  });

  it.each([
    [{}, "api_base_url_missing", "endpoint_missing"],
    [{ apiBaseUrl: "not a URL" }, "api_base_url_invalid", "endpoint_invalid"],
    [{ apiBaseUrl: "ftp://gateway.example.test" }, "api_base_url_invalid", "endpoint_invalid"],
    [{ apiBaseUrl: "http://gateway.example.test" }, "plain_http_remote_denied", "insecure_transport"],
    [{ apiBaseUrl: config.apiBaseUrl }, "api_key_missing", "credentials_missing"],
  ])("classifies configuration failure %s without dispatch", async (settings, code, reason) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx(settings);
    ctx.onDispatch = vi.fn();
    const result = await execute(ctx);
    expect(result).toMatchObject({ exitCode: 1, signal: null, timedOut: false,
      errorCode: `hermes_gateway_${code}`, resultJson: { connectionFailure: marker("configuration", reason) } });
    expect(result.errorMessage).toBeTruthy();
    expect(ctx.onDispatch).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [401, "auth_failed", "authentication_failed", null],
    [403, "auth_failed", "authentication_failed", null],
    [404, "runs_unsupported", "endpoint_not_found", null],
    [429, "rate_limited", "rate_limited", "transient_upstream"],
    [500, "upstream_error", "remote_unavailable", "transient_upstream"],
    [503, "upstream_error", "remote_unavailable", "transient_upstream"],
    [599, "upstream_error", "remote_unavailable", "transient_upstream"],
  ])("classifies HTTP %i without changing retry or dispatch behavior", async (status, code, reason, errorFamily) => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ detail: "remote failure" }), {
      status, headers: { "retry-after": "7" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx(config);
    ctx.onDispatch = vi.fn();
    const result = await execute(ctx);
    expect(result).toMatchObject({ exitCode: 1, signal: null, timedOut: false,
      errorCode: `hermes_gateway_${code}`, errorFamily, retryNotBefore: "7",
      errorMeta: { status, body: { detail: "remote failure" } },
      resultJson: { connectionFailure: marker("create_run", reason) } });
    expect(result.errorMessage).toContain(`Hermes gateway HTTP ${status}`);
    expect(result.executionRecovery).toBeUndefined();
    expect(ctx.onDispatch).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(Object.keys(result.resultJson ?? {})).toEqual(["connectionFailure"]);
  });

  const drainingBody = () => JSON.stringify({ error: {
    message: "Gateway is draining existing work; retry shortly.", type: "invalid_request_error", code: "gateway_draining",
  } });

  it("proves no provider work started when the create request is refused for a gateway drain", async () => {
    const fetchMock = vi.fn(async () => new Response(drainingBody(), { status: 503, headers: { "retry-after": "1" } }));
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx(config);
    ctx.onDispatch = vi.fn();
    const result = await execute(ctx);
    expect(result).toMatchObject({ exitCode: 1, signal: null, timedOut: false,
      errorCode: "hermes_gateway_upstream_error", errorFamily: "transient_upstream", retryNotBefore: "1",
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      resultJson: { connectionFailure: marker("create_run", "remote_unavailable") } });
    expect(ctx.onDispatch).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    ["another 503 code", 503, JSON.stringify({ error: { code: "service_unavailable" } }), false],
    ["a top-level drain code", 503, JSON.stringify({ code: "gateway_draining" }), false],
    ["a drain code on another 5xx", 502, drainingBody(), false],
    ["a drain code on a rate limit", 429, drainingBody(), false],
    ["a drain code after a redirect", 503, drainingBody(), true],
  ])("keeps the admission outcome unknown for %s", async (_label, status, body, redirected) => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      const response = new Response(body, { status });
      if (redirected) Object.defineProperty(response, "redirected", { value: true });
      return response;
    }));
    const result = await execute(makeCtx(config));
    expect(result.exitCode).toBe(1);
    expect(result.executionRecovery).toBeUndefined();
  });

  it("does not claim non-admission when a drain refusal arrives after the run was accepted", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v1/runs")) return new Response(JSON.stringify({ run_id: "run-accepted" }));
      return new Response(drainingBody(), { status: 503 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await execute(makeCtx({ ...config, timeoutSec: 0.3, pollIntervalMs: 250, eventReconnectMs: 250 }));
    expect(result).toMatchObject({ timedOut: true, errorCode: "hermes_gateway_timeout" });
    expect(result.executionRecovery).toBeUndefined();
    expect(result.resultJson?.run_id).toBe("run-accepted");
  });

  it.each([
    ["ECONNREFUSED", "connection_refused"], ["ENOTFOUND", "dns_failure"], ["EAI_AGAIN", "dns_failure"],
    ["EHOSTUNREACH", "network_unreachable"], ["ENETUNREACH", "network_unreachable"],
    ["ECONNRESET", "connection_reset"], ["EPIPE", "connection_reset"], ["UND_ERR_SOCKET", "connection_reset"],
    ["ETIMEDOUT", "connection_timeout"], ["UND_ERR_CONNECT_TIMEOUT", "connection_timeout"],
    ["UND_ERR_HEADERS_TIMEOUT", "connection_timeout"], ["UND_ERR_BODY_TIMEOUT", "connection_timeout"],
    ["CERT_HAS_EXPIRED", "tls_failure"], ["CERT_NOT_YET_VALID", "tls_failure"],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "tls_failure"], ["SELF_SIGNED_CERT_IN_CHAIN", "tls_failure"],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "tls_failure"], ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "tls_failure"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "tls_failure"],
  ])("classifies structured fetch cause %s", async (code, reason) => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("external transport failed"), { code }) });
    }));
    const result = await execute(makeCtx(config));
    expect(result).toMatchObject({ exitCode: 1, signal: null, timedOut: false,
      errorCode: "hermes_gateway_connect_failed", errorFamily: "transient_upstream", retryNotBefore: null,
      resultJson: { connectionFailure: marker("create_run", reason) } });
    expect(result.errorMessage).toContain(code);
    expect(result.executionRecovery).toBeUndefined();
  });

  it("classifies a network failure reading the create response without rewriting its error", async () => {
    const response = new Response("unread");
    vi.spyOn(response, "text").mockRejectedValue(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }));
    vi.stubGlobal("fetch", vi.fn(async () => response));
    const result = await execute(makeCtx(config));
    expect(result).toMatchObject({ exitCode: 1, signal: null, timedOut: false,
      errorCode: "hermes_gateway_protocol_error", errorFamily: null, errorMessage: "terminated",
      resultJson: { connectionFailure: marker("create_run", "connection_reset") } });
    expect(result.executionRecovery).toBeUndefined();
  });

  it("requires every aggregate member to prove the same external failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed", { cause: {
      code: "ECONNREFUSED", errors: [{ code: "ECONNREFUSED" }, { code: "ECONNREFUSED" }],
    } }); }));
    const result = await execute(makeCtx(config));
    expect(result.resultJson).toEqual({ connectionFailure: marker("create_run", "connection_refused") });
  });

  it.each([
    undefined, { message: "ECONNREFUSED" }, { code: "ERR_INTERNAL_ASSERTION" }, { code: "toString" },
    { code: "ECONNREFUSED", errors: [] }, { code: "ECONNREFUSED", errors: "invalid" },
    { code: "ECONNREFUSED", errors: Array.from({ length: 9 }, () => ({ code: "ECONNREFUSED" })) },
    { code: "ECONNREFUSED", errors: [{ code: "ECONNREFUSED" }, { code: "ETIMEDOUT" }] },
    { code: "ECONNREFUSED", errors: [{ code: "ECONNREFUSED" }, new TypeError("internal bug")] },
    { code: "ERR_INTERNAL_ASSERTION", errors: [{ code: "ECONNREFUSED" }] },
    { code: "ECONNRESET", name: "AbortError" },
  ])("keeps unknown, mixed, or internal transport causes reportable: %j", async (cause) => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("ECONNREFUSED", { cause }); }));
    const result = await execute(makeCtx(config));
    expect(result.errorCode).toBe("hermes_gateway_connect_failed");
    expect(result.resultJson).toBeUndefined();
  });

  it("keeps abort failures reportable even if their cause looks like a transport error", async () => {
    const aborted = Object.assign(new Error("cancelled", { cause: { code: "ECONNRESET" } }), { name: "AbortError" });
    vi.stubGlobal("fetch", vi.fn(async () => { throw aborted; }));
    const result = await execute(makeCtx(config));
    expect(result.resultJson).toBeUndefined();
    expect(result.errorCode).toBe("hermes_gateway_connect_failed");
  });

  it.each([400, 409, 422])("does not trust HTTP %i body claims about connection failures", async (status) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: "ECONNREFUSED", connectionFailure: marker("create_run", "connection_refused"),
    }), { status })));
    const result = await execute(makeCtx(config));
    expect(result.errorCode).toBe("hermes_gateway_protocol_error");
    expect(result.resultJson).toBeUndefined();
  });

  it.each(["not json", JSON.stringify({ status: "running", connectionFailure: marker("create_run", "connection_refused") })])(
    "keeps malformed successful create responses reportable", async (body) => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
      const result = await execute(makeCtx(config));
      expect(result.errorCode).toBe("hermes_gateway_protocol_error");
      expect(result.resultJson).toBeUndefined();
    },
  );

  it("does not classify a local response reader TypeError", async () => {
    const response = new Response("unread");
    vi.spyOn(response, "text").mockRejectedValue(new TypeError("cannot read property of undefined"));
    vi.stubGlobal("fetch", vi.fn(async () => response));
    const result = await execute(makeCtx(config));
    expect(result.errorCode).toBe("hermes_gateway_protocol_error");
    expect(result.resultJson).toBeUndefined();
  });

  it("does not trust a callback error with forged gateway codes or markers", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx(config);
    ctx.onDispatch = () => { throw Object.assign(new Error("callback bug"), {
      code: "hermes_gateway_auth_failed", status: 401, cause: { code: "ECONNREFUSED" },
      connectionFailure: marker("create_run", "authentication_failed"),
    }); };
    const result = await execute(ctx);
    expect(result.resultJson).toBeUndefined();
    ctx.onDispatch = () => { throw Object.assign(new Error("callback bug"), {
      code: "hermes_gateway_upstream_error", status: 503, body: { error: { code: "gateway_draining" } },
    }); };
    expect((await execute(ctx)).executionRecovery).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["completed", "failed", "cancelled"])("does not classify remote terminal %s from text or a forged marker", (status) => {
    const result = mapFinalResultForTest({
      terminal: { runId: "run-remote", status, payload: {
        error: "ECONNREFUSED", code: "ECONNREFUSED",
        connectionFailure: marker("create_run", "connection_refused"),
      } }, outputChunks: [], sessionKey: null, strategy: "none",
    });
    expect(result.resultJson?.connectionFailure).toBeUndefined();
    expect(result.errorCode).toBe(status === "completed" ? undefined : status === "failed" ? "hermes_gateway_run_failed" : "hermes_gateway_cancelled");
  });

  it("retains an ambiguous accepted-run timeout after stream, poll, and stop connection failures", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v1/runs")) return new Response(JSON.stringify({ run_id: "run-accepted" }));
      throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({ ...config, timeoutSec: 0.3, pollIntervalMs: 250, eventReconnectMs: 250 });
    const result = await execute(ctx);
    expect(result).toMatchObject({ timedOut: true, errorCode: "hermes_gateway_timeout" });
    expect(result.resultJson?.connectionFailure).toBeUndefined();
    expect(result.resultJson?.run_id).toBe("run-accepted");
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/stop"))).toBe(true);
    expect(ctx.onLog).toHaveBeenCalledWith("stderr", expect.stringContaining("status poll failed"));
  });
});

describe("testEnvironment", () => {
  it("fails remote plain HTTP before probing health", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "hermes_gateway",
      config: {
        apiBaseUrl: "http://hermes.example:8642",
        apiKey: "secret-key",
      },
    });

    expect(result.status).toBe("fail");
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "hermes_gateway_plain_http_remote_denied",
          level: "error",
        }),
      ]),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows remote plain HTTP only with the unsafe dev escape hatch", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "hermes_gateway",
      config: {
        apiBaseUrl: "http://hermes.example:8642",
        apiKey: "secret-key",
        dangerouslyAllowInsecureRemoteHttp: true,
      },
    });

    expect(result.status).toBe("warn");
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "hermes_gateway_plain_http_remote_unsafe_allowed",
          level: "warn",
        }),
        expect.objectContaining({
          code: "hermes_gateway_health_ok",
        }),
      ]),
    );
    expect(fetchMock).toHaveBeenCalled();
  });

  it("fails test environment checks when Hermes health is unreachable", async () => {
    const cause = Object.assign(new Error("getaddrinfo ENOTFOUND host.docker.internal"), { code: "ENOTFOUND" });
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw Object.assign(new Error("fetch failed"), { cause });
    }));

    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "hermes_gateway",
      config: {
        apiBaseUrl: "http://host.docker.internal:8642",
        apiKey: "secret-key",
        dangerouslyAllowInsecureRemoteHttp: true,
      },
    });

    expect(result.status).toBe("fail");
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "hermes_gateway_health_unreachable",
          level: "error",
          detail: expect.stringContaining("ENOTFOUND"),
        }),
      ]),
    );
  });

  it("fails test environment checks when Hermes health returns a non-ok status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad key", { status: 401 })));

    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "hermes_gateway",
      config: {
        apiBaseUrl: "http://127.0.0.1:8642",
        apiKey: "wrong-key",
      },
    });

    expect(result.status).toBe("fail");
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "hermes_gateway_health_failed",
          level: "error",
          message: "Hermes Gateway health endpoint returned HTTP 401.",
        }),
      ]),
    );
  });

  it("tests a bare Hermes dashboard URL on port 9119 through the API prefix", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "hermes_gateway",
      config: {
        apiBaseUrl: "http://127.0.0.1:9119",
        apiKey: "secret-key",
      },
    });

    expect(result.status).toBe("pass");
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "hermes_gateway_dashboard_root_mapped",
          level: "info",
          message: "Default Hermes dashboard root mapped to API base http://127.0.0.1:9119/api.",
          hint: expect.stringContaining("/api/v1/runs"),
        }),
      ]),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:9119/api/health",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("tests a Hermes dashboard chat URL on port 9119 through the API prefix", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "hermes_gateway",
      config: {
        apiBaseUrl: "http://127.0.0.1:9119/chat",
        apiKey: "secret-key",
      },
    });

    expect(result.status).toBe("pass");
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "hermes_gateway_dashboard_root_mapped",
          level: "info",
          message: "Default Hermes dashboard root mapped to API base http://127.0.0.1:9119/api.",
        }),
      ]),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:9119/api/health",
      expect.objectContaining({ method: "GET" }),
    );
  });
});

describe("mapFinalResultForTest", () => {
  function completedResult(payload: Record<string, unknown>) {
    return mapFinalResultForTest({
      terminal: { runId: "run-usage", status: "completed", payload },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
  }

  it.each([
    [5_000, 5_000],
    [25_000, 20_000],
  ])("keeps a %d-character completed output summary at %d characters", (outputLength, expectedLength) => {
    const output = "x".repeat(outputLength);
    const result = completedResult({
      status: "completed",
      output,
    });

    expect(result.summary).toBe(output.slice(0, expectedLength));
    expect(result.summary).toHaveLength(expectedLength);
  });

  it("does not split a surrogate pair at the summary cutoff", () => {
    const output = `${"x".repeat(19_999)}😀tail`;
    const result = completedResult({
      status: "completed",
      output,
    });

    expect(result.summary).toBe("x".repeat(19_999));
    expect(result.summary).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("maps Hermes subscription runtime usage into Paperclip cache and billing fields", () => {
    const result = completedResult({
      status: "completed",
      output: "done",
      model: "hermes-agent",
      usage: {
        input_tokens: 10_000,
        output_tokens: 250,
        total_tokens: 10_250,
        cache_read_tokens: 9_500,
        cache_write_tokens: 450,
      },
      runtime: {
        provider: "claude-subscription-directsdk-experimental",
        model: "claude-opus-5-5[1m]",
        route_source: "configured",
        requested: {
          provider: "claude-subscription-directsdk-experimental",
          model: "claude-opus-5-5[1m]",
        },
      },
    });

    expect(result.usage).toEqual({
      inputTokens: 500,
      outputTokens: 250,
      cachedInputTokens: 9_500,
      cacheWriteTokens: 450,
    });
    expect(result.usageBasis).toBe("per_run");
    expect(result.provider).toBe("anthropic");
    expect(result.biller).toBe("anthropic");
    expect(result.billingType).toBe("subscription_included");
    expect(result.model).toBe("claude-opus-5-5");
    expect(result.resultJson).toMatchObject({
      model_raw: "claude-opus-5-5[1m]",
      runtime_provider: "claude-subscription-directsdk-experimental",
      usage: {
        inputTokens: 500,
        cachedInputTokens: 9_500,
        cacheWriteTokens: 450,
        outputTokens: 250,
      },
    });
  });

  it("prefers the runtime model over the hermes-agent placeholder", () => {
    const result = completedResult({
      status: "completed",
      output: "done",
      model: "hermes-agent",
      usage: { input_tokens: 12, output_tokens: 4 },
      runtime: {
        provider: "anthropic",
        model: "claude-sonnet-5-5[1m]",
      },
    });

    expect(result.model).toBe("claude-sonnet-5-5");
    expect(result.resultJson?.model_raw).toBe("claude-sonnet-5-5[1m]");
  });

  it("keeps legacy payloads without runtime or cache fields on the existing usage path", () => {
    const result = completedResult({
      status: "completed",
      output: "done",
      model: "claude-opus-5-5",
      usage: { input_tokens: 12, output_tokens: 4 },
    });

    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 4 });
    expect(result.provider).toBe("hermes_gateway");
    expect(result.biller).toBeUndefined();
    expect(result.billingType).toBeUndefined();
    expect(result.model).toBe("claude-opus-5-5");
    expect(result.resultJson?.usage).toEqual({ inputTokens: 12, outputTokens: 4 });
  });

  it.each([
    ["anthropic", "claude-opus-5-5[1m]", "claude-opus-5-5"],
    ["openai", "gpt-6-sol", "gpt-6-sol"],
  ])("maps direct metered provider %s to api billing", (runtimeProvider, rawModel, pricedModel) => {
    const result = completedResult({
      status: "completed",
      output: "done",
      usage: {
        input_tokens: 1_000,
        output_tokens: 100,
        cache_read_tokens: 900,
        cache_write_tokens: 80,
      },
      runtime: { provider: runtimeProvider, model: rawModel },
    });

    expect(result.provider).toBe(runtimeProvider);
    expect(result.biller).toBe(runtimeProvider);
    expect(result.billingType).toBe("api");
    expect(result.model).toBe(pricedModel);
    expect(result.usage).toEqual({
      inputTokens: 100,
      outputTokens: 100,
      cachedInputTokens: 900,
      cacheWriteTokens: 80,
    });
  });

  it("accepts cache aliases, clamps negative input at zero, and keeps unknown routes unclassified", () => {
    const aliased = completedResult({
      status: "completed",
      output: "done",
      usage: {
        input_tokens: 100,
        output_tokens: 5,
        cached_input_tokens: 150,
        cache_write_tokens: 20,
      },
      runtime: { provider: "custom-subscriptionless-route", model: "custom-model" },
    });
    expect(aliased.usage).toEqual({
      inputTokens: 0,
      outputTokens: 5,
      cachedInputTokens: 150,
      cacheWriteTokens: 20,
    });
    expect(aliased.provider).toBe("hermes_gateway");
    expect(aliased.biller).toBeUndefined();
    expect(aliased.billingType).toBeUndefined();

    const subscription = completedResult({
      status: "completed",
      output: "done",
      usage: { input_tokens: 10, output_tokens: 1, cacheReadTokens: 2, cacheWriteTokens: 3 },
      runtime: { provider: "anthropic-subscription-seat", model: "claude-opus-5-5" },
    });
    expect(subscription.usage?.inputTokens).toBe(8);
    expect(subscription.provider).toBe("anthropic");
    expect(subscription.biller).toBe("anthropic");
    expect(subscription.billingType).toBe("subscription_included");
  });

  it.each(["anthropic-subscriptionless-route", "claude-subscriptionless-route"])(
    "keeps non-subscription route %s unclassified",
    (runtimeProvider) => {
      const result = completedResult({
        status: "completed",
        output: "done",
        cost_usd: 0.25,
        usage: { input_tokens: 10, output_tokens: 1 },
        runtime: { provider: runtimeProvider, model: "claude-opus-5-5" },
      });

      expect(result.provider).toBe("hermes_gateway");
      expect(result.biller).toBeUndefined();
      expect(result.billingType).toBeUndefined();
      expect(result.costUsd).toBe(0.25);
    },
  );

  it("maps failed statuses into adapter errors", () => {
    const result = mapFinalResultForTest({
      terminal: {
        runId: "run-1",
        status: "failed",
        payload: { status: "failed", error: "boom" },
      },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_gateway_run_failed");
    expect(result.errorMessage).toBe("boom");
    expect(result.errorFamily ?? null).toBeNull();
  });

  it.each([
    ["HTTP 429: This request would exceed your account's rate limit. Please try again later.", "transient_upstream"],
    ["HTTP 429: Rate limit exceeded: new-account-rpm/requests", "transient_upstream"],
    ["API Error: 529 overloaded_error", "transient_upstream"],
    ["HTTP 503 Service Unavailable", "transient_upstream"],
    ["HTTP/1.1 502", "transient_upstream"],
    ["502 Bad Gateway", "transient_upstream"],
    ["504 Gateway Timeout", "transient_upstream"],
  ])("classifies terminal provider failure %j as %s", (error, expectedFamily) => {
    const result = mapFinalResultForTest({
      terminal: {
        runId: "run-429",
        status: "failed",
        payload: { status: "failed", error, retry_not_before: "2099-01-01T00:05:00.000Z" },
      },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_gateway_run_failed");
    expect(result.errorFamily).toBe(expectedFamily);
    expect(result.retryNotBefore).toBe("2099-01-01T00:05:00.000Z");
  });

  it("classifies structured quota errors as provider_quota over rate_limit_error and 401", () => {
    const result = mapFinalResultForTest({
      terminal: {
        runId: "run-quota",
        status: "failed",
        payload: {
          status: "failed",
          error: {
            type: "rate_limit_error",
            code: "insufficient_quota",
            status_code: 401,
            message: "You exceeded your current quota.",
          },
          retry_after: 120,
        },
      },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(result.errorCode).toBe("hermes_gateway_run_failed");
    expect(result.errorFamily).toBe("provider_quota");
    expect(result.errorMessage).toBe("You exceeded your current quota.");
    expect(typeof result.retryNotBefore).toBe("string");
    expect(Number.isFinite(Date.parse(result.retryNotBefore!))).toBe(true);
  });

  it("extracts provider_quota and stated reset retryNotBefore from verbatim weekly-limit 429 error without payload retry_not_before", () => {
    const verbatimError =
      "HTTP 429: Incomplete upstream response (first upstream attempt: status 429, capture incomplete, native retries denied: 0, upstream said: This request would exceed your account's rate limit. Please try again later.): You've hit your weekly limit · resets Dec 12, 4am (UTC) (request_id=req_0123456789)";
    const nowMs = Date.parse("2026-12-09T14:19:47.000Z");
    vi.useFakeTimers();
    try {
      vi.setSystemTime(nowMs);
      const result = mapFinalResultForTest({
        terminal: {
          runId: "run-weekly-limit",
          status: "failed",
          payload: {
            status: "failed",
            error: verbatimError,
          },
        },
        outputChunks: [],
        sessionKey: "session-key",
        strategy: "issue",
      });
      expect(result.errorCode).toBe("hermes_gateway_run_failed");
      expect(result.errorFamily).toBe("provider_quota");
      expect(result.retryNotBefore).toBe("2026-12-12T04:00:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps gateway shutdown interruptions to retryable failed outcomes while keeping deliberate cancels unchanged", () => {
    const shutdown = mapFinalResultForTest({
      terminal: {
        runId: "run-shutdown",
        status: "cancelled",
        payload: { status: "cancelled", error: "Gateway shutdown interrupted the run." },
      },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(shutdown.exitCode).toBe(1);
    expect(shutdown.signal).toBeNull();
    expect(shutdown.errorCode).toBe("hermes_gateway_run_failed");
    expect(shutdown.errorFamily).toBe("transient_upstream");
    expect(shutdown.resultJson).toMatchObject({ status: "interrupted", gateway_status: "cancelled" });

    const deliberate = mapFinalResultForTest({
      terminal: {
        runId: "run-stop",
        status: "cancelled",
        payload: { status: "cancelled", error: "Stopped by operator." },
      },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(deliberate.errorCode).toBe("hermes_gateway_cancelled");
    expect(deliberate.signal).toBe("SIGTERM");
    expect(deliberate.resultJson?.status).toBe("cancelled");
    expect(deliberate.errorFamily ?? null).toBeNull();
  });

  it.each([1e20, "1e20", "99999999999999999999"])("ignores out-of-range retry_after %j without discarding terminal result", (retryAfter) => {
    const result = mapFinalResultForTest({
      terminal: {
        runId: "run-huge-retry",
        status: "failed",
        payload: {
          status: "failed",
          error: "HTTP 429: Rate limit exceeded",
          retry_after: retryAfter,
          usage: { input_tokens: 12, output_tokens: 4 },
        },
      },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(result.errorCode).toBe("hermes_gateway_run_failed");
    expect(result.errorFamily).toBe("transient_upstream");
    expect(result.retryNotBefore).toBeUndefined();
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 4 });
  });

  it("classifies camelCase statusCode 429 in nested error payloads as transient_upstream", () => {
    const result = mapFinalResultForTest({
      terminal: {
        runId: "run-camel-429",
        status: "failed",
        payload: { status: "failed", error: { statusCode: 429, message: "slow down" } },
      },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(result.errorCode).toBe("hermes_gateway_run_failed");
    expect(result.errorFamily).toBe("transient_upstream");
    expect(result.errorMessage).toBe("slow down");
  });

  it.each([
    { status: "failed", error: "HTTP 400: invalid request body" },
    { status: "failed", error: "HTTP 400: rate_limit_error header invalid" },
    { status: "failed", error: "HTTP 403: API key limit denied" },
    { status: "failed", error: "HTTP 403: overloaded project key" },
    { status: "failed", error: "HTTP/1.1 403: overloaded project key" },
    { status: "failed", error: "Validation error: maximum 500 tokens exceeded" },
    { status: "failed", error: { status_code: 403, message: "Forbidden" } },
  ])("keeps non-transient terminal error %j unclassified", (payload) => {
    const result = mapFinalResultForTest({
      terminal: { runId: "run-perm", status: "failed", payload },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(result.errorCode).toBe("hermes_gateway_run_failed");
    expect(result.errorFamily ?? null).toBeNull();
  });

  it("ignores Hermes message output when identifying operator Stops", () => {
    const result = mapFinalResultForTest({
      terminal: { runId: "run-message", status: "cancelled", payload: { message: "Stopped by user" } },
      outputChunks: [], sessionKey: "session-key", strategy: "issue",
    });
    expect(result.resultJson?.status).toBe("cancelled");
    expect(result.resultJson?.cancellation).toBeUndefined();
  });

  it("normalizes the Hermes canceled alias for cancellation provenance", () => {
    const result = mapFinalResultForTest({
      terminal: { runId: "run-canceled", status: "canceled", payload: { status: "canceled" } },
      outputChunks: [], sessionKey: "session-key", strategy: "issue",
    });
    expect(result.resultJson?.status).toBe("cancelled");
  });

  it("recognizes confirmed terminal stop proofs and fails closed on unconfirmed timeout or missing status", () => {
    expect(hasHermesGatewayTerminalStopProof({ status: "completed" })).toBe(true);
    expect(hasHermesGatewayTerminalStopProof({ status: "failed" })).toBe(true);
    expect(hasHermesGatewayTerminalStopProof({ status: "cancelled" })).toBe(true);
    expect(hasHermesGatewayTerminalStopProof({ status: "interrupted", gateway_status: "cancelled" })).toBe(true);
    expect(hasHermesGatewayTerminalStopProof({
      connectionFailure: { provider: "hermes_gateway", operation: "configuration" },
    })).toBe(true);
    expect(hasHermesGatewayTerminalStopProof({
      connectionFailure: { provider: "hermes_gateway", operation: "create_run", reason: "rate_limited" },
    })).toBe(false);
    expect(hasHermesGatewayTerminalStopProof({
      connectionFailure: { provider: "hermes_gateway", operation: "create_run", reason: "remote_unavailable" },
    })).toBe(true);
    expect(hasHermesGatewayTerminalStopProof({
      connectionFailure: { provider: "other", operation: "create_run", reason: "remote_unavailable" },
    })).toBe(false);
    expect(hasHermesGatewayTerminalStopProof({
      connectionFailure: { provider: "hermes_gateway", operation: "create_run", reason: "connection_refused" },
    })).toBe(false);
    expect(hasHermesGatewayTerminalStopProof({
      connectionFailure: { provider: "hermes_gateway", operation: "create_run", reason: "connection_timeout" },
    })).toBe(false);
    expect(hasHermesGatewayTerminalStopProof({
      connectionFailure: { provider: "hermes_gateway", operation: "create_run", reason: "connection_reset" },
    })).toBe(false);
    expect(hasHermesGatewayTerminalStopProof({ status: "timeout" })).toBe(false);
    expect(hasHermesGatewayTerminalStopProof({
      connectionFailure: { provider: "hermes_gateway", operation: "stream" },
    })).toBe(false);
    expect(hasHermesGatewayTerminalStopProof(null)).toBe(false);
  });
});
