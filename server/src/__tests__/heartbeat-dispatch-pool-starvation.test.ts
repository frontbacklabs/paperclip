import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";

const held = vi.hoisted(() => {
  const state = {
    release: () => undefined as void,
    released: Promise.resolve(),
    reset() {
      state.released = new Promise<void>((resolve) => { state.release = resolve; });
    },
  };
  return state;
});

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: async () => {
        await held.released;
        return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "done", provider: "test", model: "test" };
      },
    })),
  };
});

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

suite("queued dispatch pool starvation", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";
  let userId = "";

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-dispatch-pool-starvation-");
    db = createDb(temporary.connectionString, { maxConnections: 3 });
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    held.release();
    runningProcesses.clear();
    await db.execute(sql`truncate table ${companies} cascade`);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  async function seedAgent(index: number) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: `Burst ${index}`,
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    const [issue] = await db.insert(issues).values({
      companyId,
      title: `Burst task ${index}`,
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    }).returning();
    return { agentId, issueId: issue!.id };
  }

  it("completes a dispatch burst larger than the connection pool without idle-in-transaction residue", async () => {
    held.reset();
    userId = randomUUID();
    companyId = randomUUID();
    await db.insert(authUsers).values({
      id: userId,
      name: "Board",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Pool starvation",
      issuePrefix: `P${companyId.replaceAll("-", "").slice(0, 6)}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: userId,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    const targets: Array<{ agentId: string; issueId: string }> = [];
    for (let index = 0; index < 8; index += 1) targets.push(await seedAgent(index));

    const heartbeat = heartbeatService(db, {
      beforeChatControlRecoveryCheck: async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      },
    });
    const dispatch = Promise.all(targets.map(({ agentId, issueId }) => heartbeat.wakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      requestedByActorType: "system",
      payload: { issueId, mutation: "create" },
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
    })));
    const completed = await Promise.race([
      dispatch.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 20_000)), // test-budget:allow-sleep: Bound a real PostgreSQL pool deadlock. Successful dispatch wins this race immediately.
    ]);
    held.release();
    if (!completed) throw new Error("dispatch burst exceeded 20s");
    await heartbeat.drainActiveRunExecutions();
    const residue = await db.execute(sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and state = 'idle in transaction'`);
    expect(Number(residue[0]!.count)).toBe(0);
    const started = await db.execute(sql`select count(distinct issue_id)::int as count from heartbeat_runs where company_id = ${companyId}::uuid and started_at is not null`);
    expect(Number(started[0]!.count)).toBe(targets.length);
  }, 30_000);
});
