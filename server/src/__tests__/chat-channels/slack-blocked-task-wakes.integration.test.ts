import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { agents, agentWakeupRequests, chatEndpoints, companies, heartbeatRuns, issueRelations, issues, issueTreeHolds } from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter } from "../../adapters/index.js";
import { createPostgresRunDispatchAdapter } from "../../modules/run-dispatch/adapters/postgres.js";
import { extractWakeCommentIds } from "../../modules/run-dispatch/index.js";
import { heartbeatService } from "../../services/heartbeat.js";
import { type TestDb, describeEmbeddedPostgres, makeMessage, makeThread } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";

describeEmbeddedPostgres("chat channels: Slack messages on blocked tasks", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });

  /** A Slack-linked task with an unresolved blocker, on the real scheduler. */
  async function blockedTaskFixture() {
    const fixture = await h.seedCompany();
    const { callbacks, endpoint, runtime, service, wakeup } = await h.configuredSlackEndpoint(fixture, { linkedBoardUser: true });
    const channel = makeThread({ channelId: "CBLOCK", id: "slack:CBLOCK:8300.1", name: "blocked" });
    await h.deliverMessage({ callbacks, endpointId: endpoint.id, thread: channel.thread, trigger: "mention",
      message: makeMessage({ id: "8300.1", text: "@maya start here", mentioned: true, userId: "UBOARD" }) });
    await db.update(chatEndpoints).set({ status: "active" }).where(eq(chatEndpoints.id, endpoint.id));
    const [conversation] = await service.listConversations(endpoint.id);
    const issueId = conversation.issueId!;

    const adapterType = `slack-blocked-task-test-${randomUUID()}`;
    const execute = vi.fn(async (_input: { runId: string; context: Record<string, unknown> }) => ({
      exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Still waiting on the blocker.",
    }));
    registerServerAdapter({ type: adapterType, supportsLocalAgentJwt: false, execute,
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }) });
    const heartbeat = heartbeatService(db);
    onTestFinished(async () => {
      await heartbeat.drainActiveRunExecutions();
      unregisterServerAdapter(adapterType);
    });
    await db.update(companies).set({ defaultResponsibleUserId: "owner-user" }).where(eq(companies.id, fixture.companyId));
    await db.update(agents).set({ adapterType, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } })
      .where(eq(agents.id, fixture.assignedAgentId));
    const [blocker] = await db.insert(issues).values({ companyId: fixture.companyId, title: "Unresolved prerequisite", status: "todo" }).returning();
    await db.insert(issueRelations).values({ companyId: fixture.companyId, issueId: blocker.id, relatedIssueId: issueId, type: "blocks" });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, issueId));
    wakeup.mockImplementation(heartbeat.wakeup);

    let messageId = 8301;
    const send = async (text: string, userId = "UBOARD") => {
      await h.deliverMessage({ callbacks, endpointId: endpoint.id, thread: channel.thread, trigger: "subscribed_message",
        message: makeMessage({ id: `${messageId++}.1`, text, userId }) });
      return (await h.readIssueCommentsByIssueId(issueId)).find(comment => comment.body.includes(text))?.id ?? null;
    };
    const runs = () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, fixture.companyId))
      .orderBy(asc(heartbeatRuns.createdAt));
    const wakes = () => db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, fixture.companyId), eq(agentWakeupRequests.agentId, fixture.assignedAgentId)))
      .orderBy(asc(agentWakeupRequests.createdAt));
    const task = async () => (await h.readIssuesById(issueId))[0];
    const slackPosts = async () => {
      await service.processPendingPublications();
      return runtime.endpoints.get(endpoint.id)!.posts.map(post => post.text);
    };
    return { ...fixture, slackPosts, issueId, blockerId: blocker.id, heartbeat, execute, send, runs, wakes, task };
  }

  it("wakes the assignee in the limited dependency mode for a linked person's Slack message", async () => {
    const f = await blockedTaskFixture();
    const commentId = await f.send("What is this waiting on?");
    expect(commentId).not.toBeNull();
    await f.heartbeat.drainActiveRunExecutions();

    const runs = await f.runs();
    expect(runs.map(run => ({ status: run.status, errorCode: run.errorCode }))).toEqual([{ status: "succeeded", errorCode: null }]);
    expect(runs[0].contextSnapshot).toMatchObject({ source: "chat:slack", dependencyBlockedInteraction: true,
      unresolvedBlockerIssueIds: [f.blockerId] });
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(extractWakeCommentIds(f.execute.mock.calls[0][0].context)).toEqual([commentId]);
    // The task is answered, not started: no checkout and still blocked.
    expect(runs[0].contextSnapshot?.paperclipHarnessCheckedOut).not.toBe(true);
    expect(await f.task()).toMatchObject({ status: "blocked", checkoutRunId: null });

    // Without a checkout, the answer still reaches the Slack thread.
    await vi.waitFor(async () => expect((await f.slackPosts()).filter(text => text.includes("Still waiting on the blocker."))).toHaveLength(1),
      { timeout: 10_000 });

    // A resource wait rewrites the wake reason; the saved message still admits the retry.
    const retryGate = async (contextSnapshot: Record<string, unknown>) => {
      const [retry] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.assignedAgentId,
        invocationSource: "automation", status: "scheduled_retry", scheduledRetryAt: new Date(),
        scheduledRetryReason: "transient_failure", retryOfRunId: runs[0].id, contextSnapshot }).returning();
      const gate = await createPostgresRunDispatchAdapter(db).evaluateScheduledRetryGate({ companyId: f.companyId,
        runId: retry.id, retryReasonOverride: "transient_failure", now: new Date() });
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, retry.id));
      return gate;
    };
    const retryContext = { ...runs[0].contextSnapshot, wakeReason: "bounded_transient_heartbeat_retry", retryReason: "transient_failure" };
    expect(await retryGate(retryContext)).toMatchObject({ allowed: true });
    expect(await retryGate({ ...retryContext, wakeCommentId: randomUUID(), wakeCommentIds: [randomUUID()] }))
      .toMatchObject({ allowed: false, errorCode: "issue_dependencies_blocked" });
  });

  it("delivers two Slack messages sent close together on a blocked task", async () => {
    const f = await blockedTaskFixture();
    let finishFirst!: () => void;
    let firstStarted!: () => void;
    const finish = new Promise<void>(resolve => { finishFirst = resolve; });
    const started = new Promise<void>(resolve => { firstStarted = resolve; });
    f.execute.mockImplementationOnce(async () => {
      firstStarted();
      await finish;
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "First answer." };
    });
    let first: string | null, second: string | null;
    try {
      first = await f.send("First follow-up");
      await started;
      second = await f.send("Second follow-up");
    } finally {
      finishFirst();
    }
    await vi.waitFor(async () => {
      await f.heartbeat.drainActiveRunExecutions();
      expect(f.execute).toHaveBeenCalledTimes(2);
    }, { timeout: 10_000 });
    await f.heartbeat.drainActiveRunExecutions();
    expect(f.execute.mock.calls.map(([input]) => extractWakeCommentIds(input.context))).toEqual([[first], [second]]);
    expect((await f.runs()).map(run => [run.status, run.contextSnapshot?.dependencyBlockedInteraction]))
      .toEqual([["succeeded", true], ["succeeded", true]]);
    expect(await f.task()).toMatchObject({ status: "blocked", checkoutRunId: null });
  });

  it("keeps a paused blocked task paused when a linked person writes in Slack", async () => {
    const f = await blockedTaskFixture();
    await db.insert(issueTreeHolds).values({ companyId: f.companyId, rootIssueId: f.issueId, mode: "pause", status: "active" });
    expect(await f.send("Are you there?")).not.toBeNull();
    await f.heartbeat.drainActiveRunExecutions();
    expect(await f.runs()).toEqual([]);
    expect(f.execute).not.toHaveBeenCalled();
    expect((await f.wakes()).at(-1)).toMatchObject({ status: "skipped", reason: "issue_tree_hold_active" });
  });

  it("does not wake a blocked task for an unlinked Slack sender", async () => {
    const f = await blockedTaskFixture();
    await f.send("Let me in", "USTRANGER");
    await f.heartbeat.drainActiveRunExecutions();
    expect(await f.runs()).toEqual([]);
    expect(f.execute).not.toHaveBeenCalled();
    expect((await f.wakes()).at(-1)).toMatchObject({ status: "skipped", reason: "issue_dependencies_blocked" });
  });
});
