const TRANSIENT_CONFLICT_ATTEMPTS = 4;
const TRANSIENT_CONFLICT_RETRY_DELAY_MS = 25;

function isTransientCommitConflict(error: unknown): boolean {
  let current = error;
  for (let depth = 0; current && typeof current === "object" && depth < 4; depth++) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === "string") return code === "40P01" || code === "40001";
    current = cause;
  }
  return false;
}

export async function retryTransientCommitConflict<T>(commit: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await commit();
    } catch (error) {
      if (attempt >= TRANSIENT_CONFLICT_ATTEMPTS || !isTransientCommitConflict(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, TRANSIENT_CONFLICT_RETRY_DELAY_MS * attempt));
    }
  }
}
