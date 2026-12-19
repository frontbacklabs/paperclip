import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { heartbeatRunEvents, heartbeatRuns, type Db } from "@paperclipai/db";
import { listAttentionExhaustedRuns } from "../services/attention-exhausted-runs.js";
import { readRunIssueId } from "../services/attention-source-eligibility.js";
import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";

describeAttentionEmbeddedPostgres("attention exhausted runs", () => {
  const h = createAttentionServiceHarness();

  async function insertRuns(runs: (typeof heartbeatRuns.$inferInsert)[]) {
    await h.db.transaction(async (tx) => {
      const rows = await tx.insert(heartbeatRuns).values(runs).returning({
        runId: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
      });
      await tx.insert(heartbeatRunEvents).values(rows.map((row) => ({
        ...row,
        seq: 1,
        eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts",
      })));
      // Flush fixture writes before measuring reads on the same table.
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });
  }

  async function toastBlocks() {
    const [row] = await h.db.execute<{ blocks: string }>(sql`
      select toast_blks_read + toast_blks_hit as blocks
      from pg_statio_user_tables where relid = 'heartbeat_runs'::regclass
    `);
    return Number(row.blocks);
  }

  it("resolves bound and native issues without touching TOAST in any query mode", async () => {
    const { companyId, workerId } = await h.seedCompany();
    const issue = { companyId, status: "in_progress", title: "Open" };
    const issueId = await h.insertIssue({ ...issue, identifier: "ATN-1" });
    const nativeIssueId = randomUUID();
    const run: typeof heartbeatRuns.$inferInsert = {
      companyId, agentId: workerId, status: "failed", scopeKind: "issue",
      errorCode: "adapter_failed",
      contextSnapshot: { issueId: randomUUID(), blob: randomBytes(32768).toString("hex") },
    };
    const boundId = randomUUID();
    const nativeId = randomUUID();
    await insertRuns([{ ...run, id: boundId, issueId }, { ...run, id: nativeId, nativeIssueId }]);
    // Insert the issue later so the run scope trigger leaves issue_id null.
    await h.insertIssue({ ...issue, id: nativeIssueId, identifier: "ATN-2" });

    const before = await toastBlocks();
    for (const compact of [false, true]) {
      for (const excludeClosedIssues of [false, true]) {
        const rows = await h.db.transaction(async (tx) => {
          const result = await listAttentionExhaustedRuns(tx as unknown as Db, companyId, {
            compact, excludeClosedIssues,
          });
          await tx.execute(sql`select pg_stat_force_next_flush()`);
          return result;
        });
        expect(rows.map((row) => row.id).sort()).toEqual([boundId, nativeId].sort());
        for (const row of rows) {
          const expected = row.id === boundId ? issueId : nativeIssueId;
          expect(row.boundTaskId).toBe(expected);
          expect(row.boundTaskId ?? readRunIssueId(row.contextSnapshot)).toBe(expected);
        }
      }
    }
    const after = await toastBlocks();
    expect(after - before).toBe(0);
    const rows = await listAttentionExhaustedRuns(h.db, companyId);
    expect(rows.find((row) => row.id === nativeId)?.contextSnapshot).toEqual({ issueId: nativeIssueId, taskId: null });

    // Positive control: the fixture must have out-of-line data and working counters.
    await h.db.transaction(async (tx) => {
      await tx.execute(sql`select context_snapshot -> 'blob' from heartbeat_runs where company_id = ${companyId}`);
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });
    expect(await toastBlocks()).toBeGreaterThan(after);
  });

  it("preserves legacy issue and task fallback and only projects provider details for limits", async () => {
    const { companyId, workerId } = await h.seedCompany();
    const issueId = randomUUID();
    const taskId = randomUUID();
    const retryAt = "2026-07-09T12:00:00Z";
    const aiConnection = { subscriptionId: "subscription", connectionId: "connection" };
    const run: typeof heartbeatRuns.$inferInsert = {
      companyId, agentId: workerId, status: "failed", scopeKind: "company",
      resultJson: { providerFailure: { retryAt } },
    };
    await insertRuns([
      { ...run, errorCode: "adapter_failed", contextSnapshot: { issueId, taskId, aiConnection } },
      { ...run, errorCode: "provider_limit_wait", contextSnapshot: { issueId: null, taskId, aiConnection } },
      { ...run, errorCode: "native_provider_usage_limit", contextSnapshot: {
        aiConnection: { ...aiConnection, subscriptionId: "" },
      } },
    ]);
    const rows = await listAttentionExhaustedRuns(h.db, companyId);
    expect(rows.map((row) => row.boundTaskId)).toEqual([null, null, null]);
    expect(rows.map((row) => ({
      issue: row.boundTaskId ?? readRunIssueId(row.contextSnapshot),
      limited: row.providerLimited,
      account: row.account,
      retryAt: row.providerRetryAt,
    }))).toEqual(expect.arrayContaining([
      { issue: issueId, limited: false, account: null, retryAt: null },
      { issue: taskId, limited: true, account: "subscription", retryAt },
      { issue: null, limited: true, account: "connection", retryAt },
    ]));
  });
});
