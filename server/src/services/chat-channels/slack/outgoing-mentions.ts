import { and, eq, inArray, isNull } from "drizzle-orm";
import { chatEndpoints, chatExternalPrincipals, chatIdentityLinks, type Db } from "@paperclipai/db";
import { parseUserMentionHref } from "@paperclipai/shared";
import { parseMarkdown, toPlainText, walkAst } from "chat";

const SLACK_USER_ID_RE = /^[UW][A-Z0-9]+$/;
const HAS_MENTION_LINK_RE = /\]\((?:user|agent):\/\//i;
/** The Markdown parser is superlinear on hostile text, so each parse is bounded. */
const MAX_PARSE_LENGTH = 16_000;

type MentionLink = { start: number; end: number; name: string; userId?: string };

/** Splits long text between top-level blocks, each part as long as the parse limit allows. */
function parseableChunks(text: string): Array<{ start: number; text: string }> {
  if (text.length <= MAX_PARSE_LENGTH) return [{ start: 0, text }];
  // Outside a fence, a line after a blank line starts a new block, unless its indent may continue a list item.
  const boundaries: number[] = [];
  let fence: string | null = null;
  let afterBlank = false;
  let inList = false;
  for (const { 0: line, index } of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    if (fence === null) {
      if (afterBlank && /^\S/.test(line)) inList = false;
      if (afterBlank && !inList && /^ {0,3}\S/.test(line)) boundaries.push(index);
      if (/^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/.test(line)) inList = true;
    }
    afterBlank = !line.trim();
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (!marker) continue;
    if (fence === null) fence = marker[1]!;
    else if (marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]) fence = null;
  }
  boundaries.push(text.length);
  const chunks: Array<{ start: number; text: string }> = [];
  let start = 0;
  let end = 0;
  for (const boundary of boundaries) {
    if (boundary - start > MAX_PARSE_LENGTH && end > start) {
      chunks.push({ start, text: text.slice(start, end) });
      start = end;
    }
    end = boundary;
  }
  chunks.push({ start, text: text.slice(start) });
  // A single block too long to parse keeps its links, and the projection reduces them to labels.
  return chunks.filter(chunk => chunk.text.length <= MAX_PARSE_LENGTH);
}

/** Real person and agent links only: the parser skips every kind of code. */
function findMentionLinks(text: string): MentionLink[] {
  const mentions: MentionLink[] = [];
  for (const chunk of parseableChunks(text)) {
    if (!HAS_MENTION_LINK_RE.test(chunk.text)) continue;
    walkAst(parseMarkdown(chunk.text), (node) => {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (node.type !== "link" || !/^(?:user|agent):\/\//i.test(node.url)) return node;
      if (start === undefined || end === undefined || chunk.text[start] !== "[") return node;
      mentions.push({
        start: chunk.start + start,
        end: chunk.start + end,
        // Without the leading @, neither the adapter nor Slack can guess a person.
        name: toPlainText({ type: "root", children: [node] }).replace(/^@+/, ""),
        userId: parseUserMentionHref(node.url)?.userId,
      });
      return node;
    });
  }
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
