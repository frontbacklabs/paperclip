import { parseMarkdown } from "chat";

type TextRange = {
  start: number;
  end: number;
};

type TextReplacement = TextRange & {
  value: string;
};

type MarkdownNode = {
  type: string;
  children?: MarkdownNode[];
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
};

const PR_REF_REPO_PATTERN = String.raw`(?:ren-[\w.-]+|paperclip|open[-_]wearables[\w.-]*)`;
const PR_REF_PATTERN = new RegExp(
  String.raw`(^|[^\w[/])((?:frontbacklabs\/)?${PR_REF_REPO_PATTERN}#\d+)`,
  "gi",
);
const ADJACENT_PR_REF_PATTERN = new RegExp(
  String.raw`^(?:frontbacklabs\/)?${PR_REF_REPO_PATTERN}#\d`,
  "i",
);
const POSSIBLE_PR_REF_PATTERN = new RegExp(
  String.raw`(?:frontbacklabs\/)?${PR_REF_REPO_PATTERN}#\d`,
  "i",
);
const POSSIBLE_PR_URL_PATTERN = /https:\/\/github\.com\/frontbacklabs\/[\w.-]+\/pull\/\d/i;
const PR_URL_PATTERN = /https:\/\/github\.com\/frontbacklabs\/([\w.-]+)\/pull\/(\d+)/gi;
// What may follow the number before the next space: only closing punctuation, or a dash,
// curly quote, ellipsis, or CJK mark with more prose. A path, query, fragment, or code
// span may not.
const PR_URL_TAIL_PATTERN = new RegExp(
  String.raw`^(?:[.,:;!?'"*_~)\]}]*(?:[\u2013\u2014\u2018\u2019\u201c\u201d\u2026\u3001-\u3003\u3008-\u3011\u3014-\u301f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65][^/?#\x60]*)?)$`,
);
// After one of these, a link would become an escape, an image, or part of another link.
const UNSAFE_PR_URL_PREFIX_PATTERN = /(?:[\\!\]<]|\]\()$/;
const PROTECTED_MARKDOWN_NODE_TYPES = new Set([
  "code",
  "definition",
  "image",
  "imageReference",
  "inlineCode",
  "link",
  "linkReference",
]);
const SLASHLESS_URL_SCHEMES = new Set([
  "acct",
  "bitcoin",
  "blob",
  "cid",
  "data",
  "file",
  "geo",
  "im",
  "javascript",
  "magnet",
  "mailto",
  "matrix",
  "mid",
  "news",
  "nntp",
  "pres",
  "sip",
  "sips",
  "skype",
  "sms",
  "ssh",
  "tel",
  "telnet",
  "urn",
  "xmpp",
]);
const BARE_URL_ASCII_CHARACTERS = new Set(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:/?\\#[]@!$&'()*+,;=%",
);

function pullRequestLink(visibleRef: string) {
  const match = /^(?:(?:frontbacklabs)\/)?(.+)#(\d+)$/i.exec(visibleRef);
  if (!match) return visibleRef;
  const [, repo, number] = match;
  return `[${visibleRef}](https://github.com/frontbacklabs/${repo.toLowerCase()}/pull/${number})`;
}

function rewriteBarePrRefs(text: string) {
  return text.replace(
    PR_REF_PATTERN,
    (match: string, boundary: string, visibleRef: string, offset: number) => {
      if (ADJACENT_PR_REF_PATTERN.test(text.slice(offset + match.length))) return match;
      return `${boundary}${pullRequestLink(visibleRef)}`;
    },
  );
}

function pushRange(ranges: TextRange[], start: number, end: number) {
  if (end > start) ranges.push({ start, end });
}

function collectProtectedMarkdownRanges(node: MarkdownNode, ranges: TextRange[]) {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (
    PROTECTED_MARKDOWN_NODE_TYPES.has(node.type) &&
    start !== undefined &&
    end !== undefined
  ) {
    pushRange(ranges, start, end);
    return;
  }
  for (const child of node.children ?? []) collectProtectedMarkdownRanges(child, ranges);
}

