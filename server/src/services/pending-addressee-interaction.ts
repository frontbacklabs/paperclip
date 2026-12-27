import { and, eq, isNull, sql } from "drizzle-orm";
import { heartbeatRuns, issueThreadInteractions, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { issueThreadInteractionAttentionAgentAllowed } from "./issue-thread-interaction-resolution.js";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * Whether a wake was sent because a card was addressed to this agent. A retry
 * replaces `wakeReason`, so it is recognized by `interactionPendingWake` or by
 * the `source` it keeps from the first wake.
 */
export function isPendingAddresseeWakeContext(context: Record<string, unknown>): boolean {
  return context.wakeReason === "interaction_pending" || context.interactionPendingWake === true
    || context.source === "issue.interaction.created";
}

/**
 * SQL filter that leaves out card runs of agents that do not own the issue.
 * Such a run may answer its card, but it must never become the issue's
 * execution lock holder or be cancelled as a former owner's retry.
 *
 * A run that has not started counts only while its card is pending. After that
 * it can no longer start, and the usual cleanup of withdrawn runs applies.
 *
 * A running run counts when its claim recorded, in `cardRunClaimedByNonOwner`,
 * that the agent did not own the issue. The current assignee cannot tell: after
 * a reassignment, a new owner must still wait for the former owner's run, and a
 * run that only answers a card does not become the task run of its agent.
 */
export function excludesNonOwnerCardRuns(issueAssigneeAgentId: string | null) {
  const context = heartbeatRuns.contextSnapshot;
  return sql`not (case when ${heartbeatRuns.status} = 'running'
      then coalesce(${context} ->> 'cardRunClaimedByNonOwner', '') = 'true'
      else ${heartbeatRuns.agentId} is distinct from ${issueAssigneeAgentId}::uuid and exists (select 1 from ${issueThreadInteractions}
        where ${issueThreadInteractions.id}::text = ${context} ->> 'interactionId'
          and ${issueThreadInteractions.companyId} = ${heartbeatRuns.companyId}
          and ${issueThreadInteractions.issueId}::text = ${context} ->> 'issueId'
          and ${issueThreadInteractions.addresseeAgentId} = ${heartbeatRuns.agentId}
          and ${issueThreadInteractions.status} = 'pending'
          and ${issueThreadInteractions.dismissedAt} is null) end
    and (
    coalesce(${context} ->> 'wakeReason', '') = 'interaction_pending'
    or coalesce(${context} ->> 'interactionPendingWake', '') = 'true'
    or coalesce(${context} ->> 'source', '') = 'issue.interaction.created'))`;
}

/**
 * True only while the card that caused the wake is still pending, not
 * dismissed, on this issue, and addressed to an agent that may answer it. The
 * ownership and dependency gates share this check. It lets the run start; it
 * does not make the agent the issue's owner.
 */
export async function isVerifiedPendingAddresseeInteraction(db: Pick<Db, "select">, input: {
  companyId: string; issueId: string; agentId: string; context: unknown;
}): Promise<boolean> {
  const context = record(input.context);
  const id = typeof context.interactionId === "string" && isUuidLike(context.interactionId) ? context.interactionId : null;
  if (!id) return false;
  if (!isPendingAddresseeWakeContext(context)) return false;
  const [interaction] = await db.select({
    kind: issueThreadInteractions.kind,
    payload: issueThreadInteractions.payload,
    createdByAgentId: issueThreadInteractions.createdByAgentId,
    createdByUserId: issueThreadInteractions.createdByUserId,
    sourceRunId: issueThreadInteractions.sourceRunId,
    addresseeAgentId: issueThreadInteractions.addresseeAgentId,
    addresseeUserId: issueThreadInteractions.addresseeUserId,
    effectiveResolverPolicy: issueThreadInteractions.effectiveResolverPolicy,
    resolverPolicyProvenance: issueThreadInteractions.resolverPolicyProvenance,
  }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.id, id),
    eq(issueThreadInteractions.companyId, input.companyId),
    eq(issueThreadInteractions.issueId, input.issueId),
    eq(issueThreadInteractions.status, "pending"),
    isNull(issueThreadInteractions.dismissedAt),
    eq(issueThreadInteractions.addresseeAgentId, input.agentId),
  )).limit(1);
  if (!interaction) return false;
  const payload = record(interaction.payload);
  return issueThreadInteractionAttentionAgentAllowed({
    agentId: input.agentId,
    interaction,
    governedAction: interaction.kind === "request_confirmation" && payload.toolAction !== undefined,
  });
}
