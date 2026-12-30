export const ADAPTER_TYPE = "hermes_gateway";
export const ADAPTER_LABEL = "Hermes Gateway";

export const DEFAULT_TIMEOUT_SEC = 600;
export const DEFAULT_EVENT_RECONNECT_MS = 2_000;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const STOP_GRACE_MS = 10_000;
/** Hermes can take tens of seconds to close a stopped run when its host is busy.
 * Giving up early leaves no stop proof, which holds the task. Keep this below the
 * server's 60s Stop response wait, so the request that interrupts a run also
 * delivers its saved message. A Stop also ends renewal of the 60s controller lease.
 * Renewal runs every 10s, so about 50s normally remain when a Stop arrives. */
export const OPERATOR_STOP_GRACE_MS = 45_000;
