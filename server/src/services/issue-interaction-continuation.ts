import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { activityLog, agentWakeupRequests, chatPublications, issues, withDedicatedDbConnection, type Db } from "@paperclipai/db";
import type { IssueThreadInteraction, WithdrawIssueThreadInteraction } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { logActivity, persistActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { attentionHandledDetails, attentionHandledFor, type AttentionHandledFor } from "./attention-receipts.js";
import type { heartbeatService } from "./heartbeat.js";
import type { IssueAssignmentWakeupDeps } from "./issue-assignment-wakeup.js";
import { githubMergeWithdrawalActor, issueThreadInteractionService } from "./issue-thread-interactions.js";
import { issueService } from "./issues.js";
import { requestNativeQuestionRunCancellation } from "./native-runtime/native-question-bridge.js";
import { REVIEW_PATH_RECOVERY_INSTRUCTION } from "./recovery/review-path-recovery.js";

type MergeActor = {
  actorType: "system";
  actorId: typeof githubMergeWithdrawalActor.systemId;
  agentId: null;
  agentApiKeyId: null;
  runId: null;
  routineRunId: string;
  targetKey: string;
  onSettled: () => void;
  onQueued: () => void;
};

export function alreadyResolved(error: unknown) {
  return error instanceof HttpError && error.status === 409 &&
    readObject(error.details).code === "interaction_already_resolved";
}

function mergeWithdrawalFilter(issue: { companyId: string; id: string }, interactionId: string) {
  return and(
    eq(activityLog.companyId, issue.companyId),
    eq(activityLog.id, interactionId),
    eq(activityLog.entityType, "issue"),
    eq(activityLog.entityId, issue.id),
    eq(activityLog.action, "issue.thread_interaction_withdrawn"),
    eq(activityLog.actorType, "system"),
    eq(activityLog.actorId, githubMergeWithdrawalActor.systemId),
    eq(sql<string>`${activityLog.details}->>'interactionId'`, interactionId),
  );
}

// Check the audit actor after normal authorization. A person can copy the reason.
export async function wasMergeWithdrawal(db: Db, issue: { companyId: string; id: string }, interactionId: string) {
  const rows = await db.select({ id: activityLog.id }).from(activityLog)
    .where(mergeWithdrawalFilter(issue, interactionId)).limit(1);
  return rows.length > 0;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function readObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readPlanConfirmationTargetForIssue(payload: unknown, issueId: string) {
  const target = readObject(readObject(payload).target);
  if (target.type !== "issue_document" || target.key !== "plan") return null;
  // The interaction contract makes issueId optional; null/omitted means the
  // issue containing this interaction, just as target snapshot validation does.
  const targetIssueId = target.issueId == null ? issueId : readNonEmptyString(target.issueId);
  if (targetIssueId !== issueId) return null;
  return {
    issueId,
    documentId: readNonEmptyString(target.documentId),
    key: "plan",
    revisionId: readNonEmptyString(target.revisionId),
    revisionNumber:
      typeof target.revisionNumber === "number" ? target.revisionNumber : null,
  };
}

function readConfirmationResultForWake(result: unknown) {
  const parsed = readObject(result);
  if (Object.keys(parsed).length === 0) return null;
  return {
    outcome: readNonEmptyString(parsed.outcome),
    reason:
      readNonEmptyString(parsed.reason) ??
      readNonEmptyString(parsed.rejectionReason),
    commentId: readNonEmptyString(parsed.commentId),
  };
}

function readNativeCompletionReviewForWake(input: {
  payload: unknown;
  result: unknown;
  status: string;
}) {
  const target = readObject(readObject(input.payload).target);
  if (target.type !== "custom" || target.key !== "native_completion_review")
    return null;
  const result = readConfirmationResultForWake(input.result);
  return {
    decisionId: readNonEmptyString(target.revisionId),
    outcome: result?.outcome ?? input.status,
    reviewerReason: result?.reason ?? null,
    instruction:
      input.status === "rejected"
        ? "Address only the reviewer rejection for the accepted source run. Use the existing result and evidence; do not redo completed implementation or unrelated work."
        : "The completion review was resolved; preserve the accepted source-run result and disposition lineage.",
  };
}

function isClosedIssueStatus(
  status: string | null | undefined,
): status is "done" | "cancelled" {
  return status === "done" || status === "cancelled";
}

export function readToolActionExecutionStatus(value: unknown) {
  return value === "approved" ||
    value === "executing" ||
    value === "executed" ||
    value === "failed" ||
    value === "expired"
    ? value
    : null;
}

function readToolActionContinuationContext(interaction: {
  status: string;
  payload?: unknown;
  result?: unknown;
}) {
  const payload = readObject(interaction.payload);
  const toolActionPayload = readObject(payload.toolAction);
  const toolName = readNonEmptyString(toolActionPayload.toolName);
  const actionRequestId = readNonEmptyString(toolActionPayload.actionRequestId);
  if (!toolName || !actionRequestId) return null;

  const result = readObject(interaction.result);
  const toolActionResult = readObject(result.toolAction);
  const declineReason =
    interaction.status === "rejected"
      ? readNonEmptyString(result.reason)
      : null;
  const error = readNonEmptyString(toolActionResult.errorMessage);
  const resultSummary = readNonEmptyString(toolActionResult.resultSummary);

  if (interaction.status === "rejected") {
    return {
      toolName,
      actionRequestId,
      decision: "rejected",
      executionStatus: "rejected",
      ...(declineReason ? { declineReason } : {}),
      instructions: `the action was declined${declineReason ? `: ${declineReason}` : ""}; do not retry the same call — adjust your approach or mark the task blocked/in_review with the decline reason.`,
    };
  }

  if (interaction.status !== "accepted") return null;
  const executionStatus = readToolActionExecutionStatus(
    toolActionResult.status,
  );
  if (!executionStatus) return null;

  if (executionStatus === "executed") {
    return {
      toolName,
      actionRequestId,
      decision: "accepted",
      executionStatus,
      ...(resultSummary ? { resultSummary } : {}),
      instructions: `the approved ${toolName} action already ran — do not call the tool again; continue with this result.`,
    };
  }

  if (executionStatus === "failed") {
    const failureMessage = error ?? "an unknown error";
    return {
      toolName,
      actionRequestId,
      decision: "accepted",
      executionStatus,
      ...(error ? { error } : {}),
      instructions: `the approved action ran and failed with ${failureMessage}; adjust your approach — a fresh call will open a new approval.`,
    };
  }

  if (executionStatus === "expired") {
    const expirationMessage = error ? `: ${error}` : "";
    return {
      toolName,
      actionRequestId,
      decision: "accepted",
      executionStatus,
      ...(error ? { error } : {}),
      instructions: `the approved ${toolName} action expired before execution${expirationMessage}; if the task still requires it, call the tool again to request a fresh approval.`,
    };
  }

  return {
    toolName,
    actionRequestId,
    decision: "accepted",
    executionStatus,
    instructions: `the approved ${toolName} action is ${executionStatus}; do not call the tool again while this approval is being processed.`,
  };
}

function readSecretProposalContinuationContext(interaction: {
  status: string;
  payload?: unknown;
  result?: unknown;
}) {
  const payload = readObject(interaction.payload);
  const proposal = readObject(payload.secretProposal);
  const proposalId = readNonEmptyString(proposal.proposalId);
  const configPath = readNonEmptyString(proposal.configPath);
  if (!proposalId || !configPath) return null;
  const result = readObject(interaction.result);
  const execution = readObject(result.secretProposal);
  const executionStatus = readNonEmptyString(execution.status);
  const errorCode = readNonEmptyString(execution.errorCode);
  const sourceSecretLabel = readNonEmptyString(proposal.sourceSecretLabel);

  if (interaction.status === "rejected") {
    return {
      proposalId,
      configPath,
      decision: "rejected",
      executionStatus: "rejected",
      instructions:
        "the secret binding proposal was rejected; do not assume the alias exists.",
    };
  }
  if (
    interaction.status !== "accepted" ||
    (executionStatus !== "executed" && executionStatus !== "failed")
  ) {
    return null;
  }
  if (executionStatus === "executed") {
    return {
      proposalId,
      configPath,
      decision: "accepted",
      executionStatus,
      ...(sourceSecretLabel ? { sourceSecretLabel } : {}),
      instructions: `the binding was created at ${configPath}; verify it with GET /api/agents/me/secrets before using it.`,
    };
  }
  return {
    proposalId,
    configPath,
    decision: "accepted",
    executionStatus,
    ...(errorCode ? { errorCode } : {}),
    instructions:
      "the binding was not created; inspect the failure comment and submit a fresh proposal after fixing the cause.",
  };
}

/**
 * Withdraw a pending interaction and tell the agent: cancel a native question
 * run that waits on it, log `issue.thread_interaction_withdrawn`, and queue the
 * assignee's continuation wake. The issue route and the attention close
 * endpoint share this one path. Callers authorize
 * the actor first.
 */
export async function withdrawIssueThreadInteractionAndNotify(input: {
  db: Db;
  heartbeat: IssueAssignmentWakeupDeps & Partial<Pick<ReturnType<typeof heartbeatService>, "cancelRun">>;
  issue: {
    id: string;
    companyId: string;
    assigneeAgentId: string | null;
    status: string;
  };
  interactionId: string;
  body: WithdrawIssueThreadInteraction;
  actor: MergeActor | {
    actorType: "user" | "agent";
    actorId: string;
    agentId: string | null;
    runId: string | null;
    agentApiKeyId: string | null;
  };
  /** A person may withdraw a card that outlived its closed task. */
  allowClosedIssueForHuman?: boolean;
  /**
   * Who the card was for, read before the withdraw. Omitted:
   * read here. `null`: the caller found no other person.
   */
  handledFor?: AttentionHandledFor | null;
}) {
  const { db, heartbeat, issue, actor } = input;
  const handledFor = input.handledFor !== undefined
    ? input.handledFor
    : await attentionHandledFor(
      db,
      issue.companyId,
      { sourceKind: "issue_thread_interaction", sourceId: input.interactionId },
      actor.actorType === "user" ? actor.actorId : null,
    );
  const publications: ActivityPublication[] = [];
  async function recordWithdrawal(executor: Db, interaction: IssueThreadInteraction) {
    const entry = {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.thread_interaction_withdrawn",
      entityType: "issue",
      entityId: issue.id,
      details: {
        interactionId: interaction.id,
        ...(actor.actorType === "system" ? { routineRunId: actor.routineRunId, mergeWakePending: true } : {}),
        interactionKind: interaction.kind,
        interactionStatus: interaction.status,
        reason:
          interaction.result && "reason" in interaction.result
            ? (interaction.result.reason ?? null)
            : null,
        ...attentionHandledDetails(handledFor, "withdrawn", {
          reason: interaction.result && "reason" in interaction.result ? interaction.result.reason : null,
        }),
      },
    };
    if (actor.actorType !== "system") return logActivity(executor, entry);
    const saved = await persistActivity(executor, entry, { id: interaction.id });
    publications.push(saved.publication);
    return saved.activity;
  }

  let nativeRunId: string | null = null;
  const interaction = await issueThreadInteractionService(db).withdrawInteraction(
    issue,
    input.interactionId,
    input.body,
    actor.actorType === "system" ? githubMergeWithdrawalActor : {
      agentId: actor.agentId,
      runId: actor.runId,
      userId: actor.actorType === "user" ? actor.actorId : null,
    },
    {
      allowClosedIssueForHuman: input.allowClosedIssueForHuman,
      mergeTargetKey: actor.actorType === "system" ? actor.targetKey : undefined,
      afterResolveInTransaction: async (tx, resolved) => {
        if (actor.actorType === "system") {
          // Commit the system attribution with the card, even if a later wake fails.
          await recordWithdrawal(tx as unknown as Db, resolved);
          return;
        }
        if (resolved.kind !== "ask_user_questions") return;
        nativeRunId = await requestNativeQuestionRunCancellation(
          tx,
          resolved,
          {
            kind: "interaction_withdrawn",
            interactionId: resolved.id,
          },
        );
      },
    },
  );
  if (nativeRunId && heartbeat.cancelRun) {
    try {
      await heartbeat.cancelRun(
        nativeRunId,
        "Question withdrawn while waiting for operator input",
        {
          resultJson: {
            withdrawnInteractionId: interaction.id,
            withdrawnByActorType: actor.actorType,
            withdrawnByActorId: actor.actorId,
          },
        },
      );
    } catch (err) {
      logger.warn(
        { err, runId: nativeRunId, interactionId: interaction.id },
        "native question withdrawal cancellation deferred to recovery sweep",
      );
    }
  }
  if (actor.actorType === "system") {
    actor.onSettled();
    for (const publication of publications) publishActivity(publication);
  } else {
    await recordWithdrawal(db, interaction);
  }

  if (actor.actorType === "system" || actor.agentId !== issue.assigneeAgentId) {
    await queueResolvedInteractionContinuationWakeup({
      db,
      heartbeat,
      issue,
      interaction,
      actor,
      source: "issue.interaction.withdraw",
    });
  }
  return interaction;
}

const REQUEST_ITEM_VERDICTS_WAKE_COALESCE_WINDOW_MS = 2_000;

export function buildRequestItemVerdictsWakeIdempotencyKey(args: {
  issueId: string;
  interactionId: string;
  at?: Date;
}) {
  const now = args.at ?? new Date();
  const bucket = Math.floor(
    now.getTime() / REQUEST_ITEM_VERDICTS_WAKE_COALESCE_WINDOW_MS,
  );
  return `request_item_verdicts:${args.issueId}:${args.interactionId}:${bucket}`;
}

type ContinuationInput = {
  db: Db;
  heartbeat: IssueAssignmentWakeupDeps;
  issue: {
    id: string;
    companyId: string;
    assigneeAgentId: string | null;
    status: string;
  };
  interaction: {
    id: string;
    kind: string;
    status: string;
    continuationPolicy: string;
    sourceCommentId?: string | null;
    sourceRunId?: string | null;
    payload?: unknown;
    result?: unknown;
  };
  actor: { actorType: "user" | "agent"; actorId: string } | MergeActor;
  source: string;
  forceFreshSession?: boolean;
  workspaceRefreshReason?: string | null;
  newlyResolvedItemIds?: string[];
  idempotencyKey?: string | null;
};

export async function queueResolvedInteractionContinuationWakeup(input: ContinuationInput) {
  const { actor, db, interaction, issue } = input;
  if (actor.actorType !== "system") return queueContinuation(input);

  // Keep the claim pending until enqueue completes. A dedicated connection
  // holds only the audit row lock, leaving the normal pool free for heartbeat.
  // A disconnect releases the lock. If heartbeat already committed, its
  // receipt prevents a second wake even when our transaction rolled back.
  await withDedicatedDbConnection(db, dedicated => dedicated.transaction(async tx => {
    const [claim] = await tx.select({ id: activityLog.id }).from(activityLog)
      .where(and(
        mergeWithdrawalFilter(issue, interaction.id),
        eq(sql<string>`${activityLog.details}->>'routineRunId'`, actor.routineRunId),
        sql`${activityLog.details}->>'mergeWakePending' = 'true'`,
      )).limit(1).for("update", { skipLocked: true });
    if (!claim) return;

    const [wake] = await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, issue.companyId),
      eq(sql<string>`${agentWakeupRequests.payload}->>'issueId'`, issue.id),
      eq(agentWakeupRequests.idempotencyKey, `interaction:${interaction.id}:cancelled`),
      ne(agentWakeupRequests.status, "skipped"),
    )).limit(1);
    if (!wake) {
      const [current] = await tx.select({
        id: issues.id, companyId: issues.companyId, status: issues.status, assigneeAgentId: issues.assigneeAgentId,
      }).from(issues).where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id), isNull(issues.hiddenAt)));
      if (!current) return;
      const result = await queueContinuation({ ...input, issue: current });
      if (result === "no_run") return;
    }
    await tx.update(activityLog)
      .set({ details: sql`${activityLog.details} - 'mergeWakePending'` })
      .where(and(eq(activityLog.companyId, issue.companyId), eq(activityLog.id, claim.id)));
  }));
}

