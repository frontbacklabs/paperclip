import { SlackFormatConverter } from "@chat-adapter/slack";
import { stringifyMarkdown, type AdapterPostableMessage } from "chat";

const BARE_WORD_AT_RE = /(?<![<\w])@(?=[\p{L}\p{N}_])(?![UW][A-Z0-9]{7,}(?!\w))/gu;
const HELD_AT = "@\uE000";

/** The base converter turns every bare `@word` into a dead `<@word>`. Only real Slack ids may become mentions. */
export class PaperclipSlackFormatConverter extends SlackFormatConverter {
  private keepBareWords(message: AdapterPostableMessage): AdapterPostableMessage {
    const hold = (text: string) => text.replace(BARE_WORD_AT_RE, HELD_AT);
    if (typeof message === "string") return hold(message);
    if ("raw" in message) return { ...message, raw: hold(message.raw) };
    if ("markdown" in message) return { ...message, markdown: hold(message.markdown) };
    if ("ast" in message) return { markdown: hold(stringifyMarkdown(message.ast)) };
    return message;
  }

  override toSlackPayload(message: AdapterPostableMessage) {
    const payload = super.toSlackPayload(this.keepBareWords(message));
    return Object.fromEntries(
      Object.entries(payload).map(([key, text]) => [key, text.replaceAll(HELD_AT, "@")]),
    ) as typeof payload;
  }

  override toResponseUrlText(message: AdapterPostableMessage) {
    return super.toResponseUrlText(this.keepBareWords(message)).replaceAll(HELD_AT, "@");
  }
}
