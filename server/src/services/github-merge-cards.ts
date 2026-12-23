import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  activityLog, issues, issueThreadInteractions as cards,
  routineRevisions, routineRuns, type Db,
} from "@paperclipai/db";
import { persistActivity, publishActivity } from "./activity-log.js";
import { logger } from "../middleware/logger.js";
import type { IssueAssignmentWakeupDeps } from "./issue-assignment-wakeup.js";
import {
  alreadyResolved, queueResolvedInteractionContinuationWakeup,
  withdrawIssueThreadInteractionAndNotify,
} from "./issue-interaction-continuation.js";
import { githubMergeWithdrawalActor } from "./issue-thread-interactions.js";

let warnedInvalidTrigger = false;

export function mergeCardTriggerId(env: Record<string, string | undefined>) {
  const id = env.PAPERCLIP_MERGE_CARD_SETTLE_TRIGGER_ID?.trim();
  if (!id) return null;
  if (z.guid().safeParse(id).success) return id.toLowerCase();
  if (!warnedInvalidTrigger) {
    warnedInvalidTrigger = true;
    logger.warn("Invalid PAPERCLIP_MERGE_CARD_SETTLE_TRIGGER_ID. Merge card settlement disabled");
  }
  return null;
}

const ownerName = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;
const repoName = /^(?!\.{1,2}$)[a-z\d_.-]{1,100}$/i;
const mergeEvent = z.object({
  event: z.literal("pr_merged"),
  repo: z.string().max(140).refine(value => {
    const [owner, repo, ...rest] = value.split("/");
    return !rest.length && ownerName.test(owner ?? "") && repoName.test(repo ?? "");
  }),
  number: z.number().int().positive(),
  title: z.string().min(1).max(1024),
  url: z.string().max(256),
  base: z.string().min(1).max(1024),
  head: z.string().min(1).max(1024),
  merged_by: z.string().regex(/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?(?:\[bot\])?$/i),
  merge_sha: z.string().regex(/^[a-f\d]{40}$/i),
}).strict().refine(event =>
  event.url.toLowerCase() === `https://github.com/${event.repo.toLowerCase()}/pull/${event.number}`,
);

function reference(event: z.infer<typeof mergeEvent>) {
  return `${event.repo.toLowerCase()}#${event.number}`;
}

function parseTarget(key: string) {
  if (key.length > 120) return null;
  const [prefix, owner, stack, ...extra] = key.split(":");
  if (prefix !== "github-merge" || !owner || !ownerName.test(owner) || !stack || extra.length) return null;
  const refs = new Set<string>();
  for (const part of stack.split("+")) {
    const [repo, number, ...suffix] = part.split("#");
    if (!repo || !repoName.test(repo) || !number || !/^[1-9]\d*$/.test(number) ||
        !Number.isSafeInteger(Number(number)) || suffix.length) return null;
    refs.add(`${owner}/${repo}#${number}`.toLowerCase());
  }
  return refs;
}

type Run = typeof routineRuns.$inferSelect;

// Activity labels and details alone are writable by the board. Use the
// server-only receipt ID parameter to bind verification to the exact run.
// Serialize duplicate deliveries without rewriting the original audit entry.
async function confirmGeneratedVariables(db: Db, run: Run) {
  const publication = await db.transaction(async tx => {
    const [current] = await tx.select({ id: routineRuns.id }).from(routineRuns)
      .where(and(eq(routineRuns.companyId, run.companyId), eq(routineRuns.id, run.id))).for("update");
    if (!current) return;
    const [receipt] = await tx.select({ id: activityLog.id }).from(activityLog)
      .where(and(eq(activityLog.companyId, run.companyId), eq(activityLog.id, run.id)));
    if (receipt) return;
    const saved = await persistActivity(tx as unknown as Db, {
      companyId: run.companyId, actorType: "system", actorId: githubMergeWithdrawalActor.systemId,
      action: "routine.merge_payload_verified", entityType: "routine_run", entityId: run.id,
      details: { triggerId: run.triggerId },
    }, { id: run.id });
    return saved.publication;
  });
  if (publication) publishActivity(publication);
}

