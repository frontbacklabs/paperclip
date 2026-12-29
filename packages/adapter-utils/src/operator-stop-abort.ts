const OPERATOR_STOP_ABORT = "OperatorStopAbort";

/** Abort reason for a requested Stop. Only this reason allows an adapter a long
 * wait for stop proof; a lost lease or a server shutdown must settle quickly. */
export function operatorStopAbortReason(message: string): Error {
  return Object.assign(new Error(message), { name: OPERATOR_STOP_ABORT });
}

export function isOperatorStopAbort(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && signal.reason instanceof Error && signal.reason.name === OPERATOR_STOP_ABORT;
}
