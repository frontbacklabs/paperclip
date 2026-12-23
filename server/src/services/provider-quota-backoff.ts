import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { countConsecutiveProviderQuotaRuns } from "./provider-quota-reset.js";

const TERMINAL_RUN_STATUSES = ["succeeded", "failed", "timed_out", "interrupted", "cancelled"] as const;

export async function countConsecutiveProviderQuotaFailures(
  db: Db,
  companyId: string,
  issueId: string,
  options?: { includeRunId?: string },
): Promise<number> {
  const rows = await db
    .select({
      id: heartbeatRuns.id,
      status: heartbeatRuns.status,
      startedAt: heartbeatRuns.startedAt,
      scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
      errorCode: heartbeatRuns.errorCode,
      resultJson: sql<Record<string, unknown> | null>`jsonb_build_object('errorFamily', ${heartbeatRuns.resultJson}->'errorFamily')`,
      contextSnapshot: sql<Record<string, unknown> | null>`jsonb_build_object(
        'wakeReason', ${heartbeatRuns.contextSnapshot}->'wakeReason',
        'explicitUserContinuation', ${heartbeatRuns.contextSnapshot}->'explicitUserContinuation'
      )`,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, companyId),
        sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
        inArray(heartbeatRuns.status, [...TERMINAL_RUN_STATUSES]),
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(16);

  const count = countConsecutiveProviderQuotaRuns(rows);
  if (options?.includeRunId && count === 0) return 1;
  return Math.max(1, count);
}
