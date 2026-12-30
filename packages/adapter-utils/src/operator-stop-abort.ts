const OPERATOR_STOP_ABORT = "OperatorStopAbort";

/** Abort reason for a Stop of one run that a person waits on. Only this reason allows
 * an adapter the longer wait for stop proof; every other abort must settle quickly. */
export function operatorStopAbortReason(message: string): Error {
  return Object.assign(new Error(message), { name: OPERATOR_STOP_ABORT });
}

export function isOperatorStopAbort(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && signal.reason instanceof Error && signal.reason.name === OPERATOR_STOP_ABORT;
}
