const SERVER_SHUTDOWN_ABORT = "ServerShutdownAbort";

/** Abort reason for a server shutdown, which allows adapters far less time to
 * settle than a person's Stop. */
export function serverShutdownAbortReason(message: string): Error {
  return Object.assign(new Error(message), { name: SERVER_SHUTDOWN_ABORT });
}

export function isServerShutdownAbort(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && signal.reason instanceof Error && signal.reason.name === SERVER_SHUTDOWN_ABORT;
}