// Explicit links, code, and HTML own their text. A link node whose source starts with the
// URL itself is only the parser's view of a bare URL, so it does not count.
function collectExplicitMarkdownRanges(text: string, node: MarkdownNode, ranges: TextRange[]) {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (start !== undefined && end !== undefined) {
    const isExplicit = node.type === "link"
      ? text[start] === "[" || text[start] === "<"
      : node.type === "html" || PROTECTED_MARKDOWN_NODE_TYPES.has(node.type);
    if (isExplicit) {
      pushRange(ranges, start, end);
      return;
    }
  }
  for (const child of node.children ?? []) collectExplicitMarkdownRanges(text, child, ranges);
}

function collectBarePrUrlLinks(text: string, root: MarkdownNode) {
  const links: TextReplacement[] = [];
  const explicitRanges: TextRange[] = [];
  collectExplicitMarkdownRanges(text, root, explicitRanges);
  const explicit = mergeRanges(explicitRanges);
  // Scan only between explicit ranges, so a link target cannot swallow the URL after it.
  const bareUrlStarts = new Set<number>();
  let gapStart = 0;
  for (const { start, end } of [...explicit, { start: text.length, end: text.length }]) {
    const bareUrls: TextRange[] = [];
    collectBareUrlRanges(text.slice(gapStart, start), bareUrls);
    for (const range of bareUrls) bareUrlStarts.add(gapStart + range.start);
    gapStart = end;
  }
  let explicitIndex = 0;
  for (const match of text.matchAll(PR_URL_PATTERN)) {
    const [url, repo, number] = match;
    const start = match.index;
    const end = start + url.length;
    while (explicitIndex < explicit.length && explicit[explicitIndex].end <= start) explicitIndex += 1;
    if (explicitIndex < explicit.length && explicit[explicitIndex].start < end) continue;
    // A URL that starts inside another bare URL is part of that URL, such as a query value.
    if (!bareUrlStarts.has(start)) continue;
    if (UNSAFE_PR_URL_PREFIX_PATTERN.test(text.slice(Math.max(0, start - 2), start))) continue;
    if (!PR_URL_TAIL_PATTERN.test(text.slice(end, bareUrlTailEnd(text, end)))) continue;
    links.push({ start, end, value: `[${repo}#${number}](${url})` });
  }
  return links;
}

function bareUrlTailEnd(text: string, start: number) {
  let position = start;
  while (position < text.length && !/[\s<|]/.test(text[position])) position += 1;
  return position;
}

function rewriteBarePrUrls(text: string) {
  if (!POSSIBLE_PR_URL_PATTERN.test(text)) return text;
  let rewritten = "";
  let cursor = 0;
  for (const link of collectBarePrUrlLinks(text, parseMarkdown(text) as unknown as MarkdownNode)) {
    rewritten += text.slice(cursor, link.start) + link.value;
    cursor = link.end;
  }
  return rewritten + text.slice(cursor);
}

