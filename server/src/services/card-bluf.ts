export const CARD_BLUF_ERROR_CODE = "card_bluf_required";

export const CARD_BLUF_ERROR_MESSAGE =
  "Cards addressed to a person must open their markdown field (detailsMarkdown / questionSet.description) with four lines: " +
  "**LOE:** ..., **Task:** ..., **Need from you:** ..., **Why:** ... " +
  "Build the card with the paperclip skill's scripts/card.py (--loe --task --need --why), which adds them.";

// Mirrors the card.py BLUF_RE acceptance semantics: anchored at the start of
// the string, with dotall fields. This is a scanner rather than that regex so
// untrusted card markdown cannot trigger excessive regex backtracking in the
// API process. CRLF is normalized before matching so a carriage return cannot
// count as an otherwise empty field's content.
// Python's Unicode \s set, which differs slightly from JavaScript's \s
// (notably U+001C-U+001F and U+0085 in Python, U+FEFF in JavaScript).
function pythonWhitespaceAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return (
    (code >= 0x09 && code <= 0x0d) ||
    (code >= 0x1c && code <= 0x20) ||
    code === 0x85 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function nextNonWhitespaceIndexes(text: string): number[] {
  const indexes = new Array<number>(text.length + 1).fill(text.length);
  let next = text.length;
  for (let index = text.length - 1; index >= 0; index -= 1) {
    if (pythonWhitespaceAt(text, index)) {
      indexes[index] = next;
    } else {
      indexes[index] = index;
      next = index;
    }
  }
  return indexes;
}

function labelEndAfterOptionalBullet(
  text: string,
  nextNonWhitespace: readonly number[],
  position: number,
  label: string,
): number | null {
  if (text.startsWith(label, position)) return position + label.length;
  const bullet = text.charAt(position);
  if (bullet !== "-" && bullet !== "*") return null;
  const cursor = nextNonWhitespace[position + 1] ?? text.length;
  return text.startsWith(label, cursor) ? cursor + label.length : null;
}

function nextLabelEnd(
  text: string,
  nextNonWhitespace: readonly number[],
  contentStart: number,
  label: string,
): number | null {
  for (
    let newlineIndex = text.indexOf("\n", contentStart);
    newlineIndex !== -1;
    newlineIndex = text.indexOf("\n", newlineIndex + 1)
  ) {
    // The dotall field before the separator must contain at least one
    // character. A newline can be that character only when a later newline is
    // the separator.
    if (newlineIndex <= contentStart) continue;
    const labelEnd = labelEndAfterOptionalBullet(text, nextNonWhitespace, newlineIndex + 1, label);
    if (labelEnd !== null) return labelEnd;
  }
  return null;
}

function hasCardBlufNormalized(text: string): boolean {
  const nextNonWhitespace = nextNonWhitespaceIndexes(text);
  const cursor = nextNonWhitespace[0] ?? text.length;
  const loeEnd = labelEndAfterOptionalBullet(text, nextNonWhitespace, cursor, "**LOE:**");
  if (loeEnd === null) return false;
  const taskEnd = nextLabelEnd(text, nextNonWhitespace, loeEnd, "**Task:**");
  if (taskEnd === null) return false;
  const needEnd = nextLabelEnd(text, nextNonWhitespace, taskEnd, "**Need from you:**");
  if (needEnd === null) return false;
  const whyEnd = nextLabelEnd(text, nextNonWhitespace, needEnd, "**Why:**");
  return whyEnd !== null && whyEnd < text.length;
}

const HUMAN_CARD_KINDS = new Set([
  "request_confirmation",
  "request_checkbox_confirmation",
  "ask_user_questions",
  "request_item_verdicts",
]);

type UnknownRecord = Record<string, unknown>;

export type CardBlufInput = {
  kind?: unknown;
  addresseeAgentId?: unknown;
  addresseeUserId?: unknown;
  payload?: unknown;
};

export type CardBlufIssueContext = {
  conversationAgentId?: unknown;
  conversationUserId?: unknown;
};

function asRecord(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function hasCardBluf(text: string | null | undefined): boolean {
  return typeof text === "string" && hasCardBlufNormalized(text.replace(/\r\n/g, "\n"));
}

export function cardBlufMarkdown(kind: unknown, payload: unknown): string | null {
  const body = asRecord(payload);
  if (!body) return null;
  if (
    kind === "request_confirmation" ||
    kind === "request_checkbox_confirmation" ||
    kind === "request_item_verdicts"
  ) {
    return typeof body.detailsMarkdown === "string" ? body.detailsMarkdown : null;
  }
  if (kind === "ask_user_questions") {
    const questionSet = asRecord(body.questionSet);
    return typeof questionSet?.description === "string" ? questionSet.description : null;
  }
  return null;
}

export function effectiveCardBlufAddresseeUserId(
  input: CardBlufInput,
  issue?: CardBlufIssueContext,
): string | null {
  if (
    input.kind === "ask_user_questions" &&
    !nonEmptyString(input.addresseeAgentId) &&
    nonEmptyString(issue?.conversationAgentId) &&
    nonEmptyString(issue?.conversationUserId)
  ) {
    return nonEmptyString(issue?.conversationUserId);
  }
  return nonEmptyString(input.addresseeUserId);
}

export function hasRequiredCardBluf(
  input: CardBlufInput,
  issue?: CardBlufIssueContext,
): boolean {
  if (typeof input.kind !== "string" || !HUMAN_CARD_KINDS.has(input.kind)) return true;
  if (!effectiveCardBlufAddresseeUserId(input, issue)) return true;
  return hasCardBluf(cardBlufMarkdown(input.kind, input.payload));
}
