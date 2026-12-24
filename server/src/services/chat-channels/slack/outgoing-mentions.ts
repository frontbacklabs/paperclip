import { and, eq, inArray, isNull } from "drizzle-orm";
import { chatEndpoints, chatExternalPrincipals, chatIdentityLinks, type Db } from "@paperclipai/db";
import { extractUserMentionIds, parseUserMentionHref } from "@paperclipai/shared";

const MENTION_LINK_RE = /\[([^\]\r\n]{1,500})\]\(((?:user|agent):\/\/[^)\s]+)\)/gi;
const SLACK_USER_ID_RE = /^[UW][A-Z0-9]+$/;

/** Splits one paragraph on closed inline code spans, in linear time. */
function mapOutsideInlineCode(text: string, map: (prose: string) => string): string {
  const runs = [...text.matchAll(/`+/g)];
  const nextOfLength = new Map<number, number>();
  const closers = new Array<number | undefined>(runs.length);
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const length = runs[index]![0].length;
    closers[index] = nextOfLength.get(length);
    nextOfLength.set(length, index);
  }
  let output = "";
  let start = 0;
  for (let index = 0; index < runs.length; index += 1) {
    const closer = closers[index];
    if (closer === undefined) continue;
    const end = runs[closer]!.index + runs[closer]![0].length;
    output += map(text.slice(start, runs[index]!.index)) + text.slice(runs[index]!.index, end);
    start = end;
    index = closer;
  }
  return output + map(text.slice(start));
}

function mapOutsideCode(text: string, map: (prose: string) => string): string {
  const output: string[] = [];
  let prose: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    if (prose.length) output.push(mapOutsideInlineCode(prose.join("\n"), map));
    prose = [];
  };
  for (const line of text.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== null) {
      output.push(line);
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = null;
    } else if (marker && !(marker[1]![0] === "`" && marker[2]!.includes("`"))) {
      flush();
      output.push(line);
      fence = marker[1]!;
    } else if (!line.trim()) {
      flush();
      output.push(line);
    } else {
      prose.push(line);
    }
  }
  flush();
  return output.join("\n");
}

/** Replaces Paperclip person and agent links with Slack mentions or plain names. */
export function renderSlackMentions(text: string, slackIds: ReadonlyMap<string, string>): string {
  return mapOutsideCode(text, (prose) => prose.replace(MENTION_LINK_RE, (_match, label: string, href: string) => {
    const userId = parseUserMentionHref(href)?.userId;
    const slackId = userId ? slackIds.get(userId) : undefined;
    // Without the leading @, neither the adapter nor Slack can guess a person.
    return slackId ? `<@${slackId}>` : label.replace(/^@+/, "");
  }));
}

/**
 * Must run before the safe projection, which drops non-HTTPS links and with
 * them the mentioned person's id. Other providers get their text back as is.
 * A person resolves only through a confirmed link in this company and this
 * endpoint's Slack workspace, and only when it names a single Slack account.
 */
export async function resolveSlackMentions(
  db: Pick<Db, "select" | "selectDistinct">,
  destination: { companyId: string; endpointId: string },
  text: string,
): Promise<string> {
  if (!/\]\((?:user|agent):\/\//i.test(text)) return text;
  const [endpoint] = await db
    .select({ provider: chatEndpoints.provider, workspaceId: chatEndpoints.providerAccountId })
    .from(chatEndpoints)
    .where(and(eq(chatEndpoints.id, destination.endpointId), eq(chatEndpoints.companyId, destination.companyId)));
  if (endpoint?.provider !== "slack") return text;
  const userIds = extractUserMentionIds(text);
  const links = userIds.length && endpoint.workspaceId
    ? await db
      .selectDistinct({ userId: chatIdentityLinks.paperclipUserId, slackId: chatExternalPrincipals.externalId })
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
    if (slackIds.has(userId)) ambiguous.add(userId);
    slackIds.set(userId, slackId);
  }
  for (const userId of ambiguous) slackIds.delete(userId);
  return renderSlackMentions(text, slackIds);
}
