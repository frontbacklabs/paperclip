import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
  projects,
} from "@paperclipai/db";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { issueService } from "../services/issues.ts";
import { routineService } from "../services/routines.ts";
import { observeCrossIssueInfluence } from "../services/cross-issue-influence-limit.ts";
import {
  createOwnershipReportState,
  runOwnershipReconciliationPass,
} from "../services/recovery/ownership-invariant-report.js";
import { runningProcesses } from "../adapters/index.ts";

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          errorMessage: null,
          summary: "prod-shape regression run",
          provider: "test",
          model: "test",
        };
      },
    })),
  };
});

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

async function idleInTransactionCount(db: ReturnType<typeof createDb>) {
  const rows = await db.execute(sql`
    select count(*)::int as count
    from pg_stat_activity
    where datname = current_database() and state = 'idle in transaction'
  `);
  return Number(rows[0]!.count);
}

async function settleIdleTransactions(db: ReturnType<typeof createDb>, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  let count = await idleInTransactionCount(db);
  while (count > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    count = await idleInTransactionCount(db);
  }
  return count;
}

suite("prod-shaped DB pool pinning", () => {
  let db!: ReturnType<typeof createDb>;
  let observer!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-prod-shaped-pool-pinning-");
    db = createDb(temporary.connectionString, {
      maxConnections: 5,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
    observer = createDb(temporary.connectionString, { maxConnections: 1, applicationName: "pool-pinning-observer" });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await temporary?.cleanup();
  });

  it("finishes a routine, mutation, recovery, and run-log burst without pinning the pool", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const userId = randomUUID();
    const projectId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(authUsers).values({
      id: userId,
      name: "Regression owner",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Pool pinning regression",
      status: "active",
      issuePrefix,
      defaultResponsibleUserId: userId,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Regression Agent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true, maxConcurrentRuns: 4 },
      },
      permissions: {},
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Regression", status: "in_progress" });

    const heartbeat = heartbeatService(db);
    const issueSvc = issueService(db);
    const routineSvc = routineService(db, { heartbeat });

    const routines = await Promise.all(Array.from({ length: 4 }, (_, index) => routineSvc.create(companyId, {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      title: `Burst routine ${index}`,
      description: `Concurrent scheduled work ${index}`,
      assigneeAgentId: agentId,
      priority: "medium",
      status: "active",
      concurrencyPolicy: "coalesce_if_active",
      catchUpPolicy: "skip_missed",
      variables: [],
    }, {})));
    const manualRoutine = routines[0]!;

    const issueA = await issueSvc.create(companyId, {
      title: "Source task",
      assigneeAgentId: agentId,
      status: "in_progress",
    });
    const issueB = await issueSvc.create(companyId, {
      title: "Cross issue target",
      assigneeAgentId: agentId,
      status: "todo",
    });

    const [runA, runB] = await db.insert(heartbeatRuns).values([
      {
        id: randomUUID(), companyId, agentId, invocationSource: "assignment", triggerDetail: "system",
        status: "running", contextSnapshot: { issueId: issueA.id, taskId: issueA.id },
      },
      {
        id: randomUUID(), companyId, agentId, invocationSource: "assignment", triggerDetail: "system",
        status: "running", contextSnapshot: { issueId: issueB.id, taskId: issueB.id },
      },
    ]).returning();

    async function apiMutationBurst() {
      for (let index = 0; index < 4; index += 1) {
        const created = await issueSvc.create(companyId, {
          title: `Agent-created task ${index}`,
          assigneeAgentId: agentId,
          createdByAgentId: agentId,
          actorRunId: runA!.id,
        });
        await observeCrossIssueInfluence(db, {
          companyId,
          runId: runA!.id,
          agentId,
          targetIssueId: issueB.id,
          targetIssueIdentifier: issueB.identifier,
          kind: "comment",
        });
        await issueSvc.addComment(issueB.id, `cross-issue update ${index}`, {
          agentId,
          runId: runA!.id,
        });
        await issueSvc.addComment(created.id, `assignment wake comment ${index}`, {
          agentId,
          runId: runA!.id,
        });
        await heartbeat.wakeup(agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "issue_commented",
          payload: { issueId: created.id, mutation: "comment" },
          requestedByActorType: "agent",
          requestedByActorId: agentId,
          contextSnapshot: { issueId: created.id, source: "test.comment" },
        });
        await issueSvc.update(issueA.id, { status: index % 2 === 0 ? "in_progress" : "blocked" });
      }
    }

    async function routineBurst() {
      await Promise.all([
        ...routines.map((routine) => routineSvc.runRoutine(routine.id, {
          source: "api",
          idempotencyKey: `burst-${routine.id}`,
        }, { agentId, runId: runA!.id })),
        routineSvc.runRoutine(manualRoutine.id, {
          source: "manual",
          idempotencyKey: `manual-${manualRoutine.id}`,
        }, { agentId, runId: runA!.id }),
      ]);
    }

    async function backgroundLoopBurst() {
      for (let index = 0; index < 4; index += 1) {
        await Promise.all([
          heartbeat.resumeQueuedRuns().catch(() => []),
          heartbeat.reconcileStrandedAssignedIssues({ companyId, issueId: issueA.id }),
          heartbeat.reconcileStrandedAssignedIssues({ companyId, issueId: issueB.id }),
          heartbeat.reportAssignedWorkInvariant(companyId),
          heartbeat.scanSilentActiveRuns().catch(() => null),
          runOwnershipReconciliationPass(db, {
            state: createOwnershipReportState(),
            record: false,
          }),
        ]);
      }
    }

    async function runLogBurst() {
      for (let index = 0; index < 8; index += 1) {
        await Promise.all([
          heartbeat.reportRunActivity(runA!.id).catch(() => null),
          heartbeat.reportRunActivity(runB!.id).catch(() => null),
          heartbeat.readLog(runA!.id).catch(() => null),
          heartbeat.readLog(runB!.id).catch(() => null),
          db.update(heartbeatRuns).set({
            resultJson: { progressTick: index },
          }).where(eq(heartbeatRuns.id, index % 2 === 0 ? runA!.id : runB!.id)),
        ]);
      }
    }

    const startedAt = Date.now();
    const load = Promise.all([
      routineBurst(),
      apiMutationBurst(),
      backgroundLoopBurst(),
      runLogBurst(),
    ]);
    const outcome = await Promise.race([
      load.then(() => "finished" as const),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 20_000)),
    ]);

    const durationMs = Date.now() - startedAt;
    const residue = await settleIdleTransactions(observer);
    const freshReadStartedAt = Date.now();
    const freshRead = await Promise.race([
      db.execute(sql`select 1`).then(() => "ok" as const),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1_000)),
    ]);
    const freshReadMs = freshRead === "ok" ? Date.now() - freshReadStartedAt : 1_000;
    const crossIssueObservations = await observer.select().from(activityLog)
      .where(eq(activityLog.action, "issue.cross_issue_influence_observed"));

    const metrics = {
      outcome,
      durationMs,
      residue,
      freshReadMs,
      crossIssueObservations: crossIssueObservations.length,
    };
    console.info("prod-shaped pool pinning result", metrics);
    expect(metrics).toEqual({
      outcome: "finished",
      durationMs: expect.any(Number),
      residue: 0,
      freshReadMs: expect.any(Number),
      crossIssueObservations: expect.any(Number),
    });
    expect(crossIssueObservations.length).toBeGreaterThan(0);
    expect(durationMs).toBeLessThan(20_000);
    expect(freshReadMs).toBeLessThan(1_000);

    await heartbeat.drainActiveRunExecutions();
    runningProcesses.clear();
    await db.execute(sql`truncate table ${companies} cascade`);
  }, 35_000);
});
