import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  type Db,
} from "@paperclipai/db";
import { listAttentionExhaustedRuns } from "../services/attention-exhausted-runs.js";
import { listFailedRunsWithNewerRun, readRunIssueId } from "../services/attention-source-eligibility.js";
import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";

describeAttentionEmbeddedPostgres("attention exhausted runs: zero-TOAST bound lookup", () => {
  const h = createAttentionServiceHarness();
  let db!: ReturnType<typeof createDb>;
  beforeAll(() => { db = h.db; });
  const { seedCompany, insertIssue } = h;

  it("avoids context_snapshot TOAST reads for bound runs while preserving legacy context_snapshot parity", async () => {
    const { companyId, workerId } = await seedCompany("TST");
    const openIssueId = await insertIssue({ companyId, identifier: "TST-1", title: "Open bound", status: "in_progress" });
    const nativeOpenIssueId = await insertIssue({ companyId, identifier: "TST-2", title: "Native open", status: "in_progress" });
    const closedIssueId = await insertIssue({ companyId, identifier: "TST-3", title: "Closed bound", status: "done" });
    const at = new Date("2026-07-09T12:00:00.000Z");

    const incompressibleBlob = Array.from({ length: 16_000 }, (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0")).join("");
    const boundRunId = randomUUID();
    const nativeRunId = randomUUID();
    const closedBoundRunId = randomUUID();

    await db.transaction(async (tx) => {
      await tx.insert(heartbeatRuns).values([
        {
          id: boundRunId,
          companyId,
          agentId: workerId,
          scopeKind: "issue",
          issueId: openIssueId,
          status: "failed",
          errorCode: "adapter_failed",
          contextSnapshot: { issueId: openIssueId, blob: incompressibleBlob },
          createdAt: at,
          updatedAt: at,
          finishedAt: at,
        },
        {
          id: nativeRunId,
          companyId,
          agentId: workerId,
          scopeKind: "issue",
          nativeIssueId: nativeOpenIssueId,
          status: "failed",
          errorCode: "adapter_failed",
          contextSnapshot: { blob: incompressibleBlob },
          createdAt: at,
          updatedAt: at,
          finishedAt: at,
        },
        {
          id: closedBoundRunId,
          companyId,
          agentId: workerId,
          scopeKind: "issue",
          issueId: closedIssueId,
          status: "failed",
          errorCode: "adapter_failed",
          contextSnapshot: { issueId: closedIssueId, blob: incompressibleBlob },
          createdAt: at,
          updatedAt: at,
          finishedAt: at,
        },
      ]);
      await tx.insert(heartbeatRunEvents).values(
        [boundRunId, nativeRunId, closedBoundRunId].map((runId) => ({
          companyId,
          agentId: workerId,
          runId,
          seq: 1,
          eventType: "lifecycle",
          message: "Bounded retry exhausted after 4 scheduled attempts",
        })),
      );
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });

    const compactSql = listAttentionExhaustedRuns(db, companyId, {
      excludeClosedIssues: true,
      compact: true,
    }).toSQL().sql;
    expect(compactSql).toMatch(
      /case\s+when "heartbeat_runs"\."issue_id" is null and "heartbeat_runs"\."native_issue_id" is null\s+then \(case/i,
    );
    expect(compactSql).not.toMatch(
      /"heartbeat_runs"\."issue_id" is null\s+and "heartbeat_runs"\."native_issue_id" is null\s+and case/i,
    );

    const readToastBlocks = async () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select pg_stat_clear_snapshot()`);
        const rows = await tx.execute<{ total: string | number }>(
          sql`select coalesce(toast_blks_read, 0) + coalesce(toast_blks_hit, 0) as total from pg_statio_user_tables where relname = 'heartbeat_runs'`,
        );
        return Number(rows[0]?.total ?? 0);
      });

    const toastBefore = await readToastBlocks();
    const boundOnlyRows = await db.transaction(async (tx) => {
      const rows = await listAttentionExhaustedRuns(tx as unknown as Db, companyId, {
        excludeClosedIssues: true,
        compact: true,
      });
      await tx.execute(sql`select pg_stat_force_next_flush()`);
      return rows;
    });
    const toastAfterGuarded = await readToastBlocks();

    expect(boundOnlyRows.map((row) => row.id).sort()).toEqual([boundRunId, nativeRunId].sort());
    expect(toastAfterGuarded - toastBefore).toBe(0);

    await db.transaction(async (tx) => {
      await tx.execute(
        sql`select count(*) from ${heartbeatRuns} where ${heartbeatRuns.companyId} = ${companyId} and ${heartbeatRuns.contextSnapshot} ->> 'blob' is not null`,
      );
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });
    const toastAfterUnguarded = await readToastBlocks();
    expect(toastAfterUnguarded - toastAfterGuarded).toBeGreaterThan(0);

    const legacyOpenIssueId = await insertIssue({ companyId, identifier: "TST-4", title: "Legacy open", status: "in_progress" });
    const legacyTaskIssueId = await insertIssue({ companyId, identifier: "TST-5", title: "Legacy task", status: "in_progress" });
    const legacyClosedIssueId = await insertIssue({ companyId, identifier: "TST-6", title: "Legacy closed", status: "done" });
    const legacyOpenRunId = randomUUID();
    const legacyTaskRunId = randomUUID();
    const legacyEmptyShadowRunId = randomUUID();
    const legacyClosedRunId = randomUUID();
    const unkeyedRunId = randomUUID();

    await db.insert(heartbeatRuns).values([
      {
        id: legacyOpenRunId,
        companyId,
        agentId: workerId,
        scopeKind: "company",
        status: "failed",
        errorCode: "adapter_failed",
        contextSnapshot: { issueId: legacyOpenIssueId },
        createdAt: at,
        updatedAt: at,
        finishedAt: at,
      },
      {
        id: legacyTaskRunId,
        companyId,
        agentId: workerId,
        scopeKind: "company",
        status: "failed",
        errorCode: "adapter_failed",
        contextSnapshot: { taskId: legacyTaskIssueId },
        createdAt: at,
        updatedAt: at,
        finishedAt: at,
      },
      {
        id: legacyEmptyShadowRunId,
        companyId,
        agentId: workerId,
        scopeKind: "company",
        status: "failed",
        errorCode: "adapter_failed",
        contextSnapshot: { issueId: "", taskId: legacyTaskIssueId },
        createdAt: at,
        updatedAt: at,
        finishedAt: at,
      },
      {
        id: legacyClosedRunId,
        companyId,
        agentId: workerId,
        scopeKind: "company",
        status: "failed",
        errorCode: "adapter_failed",
        contextSnapshot: { taskId: legacyClosedIssueId },
        createdAt: at,
        updatedAt: at,
        finishedAt: at,
      },
      {
        id: unkeyedRunId,
        companyId,
        agentId: workerId,
        scopeKind: "company",
        status: "failed",
        errorCode: "adapter_failed",
        contextSnapshot: {},
        createdAt: at,
        updatedAt: at,
        finishedAt: at,
      },
    ]);
    await db.insert(heartbeatRunEvents).values(
      [legacyOpenRunId, legacyTaskRunId, legacyEmptyShadowRunId, legacyClosedRunId, unkeyedRunId].map((runId) => ({
        companyId,
        agentId: workerId,
        runId,
        seq: 1,
        eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts",
      })),
    );

    const mixedRows = await listAttentionExhaustedRuns(db, companyId, {
      excludeClosedIssues: true,
      compact: true,
    });
    expect(mixedRows.map((row) => row.id).sort()).toEqual(
      [boundRunId, nativeRunId, legacyOpenRunId, legacyTaskRunId, legacyEmptyShadowRunId, unkeyedRunId].sort(),
    );
  });

  it("detoasts result_json at most once per exhausted run and preserves usage-limit parity", async () => {
    const { companyId, workerId } = await seedCompany("RJT");
    const normalIssueId = await insertIssue({ companyId, identifier: "RJT-1", title: "Normal failure", status: "in_progress" });
    const limitIssueId = await insertIssue({ companyId, identifier: "RJT-2", title: "Rate limit failure", status: "in_progress" });
    const at = new Date("2026-07-10T12:00:00.000Z");

    const incompressibleBlob = Array.from({ length: 16_000 }, (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0")).join("");
    const normalRunId = randomUUID();
    const limitRunId = randomUUID();

    await db.transaction(async (tx) => {
      await tx.insert(heartbeatRuns).values([
        {
          id: normalRunId,
          companyId,
          agentId: workerId,
          scopeKind: "issue",
          issueId: normalIssueId,
          status: "failed",
          errorCode: "adapter_failed",
          resultJson: { transcript: incompressibleBlob },
          createdAt: at,
          updatedAt: at,
          finishedAt: at,
        },
        {
          id: limitRunId,
          companyId,
          agentId: workerId,
          scopeKind: "issue",
          issueId: limitIssueId,
          status: "failed",
          errorCode: "adapter_failed",
          contextSnapshot: { aiConnection: { subscriptionId: "sub-rjt" } },
          resultJson: {
            transcript: incompressibleBlob,
            providerFailure: { category: "rate_limit", retryAt: "2099-02-01T00:00:00.000Z" },
          },
          createdAt: at,
          updatedAt: at,
          finishedAt: at,
        },
      ]);
      await tx.insert(heartbeatRunEvents).values([normalRunId, limitRunId].map((runId) => ({
        companyId,
        agentId: workerId,
        runId,
        seq: 1,
        eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts",
      })));
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });

    const readToastBlocks = async () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select pg_stat_clear_snapshot()`);
        const rows = await tx.execute<{ total: string | number }>(
          sql`select coalesce(toast_blks_read, 0) + coalesce(toast_blks_hit, 0) as total from pg_statio_user_tables where relname = 'heartbeat_runs'`,
        );
        return Number(rows[0]?.total ?? 0);
      });

    const singleBefore = await readToastBlocks();
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`select ${heartbeatRuns.resultJson} -> 'providerFailure' from ${heartbeatRuns} where ${heartbeatRuns.companyId} = ${companyId}`,
      );
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });
    const singleDelta = (await readToastBlocks()) - singleBefore;
    expect(singleDelta).toBeGreaterThan(0);

    const exhaustedBefore = await readToastBlocks();
    const rows = await db.transaction(async (tx) => {
      const result = await listAttentionExhaustedRuns(tx as unknown as Db, companyId, {
        excludeClosedIssues: true,
        compact: true,
      });
      await tx.execute(sql`select pg_stat_force_next_flush()`);
      return result;
    });
    const exhaustedDelta = (await readToastBlocks()) - exhaustedBefore;

    expect(exhaustedDelta).toBeLessThanOrEqual(singleDelta);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(normalRunId)).toMatchObject({
      providerLimited: false,
      providerResumed: false,
      providerRetryAt: null,
      account: null,
    });
    expect(byId.get(limitRunId)).toMatchObject({
      providerLimited: true,
      providerResumed: false,
      providerRetryAt: "2099-02-01T00:00:00.000Z",
      account: "sub-rjt",
    });
  });

  it("probes newer native runs via native_issue_id index with zero context_snapshot TOAST reads", async () => {
    const { companyId, workerId } = await seedCompany("NVR");
    const nativeIssueId = await insertIssue({ companyId, identifier: "NVR-1", title: "Native newer run", status: "in_progress" });
    const legacyIssueId = await insertIssue({ companyId, identifier: "NVR-2", title: "Legacy newer run", status: "in_progress" });
    const noiseIssueId = await insertIssue({ companyId, identifier: "NVR-3", title: "Noise runs", status: "in_progress" });
    const baseAt = new Date("2026-07-11T12:00:00.000Z");
    const laterAt = new Date("2026-07-11T12:05:00.000Z");

    const incompressibleBlob = Array.from({ length: 16_000 }, (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0")).join("");
    const nativeFailedId = randomUUID();
    const nativeNewerId = randomUUID();
    const legacyFailedId = randomUUID();
    const legacyNewerId = randomUUID();

    await db.transaction(async (tx) => {
      await tx.insert(heartbeatRuns).values([
        ...Array.from({ length: 80 }, (_, idx) => ({
          id: randomUUID(),
          companyId,
          agentId: workerId,
          nativeIssueId: noiseIssueId,
          status: "succeeded",
          createdAt: new Date(laterAt.getTime() + (idx + 1) * 1_000),
          updatedAt: new Date(laterAt.getTime() + (idx + 1) * 1_000),
        })),
        {
          id: nativeFailedId,
          companyId,
          agentId: workerId,
          nativeIssueId,
          status: "failed",
          contextSnapshot: { blob: incompressibleBlob },
          createdAt: baseAt,
          updatedAt: baseAt,
          finishedAt: baseAt,
        },
        {
          id: nativeNewerId,
          companyId,
          agentId: workerId,
          nativeIssueId,
          status: "succeeded",
          contextSnapshot: { blob: incompressibleBlob },
          createdAt: laterAt,
          updatedAt: laterAt,
          finishedAt: laterAt,
        },
        {
          id: legacyFailedId,
          companyId,
          agentId: workerId,
          status: "failed",
          contextSnapshot: { issueId: legacyIssueId },
          createdAt: baseAt,
          updatedAt: baseAt,
          finishedAt: baseAt,
        },
        {
          id: legacyNewerId,
          companyId,
          agentId: workerId,
          status: "succeeded",
          contextSnapshot: { issueId: legacyIssueId },
          createdAt: laterAt,
          updatedAt: laterAt,
          finishedAt: laterAt,
        },
      ]);
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });
    await db.$client.unsafe("ANALYZE heartbeat_runs");
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });

    const readToastBlocks = async () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select pg_stat_clear_snapshot()`);
        const rows = await tx.execute<{ total: string | number }>(
          sql`select coalesce(toast_blks_read, 0) + coalesce(toast_blks_hit, 0) as total from pg_statio_user_tables where relname = 'heartbeat_runs'`,
        );
        return Number(rows[0]?.total ?? 0);
      });

    const toastBefore = await readToastBlocks();
    const nativeOnly = await db.transaction(async (tx) => {
      const found = await listFailedRunsWithNewerRun(tx as unknown as Db, companyId, [
        { id: nativeFailedId, agentId: workerId, issueId: nativeIssueId, createdAt: baseAt },
      ]);
      await tx.execute(sql`select pg_stat_force_next_flush()`);
      return found;
    });
    const toastAfter = await readToastBlocks();

    expect(nativeOnly.has(nativeFailedId)).toBe(true);
    expect(toastAfter - toastBefore).toBe(0);

    const { queries } = await captureClientQueries(db, () =>
      listFailedRunsWithNewerRun(db, companyId, [
        { id: nativeFailedId, agentId: workerId, issueId: nativeIssueId, createdAt: baseAt },
      ]),
    );
    const probeQuery = queries.find((q) => q.query.includes("cross join lateral"));
    expect(probeQuery).toBeDefined();
    const planNodes = await explainGenericPlan(db, probeQuery!, { disableSeqScan: true });
    expect(planNodes.some((n) => n.index === "heartbeat_runs_company_native_issue_created_idx")).toBe(true);

    const mixed = await listFailedRunsWithNewerRun(db, companyId, [
      { id: nativeFailedId, agentId: workerId, issueId: nativeIssueId, createdAt: baseAt },
      { id: legacyFailedId, agentId: workerId, issueId: legacyIssueId, createdAt: baseAt },
    ]);
    expect(mixed.has(nativeFailedId)).toBe(true);
    expect(mixed.has(legacyFailedId)).toBe(true);
  });
});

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
