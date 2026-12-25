import { randomUUID } from "node:crypto";
import { cardToBlockKit, type SlackFormatConverter } from "@chat-adapter/slack";
import { ConsoleLogger, type ChatInstance } from "chat";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chatEndpoints, chatExternalPrincipals, chatIdentityLinks, createDb, heartbeatRunEvents, issueThreadInteractions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { chatReplyLineageFixture } from "../../../__tests__/helpers/chat-reply-lineage.js";
import { projectSafeChatPublication, projectSafeChatPublicationText } from "../../chat-publication-projection.js";
import { nativePublicationTextFits } from "../../chat-publication-text-parts.js";
import { CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON } from "../../heartbeat-run-summary.js";
import { publicNativeChatProgressText } from "../../safe-native-chat-progress.js";
import { PaperclipSlackAdapter } from "./adapter.js";
import { slackPublicationCard } from "./cards.js";
import { renderSlackMentions, resolveSlackMentions } from "./outgoing-mentions.js";

const slackIds = new Map([["user-linked", "U0LINKED01"]]);
const publish = (text: string) => projectSafeChatPublicationText(renderSlackMentions(text, slackIds));

function wireAdapter() {
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const record = (method: string) => vi.fn(async (args: Record<string, unknown>) => {
    calls.push({ method, args });
    return { ok: true, ts: "1740000002.1", channel: "C123", message: { ts: "1740000002.1" } };
  });
  class Candidate extends PaperclipSlackAdapter {
    constructor() {
      super({ botToken: "xoxb-synthetic", signingSecret: "synthetic", userName: "test-bot", logger: new ConsoleLogger("silent") });
      this.chat = { getState: () => ({ get: async () => null, set: async () => undefined, getList: async () => [] }) } as unknown as ChatInstance;
      const client = this._client as unknown as { chat: Record<string, unknown> };
      client.chat.postMessage = record("post");
      client.chat.update = record("update");
    }
  }
  return { adapter: new Candidate(), calls };
}

const cases: Array<[string, string, string]> = [
  ["linked person", "[@Ryan](user://user-linked) please look", "<@U0LINKED01> please look"],
  ["unlinked person", "[@Sam Lee](user://user-other) please look", "Sam Lee please look"],
  ["agent with a two-word name", "Asked [@Backend Engineer](agent://agent-1?i=bot) today", "Asked Backend Engineer today"],
  ["existing Slack mention", "<@U0B8YBP1TAR> please look", "<@U0B8YBP1TAR> please look"],
  ["bare word", "ping @someone about @types/node", "ping @someone about @types/node"],
  ["literal in code", "use `<@Ryan>` or `@Ryan`, mail a@example.com", "use `<@Ryan>` or `@Ryan`, mail a@example.com"],
  ["bare Slack id", "ping @U0B8YBP1TAR", "ping <@U0B8YBP1TAR>"],
  ["broadcast words", "@channel @here <!everyone>", "@\u200bchannel @\u200bhere @\u200beveryone"],
  ["inline code", "run `@Ryan` for [@Ryan](user://user-linked)", "run `@Ryan` for <@U0LINKED01>"],
  ["fenced code", "```\n@Ryan\n```\n[@Ryan](user://user-linked)", "```\n@Ryan\n```\n<@U0LINKED01>"],
];