// Read only the missing siblings, across all run statuses. Bound each page
// and the query time, without losing old merges behind newer readiness events.
async function findStackMerges(db: Db, run: Run, missing: Set<string>, merged: Set<string>) {
  if (!missing.size || !run.triggerId) return;
  const triggerId = run.triggerId;
  const payload = routineRuns.triggerPayload;
  const pageSize = 64;
  const deadline = Date.now() + 1200;
  await db.transaction(async tx => {
    await tx.execute(sql`set transaction isolation level repeatable read`);
    for (let offset = 0; ; offset += pageSize) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Stack lookup timed out");
      await tx.execute(sql`select set_config('statement_timeout', ${String(remaining)}, true)`);
      const rows = await tx.select({ payload }).from(routineRuns)
        .innerJoin(routineRevisions, and(
          eq(routineRevisions.id, routineRuns.routineRevisionId),
          eq(routineRevisions.companyId, run.companyId),
        ))
        .where(and(
          eq(routineRuns.companyId, run.companyId),
          eq(routineRuns.triggerId, triggerId),
          eq(routineRuns.source, "webhook"),
          sql`${routineRuns.idempotencyKey} ~ '^gh:[a-zA-Z0-9-]{1,128}$'`,
          sql`${payload}->>'event' = 'pr_merged'`,
          // Only strip routine variables when the original signed event was
          // verified without them and has a server-issued receipt.
          or(
            sql`not (${payload} ? 'variables')`,
            exists(tx.select({ id: activityLog.id }).from(activityLog).where(and(
              eq(activityLog.companyId, run.companyId),
              eq(activityLog.id, routineRuns.id),
              eq(activityLog.actorType, "system"),
              eq(activityLog.actorId, githubMergeWithdrawalActor.systemId),
              eq(activityLog.action, "routine.merge_payload_verified"),
              eq(activityLog.entityType, "routine_run"),
              eq(activityLog.entityId, sql`${routineRuns.id}::text`),
            ))),
          ),
          inArray(sql<string>`lower(${payload}->>'repo') || '#' || (${payload}->>'number')`, [...missing]),
          sql`${routineRevisions.snapshot}->'triggers' @> ${JSON.stringify([{ id: triggerId, signingMode: "github_hmac" }])}::jsonb`,
        ))
        .orderBy(desc(routineRuns.createdAt), desc(routineRuns.id)).limit(pageSize).offset(offset);
      for (const row of rows) {
        const { variables: _generated, ...fields } = row.payload ?? {};
        const event = mergeEvent.safeParse(fields).data;
        if (event) merged.add(reference(event));
      }
      if (rows.length < pageSize || [...missing].every(ref => merged.has(ref))) break;
    }
  });
}

type Outcome = {
  id: string;
  outcome: string;
  settledMs?: number;
  wakeQueuedMs?: number;
};

