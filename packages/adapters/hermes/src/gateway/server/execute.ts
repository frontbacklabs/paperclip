import type {
  AdapterBillingType,
  AdapterExecutionContext,
  AdapterExecutionResult,
  UsageSummary,
} from "@paperclipai/adapter-utils";
import type { ConnectionFailure } from "@paperclipai/adapter-utils/connection-failure";
import { isOperatorStopAbort } from "@paperclipai/adapter-utils/operator-stop-abort";
import {
  asNumber,
  asString,
  parseObject,
  readPaperclipIssueWorkModeFromContext,
  selectPaperclipPromptSections,
  isPaperclipRecoveryWakePayload,
  stringifyPaperclipWakePayload,
  paperclipWakeCommentsArePromptOwned,
} from "@paperclipai/adapter-utils/server-utils";
import {
  ADAPTER_TYPE,
  DEFAULT_EVENT_RECONNECT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_TIMEOUT_SEC,
  OPERATOR_STOP_GRACE_MS,
  STOP_GRACE_MS,
} from "../shared/constants.js";
import { sliceHermesRunSummary } from "../../shared/run-summary.js";
import {
  allowsInsecureRemoteHttp,
  isLoopbackHostname,
  isRemotePlainHttp,
  remotePlainHttpDeniedMessage,
} from "./transport-security.js";
import { GatewayAddressRefusedError, gatewayFetch, type GatewayFetch, type HermesGatewayNetwork } from "./network.js";
import { classifyTerminalFailure, parseTerminalRetryNotBefore } from "./terminal-failure.js";
import {
  cacheDeltaForSession,
  normalizeHermesSessionUsageSnapshot,
  parseHermesSessionStats,
  type HermesSessionRunTokenTotals,
  type HermesSessionUsageSnapshot,
} from "./session-usage.js";

type SessionKeyStrategy = "issue" | "agent" | "run" | "none";
type ConversationProbeResult = "found" | "not_found" | "error";
type ConversationPrompt = {
  probe: ConversationProbeResult | "skipped";
  resumed: boolean;
  omitSessionHandoff: boolean;
};

type SseFrame = {
  event: string | null;
  data: string;
};

type HermesHttpError = Error & {
  status?: number;
  code?: string;
  retryNotBefore?: string | null;
  body?: unknown;
  transportCause?: unknown;
};

type TerminalState = {
  runId: string;
  status: string;
  eventName?: string | null;
  payload?: Record<string, unknown> | null;
  output?: string | null;
};

type ExecutionState = {
  runId: string;
  outputChunks: string[];
  lastEventName: string | null;
  terminal: TerminalState | null;
  resolveTerminal: (state: TerminalState | "lost") => void;
  terminalPromise: Promise<TerminalState | "lost">;
};

type TextRedactor = (value: string) => string;

type GatewayConfigurationFailure = Extract<ConnectionFailure, { provider: "hermes_gateway"; operation: "configuration" }>;
type GatewayRequestFailure = Extract<ConnectionFailure, { provider: "hermes_gateway"; operation: "create_run" }>;

// Only errors observed at our outbound request boundary acquire this provenance.
// A callback or remote payload cannot opt itself out of product error reporting.
const requestConnectionFailures = new WeakMap<Error, GatewayRequestFailure>();
const drainingAdmissionRefusals = new WeakSet<Error>();
const NETWORK_FAILURE_REASONS: Readonly<Record<string, GatewayRequestFailure["reason"]>> = {
  ECONNREFUSED: "connection_refused",
  ENOTFOUND: "dns_failure",
  EAI_AGAIN: "dns_failure",
  EHOSTUNREACH: "network_unreachable",
  ENETUNREACH: "network_unreachable",
  ECONNRESET: "connection_reset",
  EPIPE: "connection_reset",
  UND_ERR_SOCKET: "connection_reset",
  ETIMEDOUT: "connection_timeout",
  UND_ERR_CONNECT_TIMEOUT: "connection_timeout",
  UND_ERR_HEADERS_TIMEOUT: "connection_timeout",
  UND_ERR_BODY_TIMEOUT: "connection_timeout",
  CERT_HAS_EXPIRED: "tls_failure",
  CERT_NOT_YET_VALID: "tls_failure",
  DEPTH_ZERO_SELF_SIGNED_CERT: "tls_failure",
  SELF_SIGNED_CERT_IN_CHAIN: "tls_failure",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "tls_failure",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "tls_failure",
  ERR_TLS_CERT_ALTNAME_INVALID: "tls_failure",
};

function gatewayConfigurationFailure(reason: GatewayConfigurationFailure["reason"]): GatewayConfigurationFailure {
  return { schemaVersion: 1, provider: "hermes_gateway", operation: "configuration", reason };
}

function networkFailureReason(value: unknown, depth = 0): GatewayRequestFailure["reason"] | null {
  const cause = asRecord(value);
  if (!cause || depth > 2 || cause.name === "AbortError") return null;
  const reason = typeof cause.code === "string" && Object.hasOwn(NETWORK_FAILURE_REASONS, cause.code)
    ? NETWORK_FAILURE_REASONS[cause.code]!
    : null;
  if (cause.code !== undefined && !reason) return null;
  if (cause.errors !== undefined) {
    if (!Array.isArray(cause.errors) || cause.errors.length === 0 || cause.errors.length > 8) return null;
    const reasons = cause.errors.map((error) => networkFailureReason(error, depth + 1));
    const first = reasons[0];
    return first && reasons.every((item) => item === first) && (!reason || reason === first) ? first : null;
  }
  return reason;
}

function rememberNetworkFailure(target: Error, error: unknown): void {
  if (!(error instanceof Error) || error.name === "AbortError") return;
  // Native fetch wraps transport errors in cause. Do not classify an arbitrary
  // TypeError, its text, or remote JSON that happens to name a network error.
  const reason = networkFailureReason(error.cause);
  if (reason) requestConnectionFailures.set(target, {
    schemaVersion: 1, provider: "hermes_gateway", operation: "create_run", reason,
  });
}

function isDrainingAdmissionRefusal(response: Response, body: unknown): boolean {
  return response.status === 503 && !response.redirected &&
    asRecord(asRecord(body)?.error)?.code === "gateway_draining";
}

function httpFailureReason(status: number): GatewayRequestFailure["reason"] | null {
  if (status === 401 || status === 403) return "authentication_failed";
  if (status === 404) return "endpoint_not_found";
  if (status === 429) return "rate_limited";
  if (status >= 500 && status <= 599) return "remote_unavailable";
  return null;
}

const CRITICAL_HEADERS = new Set([
  "authorization",
  "content-type",
  "accept",
  "idempotency-key",
  "x-hermes-session-key",
]);

const SENSITIVE_KEY_PATTERN =
  /(^|[_-])(auth|authorization|token|secret|password|api[_-]?key|private[_-]?key)([_-]|$)/i;
const BEARER_TOKEN_PATTERN = /Bearer\s+\S+/gi;
const HERMES_SESSION_KEY_HEADER_PATTERN = /(X-Hermes-Session-Key\s*[:=]\s*)([^\s,;]+)/gi;
const PAPERCLIP_SESSION_KEY_PATTERN =
  /\bpaperclip:(?:company:[A-Za-z0-9-]+:agent:[A-Za-z0-9-]+(?::(?:issue|run):[A-Za-z0-9-]+)?|run:[A-Za-z0-9-]+)\b/gi;

const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "error",
  "cancelled",
  "canceled",
  "stopped",
  "interrupted",
]);

const FAILURE_STATUSES = new Set(["failed", "error"]);
const CANCELLED_STATUSES = new Set(["cancelled", "canceled", "stopped", "interrupted"]);
const DEFAULT_HERMES_DASHBOARD_PORT = "9119";
const HERMES_DASHBOARD_API_PATHS = new Set(["", "/", "/chat"]);
const CONVERSATION_PROBE_TIMEOUT_MS = 3_000;
const SESSION_USAGE_FETCH_TIMEOUT_MS = 2_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseNonNegativeNumber(value: unknown, fallback: number): number {
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string"
      ? Number.parseFloat(value)
      : Number.NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, parsed);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeSessionKeyStrategy(value: unknown): SessionKeyStrategy {
  const raw = asString(value, "issue").trim().toLowerCase();
  if (raw === "agent" || raw === "run" || raw === "none") return raw;
  return "issue";
}

function normalizeBaseUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const normalizedPath = url.pathname.replace(/\/+$/, "") || "/";
    if (
      url.port === DEFAULT_HERMES_DASHBOARD_PORT &&
      HERMES_DASHBOARD_API_PATHS.has(normalizedPath)
    ) {
      url.pathname = "/api";
    } else {
      url.pathname = url.pathname.replace(/\/+$/, "");
    }
    url.search = "";
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function apiUrl(baseUrl: URL, path: string): string {
  const base = baseUrl.toString().replace(/\/+$/, "");
  return `${base}${path}`;
}

function issueIdFromContext(ctx: AdapterExecutionContext): string | null {
  return nonEmpty(ctx.context.taskId) ?? nonEmpty(ctx.context.issueId);
}

export function resolveSessionKey(input: {
  strategy: SessionKeyStrategy;
  companyId: string;
  agentId: string;
  runId: string;
  issueId: string | null;
}): string | null {
  if (input.strategy === "none") return null;
  if (input.strategy === "agent") {
    return `paperclip:company:${input.companyId}:agent:${input.agentId}`;
  }
  if (input.strategy === "run") {
    return `paperclip:run:${input.runId}`;
  }
  const issuePart = input.issueId ? `issue:${input.issueId}` : `run:${input.runId}`;
  return `paperclip:company:${input.companyId}:agent:${input.agentId}:${issuePart}`;
}

function stringifyForLog(value: unknown, maxChars = 4_000): string {
  const text = JSON.stringify(value);
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}... [truncated ${text.length - maxChars} chars]`;
}

function sanitizeSensitiveText(value: string): string {
  return value
    .replace(BEARER_TOKEN_PATTERN, "Bearer [redacted]")
    .replace(HERMES_SESSION_KEY_HEADER_PATTERN, "$1[redacted]")
    .replace(PAPERCLIP_SESSION_KEY_PATTERN, "[redacted-session-key]");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function createTextRedactor(secrets: Array<string | null | undefined>): TextRedactor {
  const exactSecrets = [...new Set(secrets.filter((secret): secret is string => typeof secret === "string" && secret.length >= 4))]
    .sort((a, b) => b.length - a.length)
    .map((secret) => ({
      secret,
      regex: new RegExp(escapeRegExp(secret), "g"),
    }));

  return (value: string) => {
    let result = sanitizeSensitiveText(value);
    for (const entry of exactSecrets) {
      result = result.replace(entry.regex, `[redacted len=${entry.secret.length}]`);
    }
    return result;
  };
}

function redactForLog(value: unknown, keyPath: string[] = [], depth = 0, redactText: TextRedactor = sanitizeSensitiveText): unknown {
  const key = keyPath[keyPath.length - 1] ?? "";
  if (typeof value === "string") {
    if (SENSITIVE_KEY_PATTERN.test(key)) return `[redacted len=${value.length}]`;
    const sanitized = redactText(value);
    return sanitized.length > 500
      ? `${sanitized.slice(0, 500)}... [truncated ${sanitized.length - 500} chars]`
      : sanitized;
  }
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    if (depth > 5) return "[array-truncated]";
    return value.slice(0, 40).map((entry, index) => redactForLog(entry, [...keyPath, String(index)], depth + 1, redactText));
  }
  if (typeof value === "object") {
    if (depth > 5) return "[object-truncated]";
    const out: Record<string, unknown> = {};
    for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>).slice(0, 80)) {
      out[entryKey] = redactForLog(entryValue, [...keyPath, entryKey], depth + 1, redactText);
    }
    return out;
  }
  return redactText(String(value));
}

function parseHeaders(value: unknown): Record<string, string> {
  const source =
    typeof value === "string" && value.trim().length > 0
      ? (() => {
          try {
            return JSON.parse(value);
          } catch {
            return {};
          }
        })()
      : value;
  const parsed = parseObject(source);
  const headers: Record<string, string> = {};
  for (const [key, entry] of Object.entries(parsed)) {
    const normalized = key.trim();
    if (!normalized || CRITICAL_HEADERS.has(normalized.toLowerCase())) continue;
    if (typeof entry === "string") headers[normalized] = entry;
  }
  return headers;
}

function buildHeaders(input: {
  apiKey: string;
  sessionKey: string | null;
  runId: string;
  extraHeaders: Record<string, string>;
  accept: string;
  contentType?: string;
}): Record<string, string> {
  return {
    ...input.extraHeaders,
    Authorization: `Bearer ${input.apiKey}`,
    Accept: input.accept,
    ...(input.contentType ? { "Content-Type": input.contentType } : {}),
    "Idempotency-Key": input.runId,
    ...(input.sessionKey ? { "X-Hermes-Session-Key": input.sessionKey } : {}),
  };
}

function buildInput(ctx: AdapterExecutionContext, paperclipApiUrl: string | null, conversation: ConversationPrompt): string {
  const resumedSession = conversation.resumed;
  const { taskContextNote: taskMarkdown, wakePrompt } = selectPaperclipPromptSections(ctx.context, {
    resumedSession,
    // Hermes gateway owns the execution contract below; retain the old
    // gateway prompt shape and avoid adding a second contract on resume.
    includeExecutionContract: false,
  });
  const wakePayloadJson = paperclipWakeCommentsArePromptOwned(ctx.context)
    ? null
    : stringifyPaperclipWakePayload(ctx.context.paperclipWake, {
        omitIssueDescription: Boolean(taskMarkdown),
      });
  const sessionHandoff = conversation.omitSessionHandoff ? null : nonEmpty(ctx.context.paperclipSessionHandoffMarkdown);
  const issueWorkMode = readPaperclipIssueWorkModeFromContext(ctx.context);
  const lines = [
    `You are ${ctx.agent.name}, an AI agent employee in a Paperclip-managed company.`,
    "",
    "Paperclip runtime identity:",
    `- Agent ID: ${ctx.agent.id}`,
    `- Company ID: ${ctx.agent.companyId}`,
    `- Run ID: ${ctx.runId}`,
    ...(paperclipApiUrl ? [`- Paperclip API URL: ${paperclipApiUrl}`] : []),
    ...(issueWorkMode ? [`- Issue work mode: ${issueWorkMode}`] : []),
    "",
    ...(ctx.context.conversationMode === true || isPaperclipRecoveryWakePayload(ctx.context.paperclipWake)
      ? []
      : [
          "Execution contract:",
          "- Take concrete action in this run when the task is actionable.",
          "- Do not stop at a plan unless the issue asks for planning only.",
          "- Leave durable progress and update the issue to a clear final disposition.",
          "- Use X-Paperclip-Run-Id on mutating Paperclip API requests when a Paperclip API key is available.",
          "",
        ]),
    wakePrompt,
    ...(sessionHandoff ? ["", sessionHandoff] : []),
    ...(taskMarkdown ? ["", taskMarkdown] : []),
    ...(wakePayloadJson
      ? [
          "",
          "Structured wake payload JSON:",
          "```json",
          wakePayloadJson,
          "```",
        ]
      : []),
  ];
  return lines.filter((line) => line !== null && line !== undefined).join("\n").trim();
}

function buildRunBody(ctx: AdapterExecutionContext, sessionKey: string | null, conversation: ConversationPrompt): Record<string, unknown> {
  const paperclipApiUrl = nonEmpty(ctx.config.paperclipApiUrl);
  const payloadTemplate = parseObject(ctx.config.payloadTemplate);
  const configuredInput = nonEmpty(payloadTemplate.input);
  const input = configuredInput && ctx.context.conversationMode === true
    ? `${configuredInput}\n\n${buildInput(ctx, paperclipApiUrl, conversation)}`
    : configuredInput ?? buildInput(ctx, paperclipApiUrl, conversation);
  const instructions =
    nonEmpty(ctx.config.instructions) ??
    nonEmpty(payloadTemplate.instructions) ??
    "Follow the Paperclip wake instructions exactly. Do not expose secrets in logs, comments, or final output.";
  return {
    ...payloadTemplate,
    input,
    instructions,
    ...(sessionKey ? { session_id: sessionKey } : {}),
  };
}

async function readResponseJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

