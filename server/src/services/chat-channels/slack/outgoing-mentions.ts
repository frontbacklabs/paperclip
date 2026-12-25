import { and, eq, inArray, isNull } from "drizzle-orm";
import { chatEndpoints, chatExternalPrincipals, chatIdentityLinks, type Db } from "@paperclipai/db";
import { parseUserMentionHref } from "@paperclipai/shared";
import { parseMarkdown, toPlainText, walkAst } from "chat";

const SLACK_USER_ID_RE = /^[UW][A-Z0-9]+$/;
const HAS_MENTION_LINK_RE = /\]\((?:user|agent):\/\//i;
/**
 * The Markdown parser is superlinear on hostile text. Agent replies stop at 20,000 characters.
 * Longer text is not parsed, so its mentions go out as plain names. Never parse it in parts:
 * a part that starts inside a list, a fence or HTML reads differently from the whole.
 */
const MAX_PARSE_LENGTH = 24_000;

type MentionLink = { start: number; end: number; name: string; userId?: string };

/** Real person and agent links only: the parser skips every kind of code. */
function findMentionLinks(text: string): MentionLink[] {
  const mentions: MentionLink[] = [];
  if (text.length > MAX_PARSE_LENGTH) return mentions;
  walkAst(parseMarkdown(text), (node) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (node.type !== "link" || !/^(?:user|agent):\/\//i.test(node.url)) return node;
    if (start === undefined || end === undefined || text[start] !== "[") return node;
    mentions.push({
      start,
      end,
      // Without the leading @, neither the adapter nor Slack can guess a person.
      name: toPlainText({ type: "root", children: [node] }).replace(/^@+/, ""),
      userId: parseUserMentionHref(node.url)?.userId,
    });
    return node;
  });
  return mentions.sort((left, right) => left.start - right.start);
}

function replaceMentionLinks(text: string, mentions: MentionLink[], slackIds: ReadonlyMap<string, string>): string {
  let output = "";
  let offset = 0;
  for (const mention of mentions) {
    const slackId = mention.userId ? slackIds.get(mention.userId) : undefined;
    output += text.slice(offset, mention.start) + (slackId ? `<@${slackId}>` : mention.name);
    offset = mention.end;
  }
  return output + text.slice(offset);
}

/** Replaces Paperclip person and agent links with Slack mentions or plain names. */
export function renderSlackMentions(text: string, slackIds: ReadonlyMap<string, string>): string {
  return HAS_MENTION_LINK_RE.test(text) ? replaceMentionLinks(text, findMentionLinks(text), slackIds) : text;
}

/** Slack shows card titles as plain text, so a mention cannot work there. */
export function cardTitleFor(provider: string, title: string): string {
  return provider === "slack" ? renderSlackMentions(title, new Map()) : title;
}

/**
 * Must run before the safe projection, which drops non-HTTPS links and with
 * them the mentioned person's id. Other providers get their text back as is.
 * A person resolves only through a confirmed link in this company and this
 * endpoint's Slack workspace, and only when it names a single Slack account.
 */
export async function resolveSlackMentions(
  db: Pick<Db, "select">,
  destination: { companyId: string; endpointId: string },
  text: string,
): Promise<string> {
  if (!HAS_MENTION_LINK_RE.test(text)) return text;
  const [endpoint] = await db
    .select({ provider: chatEndpoints.provider, workspaceId: chatEndpoints.providerAccountId })
    .from(chatEndpoints)
    .where(and(eq(chatEndpoints.id, destination.endpointId), eq(chatEndpoints.companyId, destination.companyId)));
  if (endpoint?.provider !== "slack") return text;
  const mentions = findMentionLinks(text);
  const userIds = [...new Set(mentions.flatMap(({ userId }) => userId ? [userId] : []))];
  const links = userIds.length && endpoint.workspaceId
    ? await db
      .select({ userId: chatIdentityLinks.paperclipUserId, slackId: chatExternalPrincipals.externalId })
      .from(chatIdentityLinks)
      .innerJoin(chatExternalPrincipals, and(
        eq(chatExternalPrincipals.id, chatIdentityLinks.principalId),
        eq(chatExternalPrincipals.companyId, destination.companyId),
        eq(chatExternalPrincipals.provider, "slack"),
        eq(chatExternalPrincipals.providerAccountId, endpoint.workspaceId),
        eq(chatExternalPrincipals.isBot, false),
      ))
      .where(and(
        eq(chatIdentityLinks.companyId, destination.companyId),
        inArray(chatIdentityLinks.paperclipUserId, userIds),
        eq(chatIdentityLinks.status, "linked"),
        isNull(chatIdentityLinks.revokedAt),
      ))
    : [];
  const slackIds = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const { userId, slackId } of links) {
    if (!userId || !SLACK_USER_ID_RE.test(slackId)) continue;
    if (slackIds.has(userId) && slackIds.get(userId) !== slackId) ambiguous.add(userId);
    slackIds.set(userId, slackId);
  }
  for (const userId of ambiguous) slackIds.delete(userId);
  return replaceMentionLinks(text, mentions, slackIds);
}
