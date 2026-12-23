export type HermesSessionUsageSnapshot = {
  sessionId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
};

export type HermesSessionStats = {
  model: string | null;
  snapshot: HermesSessionUsageSnapshot | null;
};

export type HermesSessionCacheDelta = {
  cachedInputTokens: number;
  cacheWriteTokens: number;
};

export type HermesSessionRunTokenTotals = {
  inputTokens: number;
  outputTokens: number;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function nonNegativeCounter(value: unknown): number | null {
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string"
      ? Number.parseFloat(value)
      : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.floor(parsed);
}

function firstPresent(source: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (source[key] !== undefined && source[key] !== null) return source[key];
  }
  return undefined;
}

function nestedRecords(value: unknown, depth = 0): Array<Record<string, unknown>> {
  const record = asRecord(value);
  if (!record || depth > 2) return [];
  const records = [record];
  for (const key of ["session", "data", "usage", "stats", "result"]) {
    const nested = asRecord(record[key]);
    if (nested) records.push(...nestedRecords(nested, depth + 1));
  }
  return records;
}

function firstNestedPresent(value: unknown, keys: string[]): unknown {
  for (const record of nestedRecords(value)) {
    const found = firstPresent(record, keys);
    if (found !== undefined) return found;
  }
  return undefined;
}

function readSnapshotCounter(value: unknown, keys: string[]): number | null {
  const raw = firstNestedPresent(value, keys);
  return raw === undefined ? null : nonNegativeCounter(raw);
}

export function normalizeHermesSessionUsageSnapshot(value: unknown): HermesSessionUsageSnapshot | null {
  const record = asRecord(value);
  if (!record) return null;
  const sessionId = nonEmpty(record.sessionId) ?? nonEmpty(record.session_id);
  if (!sessionId) return null;
  const inputTokens = nonNegativeCounter(firstPresent(record, ["inputTokens", "input_tokens"]));
  const outputTokens = nonNegativeCounter(firstPresent(record, ["outputTokens", "output_tokens"]));
  const cacheReadTokens = nonNegativeCounter(firstPresent(record, [
    "cacheReadTokens",
    "cache_read_tokens",
    "cachedInputTokens",
    "cached_input_tokens",
  ]));
  const cacheWriteTokens = nonNegativeCounter(firstPresent(record, ["cacheWriteTokens", "cache_write_tokens"]));
  const reasoningTokens = nonNegativeCounter(firstPresent(record, ["reasoningTokens", "reasoning_tokens"]));
  if (
    inputTokens === null ||
    outputTokens === null ||
    cacheReadTokens === null ||
    cacheWriteTokens === null ||
    reasoningTokens === null
  ) {
    return null;
  }
  return { sessionId, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens };
}

export function parseHermesSessionStats(value: unknown, sessionId: string): HermesSessionStats {
  const model = nonEmpty(firstNestedPresent(value, ["model"]));
  const inputTokens = readSnapshotCounter(value, ["input_tokens", "inputTokens"]);
  const outputTokens = readSnapshotCounter(value, ["output_tokens", "outputTokens"]);
  const cacheReadTokens = readSnapshotCounter(value, [
    "cache_read_tokens",
    "cacheReadTokens",
    "cached_input_tokens",
    "cachedInputTokens",
  ]);
  const cacheWriteTokens = readSnapshotCounter(value, ["cache_write_tokens", "cacheWriteTokens"]);
  const reasoningTokens = readSnapshotCounter(value, ["reasoning_tokens", "reasoningTokens"]);
  const snapshot = inputTokens !== null && outputTokens !== null && cacheReadTokens !== null &&
    cacheWriteTokens !== null && reasoningTokens !== null
    ? { sessionId, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens }
    : null;
  return { model, snapshot };
}

export function cacheDeltaForSession(
  previous: HermesSessionUsageSnapshot | null,
  current: HermesSessionUsageSnapshot | null,
  expectedRunUsage: HermesSessionRunTokenTotals | null,
): HermesSessionCacheDelta | null {
  if (!previous || !current || previous.sessionId !== current.sessionId || !expectedRunUsage) return null;
  const deltas = {
    inputTokens: current.inputTokens - previous.inputTokens,
    outputTokens: current.outputTokens - previous.outputTokens,
    cacheReadTokens: current.cacheReadTokens - previous.cacheReadTokens,
    cacheWriteTokens: current.cacheWriteTokens - previous.cacheWriteTokens,
    reasoningTokens: current.reasoningTokens - previous.reasoningTokens,
  };
  if (Object.values(deltas).some((delta) => delta < 0)) return null;
  // Hermes stores input_tokens without cache tokens, while the terminal
  // run's input_tokens is the whole prompt count. A mismatch means another
  // consumer advanced a shared session between the two snapshots.
  const promptDelta = deltas.inputTokens + deltas.cacheReadTokens + deltas.cacheWriteTokens;
  if (promptDelta !== expectedRunUsage.inputTokens || deltas.outputTokens !== expectedRunUsage.outputTokens) {
    return null;
  }
  return {
    cachedInputTokens: deltas.cacheReadTokens,
    cacheWriteTokens: deltas.cacheWriteTokens,
  };
}