function classifyHttpError(status: number): { code: string; family: AdapterExecutionResult["errorFamily"] | null } {
  if (status === 401 || status === 403) return { code: "hermes_gateway_auth_failed", family: null };
  if (status === 404) return { code: "hermes_gateway_runs_unsupported", family: null };
  if (status === 429) return { code: "hermes_gateway_rate_limited", family: "transient_upstream" };
  if (status >= 500) return { code: "hermes_gateway_upstream_error", family: "transient_upstream" };
  return { code: "hermes_gateway_protocol_error", family: null };
}

function fetchFailureMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? (err as { cause?: unknown }).cause : null;
  if (!cause || typeof cause !== "object") return message;

  const causeRecord = cause as { code?: unknown; message?: unknown };
  const causeMessage = typeof causeRecord.message === "string" ? causeRecord.message : "";
  const causeCode = typeof causeRecord.code === "string" ? causeRecord.code : "";
  if (!causeMessage || causeMessage === message) return causeCode ? `${message} (${causeCode})` : message;
  return causeCode ? `${message} (${causeCode}: ${causeMessage})` : `${message} (${causeMessage})`;
}

async function fetchJson(
  request: GatewayFetch,
  url: string,
  init: RequestInit,
  options?: Parameters<GatewayFetch>[2],
): Promise<unknown> {
  let response: Response;
  try {
    response = await request(url, init, options);
  } catch (err) {
    if (err instanceof GatewayAddressRefusedError) {
      const refusal = new Error(`Hermes gateway request refused: ${err.message}`) as HermesHttpError;
      refusal.code = "hermes_gateway_api_base_url_invalid";
      throw refusal;
    }
    const fetchErr = new Error(`Hermes gateway request failed: ${fetchFailureMessage(err)}`) as HermesHttpError;
    fetchErr.code = "hermes_gateway_connect_failed";
    fetchErr.transportCause = err instanceof Error ? err.cause : undefined;
    rememberNetworkFailure(fetchErr, err);
    throw fetchErr;
  }
  let body: unknown;
  try {
    body = await readResponseJson(response);
  } catch (err) {
    if (err instanceof Error) rememberNetworkFailure(err, err);
    throw err;
  }
  if (!response.ok) {
    const classified = classifyHttpError(response.status);
    const err = new Error(`Hermes gateway HTTP ${response.status}`) as HermesHttpError;
    err.status = response.status;
    err.code = classified.code;
    err.retryNotBefore = response.headers.get("retry-after");
    err.body = body;
    const reason = httpFailureReason(response.status);
    if (reason) requestConnectionFailures.set(err, {
      schemaVersion: 1, provider: "hermes_gateway", operation: "create_run", reason,
    });
    if (isDrainingAdmissionRefusal(response, body)) drainingAdmissionRefusals.add(err);
    throw err;
  }
  return body;
}

function extractRunId(value: unknown): string | null {
  const record = asRecord(value);
  return nonEmpty(record?.run_id) ?? nonEmpty(record?.runId) ?? nonEmpty(record?.id);
}

function eventNameFromData(data: unknown, fallback: string | null): string | null {
  const record = asRecord(data);
  return nonEmpty(record?.event) ?? nonEmpty(record?.type) ?? fallback;
}

function parseJsonData(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return { text: data };
  }
}

export function parseSseFramesForTest(buffer: string): { frames: SseFrame[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const frames: SseFrame[] = [];
  let offset = 0;
  while (true) {
    const idx = normalized.indexOf("\n\n", offset);
    if (idx < 0) break;
    const rawFrame = normalized.slice(offset, idx);
    offset = idx + 2;
    let event: string | null = null;
    const dataLines: string[] = [];
    for (const line of rawFrame.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        event = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }
    if (dataLines.length > 0) frames.push({ event, data: dataLines.join("\n") });
  }
  return { frames, rest: normalized.slice(offset) };
}

function createExecutionState(runId: string): ExecutionState {
  let resolveTerminal!: (state: TerminalState | "lost") => void;
  const terminalPromise = new Promise<TerminalState | "lost">((resolve) => {
    resolveTerminal = resolve;
  });
  return {
    runId,
    outputChunks: [],
    lastEventName: null,
    terminal: null,
    resolveTerminal,
    terminalPromise,
  };
}

function markTerminal(state: ExecutionState, terminal: TerminalState): void {
  if (state.terminal) return;
  state.terminal = terminal;
  state.resolveTerminal(terminal);
}

function extractStatus(value: unknown): string | null {
  const record = asRecord(value);
  return nonEmpty(record?.status)?.toLowerCase() ?? null;
}

function extractOutput(value: unknown): string | null {
  const record = asRecord(value);
  if (!record) return null;
  const direct =
    nonEmpty(record.output) ??
    nonEmpty(record.result) ??
    nonEmpty(record.text) ??
    nonEmpty(record.summary) ??
    nonEmpty(record.message);
  if (direct) return direct;
  const nested = asRecord(record.data) ?? asRecord(record.payload);
  return nested ? extractOutput(nested) : null;
}

function terminalFromStatus(runId: string, payload: Record<string, unknown> | null): TerminalState | null {
  const status = extractStatus(payload);
  return status ? { runId, status, payload, output: extractOutput(payload) } : null;
}

async function handleEvent(
  ctx: AdapterExecutionContext,
  state: ExecutionState,
  frame: SseFrame,
  redactText: TextRedactor = sanitizeSensitiveText,
): Promise<void> {
  const parsed = parseJsonData(frame.data);
  const record = asRecord(parsed);
  const eventName = eventNameFromData(parsed, frame.event);
  state.lastEventName = eventName;
  const delta = asString(record?.delta, "") || asString(record?.text_delta, "");
  const sanitizedDelta = eventName === "message.delta" && delta ? redactText(delta) : null;
  const redacted = redactForLog(parsed, [], 0, redactText);
  const eventData = sanitizedDelta !== null
    ? JSON.stringify({ delta: sanitizedDelta })
    : stringifyForLog(redacted, 8_000);
  await ctx.onLog(
    "stdout",
    `[hermes-gateway:event] run=${state.runId} event=${eventName ?? "message"} data=${eventData}\n`,
  );

  if (sanitizedDelta !== null) {
    state.outputChunks.push(sanitizedDelta);
  }

  const status = extractStatus(parsed) ?? (eventName?.startsWith("run.") ? eventName.slice(4) : null);
  if (status && TERMINAL_STATUSES.has(status)) {
    markTerminal(state, {
      runId: state.runId,
      status,
      eventName,
      payload: record,
      output: extractOutput(parsed),
    });
  }
}

async function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

const UNKNOWN_RUN_WINDOW_MS = 60_000;
const FINAL_STATUS_READ_MS = 3_000;
const RESOLVE_REQUEST_TIMEOUT_MS = 4_000;
const MAX_RESOLVE_BACKOFF_MS = 5_000;

type StatusRequest = {
  resolution: { retryNotBefore: number };
  deadline?: number;
  ctx: AdapterExecutionContext;
  request: GatewayFetch;
  baseUrl: URL;
  headers: Record<string, string>;
  runId: string;
  signal: AbortSignal;
  redactText?: TextRedactor;
};

async function resolveUnknown(input: StatusRequest, status: Record<string, unknown>): Promise<void> {
  const { admission_id, execution_generation } = status;
  if (typeof admission_id !== "string" || !admission_id.trim() || !Number.isSafeInteger(execution_generation)) {
    await input.ctx.onLog("stderr", "[hermes-gateway] unknown run lacks valid resolution identifiers\n");
    return;
  }
  await input.ctx.onLog("stdout", "[hermes-gateway] resolving unknown run\n");
  const remaining = input.deadline === undefined ? undefined : input.deadline - Date.now();
  if (input.signal.aborted || (remaining !== undefined && remaining < 2)) return;
  // Reserve time for the status GET even if Hermes saved the result but stalled sending its receipt.
  const request = new AbortController();
  const timeoutMs = remaining === undefined ? RESOLVE_REQUEST_TIMEOUT_MS
    : commandBudgetMs(remaining, RESOLVE_REQUEST_TIMEOUT_MS);
  const timer = setTimeout(() => request.abort(), timeoutMs);
  try {
    await fetchJson(input.request, apiUrl(input.baseUrl, `/v1/runs/${encodeURIComponent(input.runId)}/resolve-unknown`), {
      method: "POST",
      headers: { ...input.headers, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ admission_id, execution_generation }),
      signal: AbortSignal.any([input.signal, request.signal]),
    });
    await input.ctx.onLog("stdout", "[hermes-gateway] resolution accepted, checking run status\n");
  } catch (err) {
    if (input.signal.aborted) return;
    const retry = parseTerminalRetryNotBefore({ retry_after: (err as HermesHttpError).retryNotBefore });
    if (retry) input.resolution.retryNotBefore = Date.parse(retry);
    await input.ctx.onLog("stderr", `[hermes-gateway] resolution failed: ${redactErrorMessage(err, input.redactText)}\n`);
  } finally {
    clearTimeout(timer);
  }
}

