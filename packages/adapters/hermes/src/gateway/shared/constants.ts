export const ADAPTER_TYPE = "hermes_gateway";
export const ADAPTER_LABEL = "Hermes Gateway";

export const DEFAULT_TIMEOUT_SEC = 600;
export const DEFAULT_EVENT_RECONNECT_MS = 2_000;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const STOP_GRACE_MS = 10_000;
/** Hermes can take over a minute to close a stopped run when its host is busy.
 * Giving up early leaves no stop proof, which holds the task. */
export const OPERATOR_STOP_GRACE_MS = 120_000;
