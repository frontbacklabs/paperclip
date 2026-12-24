import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { chatActions, chatDeliveries, issueComments, type Db } from "@paperclipai/db";
import { deriveCommentId, extractWakeCommentIds } from "../modules/run-dispatch/domain/wake-context.js";
import { boundExternalChatProvider } from "./native-runtime/external-chat-provider.js";

/**
 * A saved chat message from a linked person can reach the task's assignee while
 * dependency work stays blocked, like a comment typed on the task. The accepted
 * inbound action decides this, never the wake reason: an unlinked sender is
 * saved with a `system` requester and does not qualify.
 *
 * Keep this separate from ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS. That set
 * also lets a wake through a pause hold, which a chat message must not do.
 */
export async function isVerifiedDependencyChatMessage(db: Pick<Db, "select">, input: {
  companyId: string; issueId: string; agentId: string; context: Record<string, unknown>;
}): Promise<boolean> {
  if (!boundExternalChatProvider(input.context.source)) return false;
  const latest = deriveCommentId(input.context);
  const commentIds = [...new Set([...extractWakeCommentIds(input.context), ...(latest ? [latest] : [])])];
  if (commentIds.length === 0) return false;
  const [message] = await db.select({ id: chatActions.id }).from(chatActions)
    .innerJoin(chatDeliveries, and(
      eq(chatDeliveries.id, chatActions.deliveryId), eq(chatDeliveries.companyId, chatActions.companyId),
      eq(chatDeliveries.state, "processed"),
    ))
    .innerJoin(issueComments, and(
      eq(issueComments.companyId, chatActions.companyId),
      sql`${issueComments.id}::text = ${chatActions.payload}->>'commentId'`,
      eq(issueComments.issueId, input.issueId), isNull(issueComments.deletedAt),
      sql`${issueComments.authorUserId} = ${chatActions.payload}->>'requestedByActorId'`,
    ))
    .where(and(
      eq(chatActions.companyId, input.companyId), eq(chatActions.kind, "inbound_wakeup"),
      sql`${chatActions.payload}->>'issueId' = ${input.issueId}`,
      sql`${chatActions.payload}->>'agentId' = ${input.agentId}`,
      sql`${chatActions.payload}->>'requestedByActorType' = 'user'`,
      inArray(sql`${chatActions.payload}->>'commentId'`, commentIds),
    )).limit(1);
  return Boolean(message);
}
