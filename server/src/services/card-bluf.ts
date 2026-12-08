export const CARD_BLUF_ERROR_CODE = "card_bluf_required";

export const CARD_BLUF_ERROR_MESSAGE =
  "Cards addressed to a person must open their markdown field (detailsMarkdown / questionSet.description) with four lines: " +
  "**LOE:** ..., **Task:** ..., **Need from you:** ..., **Why:** ... " +
  "Build the card with the paperclip skill's scripts/card.py (--loe --task --need --why), which adds them.";

// Mirrors the card.py BLUF_RE: anchored at the start of the string, with
// dotall semantics. CRLF is normalized before matching so a carriage return
// cannot count as an otherwise empty field's content.
const CARD_BLUF_RE = /^\s*(?:[-*]\s*)?\*\*LOE:\*\*.+\n(?:[-*]\s*)?\*\*Task:\*\*.+\n(?:[-*]\s*)?\*\*Need from you:\*\*.+\n(?:[-*]\s*)?\*\*Why:\*\*.+/s;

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
  return typeof text === "string" && CARD_BLUF_RE.test(text.replace(/\r\n/g, "\n"));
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
