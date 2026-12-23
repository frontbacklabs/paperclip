import type { AdapterSessionCodec } from "@paperclipai/adapter-utils";
import { normalizeHermesSessionUsageSnapshot } from "./session-usage.js";

export type { HermesGatewayNetwork } from "./network.js";
export { execute, resolveSessionKey, parseSseFramesForTest, mapFinalResultForTest } from "./execute.js";
export { hasHermesGatewayTerminalStopProof } from "./terminal-failure.js";
export { testEnvironment } from "./test.js";
export { getConfigSchema } from "./config-schema.js";

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export const sessionCodec: AdapterSessionCodec = {
  deserialize(raw) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const hermesSessionId = readString(record.hermesSessionId) ?? readString(record.sessionId);
    const sessionKey = readString(record.sessionKey);
    const hermesRunId = readString(record.hermesRunId);
    const strategy = readString(record.strategy);
    const sessionUsageSnapshot = normalizeHermesSessionUsageSnapshot(record.sessionUsageSnapshot);
    if (!hermesSessionId && !sessionKey && !hermesRunId && !sessionUsageSnapshot) return null;
    return {
      ...(hermesRunId ? { hermesRunId } : {}),
      ...(hermesSessionId ? { hermesSessionId } : {}),
      ...(sessionKey ? { sessionKey } : {}),
      ...(strategy ? { strategy } : {}),
      ...(sessionUsageSnapshot ? { sessionUsageSnapshot } : {}),
    };
  },
  serialize(params) {
    if (!params) return null;
    const hermesSessionId = readString(params.hermesSessionId) ?? readString(params.sessionId);
    const sessionKey = readString(params.sessionKey);
    const hermesRunId = readString(params.hermesRunId);
    const strategy = readString(params.strategy);
    const sessionUsageSnapshot = normalizeHermesSessionUsageSnapshot(params.sessionUsageSnapshot);
    if (!hermesSessionId && !sessionKey && !hermesRunId && !sessionUsageSnapshot) return null;
    return {
      ...(hermesRunId ? { hermesRunId } : {}),
      ...(hermesSessionId ? { hermesSessionId } : {}),
      ...(sessionKey ? { sessionKey } : {}),
      ...(strategy ? { strategy } : {}),
      ...(sessionUsageSnapshot ? { sessionUsageSnapshot } : {}),
    };
  },
  getDisplayId(params) {
    if (!params) return null;
    return readString(params.hermesSessionId) ?? readString(params.sessionKey) ?? readString(params.hermesRunId);
  },
};