function mergeRanges(ranges: TextRange[]) {
  const sorted = ranges
    .filter((range) => range.end > range.start)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: TextRange[] = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function isAsciiLetter(character: string | undefined) {
  return character !== undefined && /[A-Za-z]/.test(character);
}

function isSchemeCharacter(character: string | undefined) {
  return character !== undefined && /[A-Za-z0-9+.-]/.test(character);
}

function schemeLengthAt(text: string, start: number, end: number) {
  if (!isAsciiLetter(text[start])) return 0;
  let position = start + 1;
  while (position < end && isSchemeCharacter(text[position])) position += 1;
  return text[position] === ":" ? position - start + 1 : 0;
}

function isBareUrlCharacter(character: string | undefined) {
  if (character === undefined || /\s/.test(character)) return false;
  if (character.charCodeAt(0) > 0x7f) return true;
  return BARE_URL_ASCII_CHARACTERS.has(character);
}

function bareUrlLengthAt(text: string, start: number, end: number) {
  const schemeLength = schemeLengthAt(text, start, end);
  if (schemeLength === 0) return 0;
  const contentStart = start + schemeLength;
  const hasSlashes = text.startsWith("//", contentStart);
  if (!hasSlashes) {
    const scheme = text.slice(start, contentStart - 1).toLowerCase();
    if (!SLASHLESS_URL_SCHEMES.has(scheme)) return 0;
  }
  let position = contentStart + (hasSlashes ? 2 : 0);
  const firstUrlCharacter = position;
  while (position < end && isBareUrlCharacter(text[position])) {
    position += 1;
  }
  return position > firstUrlCharacter ? position - start : 0;
}

function collectBareUrlRanges(text: string, ranges: TextRange[]) {
  let position = 0;
  while (position < text.length) {
    if (isAsciiLetter(text[position])) {
      const urlLength = bareUrlLengthAt(text, position, text.length);
      if (urlLength > 0) {
        pushRange(ranges, position, position + urlLength);
        position += urlLength;
        continue;
      }
      while (position < text.length && isSchemeCharacter(text[position])) position += 1;
      continue;
    }
    position += 1;
  }
}

function protectedMarkdownRanges(text: string) {
  const ranges: TextRange[] = [];
  collectProtectedMarkdownRanges(parseMarkdown(text) as unknown as MarkdownNode, ranges);
  collectBareUrlRanges(text, ranges);
  return mergeRanges(ranges);
}

export function autolinkPrRefs(original: string): string {
  try {
    if (!original) return original;
    // Link pasted URLs first, so the reference pass sees them as links and a second run changes nothing.
    const text = rewriteBarePrUrls(original);
    if (!POSSIBLE_PR_REF_PATTERN.test(text)) return text;
    const ranges = protectedMarkdownRanges(text);
    if (ranges.length === 0) return rewriteBarePrRefs(text);

    let rewritten = "";
    let cursor = 0;
    for (const range of ranges) {
      rewritten += rewriteBarePrRefs(text.slice(cursor, range.start));
      rewritten += text.slice(range.start, range.end);
      cursor = range.end;
    }
    rewritten += rewriteBarePrRefs(text.slice(cursor));
    return rewritten;
  } catch {
    return original;
  }
}

function unicodeCodePointLength(text: string) {
  let length = 0;
  for (const _character of text) length += 1;
  return length;
}

export function sliceUtf16WholeCharacters(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 0) return "";
  const last = text.charCodeAt(maxLength - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? maxLength - 1 : maxLength;
  return text.slice(0, end);
}

export function autolinkPrRefsWithinLimit(
  text: string,
  maxLength: number,
  lengthMode: "unicode-code-points" | "utf16" = "unicode-code-points",
): string {
  const rewritten = autolinkPrRefs(text);
  const rewrittenLength = lengthMode === "utf16"
    ? rewritten.length
    : unicodeCodePointLength(rewritten);
  return rewrittenLength > maxLength ? text : rewritten;
}

export function hasAgentOnlyAuthorship(
  authorAgentId: unknown,
  authorUserId?: unknown,
): boolean {
  return (
    typeof authorAgentId === "string" &&
    authorAgentId.length > 0 &&
    (authorUserId === null || authorUserId === undefined || authorUserId === "")
  );
}

export function autolinkPrRefsForAgent<T>(
  text: T,
  authorAgentId: unknown,
  authorUserId?: unknown,
  maxLength?: number,
): T {
  if (typeof text !== "string" || !hasAgentOnlyAuthorship(authorAgentId, authorUserId)) {
    return text;
  }
  const rewritten = maxLength === undefined
    ? autolinkPrRefs(text)
    : autolinkPrRefsWithinLimit(text, maxLength);
  return rewritten as T;
}
