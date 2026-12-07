export const HERMES_RUN_SUMMARY_MAX_CHARS = 20_000;

/**
 * Cuts to at most the maximum UTF-16 code units without splitting a surrogate
 * pair. PostgreSQL jsonb rejects a lone surrogate.
 */
export function sliceHermesRunSummary(text: string): string {
  if (text.length <= HERMES_RUN_SUMMARY_MAX_CHARS) return text;
  const last = text.charCodeAt(HERMES_RUN_SUMMARY_MAX_CHARS - 1);
  return text.slice(
    0,
    last >= 0xd800 && last <= 0xdbff
      ? HERMES_RUN_SUMMARY_MAX_CHARS - 1
      : HERMES_RUN_SUMMARY_MAX_CHARS,
  );
}
