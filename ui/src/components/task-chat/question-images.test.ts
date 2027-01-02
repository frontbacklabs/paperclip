import { askUserQuestionsAnswerSchema } from "@paperclipai/shared";
import { describe, expect, it, vi } from "vitest";
import { questionImages } from "./question-images";

const attachment = `/api/attachments/${crypto.randomUUID()}/content`;
const inline = (size: number) => `data:image/png;base64,${btoa("x".repeat(size))}`;

describe("question images", () => {
  it("uploads rich clipboard images before validating the written answer", async () => {
    const size = 76_000;
    const text = "a".repeat(18);
    const upload = vi.fn(async (file: File) => {
      expect(file.size).toBe(size);
      expect(file.type).toBe("image/png");
      return attachment;
    });
    const prepared = await questionImages("mixed").prepare(`${text} ![](${inline(size)})`, upload);
    expect(askUserQuestionsAnswerSchema.shape.otherText.safeParse(prepared).success).toBe(true);
    expect(upload.mock.calls.length).toBe(1);
    expect(prepared === `${text} ![](${attachment})`).toBe(true);
  });

  it("keeps dimensions, duplicates, links and literal examples intact", async () => {
    const src = inline(32);
    const upload = vi.fn(async () => attachment);
    const markup = (url: string) => `<img width="12" src="${url}" />\n\n![alt](${url})`;
    const literal = `\n\n[link](${src}) \`![](${src})\`\n\n\`\`\`\n${markup(src)}\n\`\`\``;
    const prepared = await questionImages("small").prepare(markup(src) + literal, upload);
    expect(prepared === markup(attachment) + literal).toBe(true);
    expect(upload.mock.calls.length).toBe(1);
  });

  it("keeps the draft retryable when the attachment is rejected", async () => {
    const images = questionImages("retry");
    const draft = `![](${inline(64)})`;
    const submit = vi.fn();
    const upload = vi.fn().mockRejectedValueOnce(new Error("Attachment too large")).mockResolvedValue(attachment);
    const send = () => images.send(() => images.prepare(draft, upload), submit);
    await expect(send()).rejects.toThrow("Attachment too large");
    expect(submit.mock.calls.length).toBe(0);
    await send();
    expect(submit.mock.calls[0]?.[0] === `![](${attachment})`).toBe(true);
  });

  it("stops before submission if an image cannot become an attachment", async () => {
    const images = questionImages("invalid");
    const draft = `![](${inline(32)})`;
    await expect(images.prepare(draft)).rejects.toThrow("unavailable");
    await expect(images.prepare(draft, async () => inline(32))).rejects.toThrow("attachment link");
    const upload = vi.fn();
    await expect(images.prepare("![](data:image/png;base64,%)", upload)).rejects.toThrow("attach the image file");
    expect(upload.mock.calls.length).toBe(0);
  });
});
