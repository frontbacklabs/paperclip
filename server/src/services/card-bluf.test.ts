import { describe, expect, it } from "vitest";
import {
  cardBlufMarkdown,
  effectiveCardBlufAddresseeUserId,
  hasCardBluf,
  hasRequiredCardBluf,
} from "./card-bluf.js";

const validBluf =
  "- **LOE:** x\n" +
  "- **Task:** y\n" +
  "- **Need from you:** z\n" +
  "- **Why:** w";

function withoutLine(label: string) {
  return validBluf
    .split("\n")
    .filter((line) => !line.includes(`**${label}:**`))
    .join("\n");
}

describe("hasCardBluf", () => {
  it("accepts card.py's exact output with details below it", () => {
    expect(hasCardBluf(`${validBluf}\n\nDetails...`)).toBe(true);
  });

  it.each([
    ["without bullets", validBluf.replaceAll("- **", "**")],
    ["with star bullets", validBluf.replaceAll("- **", "* **")],
    ["with leading blank lines and whitespace", ` \n\t\n${validBluf}`],
    ["with CRLF line endings", `${validBluf.replaceAll("\n", "\r\n")}\r\n\r\nDetails...`],
  ])("accepts %s", (_name, markdown) => {
    expect(hasCardBluf(markdown)).toBe(true);
  });

  it.each(["LOE", "Task", "Need from you", "Why"])("rejects a missing %s line", (label) => {
    expect(hasCardBluf(withoutLine(label))).toBe(false);
  });

  it("rejects out-of-order lines", () => {
    expect(hasCardBluf(
      "- **Task:** y\n" +
      "- **LOE:** x\n" +
      "- **Need from you:** z\n" +
      "- **Why:** w",
    )).toBe(false);
  });

  it("rejects text before the BLUF", () => {
    expect(hasCardBluf(`Details first.\n${validBluf}`)).toBe(false);
  });

  it("preserves dotall field and Python whitespace semantics", () => {
    expect(hasCardBluf(
      "**LOE:** first line\nsecond LOE line\n" +
      "**Task:** y\n" +
      "**Need from you:** z\n" +
      "**Why:** w",
    )).toBe(true);
    expect(hasCardBluf(`\x85${validBluf}`)).toBe(true);
    expect(hasCardBluf(`\ufeff${validBluf}`)).toBe(false);
  });

  it.each([
    ["LOE", "- **LOE:**\n- **Task:** y\n- **Need from you:** z\n- **Why:** w"],
    ["LOE with CRLF", "- **LOE:**\r\n- **Task:** y\r\n- **Need from you:** z\r\n- **Why:** w"],
    ["Task", "- **LOE:** x\n- **Task:**\n- **Need from you:** z\n- **Why:** w"],
    ["Need from you", "- **LOE:** x\n- **Task:** y\n- **Need from you:**\n- **Why:** w"],
    ["Why", "- **LOE:** x\n- **Task:** y\n- **Need from you:** z\n- **Why:**"],
  ])("rejects an empty %s field", (_label, markdown) => {
    expect(hasCardBluf(markdown)).toBe(false);
  });

  it.each([
    ["empty", ""],
    ["null", null],
    ["undefined", undefined],
  ])("rejects %s markdown", (_name, markdown) => {
    expect(hasCardBluf(markdown)).toBe(false);
  });

  it("scans hostile dotall input without regex backtracking", () => {
    const hostile =
      `- **LOE:** ${"x\n".repeat(20_000)}` +
      `- **Task:** ${"y\n".repeat(20_000)}` +
      "- **Need from you:** z\n" +
      "- **Why:**";
    expect(hasCardBluf(hostile)).toBe(false);
  });
});

describe("cardBlufMarkdown", () => {
  it("reads detailsMarkdown for confirmation-style card kinds", () => {
    for (const kind of ["request_confirmation", "request_checkbox_confirmation", "request_item_verdicts"]) {
      expect(cardBlufMarkdown(kind, { detailsMarkdown: validBluf })).toBe(validBluf);
    }
  });

  it("reads the question-set description for ask_user_questions", () => {
    expect(cardBlufMarkdown("ask_user_questions", {
      questionSet: { description: validBluf },
    })).toBe(validBluf);
  });

  it("treats card kinds without their markdown field as missing", () => {
    expect(cardBlufMarkdown("request_confirmation", { prompt: "Proceed?" })).toBeNull();
    expect(cardBlufMarkdown("ask_user_questions", { questions: [] })).toBeNull();
  });
});

describe("hasRequiredCardBluf", () => {
  const person = { addresseeUserId: "paperclip-id:person" };

  it("requires the BLUF for person-addressed confirmation cards", () => {
    expect(hasRequiredCardBluf({
      kind: "request_confirmation",
      ...person,
      payload: { detailsMarkdown: validBluf },
    })).toBe(true);
    expect(hasRequiredCardBluf({
      kind: "request_confirmation",
      ...person,
      payload: { detailsMarkdown: "Details first." },
    })).toBe(false);
  });

  it("requires the BLUF in questionSet.description for person-addressed questions", () => {
    expect(hasRequiredCardBluf({
      kind: "ask_user_questions",
      ...person,
      payload: { questionSet: { description: validBluf } },
    })).toBe(true);
    expect(hasRequiredCardBluf({
      kind: "ask_user_questions",
      ...person,
      payload: { questionSet: { description: "Details first." } },
    })).toBe(false);
  });

  it("does not require the BLUF for non-card kinds or cards without a person addressee", () => {
    expect(hasRequiredCardBluf({ kind: "suggest_tasks", ...person, payload: {} })).toBe(true);
    expect(hasRequiredCardBluf({ kind: "request_confirmation", payload: {} })).toBe(true);
    expect(hasRequiredCardBluf({
      kind: "request_confirmation",
      addresseeAgentId: "agent-id",
      payload: {},
    })).toBe(true);
  });

  it("uses the same chat-owner default as interaction creation", () => {
    const input = { kind: "ask_user_questions", payload: {} };
    const issue = { conversationAgentId: "agent-id", conversationUserId: "paperclip-id:owner" };
    expect(effectiveCardBlufAddresseeUserId(input, issue)).toBe("paperclip-id:owner");
    expect(hasRequiredCardBluf(input, issue)).toBe(false);
    expect(hasRequiredCardBluf({ ...input, addresseeAgentId: "other-agent" }, issue)).toBe(true);
  });
});