export async function settleMergeCards(
  db: Db,
  heartbeat: IssueAssignmentWakeupDeps,
  run: Run,
  payload: Record<string, unknown> | null | undefined,
  receivedAt: number,
) {
  const outcomes: Outcome[] = [];
  let pr: string | undefined;
  let failed = false;
  try {
    const event = mergeEvent.safeParse(payload).data;
    if (!event || !run.triggerPayload) return;
    // For the current delivery the verified, strict body is available.
    const { variables: resolvedVariables, ...stored } = run.triggerPayload;
    if (!isDeepStrictEqual(event, stored)) return;
    pr = reference(event);
    if (resolvedVariables !== undefined) await confirmGeneratedVariables(db, run);
    // All interpolated fields use bounded ASCII allowlists. Even the longest
    // valid reason is below the 4,000-character withdrawal limit.
    const reason = `Merged on GitHub: ${event.repo}#${event.number} (${event.merge_sha.slice(0, 7)}) by ${event.merged_by}`;
    const candidates = await db.select({
      id: cards.id, status: cards.status, continuationPolicy: cards.continuationPolicy,
      sourceCommentId: cards.sourceCommentId, sourceRunId: cards.sourceRunId,
      kind: cards.kind, payload: cards.payload, result: cards.result,
      issue: { id: issues.id, companyId: issues.companyId, status: issues.status, assigneeAgentId: issues.assigneeAgentId },
    }).from(cards).innerJoin(issues, and(eq(issues.id, cards.issueId), eq(issues.companyId, run.companyId), isNull(issues.hiddenAt)))
      .where(and(
        eq(cards.companyId, run.companyId), eq(cards.kind, "request_confirmation"),
        sql`${cards.payload} #>> '{target,type}' = 'custom'`,
        sql`${cards.payload} #>> '{target,key}' like 'github-merge:%'`,
        sql`strpos(lower(${cards.payload} #>> '{target,key}'), ${pr.split("/")[1]}) > 0`,
        or(eq(cards.status, "pending"), and(eq(cards.status, "cancelled"), eq(sql<string>`${cards.result}->>'reason'`, reason))),
      ));

    const merged = new Set([pr]);
    const missing = new Set<string>();
    const matches = candidates.flatMap(card => {
      const data = card.payload;
      if (!("acceptLabel" in data) || typeof data.acceptLabel !== "string" || data.acceptLabel.trim() !== "Merged" ||
          !("target" in data) || data.target?.type !== "custom" || typeof data.target.key !== "string") return [];
      const refs = parseTarget(data.target.key);
      if (!refs?.has(reference(event))) return [];
      if (card.status === "pending") {
        for (const ref of refs) if (!merged.has(ref)) missing.add(ref);
      }
      return [{ card, refs, key: data.target.key }];
    });
    let lookupFailed = false;
    try {
      await findStackMerges(db, run, missing, merged);
    } catch {
      lookupFailed = true;
      failed = true;
    }

    for (const { card, refs, key } of matches) {
      const outcome: Outcome = { id: card.id, outcome: "waiting_for_stack" };
      outcomes.push(outcome);
      const issue = card.issue;
      if (issue.status === "done" || issue.status === "cancelled") {
        outcome.outcome = "closed";
        continue;
      }
      const actor = {
        actorType: "system", actorId: githubMergeWithdrawalActor.systemId,
        agentId: null, agentApiKeyId: null, runId: null,
        routineRunId: run.id, targetKey: key,
        onSettled() {
          outcome.settledMs = Date.now() - receivedAt;
          outcome.outcome = "withdrawn";
        },
        onQueued() {
          outcome.wakeQueuedMs = Date.now() - receivedAt;
          outcome.outcome = "wake_queued";
        },
      } as const;
      try {
        if (card.status === "cancelled") {
          // A committed withdrawal can outlive a failed continuation. Only
          // retry this delivery's own wake and respect its durable receipt.
          outcome.outcome = "already_resolved";
          await queueResolvedInteractionContinuationWakeup({
            db, heartbeat, issue, interaction: card, actor, source: "issue.interaction.withdraw",
          });
          continue;
        }
        if (![...refs].every(ref => merged.has(ref))) {
          if (lookupFailed) outcome.outcome = "stack_lookup_error";
          continue;
        }
        await withdrawIssueThreadInteractionAndNotify({
          db, heartbeat, issue, interactionId: card.id, body: { reason }, actor,
        });
      } catch (error) {
        outcome.outcome = alreadyResolved(error) ? "already_resolved" : "error";
        if (outcome.outcome === "error") failed = true;
      }
    }
  } catch {
    failed = true;
  } finally {
    if (pr || failed) {
      const log = { pr, matchingCards: outcomes.length, outcomes };
      if (failed) logger.warn(log, "GitHub merge card settlement failed");
      else logger.info(log, "GitHub merge card settlement");
    }
  }
}