async function queueContinuation(input: ContinuationInput) {
  if (!input.issue.assigneeAgentId || isClosedIssueStatus(input.issue.status))
    return;

  const reviewPathLost =
    input.issue.status === "in_review" &&
    (await issueService(input.db)
      .listReviewAttention(input.issue.companyId, [input.issue])
      .then((attention) => attention.get(input.issue.id)?.state === "stalled")
      .catch((err) => {
        logger.warn(
          { ...(input.actor.actorType === "system" ? {} : { err }), issueId: input.issue.id, interactionId: input.interaction.id },
          "failed to classify review path after issue interaction resolution",
        );
        return false;
      }));
  const continuationPolicyAllowsWake =
    input.interaction.continuationPolicy === "wake_assignee" ||
    (input.interaction.continuationPolicy === "wake_assignee_on_accept" &&
      // Question interactions resolve as `answered`, not `accepted`. An
      // authoritative answer is the positive resolution that this policy is
      // waiting for, just as acceptance is for confirmation interactions.
      (input.interaction.status === "accepted" ||
        input.interaction.status === "answered"));
  const rejectedPlanNeedsRevision =
    input.interaction.status === "rejected" &&
    input.interaction.kind === "request_confirmation" &&
    readPlanConfirmationTargetForIssue(
      input.interaction.payload,
      input.issue.id,
    ) !== null;
  // A plan confirmation presents rejection as "Request changes". That action
  // is incomplete unless the plan author receives the requested revisions,
  // even when an adapter/model selected the accept-only continuation policy.
  // Keep this as a resolution-time invariant so existing pending interactions
  // and future providers receive the same behavior.
  if (
    !continuationPolicyAllowsWake &&
    !rejectedPlanNeedsRevision &&
    !reviewPathLost
  )
    return;
  if (input.interaction.status === "expired" && !reviewPathLost) return;
  // A normal interaction continuation is itself the durable recovery path.
  // Do not contaminate that wake with the fallback "review path lost"
  // instruction merely because the just-consumed interaction now appears
  // stalled before its continuation has had a chance to run.
  const reviewPathContext =
    reviewPathLost &&
    !continuationPolicyAllowsWake &&
    !rejectedPlanNeedsRevision
      ? {
          reviewPathLost: true,
          reviewPathConsumedRef: input.interaction.id,
          reviewPathInstruction: REVIEW_PATH_RECOVERY_INSTRUCTION,
        }
      : null;

  const forceFreshSession = input.forceFreshSession === true;
  const workspaceRefreshReason = readNonEmptyString(
    input.workspaceRefreshReason,
  );
  const planTarget = readPlanConfirmationTargetForIssue(
    input.interaction.payload,
    input.issue.id,
  );
  const interactionResult = readConfirmationResultForWake(
    input.interaction.result,
  );
  const nativeCompletionReview = readNativeCompletionReviewForWake({
    payload: input.interaction.payload,
    result: input.interaction.result,
    status: input.interaction.status,
  });
  const checkboxSelection = readCheckboxSelectionForWake(input.interaction);
  const toolAction = readToolActionContinuationContext(input.interaction);
  const secretProposal = readSecretProposalContinuationContext(
    input.interaction,
  );
  const newlyResolvedItemIds =
    input.newlyResolvedItemIds?.filter((value) => value.length > 0) ?? [];
  const itemVerdicts =
    newlyResolvedItemIds.length > 0
      ? {
          newlyResolvedItemIds,
          coalesceWindowMs: REQUEST_ITEM_VERDICTS_WAKE_COALESCE_WINDOW_MS,
        }
      : null;
  const planReviewInteraction =
    planTarget && input.interaction.kind === "request_confirmation"
      ? {
          id: input.interaction.id,
          kind: input.interaction.kind,
          status: input.interaction.status,
          target: planTarget,
          acceptedTargetRevision:
            input.interaction.status === "accepted" ? planTarget : null,
          result: interactionResult,
        }
      : null;
  const genericRejectionReason =
    !planReviewInteraction &&
    !nativeCompletionReview &&
    input.interaction.status === "rejected" &&
    (input.interaction.kind === "request_confirmation" ||
      input.interaction.kind === "request_checkbox_confirmation")
      ? readNonEmptyString(readObject(input.interaction.result).reason)
      : null;
  const rejectionAgentMessage = genericRejectionReason
    ? {
        text: genericRejectionReason,
        source: "interaction_rejection",
        sessionId: input.interaction.id,
      }
    : null;
  const externalPromptPublications = await input.db
    .select({
      endpointId: chatPublications.endpointId,
      idempotencyKey: chatPublications.idempotencyKey,
      payload: chatPublications.payload,
    })
    .from(chatPublications)
    .where(
      and(
        eq(chatPublications.companyId, input.issue.companyId),
        eq(chatPublications.issueId, input.issue.id),
        eq(
          sql<string>`${chatPublications.payload}->>'interactionId'`,
          input.interaction.id,
        ),
      ),
    );
  const hasExternalPromptBinding = externalPromptPublications.some(
    (publication) =>
      publication.idempotencyKey ===
      `interaction:${input.interaction.id}:${publication.endpointId}`,
  );
  const wake = await input.heartbeat
    .wakeup(input.issue.assigneeAgentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: {
        issueId: input.issue.id,
        interactionId: input.interaction.id,
        interactionKind: input.interaction.kind,
        interactionStatus: input.interaction.status,
        sourceCommentId: input.interaction.sourceCommentId ?? null,
        sourceRunId: input.interaction.sourceRunId ?? null,
        ...(planReviewInteraction ? { planReviewInteraction } : {}),
        ...(nativeCompletionReview ? { nativeCompletionReview } : {}),
        ...(checkboxSelection ? { checkboxSelection } : {}),
        ...(toolAction ? { toolAction } : {}),
        ...(secretProposal ? { secretProposal } : {}),
        ...(itemVerdicts ? { itemVerdicts, newlyResolvedItemIds } : {}),
        ...(rejectionAgentMessage
          ? { paperclipAgentMessage: rejectionAgentMessage }
          : {}),
        ...(reviewPathContext ?? {}),
        mutation: "interaction",
      },
      idempotencyKey:
        input.idempotencyKey ??
        `interaction:${input.interaction.id}:${input.interaction.status}`,
      allowRunCoalescing: !hasExternalPromptBinding,
      requestedByActorType: input.actor.actorType,
      requestedByActorId: input.actor.actorId,
      contextSnapshot: {
        issueId: input.issue.id,
        taskId: input.issue.id,
        interactionId: input.interaction.id,
        interactionKind: input.interaction.kind,
        interactionStatus: input.interaction.status,
        sourceCommentId: input.interaction.sourceCommentId ?? null,
        sourceRunId: input.interaction.sourceRunId ?? null,
        ...(planReviewInteraction ? { planReviewInteraction } : {}),
        ...(nativeCompletionReview ? { nativeCompletionReview } : {}),
        ...(checkboxSelection ? { checkboxSelection } : {}),
        ...(toolAction ? { toolAction } : {}),
        ...(secretProposal ? { secretProposal } : {}),
        ...(itemVerdicts ? { itemVerdicts, newlyResolvedItemIds } : {}),
        ...(rejectionAgentMessage
          ? { paperclipAgentMessage: rejectionAgentMessage }
          : {}),
        ...(reviewPathContext ?? {}),
        wakeReason: "issue_commented",
        source: input.source,
        ...(forceFreshSession ? { forceFreshSession: true } : {}),
        ...(workspaceRefreshReason ? { workspaceRefreshReason } : {}),
      },
    })
    .catch((err) => {
      if (input.actor.actorType === "system") throw err;
      logger.warn(
        {
          err,
          issueId: input.issue.id,
          interactionId: input.interaction.id,
          agentId: input.issue.assigneeAgentId,
        },
        "failed to wake assignee on issue interaction resolution",
      );
    });
  if (input.actor.actorType === "system") {
    if (!wake) return "no_run";
    input.actor.onQueued();
  }
}

function readCheckboxSelectionForWake(input: {
  kind: string;
  payload?: unknown;
  result?: unknown;
}) {
  if (input.kind !== "request_checkbox_confirmation") return null;
  const result = readObject(input.result);
  if (result.outcome !== "accepted") return null;
  const selectedOptionIds = Array.isArray(result.selectedOptionIds)
    ? result.selectedOptionIds.filter(
        (value): value is string =>
          typeof value === "string" && value.length > 0,
      )
    : [];
  const payload = readObject(input.payload);
  const options = Array.isArray(payload.options)
    ? payload.options
        .map((value) => {
          const option = readObject(value);
          const id = readNonEmptyString(option.id);
          if (!id) return null;
          return {
            id,
            label: readNonEmptyString(option.label) ?? id,
            description: readNonEmptyString(option.description),
          };
        })
        .filter(
          (
            value,
          ): value is {
            id: string;
            label: string;
            description: string | null;
          } => Boolean(value),
        )
    : [];
  const optionById = new Map(options.map((option) => [option.id, option]));

  return {
    prompt: readNonEmptyString(payload.prompt),
    selectedOptionIds,
    selectedOptions: selectedOptionIds.map(
      (id) => optionById.get(id) ?? { id, label: id, description: null },
    ),
  };
}