// Serialize resolution with reads. Only GET can establish the actual outcome.
// Stop supplies its own grace signal and starts with an immediate read.
async function pollStatus(input: Omit<StatusRequest, "deadline"> & {
  // Read on each use: a later stop can move the deadline while this poll runs.
  deadline?: () => number;
  intervalMs: number;
  retryRefusedStop?: () => Promise<void>;
}): Promise<Record<string, unknown> | null> {
  const url = apiUrl(input.baseUrl, `/v1/runs/${encodeURIComponent(input.runId)}`);
  let waitMs = input.deadline === undefined ? input.intervalMs : 0;
  let retryRefusedStop = input.retryRefusedStop;
  // Stop starts a new poll loop, but the gateway's Retry-After still applies.
  let nextResolveAt = input.resolution.retryNotBefore;
  let backoffMs = 500;
  let unknownDeadline: number | undefined;
  while (!input.signal.aborted) {
    if (unknownDeadline !== undefined) waitMs = Math.min(waitMs, unknownDeadline - Date.now());
    if (waitMs > 0) await delay(waitMs, input.signal);
    if (input.signal.aborted) break;
    waitMs = input.intervalMs;

    // A hanging earlier GET must also yield to the deadline read.
    const remaining = unknownDeadline === undefined ? undefined : unknownDeadline - Date.now();
    const finalRead = remaining !== undefined && remaining <= 0;
    const request = new AbortController();
    const timer = remaining === undefined ? undefined
      : setTimeout(() => request.abort(), finalRead ? FINAL_STATUS_READ_MS : remaining);
    let status: Record<string, unknown> | null = null;
    try {
      const signal = remaining === undefined ? input.signal : AbortSignal.any([input.signal, request.signal]);
      status = asRecord(await fetchJson(input.request, url, {
        method: "GET", headers: input.headers, signal,
      }, { reuseConnection: true }));
    } catch (err) {
      if (input.signal.aborted) break;
      await input.ctx.onLog("stderr", `[hermes-gateway] status poll failed: ${redactErrorMessage(err, input.redactText)}\n`);
    } finally {
      clearTimeout(timer);
    }
    if (input.signal.aborted) break;
    const normalized = extractStatus(status);
    if (finalRead && (!normalized || normalized === "unknown")) return null;
    if (!status || !normalized) continue;
    if (normalized !== "unknown") {
      unknownDeadline = undefined;
      if (nextResolveAt) await input.ctx.onLog("stdout", "[hermes-gateway] run status is known again\n");
      nextResolveAt = 0;
      input.resolution.retryNotBefore = 0;
      backoffMs = 500;
      if (TERMINAL_STATUSES.has(normalized)) return status;
      if (normalized === "running" && retryRefusedStop && !input.signal.aborted) {
        await retryRefusedStop();
        retryRefusedStop = undefined;
        waitMs = 0;
      }
      continue;
    }
    if (input.deadline === undefined) unknownDeadline ??= Date.now() + UNKNOWN_RUN_WINDOW_MS;
    const now = Date.now();
    if (nextResolveAt > now) {
      waitMs = Math.min(nextResolveAt - now, input.intervalMs);
      continue;
    }
    await resolveUnknown({ ...input, deadline: unknownDeadline ?? input.deadline?.() }, status);
    nextResolveAt = Math.max(Date.now() + backoffMs, input.resolution.retryNotBefore);
    backoffMs = Math.min(backoffMs * 2, MAX_RESOLVE_BACKOFF_MS);
    waitMs = 0;
  }
  return null;
}

async function consumeEvents(input: {
  ctx: AdapterExecutionContext;
  request: GatewayFetch;
  baseUrl: URL;
  headers: Record<string, string>;
  state: ExecutionState;
  signal: AbortSignal;
  reconnectMs: number;
  redactText?: TextRedactor;
}): Promise<void> {
  while (!input.signal.aborted && !input.state.terminal) {
    try {
      const response = await input.request(apiUrl(input.baseUrl, `/v1/runs/${encodeURIComponent(input.state.runId)}/events`), {
        method: "GET",
        headers: input.headers,
        signal: input.signal,
      });
      if (!response.ok) {
        await input.ctx.onLog("stderr", `[hermes-gateway] event stream HTTP ${response.status}; falling back to polling\n`);
        await delay(input.reconnectMs, input.signal);
        continue;
      }
      if (!response.body) {
        await input.ctx.onLog("stderr", "[hermes-gateway] event stream response had no body; falling back to polling\n");
        await delay(input.reconnectMs, input.signal);
        continue;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!input.signal.aborted && !input.state.terminal) {
        const { value, done } = await reader.read();
        if (done) {
          if (buffer.trim().length > 0) {
            const parsed = parseSseFramesForTest(`${buffer}\n\n`);
            buffer = parsed.rest;
            for (const frame of parsed.frames) {
              await handleEvent(input.ctx, input.state, frame, input.redactText);
              if (input.state.terminal) break;
            }
          }
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseFramesForTest(buffer);
        buffer = parsed.rest;
        for (const frame of parsed.frames) {
          await handleEvent(input.ctx, input.state, frame, input.redactText);
          if (input.state.terminal) break;
        }
      }
    } catch (err) {
      if (input.signal.aborted || input.state.terminal) return;
      await input.ctx.onLog("stderr", `[hermes-gateway] event stream disconnected: ${redactErrorMessage(err, input.redactText)}\n`);
    }
    if (!input.state.terminal) await delay(input.reconnectMs, input.signal);
  }
}

type RuntimeBillingIdentity = {
  provider: "anthropic" | "openai";
  biller: "anthropic" | "openai";
  billingType: AdapterBillingType;
};

type SessionUsageEnrichment = {
  model: string | null;
  cache: { cachedInputTokens: number; cacheWriteTokens: number } | null;
  snapshot: HermesSessionUsageSnapshot | null;
  runtimeProvider: string | null;
};

const CLAUDE_SUBSCRIPTION_BILLING: RuntimeBillingIdentity = {
  provider: "anthropic",
  biller: "anthropic",
  billingType: "subscription_included",
};

const HERMES_RUNTIME_BILLING_ROUTES: Readonly<Record<string, RuntimeBillingIdentity>> = {
  "claude-subscription-directsdk-experimental": CLAUDE_SUBSCRIPTION_BILLING,
  anthropic: { provider: "anthropic", biller: "anthropic", billingType: "api" },
  openai: { provider: "openai", biller: "openai", billingType: "api" },
};

function resolveRuntimeBilling(value: unknown): RuntimeBillingIdentity | null {
  const route = nonEmpty(value)?.toLowerCase();
  if (!route) return null;
  if (Object.hasOwn(HERMES_RUNTIME_BILLING_ROUTES, route)) {
    return HERMES_RUNTIME_BILLING_ROUTES[route]!;
  }
  const routeParts = route.split(/[-_]/);
  if (
    route.includes("subscription") &&
    (routeParts.includes("claude") || routeParts.includes("anthropic"))
  ) {
    return CLAUDE_SUBSCRIPTION_BILLING;
  }
  return null;
}

function firstPresent(source: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (source[key] !== undefined && source[key] !== null) return source[key];
  }
  return undefined;
}

function tokenCount(value: unknown): number {
  return Math.max(0, Math.floor(asNumber(value, 0)));
}

