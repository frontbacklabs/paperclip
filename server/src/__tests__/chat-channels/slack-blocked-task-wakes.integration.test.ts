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

  it("sends a Slack run's reply when a child task finishes during the run, and keeps the follow-up run's reply on the task", async () => {
    const f = await blockedTaskFixture();
    // Same scheduler and Slack thread, with the blocker removed so the task runs normally.
    await db.delete(issueRelations).where(eq(issueRelations.relatedIssueId, f.issueId));
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issueId));
    const [child] = await db.insert(issues).values({ companyId: f.companyId, parentId: f.issueId, title: "Delegated part", status: "done" }).returning();
    let finishFirst!: () => void;
    let firstStarted!: () => void;
    const finish = new Promise<void>(resolve => { finishFirst = resolve; });
    const started = new Promise<void>(resolve => { firstStarted = resolve; });
    f.execute.mockImplementationOnce(async () => {
      firstStarted();
      await finish;
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Reply from the Slack run." };
    });
    f.execute.mockImplementation(async () => ({
      exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Reply from the follow-up run.",
    }));
    try {
      await f.send("Split this up");
      await started;
      // The wake routes/issues.ts sends when the last child closes.
      await f.heartbeat.wakeup(f.assignedAgentId, { source: "automation", triggerDetail: "system", reason: "issue_children_completed",
        payload: { issueId: f.issueId, completedChildIssueId: child.id, childIssueIds: [child.id] },
        requestedByActorType: "user", requestedByActorId: "owner-user",
        contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_children_completed",
          source: "issue.children_completed", completedChildIssueId: child.id, childIssueIds: [child.id] } });
      expect((await f.runs())[0]).toMatchObject({ status: "running", contextSnapshot: { source: "chat:slack" } });
    } finally {
      finishFirst();
    }
    const followUp = async () => (await f.runs()).find(run => run.contextSnapshot?.source === "issue.children_completed");
    await vi.waitFor(async () => expect(await followUp()).toMatchObject({ status: "succeeded" }), { timeout: 30_000 });
    await f.heartbeat.drainActiveRunExecutions();

    await vi.waitFor(async () => expect((await f.slackPosts()).filter(text => text.includes("Reply from the Slack run."))).toHaveLength(1),
      { timeout: 10_000 });
    // The follow-up has no chat origin. Its reply is saved on the task and is not sent to the thread.
    const saved = (await h.readIssueCommentsByIssueId(f.issueId)).filter(comment => comment.body.includes("Reply from the follow-up run."));
    expect(saved.map(comment => comment.createdByRunId)).toContain((await followUp())!.id);
    expect((await f.slackPosts()).filter(text => text.includes("Reply from the follow-up run."))).toEqual([]);
  }, 60_000);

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

  it("limits a queued Slack message run when the blocker arrives before a slot is free", async () => {
    const f = await blockedTaskFixture();
    await db.delete(issueRelations).where(eq(issueRelations.relatedIssueId, f.issueId));
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issueId));
    const [other] = await db.insert(issues).values({ companyId: f.companyId, title: "Other work", status: "todo",
      assigneeAgentId: f.assignedAgentId }).returning();
    let finishOther!: () => void;
    let otherStarted!: () => void;
    const finish = new Promise<void>(resolve => { finishOther = resolve; });
    const started = new Promise<void>(resolve => { otherStarted = resolve; });
    f.execute.mockImplementationOnce(async () => {
      otherStarted();
      await finish;
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Other work done." };
    });
    let commentId: string | null;
    try {
      await f.heartbeat.wakeup(f.assignedAgentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
        payload: { issueId: other.id }, contextSnapshot: { issueId: other.id, wakeReason: "issue_assigned" } });
      await started;
      commentId = await f.send("Can you start this?");
      const queued = (await f.runs()).find(run => run.contextSnapshot?.issueId === f.issueId);
      expect(queued).toMatchObject({ status: "queued" });
      expect(queued?.contextSnapshot?.dependencyBlockedInteraction).not.toBe(true);
      await db.insert(issueRelations).values({ companyId: f.companyId, issueId: f.blockerId, relatedIssueId: f.issueId, type: "blocks" });
    } finally {
      finishOther();
    }
    const slackRun = () => f.execute.mock.calls.map(([input]) => input.context).find(context => context.issueId === f.issueId);
    await vi.waitFor(async () => {
      await f.heartbeat.drainActiveRunExecutions();
      expect(slackRun()).toBeDefined();
    }, { timeout: 10_000 });
    expect(extractWakeCommentIds(slackRun()!)).toEqual([commentId]);
    expect(slackRun()).toMatchObject({ dependencyBlockedInteraction: true, unresolvedBlockerCount: 1,
      unresolvedBlockerIssueIds: [f.blockerId], unresolvedBlockerSummaries: [{ id: f.blockerId }] });
    expect(slackRun()!.paperclipHarnessCheckedOut).not.toBe(true);
    expect((await f.task()).checkoutRunId).toBeNull();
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