describe("outgoing Slack mentions on the pinned adapter", () => {
  it.each(cases)("sends a %s in posts and edits", async (_name, input, expected) => {
    const { adapter, calls } = wireAdapter();
    const markdown = publish(input);
    await adapter.postMessage("slack:C123:1740000001.1", { markdown });
    await adapter.editMessage("slack:C123:1740000001.1", "1740000002.1", { markdown });
    expect(calls.map(({ method, args }) => [method, args.markdown_text])).toEqual([["post", expected], ["update", expected]]);
  });

  it.each(cases)("never invents a mention for a %s on a response URL", (_name, input) => {
    const { formatConverter } = wireAdapter().adapter as unknown as { formatConverter: SlackFormatConverter };
    const text = formatConverter.toResponseUrlText({ markdown: publish(input) });
    for (const [mention] of text.matchAll(/<@[^>]*>/g)) if (!input.includes(mention)) expect(mention).toMatch(/^<@U[A-Z0-9]+>$/);
    if (input.includes("user-linked")) expect(text).toContain("<@U0LINKED01>");
  });

  it("renders mentions in card text", () => {
    const body = renderSlackMentions("[@Ryan](user://user-linked) and [@Backend Engineer](agent://agent-1)", slackIds);
    const payload = projectSafeChatPublication({
      classification: "external", source: "issue_interaction", text: body,
      interaction: { id: "interaction-1", card: { kind: "confirmation", title: "Approve?", body } },
    });
    expect(JSON.stringify(cardToBlockKit(slackPublicationCard(payload)!))).toContain("<@U0LINKED01> and Backend Engineer");
  });

  it("replaces only the link itself", () => {
    expect(renderSlackMentions("Ask [the on-call lead: [@Ryan](user://user-linked)] to approve.", slackIds))
      .toBe("Ask [the on-call lead: <@U0LINKED01>] to approve.");
  });

  it("keeps a mention whole at every card section boundary", () => {
    const body = `${"a".repeat(1_995)}<@U0LINKED01>${"b".repeat(29_990)}<@U0LINKED01> end`;
    const card = slackPublicationCard({ version: 1, text: body, interactionId: "interaction-1", card: { kind: "confirmation", title: "Approve?", body, actions: [] } } as never)!;
    const sections = card.children.flatMap(child => "content" in child && typeof child.content === "string" ? [child.content] : []);
    expect(sections.length).toBeGreaterThan(16);
    for (const section of sections) expect(section.replaceAll("<@U0LINKED01>", "")).not.toMatch(/[<>]/);
    expect(sections.join("").match(/<@U0LINKED01>/g)).toHaveLength(1);
  });

  it("does not drop a progress note because a mention token is longer than the name", () => {
    const text = `${"a".repeat(390)} <@U0LINKED01>.`;
    const payload = { prpEvent: { schema: "paperclip.prp.event.v1", eventType: "item.completed", runId: "run-1", payload: { kind: "agentMessage", channel: "progress", text } } };
    expect(publicNativeChatProgressText("item.completed", payload, "run-1")).toBe(text);
  });

  it.each([
    ["a large code block", "```\n" + "log line\n\n".repeat(1_000) + "```"],
    ["an indented code block", "  ```\n" + "  log line\n\n".repeat(900) + "  ```"],
    ["another large paragraph", "b".repeat(12_000) + "\n\nDone."],
  ])("keeps a mention in a long reply with %s", (_name, block) => {
    const text = "[@Ryan](user://user-linked) " + "a".repeat(7_000) + "\n\n" + block + "\n\n[@Ryan](user://user-linked)";
    expect(renderSlackMentions(text, slackIds)).toBe(text.replaceAll("[@Ryan](user://user-linked)", "<@U0LINKED01>"));
  });

  it.each([
    ["a nested list", "- item\n\n  - nested\n\n        ```\n\n        [@Ryan](user://user-linked)\n        ```\n"],
    ["a list item", "- item\n\n  more\n\n      [@Ryan](user://user-linked)\n"],
    ["a pre block", "<pre>\n  first line\n\n  [@Ryan](user://user-linked)\n  </pre>\n"],
  ])("leaves a code sample in %s alone in a long reply", (_name, sample) => {
    const text = "a".repeat(15_960) + "\n\n" + sample + "\n" + "b".repeat(4_000);
    expect(renderSlackMentions(text, slackIds)).toBe(text);
  });

  it("keeps a mention after an HTML comment that holds a fence in a long reply", () => {
    const text = "a".repeat(15_300) + "\n\n<!--\nnote\n\n  ```\n-->\n\n[@Ryan](user://user-linked) " + "b".repeat(2_000);
    expect(renderSlackMentions(text, slackIds)).toBe(text.replace("[@Ryan](user://user-linked)", "<@U0LINKED01>"));
  });

  it("sends plain names in text longer than any agent reply", () => {
    const published = publish("[@Ryan](user://user-linked) " + "a ".repeat(12_000));
    expect(published).toContain("Ryan");
    expect(published).not.toMatch(/<@|user:/);
  });

  it("measures a reply the way it is sent, so bare words do not force a split", () => {
    const handles = "@types/node ".repeat(200);
    const text = handles + "a".repeat(12_000 - handles.length);
    expect(nativePublicationTextFits("slack", text)).toBe(true);
    expect(nativePublicationTextFits("slack", text + "a")).toBe(false);
  });

  it("leaves links inside code alone and stays bounded on hostile text", () => {
    for (const code of ["`[@Ryan](user://user-linked)`", "``a ` [@Ryan](user://user-linked)``", "~~~\n[@Ryan](user://user-linked)\n~~~", "```md\n[@Ryan](user://user-linked)\n",
      "Syntax:\n\n    [@Ryan](user://user-linked)", "- item\n\n  ```\n\n  [@Ryan](user://user-linked)\n  ```"])
      expect(renderSlackMentions(code, slackIds)).toBe(code);
    expect(renderSlackMentions("a ` stray\n\n[@Ryan](user://user-linked) ` end", slackIds)).toContain("<@U0LINKED01>");
    const started = performance.now();
    const runs = Array.from({ length: 1_200 }, (_, index) => "`".repeat(index + 1)).join(" ");
    renderSlackMentions("[@Ryan](user://user-linked) " + runs, slackIds);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("Slack mention identity lookup", () => {
  let db: ReturnType<typeof createDb>;
  let issueService: typeof import("../../issues.js").issueService;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("slack-outgoing-mentions-");
    db = createDb(temporary.connectionString);
    ({ issueService } = await import("../../issues.js"));
  }, 90_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function fixture(workspace = "T0ONE") {
    const base = await chatReplyLineageFixture(db, 1);
    await db.update(chatEndpoints).set({ providerAccountId: workspace }).where(eq(chatEndpoints.id, base.endpoint.id));
    const link = async (userId: string, slackId: string, options: { workspace?: string; status?: "linked" | "pending"; revokedAt?: Date } = {}) => {
      const [principal] = await db.insert(chatExternalPrincipals).values({
        companyId: base.companyId, provider: "slack", providerAccountId: options.workspace ?? workspace, externalId: slackId,
      }).returning();
      await db.insert(chatIdentityLinks).values({
        companyId: base.companyId, endpointId: base.endpoint.id, principalId: principal!.id,
        paperclipUserId: userId, status: options.status ?? "linked", revokedAt: options.revokedAt,
      });
    };
    const resolve = (text: string) => resolveSlackMentions(db, { companyId: base.companyId, endpointId: base.endpoint.id }, text);
    return { ...base, link, resolve };
  }
  const mention = (userId: string) => `[@Ryan](user://${userId})`;

  it("uses only one confirmed link from the same company and workspace", async () => {
    const own = await fixture();
    const other = await fixture();
    const id = () => `user-${randomUUID()}`;
    const [linked, pending, revoked, elsewhere, foreign, twice] = [id(), id(), id(), id(), id(), id()];
    await own.link(linked, "U0LINKED01");
    await own.link(pending, "U0PENDING1", { status: "pending" });
    await own.link(revoked, "U0REVOKED1", { revokedAt: new Date() });
    await own.link(elsewhere, "U0ELSEWHR1", { workspace: "T0TWO" });
    await other.link(foreign, "U0FOREIGN1");
    await own.link(twice, "U0TWICE001");
    await own.link(twice, "U0TWICE002");
    expect(await own.resolve(mention(linked))).toBe("<@U0LINKED01>");
    for (const userId of [pending, revoked, elsewhere, foreign, twice]) expect(await own.resolve(mention(userId))).toBe("Ryan");
  });

  it("keeps the text of other chat providers unchanged", async () => {
    const own = await fixture();
    await own.link("user-1", "U0LINKED01");
    await db.update(chatEndpoints).set({ provider: "telegram" }).where(eq(chatEndpoints.id, own.endpoint.id));
    expect(await own.resolve(mention("user-1"))).toBe(mention("user-1"));
  });

  it("stores a real mention when an agent replies on a Slack task", async () => {
    const { chatPublications } = await import("@paperclipai/db");
    const own = await fixture();
    await own.link("user-1", "U0LINKED01");
    const comment = await issueService(db).addComment(
      own.issueId, `${mention("user-1")} done`, { agentId: own.agentId, runId: own.root.id },
      { authorType: "agent", authorizationReason: CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON },
    );
    const rows = await db.select().from(chatPublications).where(eq(chatPublications.commentId, comment.id));
    expect(rows.map(row => row.payload.text)).toEqual(["<@U0LINKED01> done"]);
    expect(comment.body).toContain("user://user-1");
  });

  it("stores a real mention in a pending card body and a plain name in its title", async () => {
    const { enqueueIssueInteractionChatPublications } = await import("../../chat-interaction-publications.js");
    const own = await fixture();
    await own.link("user-1", "U0LINKED01");
    const [interaction] = await db.insert(issueThreadInteractions).values({
      companyId: own.companyId, issueId: own.issueId, sourceRunId: own.root.id, createdByAgentId: own.agentId,
      kind: "request_confirmation", status: "pending",
      payload: { version: 1, prompt: `Can ${mention("user-1")} approve?`, detailsMarkdown: `Over to ${mention("user-1")}` } as never,
    }).returning();
    const [row] = await enqueueIssueInteractionChatPublications(db, interaction as never);
    expect(row!.payload.card).toMatchObject({ title: "Can Ryan approve?", body: expect.stringContaining("Over to <@U0LINKED01>") });
    expect(row!.payload.text).toContain("Can <@U0LINKED01> approve?");
  });

  it("resolves a mention in a public progress note", async () => {
    const { slackNativeProgressPolicy } = await import("./native-progress.js");
    const own = await fixture();
    await own.link("user-1", "U0LINKED01");
    await db.insert(heartbeatRunEvents).values({
      companyId: own.companyId, runId: own.root.id, agentId: own.agentId, seq: 1, eventType: "item.completed",
      payload: { prpEvent: { schema: "paperclip.prp.event.v1", eventType: "item.completed", runId: own.root.id,
        payload: { kind: "agentMessage", channel: "progress", text: `Asking ${mention("user-1")} now.` } } },
    });
    const note = await slackNativeProgressPolicy.latestPublicNote(db, { companyId: own.companyId, endpointId: own.endpoint.id, runId: own.root.id });
    expect(note?.text).toBe("Asking <@U0LINKED01> now.");
    await db.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.companyId, own.companyId));
  });
});