function parseUsage(
  value: unknown,
  cacheFallback?: { cachedInputTokens: number; cacheWriteTokens: number } | null,
): UsageSummary | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const source = asRecord(record.usage) ?? record;
  const rawInputTokens = tokenCount(firstPresent(source, ["input_tokens", "inputTokens", "input"]));
  const outputTokens = tokenCount(firstPresent(source, ["output_tokens", "outputTokens", "output"]));
  const cacheReadValue = firstPresent(source, [
    "cache_read_tokens",
    "cached_input_tokens",
    "cachedInputTokens",
    "cacheReadTokens",
  ]);
  const cacheWriteValue = firstPresent(source, ["cache_write_tokens", "cacheWriteTokens"]);
  const cachedInputTokens = cacheReadValue === undefined
    ? cacheFallback?.cachedInputTokens
    : tokenCount(cacheReadValue);
  const cacheWriteTokens = cacheWriteValue === undefined
    ? cacheFallback?.cacheWriteTokens
    : tokenCount(cacheWriteValue);
  // Hermes input_tokens is the total prompt count and already includes cache
  // reads and writes. Paperclip excludes reads and keeps writes inside input.
  const inputTokens = cachedInputTokens === undefined
    ? rawInputTokens
    : Math.max(0, rawInputTokens - cachedInputTokens);
  if (inputTokens <= 0 && outputTokens <= 0 && (cachedInputTokens ?? 0) <= 0 && (cacheWriteTokens ?? 0) <= 0) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
  };
}

function parseCostUsd(value: unknown): number | null {
  const record = asRecord(value);
  const raw = record?.cost_usd ?? record?.costUsd ?? asRecord(record?.usage)?.cost_usd ?? asRecord(record?.usage)?.costUsd;
  const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseFloat(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function extractSessionId(value: unknown): string | null {
  const record = asRecord(value);
  return nonEmpty(record?.session_id) ?? nonEmpty(record?.sessionId) ?? nonEmpty(asRecord(record?.data)?.session_id);
}

function normalizePricingModel(value: string): string {
  return value.replace(/\[\d+(?:\.\d+)?[km]\]$/i, "");
}

function extractModel(value: unknown): { model: string; rawModel: string } | null {
  const record = asRecord(value);
  const runtime = asRecord(record?.runtime);
  const usage = asRecord(record?.usage);
  for (const candidate of [runtime?.model, record?.model, usage?.model]) {
    const rawModel = nonEmpty(candidate);
    if (!rawModel || rawModel.toLowerCase() === "hermes-agent") continue;
    return { model: normalizePricingModel(rawModel), rawModel };
  }
  return null;
}

function extractErrorDiagnostic(value: unknown): string | null {
  const record = asRecord(value);
  const nestedError = asRecord(record?.error);
  return nonEmpty(record?.error)
    ?? nonEmpty(nestedError?.message)
    ?? nonEmpty(nestedError?.detail);
}

function extractErrorMessage(value: unknown): string | null {
  const record = asRecord(value);
  return extractErrorDiagnostic(value) ?? nonEmpty(record?.message) ?? nonEmpty(record?.detail) ?? extractOutput(value);
}

function terminalResultCode(status: string): { exitCode: number; signal: string | null; errorCode: string | null } {
  if (status === "completed") return { exitCode: 0, signal: null, errorCode: null };
  if (FAILURE_STATUSES.has(status)) return { exitCode: 1, signal: null, errorCode: "hermes_gateway_run_failed" };
  if (CANCELLED_STATUSES.has(status)) return { exitCode: 1, signal: "SIGTERM", errorCode: "hermes_gateway_cancelled" };
  return { exitCode: 1, signal: null, errorCode: "hermes_gateway_protocol_error" };
}

export function mapFinalResultForTest(input: {
  terminal: TerminalState;
  outputChunks: string[];
  sessionKey: string | null;
  strategy: SessionKeyStrategy;
  redactText?: TextRedactor;
  sessionUsage?: SessionUsageEnrichment | null;
  conversation?: ConversationPrompt;
}): AdapterExecutionResult {
  const redactText = input.redactText ?? sanitizeSensitiveText;
  const payload = input.terminal.payload ?? {};
  const output = redactText(
    input.terminal.output ?? extractOutput(payload) ?? input.outputChunks.join("").trim(),
  );
  const sessionId = extractSessionId(payload) ?? input.sessionKey;
  const sessionDisplayId = sessionId ? redactText(sessionId) : null;
  const mapped = terminalResultCode(input.terminal.status);
  const usage = parseUsage(payload, input.sessionUsage?.cache);
  const costUsd = parseCostUsd(payload);
  const runtime = asRecord(payload.runtime);
  const runtimeProvider = nonEmpty(runtime?.provider) ?? input.sessionUsage?.runtimeProvider ?? null;
  const billingIdentity = resolveRuntimeBilling(runtimeProvider);
  const sessionModel = nonEmpty(input.sessionUsage?.model);
  const modelSelection = extractModel(payload) ?? (
    sessionModel && sessionModel.toLowerCase() !== "hermes-agent"
      ? { model: normalizePricingModel(sessionModel), rawModel: sessionModel }
      : null
  );
  const rawErrorMessage = mapped.errorCode
    ? (extractErrorMessage(payload) ?? `Hermes run ${input.terminal.status}`)
    : null;
  const errorMessage = rawErrorMessage ? redactText(rawErrorMessage) : null;
  const terminalClassification = mapped.errorCode
    ? classifyTerminalFailure(input.terminal.status, payload, rawErrorMessage)
    : { errorFamily: null, retryNotBefore: null, gatewayShutdown: false };
  const effectiveSignal = terminalClassification.gatewayShutdown ? null : mapped.signal;
  const effectiveErrorCode = terminalClassification.gatewayShutdown ? "hermes_gateway_run_failed" : mapped.errorCode;
  const normalizedStatus = input.terminal.status === "canceled" ? "cancelled" : input.terminal.status;
  const resultStatus = terminalClassification.gatewayShutdown ? "interrupted" : normalizedStatus;
  // Only terminal diagnostics can identify a remote Stop. Ordinary model
  // output is not cancellation evidence, even when used as the error fallback.
  const diagnostic = extractErrorDiagnostic(payload) ?? nonEmpty(payload.detail);
  const operatorStop = resultStatus === "cancelled" && diagnostic &&
    /^(?:hermes run )?(?:stopped|cancelled|canceled) by (?:an? |the )?(?:operator|user)\.?$/i.test(diagnostic);
  return {
    exitCode: mapped.exitCode,
    signal: effectiveSignal,
    timedOut: false,
    provider: billingIdentity?.provider ?? "hermes_gateway",
    model: modelSelection?.model ?? null,
    ...(billingIdentity ? { biller: billingIdentity.biller, billingType: billingIdentity.billingType } : {}),
    ...(effectiveErrorCode ? { errorCode: effectiveErrorCode } : {}),
    ...(terminalClassification.errorFamily ? { errorFamily: terminalClassification.errorFamily } : {}),
    ...(terminalClassification.retryNotBefore ? { retryNotBefore: terminalClassification.retryNotBefore } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(usage ? { usage, usageBasis: "per_run" as const } : {}),
    ...(costUsd !== null ? { costUsd } : {}),
    ...(output ? { summary: sliceHermesRunSummary(output) } : {}),
    sessionId: sessionDisplayId,
    sessionParams: {
      hermesRunId: input.terminal.runId,
      ...(sessionId && sessionDisplayId === sessionId ? { hermesSessionId: sessionId } : {}),
      ...(input.sessionUsage?.snapshot ? { sessionUsageSnapshot: input.sessionUsage.snapshot } : {}),
      strategy: input.strategy,
    },
    sessionDisplayId,
    resultJson: {
      run_id: input.terminal.runId,
      status: resultStatus,
      ...(operatorStop ? { cancellation: {
        source: "provider", expected: true, initiator: { type: "provider" },
        reason: "Hermes reported an operator Stop", recordedAt: new Date().toISOString(),
      } } : {}),
      ...(terminalClassification.gatewayShutdown ? { gateway_status: input.terminal.status } : {}),
      session_id: sessionDisplayId,
      ...(input.conversation ? {
        hermes_conversation_probe: input.conversation.probe,
        hermes_conversation_resumed: input.conversation.resumed,
      } : {}),
      last_event: input.terminal.eventName ?? null,
      output: output ?? "",
      usage: usage ?? null,
      cost_usd: costUsd,
      ...(modelSelection ? { model_raw: modelSelection.rawModel } : {}),
      ...(runtimeProvider ? { runtime_provider: runtimeProvider } : {}),
    },
  };
}

function commandBudgetMs(remainingMs: number, limitMs: number): number {
  return Math.max(1, Math.min(limitMs, Math.floor(remainingMs / 2)));
}

async function stopRun(input: {
  ctx: AdapterExecutionContext;
  request: GatewayFetch;
  baseUrl: URL;
  headers: Record<string, string>;
  runId: string;
  redactText?: TextRedactor;
  timeoutMs: number;
}): Promise<"unknown_execution" | null> {
  const request = new AbortController();
  const timer = setTimeout(() => request.abort(), Math.max(1, input.timeoutMs));
  try {
    await fetchJson(input.request, apiUrl(input.baseUrl, `/v1/runs/${encodeURIComponent(input.runId)}/stop`), {
      method: "POST",
      headers: input.headers,
      signal: request.signal,
    });
    await input.ctx.onLog("stdout", `[hermes-gateway] stop requested for run ${input.runId}\n`);
    return null;
  } catch (err) {
    await input.ctx.onLog("stderr", `[hermes-gateway] stop request failed: ${redactErrorMessage(err, input.redactText)}\n`);
    const { status, body } = err as HermesHttpError;
    const detail = asRecord(body);
    const code = detail?.code ?? asRecord(detail?.error)?.code ?? detail?.error;
    return status === 409 && code === "unknown_execution" ? "unknown_execution" : null;
  } finally {
    clearTimeout(timer);
  }
}

async function stopRunAndFetchFinalStatus(
  input: Omit<StatusRequest, "signal" | "deadline">,
  graceMs = STOP_GRACE_MS,
  settleSoonSignal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  let deadline = Date.now() + graceMs;
  const remainingMs = () => Math.max(0, deadline - Date.now());
  const sendStop = () => stopRun({ ...input, timeoutMs: commandBudgetMs(remainingMs(), SESSION_USAGE_FETCH_TIMEOUT_MS) });
  const grace = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const armGrace = () => {
    clearTimeout(timer);
    timer = setTimeout(() => grace.abort(), remainingMs());
  };
  // A shutdown or a bulk stop cannot wait as long as a person's Stop of one run.
  const shorten = () => {
    deadline = Math.min(deadline, Date.now() + STOP_GRACE_MS);
    armGrace();
  };
  if (settleSoonSignal?.aborted) shorten();
  else settleSoonSignal?.addEventListener("abort", shorten, { once: true });
  try {
    const refusal = await sendStop();
    if (!remainingMs()) return null;
    armGrace();
    return await pollStatus({
      ...input, deadline: () => deadline, intervalMs: 500, signal: grace.signal,
      retryRefusedStop: refusal === "unknown_execution" ? async () => {
        if (remainingMs() > 0) await sendStop();
      } : undefined,
    });
  } finally {
    clearTimeout(timer);
    settleSoonSignal?.removeEventListener("abort", shorten);
  }
}

function terminalRuntimeIsComplete(payload: unknown): boolean {
  const runtime = asRecord(asRecord(payload)?.runtime);
  return Boolean(nonEmpty(runtime?.provider) && nonEmpty(runtime?.model));
}

function terminalUsageHasCacheSplit(payload: unknown): boolean {
  const record = asRecord(payload);
  if (!record) return false;
  const source = asRecord(record.usage) ?? record;
  return firstPresent(source, [
    "cache_read_tokens",
    "cached_input_tokens",
    "cachedInputTokens",
    "cacheReadTokens",
  ]) !== undefined && firstPresent(source, ["cache_write_tokens", "cacheWriteTokens"]) !== undefined;
}

function terminalRunTokenTotals(payload: unknown): HermesSessionRunTokenTotals | null {
  const record = asRecord(payload);
  if (!record) return null;
  const source = asRecord(record.usage) ?? record;
  const inputValue = firstPresent(source, ["input_tokens", "inputTokens", "input"]);
  const outputValue = firstPresent(source, ["output_tokens", "outputTokens", "output"]);
  if (inputValue === undefined || outputValue === undefined) return null;
  return { inputTokens: tokenCount(inputValue), outputTokens: tokenCount(outputValue) };
}

function sessionUsageUrl(baseUrl: URL, sessionId: string): string {
  const base = baseUrl.toString().replace(/\/+$/, "");
  const normalizedPath = baseUrl.pathname.replace(/\/+$/, "");
  const apiPrefix = normalizedPath.endsWith("/api") ? "" : "/api";
  return `${base}${apiPrefix}/sessions/${encodeURIComponent(sessionId)}`;
}

async function probeHermesConversation(input: {
  request: GatewayFetch;
  baseUrl: URL;
  headers: Record<string, string>;
  sessionKey: string;
  redactText: TextRedactor;
  timeoutMs: number;
}): Promise<ConversationProbeResult> {
  try {
    const response = await input.request(sessionUsageUrl(input.baseUrl, input.sessionKey), {
      method: "GET",
      headers: input.headers,
      signal: AbortSignal.timeout(Math.min(input.timeoutMs, CONVERSATION_PROBE_TIMEOUT_MS)),
    });
    if (response.status === 404) return "not_found";
    if (response.status !== 200) return "error";
    const session = asRecord(asRecord(await response.json())?.session);
    if (session?.end_reason === "session_reset" || session?.end_reason === "new_session") return "not_found";
    const count = session?.message_count;
    if (count === 0) return "not_found";
    return typeof count === "number" && count > 0 ? "found" : "error";
  } catch {
    return "error";
  }
}

type TerminalSessionIdResolution =
  | { sessionId: string; failure: null }
  | { sessionId: null; failure: string };

async function resolveTerminalSessionId(input: {
  request: GatewayFetch;
  baseUrl: URL;
  headers: Record<string, string>;
  runId: string;
  redactText: TextRedactor;
}): Promise<TerminalSessionIdResolution> {
  try {
    const status = await fetchJson(input.request, apiUrl(input.baseUrl, `/v1/runs/${encodeURIComponent(input.runId)}`), {
      method: "GET",
      headers: input.headers,
      signal: AbortSignal.timeout(SESSION_USAGE_FETCH_TIMEOUT_MS),
    });
    const normalized = extractStatus(status);
    if (!normalized || !TERMINAL_STATUSES.has(normalized)) {
      return {
        sessionId: null,
        failure: `run status was ${normalized ?? "missing"} instead of terminal`,
      };
    }
    const sessionId = extractSessionId(status);
    if (!sessionId) {
      return { sessionId: null, failure: "terminal run status did not include a session id" };
    }
    return { sessionId, failure: null };
  } catch (err) {
    return { sessionId: null, failure: redactErrorMessage(err, input.redactText) };
  }
}

async function fetchSessionUsage(input: {
  request: GatewayFetch;
  ctx: AdapterExecutionContext;
  baseUrl: URL;
  headers: Record<string, string>;
  sessionId: string;
  previousSnapshot: HermesSessionUsageSnapshot | null;
  runTokenTotals: HermesSessionRunTokenTotals | null;
  runtimeProviderFallback: string | null;
  redactText: TextRedactor;
}): Promise<SessionUsageEnrichment | null> {
  try {
    const body = await fetchJson(input.request, sessionUsageUrl(input.baseUrl, input.sessionId), {
      method: "GET",
      headers: input.headers,
      signal: AbortSignal.timeout(SESSION_USAGE_FETCH_TIMEOUT_MS),
    });
    const stats = parseHermesSessionStats(body, input.sessionId);
    if (!stats.model && !stats.snapshot) {
      await input.ctx.onLog(
        "stderr",
        "[hermes-gateway] session usage fetch failed: response did not include a usable model or cumulative token counters; continuing without session usage enrichment\n",
      );
      return null;
    }
    return {
      model: stats.model,
      cache: cacheDeltaForSession(input.previousSnapshot, stats.snapshot, input.runTokenTotals),
      snapshot: stats.snapshot,
      runtimeProvider: input.runtimeProviderFallback,
    };
  } catch (err) {
    await input.ctx.onLog(
      "stderr",
      `[hermes-gateway] session usage fetch failed: ${redactErrorMessage(err, input.redactText)}; continuing without session usage enrichment\n`,
    );
    return null;
  }
}

function redactErrorMessage(err: unknown, redactText: TextRedactor = sanitizeSensitiveText): string {
  if (err instanceof Error) return redactText(err.message);
  return redactText(String(err));
}

function isConfiguredLoopbackRefusal(error: HermesHttpError, baseUrl: URL): boolean {
  if (error.code !== "hermes_gateway_connect_failed" || !isLoopbackHostname(baseUrl.hostname)) return false;
  const cause = asRecord(error.transportCause);
  if (cause?.code !== "ECONNREFUSED") return false;
  const port = Number(baseUrl.port || (baseUrl.protocol === "https:" ? 443 : 80));
  const hostname = baseUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const refusals = Array.isArray(cause.errors) ? cause.errors : [cause];
  if (refusals.length === 0 || refusals.length > 8) return false;
  return refusals.every((value) => {
    const refusal = asRecord(value);
    return refusal?.code === "ECONNREFUSED" && refusal.syscall === "connect" &&
      refusal.port === port && typeof refusal.address === "string" &&
      isLoopbackHostname(refusal.address) &&
      (hostname === "localhost" || refusal.address.toLowerCase() === hostname);
  });
}

function errorResult(err: unknown, baseUrl: URL, redactText: TextRedactor = sanitizeSensitiveText): AdapterExecutionResult {
  const hermesError = err as HermesHttpError;
  const code = hermesError.code ?? "hermes_gateway_protocol_error";
  const classified = hermesError.status ? classifyHttpError(hermesError.status) : null;
  const loopbackRefused = isConfiguredLoopbackRefusal(hermesError, baseUrl);
  const connectionFailure = code === "hermes_gateway_api_base_url_invalid"
    ? gatewayConfigurationFailure("endpoint_invalid")
    : err instanceof Error ? requestConnectionFailures.get(err) : undefined;
  const errorMessage = code === "hermes_gateway_auth_failed"
    ? `${redactErrorMessage(err, redactText)}. Check adapterConfig.apiKey matches the Hermes API_SERVER_KEY for the running gateway.`
    : loopbackRefused
      ? `${redactErrorMessage(err, redactText)}. The configured loopback gateway refers to the Paperclip server, not an agent sandbox or your browser's machine. Check that the Hermes API server is running there, or set adapterConfig.apiBaseUrl to its address reachable from the Paperclip server. Hermes Gateway connects to an already-running gateway; use hermes_local if Paperclip should launch the local Hermes CLI.`
      : redactErrorMessage(err, redactText);
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    errorCode: code,
    errorFamily: classified?.family ?? (code === "hermes_gateway_connect_failed" ? "transient_upstream" : null),
    retryNotBefore: hermesError.retryNotBefore ?? null,
    errorMessage,
    ...(err instanceof Error && drainingAdmissionRefusals.has(err)
      ? { executionRecovery: { kind: "bootstrap" as const, providerWorkStarted: false as const } }
      : {}),
    ...(connectionFailure ? { resultJson: { connectionFailure } } : {}),
    errorMeta: {
      // Diagnosis only: a redirected request may have received a response
      // before refusing a later connection. This never proves non-dispatch.
      ...(loopbackRefused ? { category: "gateway_loopback_connection_refused", phase: "create_run" } : {}),
      ...(hermesError.status ? { status: hermesError.status } : {}),
      ...(hermesError.body ? { body: redactForLog(hermesError.body, [], 0, redactText) as Record<string, unknown> } : {}),
    },
  };
}

export async function execute(ctx: AdapterExecutionContext, network?: HermesGatewayNetwork): Promise<AdapterExecutionResult> {
  const request = gatewayFetch(network);
  const apiBaseUrlValue = asString(ctx.config.apiBaseUrl ?? ctx.config.url, "").trim();
  if (!apiBaseUrlValue) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "hermes_gateway_api_base_url_missing",
      errorMessage: "Hermes gateway adapter requires apiBaseUrl.",
      resultJson: { connectionFailure: gatewayConfigurationFailure("endpoint_missing") },
    };
  }

  const baseUrl = normalizeBaseUrl(apiBaseUrlValue);
  if (!baseUrl) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "hermes_gateway_api_base_url_invalid",
      errorMessage: `Invalid Hermes gateway apiBaseUrl: ${apiBaseUrlValue}`,
      resultJson: { connectionFailure: gatewayConfigurationFailure("endpoint_invalid") },
    };
  }
  if (isRemotePlainHttp(baseUrl) && !allowsInsecureRemoteHttp(ctx.config)) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "hermes_gateway_plain_http_remote_denied",
      errorMessage: remotePlainHttpDeniedMessage(baseUrl.hostname),
      resultJson: { connectionFailure: gatewayConfigurationFailure("insecure_transport") },
    };
  }

  const apiKey = nonEmpty(ctx.config.apiKey) ?? nonEmpty(ctx.config.token);
  if (!apiKey) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "hermes_gateway_api_key_missing",
      errorMessage: "Hermes gateway adapter requires apiKey.",
      resultJson: { connectionFailure: gatewayConfigurationFailure("credentials_missing") },
    };
  }

  const timeoutSec = parseNonNegativeNumber(ctx.config.timeoutSec, DEFAULT_TIMEOUT_SEC);
  const timeoutMs = timeoutSec > 0 ? Math.ceil(timeoutSec * 1000) : 0;
  const reconnectMs = Math.floor(clamp(parseNonNegativeNumber(ctx.config.eventReconnectMs, DEFAULT_EVENT_RECONNECT_MS), 250, 30_000));
  const pollIntervalMs = Math.floor(clamp(parseNonNegativeNumber(ctx.config.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS), 250, 10_000));
  const strategy = normalizeSessionKeyStrategy(ctx.config.sessionKeyStrategy);
  const sessionKey = resolveSessionKey({
    strategy,
    companyId: ctx.agent.companyId,
    agentId: ctx.agent.id,
    runId: ctx.runId,
    issueId: issueIdFromContext(ctx),
  });
  const extraHeaders = parseHeaders(ctx.config.headers);
  const runHeaders = buildHeaders({
    apiKey,
    sessionKey,
    runId: ctx.runId,
    extraHeaders,
    accept: "application/json",
    contentType: "application/json",
  });
  const eventHeaders = buildHeaders({
    apiKey,
    sessionKey,
    runId: ctx.runId,
    extraHeaders,
    accept: "text/event-stream",
  });
  const redactText = createTextRedactor([
    apiKey,
    sessionKey,
    runHeaders.Authorization,
    runHeaders["X-Hermes-Session-Key"],
  ]);
  const stableStrategy = strategy === "issue" || strategy === "agent";
  const hasRuntimeSession = Boolean(nonEmpty(ctx.runtime?.sessionId));
  const probe = strategy === "issue" && sessionKey && !hasRuntimeSession
    ? await probeHermesConversation({
      request,
      baseUrl,
      headers: runHeaders,
      sessionKey,
      redactText,
      timeoutMs: CONVERSATION_PROBE_TIMEOUT_MS,
    })
    : "skipped";
  const resumed = stableStrategy && (hasRuntimeSession || probe === "found");
  const conversation: ConversationPrompt = { probe, resumed, omitSessionHandoff: strategy === "issue" && resumed };
  const body = buildRunBody(ctx, sessionKey, conversation);
  const createRunUrl = apiUrl(baseUrl, "/v1/runs");

  await ctx.onMeta?.({
    adapterType: ADAPTER_TYPE,
    command: "POST /v1/runs",
    commandArgs: [createRunUrl],
    context: {
      runId: ctx.runId,
      timeoutSec,
      eventReconnectMs: reconnectMs,
      sessionKeyStrategy: strategy,
      hasSessionKey: Boolean(sessionKey),
    },
  });
  await ctx.onLog("stdout", redactText(`[hermes-gateway] conversation probe: ${probe}; resumed prompt: ${conversation.resumed}\n`));
  await ctx.onLog("stdout", `[hermes-gateway] creating run at ${createRunUrl} (timeout=${timeoutSec}s, session=${strategy})\n`);
  await ctx.onLog("stdout", `[hermes-gateway] request headers (redacted): ${stringifyForLog(redactForLog(runHeaders, [], 0, redactText), 3_000)}\n`);

  await ctx.onCancellationReady?.();
  let stopRequestedAt: number | undefined;
  ctx.signal?.addEventListener("abort", () => { stopRequestedAt = Date.now(); }, { once: true });
  if (ctx.signal?.aborted) {
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      errorCode: "cancelled",
      errorMessage: "Hermes gateway execution was cancelled",
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      resultJson: {
        executionCancellation: {
          state: "acknowledged",
          acknowledgedAt: new Date().toISOString(),
        },
      },
    };
  }

  let runId: string | null = null;
  try {
    // This adapter has no local child process, so crossing into the first
    // remote create request is its dispatch boundary. Report it before the
    // request can block so continuation gates may release their issue lock.
    ctx.onDispatch?.();
    const created = await fetchJson(request, createRunUrl, {
      method: "POST",
      headers: runHeaders,
      body: JSON.stringify(body),
    });
    runId = extractRunId(created);
    if (!runId) {
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        errorCode: "hermes_gateway_protocol_error",
        errorMessage: "Hermes /v1/runs response did not include run_id.",
        errorMeta: { response: redactForLog(created, [], 0, redactText) as Record<string, unknown> },
      };
    }
  } catch (err) {
    return errorResult(err, baseUrl, redactText);
  }

  await ctx.onLog("stdout", `[hermes-gateway] run created: ${runId}\n`);

  const state = createExecutionState(runId);
  const controller = new AbortController();
  void consumeEvents({
    ctx,
    request,
    baseUrl,
    headers: eventHeaders,
    state,
    signal: controller.signal,
    reconnectMs,
    redactText,
  }).catch(() => undefined);
  const statusRequest = { ctx, request, baseUrl, headers: eventHeaders, runId, redactText, resolution: { retryNotBefore: 0 } };
  void pollStatus({
    ...statusRequest, signal: controller.signal, intervalMs: pollIntervalMs,
  }).then(payload => {
    if (controller.signal.aborted) return;
    const terminal = terminalFromStatus(state.runId, payload);
    if (terminal) markTerminal(state, terminal);
    else state.resolveTerminal("lost");
  }).catch(() => undefined);

  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    if (timeoutMs <= 0) return;
    timeoutTimer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  const cancellationListener: { current: (() => void) | null } = { current: null };
  const cancellationPromise = ctx.signal
    ? new Promise<"cancelled">((resolve) => {
        if (ctx.signal!.aborted) {
          resolve("cancelled");
          return;
        }
        const onAbort = () => resolve("cancelled");
        cancellationListener.current = onAbort;
        ctx.signal!.addEventListener("abort", onAbort, { once: true });
      })
    : null;

  const outcome = await Promise.race([
    state.terminalPromise,
    timeoutPromise,
    ...(cancellationPromise ? [cancellationPromise] : []),
  ]);
  if (timeoutTimer) clearTimeout(timeoutTimer);
  if (cancellationListener.current) ctx.signal?.removeEventListener("abort", cancellationListener.current);
  controller.abort();

  // An operator Stop arriving during lost-run cleanup shares its receipt and budget.
  const lostStatus = outcome === "lost"
    ? await stopRunAndFetchFinalStatus(statusRequest)
    : null;
  if (outcome === "cancelled" || ctx.signal?.aborted) {
    await ctx.onLog("stdout", `[hermes-gateway] operator cancellation requested for run ${runId}\n`);
    // The server's response wait and lease run from the Stop, which can arrive while
    // the run is still being created. Count that time, but keep the normal wait.
    const stopGraceMs = outcome !== "lost" && isOperatorStopAbort(ctx.signal)
      ? Math.max(STOP_GRACE_MS, OPERATOR_STOP_GRACE_MS - (Date.now() - (stopRequestedAt ?? Date.now())))
      : STOP_GRACE_MS;
    const finalStatus = outcome === "lost" ? lostStatus
      : await stopRunAndFetchFinalStatus(statusRequest, stopGraceMs, ctx.settleSoonSignal);
    const terminalStatus = extractStatus(finalStatus);
    const output = redactText(state.outputChunks.join("").trim());
    const cancellationResult = {
      exitCode: null,
      signal: null,
      timedOut: false,
      errorCode: "cancelled",
      errorMessage: "Hermes gateway execution was cancelled",
      provider: "hermes_gateway",
      resultJson: {
        run_id: runId,
        ...(terminalStatus ? { status: terminalStatus } : {}),
        last_event: state.lastEventName,
        ...(finalStatus ? { final_status: redactForLog(finalStatus, [], 0, redactText) } : {}),
        ...(output ? { output } : {}),
        ...(terminalStatus
          ? {
              executionCancellation: {
                state: "acknowledged",
                acknowledgedAt: new Date().toISOString(),
                proof: "provider_api_stop_receipt",
              },
            }
          : {}),
      },
      sessionParams: {
        hermesRunId: runId,
        strategy,
      },
      sessionDisplayId: sessionKey ? redactText(sessionKey) : null,
    } satisfies AdapterExecutionResult;
    if (!terminalStatus) {
      await ctx.onLog(
        "stderr",
        `[hermes-gateway] operator cancellation for run ${runId} was not confirmed terminal ${stopGraceMs > STOP_GRACE_MS && ctx.settleSoonSignal?.aborted ? "before a shutdown or another stop cut the wait short" : `within ${stopGraceMs}ms`}; leaving stop proof absent\n`,
      );
    }
    return cancellationResult;
  }

  const terminal = outcome === "lost" ? terminalFromStatus(runId, lostStatus) : outcome;
  if (!terminal) {
    const errorMessage = `Hermes could not determine the run outcome within ${UNKNOWN_RUN_WINDOW_MS / 1000} seconds.`;
    await ctx.onLog("stderr", `[hermes-gateway] ${errorMessage}\n`);
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "hermes_gateway_run_lost",
      errorMessage,
      provider: "hermes_gateway",
      resultJson: { run_id: runId, last_event: state.lastEventName },
    };
  }

  if (terminal === "timeout") {
    const finalStatus = await stopRunAndFetchFinalStatus(statusRequest);
    return {
      exitCode: 1,
      signal: null,
      timedOut: true,
      errorCode: "hermes_gateway_timeout",
      errorMessage: `Hermes gateway run timed out after ${timeoutSec}s.`,
      provider: "hermes_gateway",
      resultJson: {
        run_id: runId,
        status: extractStatus(finalStatus) ?? "timeout",
        last_event: state.lastEventName,
        final_status: redactForLog(finalStatus, [], 0, redactText),
      },
      sessionParams: {
        hermesRunId: runId,
        strategy,
      },
      sessionDisplayId: sessionKey ? redactText(sessionKey) : null,
    };
  }

  let sessionUsage: SessionUsageEnrichment | null = null;
  const terminalPayload = terminal.payload ?? {};
  const sessionUsageWanted = !terminalRuntimeIsComplete(terminalPayload) || !terminalUsageHasCacheSplit(terminalPayload);
  let sessionUsageSessionId = extractSessionId(terminalPayload);
  if (sessionUsageWanted && !sessionUsageSessionId) {
    const resolved = await resolveTerminalSessionId({
      request,
      baseUrl,
      headers: runHeaders,
      runId,
      redactText,
    });
    if (resolved.sessionId !== null) {
      sessionUsageSessionId = resolved.sessionId;
    } else {
      const failure = redactText(resolved.failure);
      await ctx.onLog(
        "stderr",
        `[hermes-gateway] terminal session id could not be resolved; session usage skipped: ${failure}\n`,
      );
    }
  }
  if (sessionUsageSessionId && sessionUsageWanted) {
    sessionUsage = await fetchSessionUsage({
      request,
      ctx,
      baseUrl,
      headers: runHeaders,
      sessionId: sessionUsageSessionId,
      previousSnapshot: normalizeHermesSessionUsageSnapshot(ctx.runtime.sessionParams?.sessionUsageSnapshot),
      runTokenTotals: terminalRunTokenTotals(terminalPayload),
      runtimeProviderFallback: nonEmpty(ctx.config.runtimeProvider),
      redactText,
    });
  }

  return mapFinalResultForTest({
    terminal,
    outputChunks: state.outputChunks,
    sessionKey,
    strategy,
    redactText,
    sessionUsage,
    conversation,
  });
}
