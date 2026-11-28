import { test } from "node:test";
import assert from "node:assert/strict";
import { addTurn, contextTokens, estimateTokens, IMAGE_TOKENS, newCanvas, type HistoryMessage } from "../shared/graph";
import { withFiles } from "../shared/files";
import {
  DEFAULT_TRANSCRIBER,
  parseTranscriber,
  setTranscript,
  TRUNCATED_TRANSCRIPT,
  transcribes,
  untranscribed,
  validTranscriberPreference,
  withSavedTranscripts,
  withTranscripts,
} from "../shared/transcripts";
import type { ImageRef, Transcript } from "../shared/types";

const read = (text: string, extra: Partial<Transcript> = {}): Transcript => ({ text, provider: "deepseek", model: "deepseek-flash", label: "DeepSeek Flash", ...extra });
const photo = (id: string, transcript?: Transcript): ImageRef => ({ id, mime: "image/png", width: 10, height: 10, ...(transcript ? { transcript } : {}) });
const page = (id: string, n: number, transcript?: Transcript): ImageRef => ({ ...photo(id, transcript), pdf: { id: "doc", name: "report.pdf", page: n } });

test("the transcriber defaults to DeepSeek Flash, can be another model or off, and is never CoS or the plan", () => {
  assert.deepEqual(parseTranscriber(undefined), DEFAULT_TRANSCRIBER);
  assert.deepEqual(parseTranscriber("openai/gpt-5.4-mini"), { provider: "openai", id: "gpt-5.4-mini" });
  assert.deepEqual(parseTranscriber("openrouter/deepseek/deepseek-v4.1-flash"), { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash" });
  assert.equal(parseTranscriber("off"), undefined);
  assert.deepEqual(parseTranscriber("cos/gpt-6-2"), DEFAULT_TRANSCRIBER);
  assert.deepEqual(parseTranscriber("chatgpt-plan/gpt-5"), DEFAULT_TRANSCRIBER);
  assert.deepEqual(parseTranscriber("no slash"), DEFAULT_TRANSCRIBER);
  assert.ok(validTranscriberPreference("off"));
  assert.ok(validTranscriberPreference("deepseek/deepseek-flash"));
  assert.ok(!validTranscriberPreference("/deepseek-flash"));
  assert.ok(!validTranscriberPreference(42));
});

test("Chat On Steroids and models that can't see images get transcripts; others and Off do not", () => {
  const on = DEFAULT_TRANSCRIBER;
  assert.equal(transcribes("cos", true, on), true, "even a CoS build that uploads images");
  assert.equal(transcribes("cos", false, on), true);
  assert.equal(transcribes("deepseek", false, on), true, "a text-only model");
  assert.equal(transcribes("openai", true, on), false, "a model that sees images gets them");
  assert.equal(transcribes("chatgpt-plan", false, on), false, "the plan keeps its own handling");
  assert.equal(transcribes("cos", true, undefined), false, "Off");
  assert.equal(transcribes("deepseek", false, undefined), false);
});

test("each image becomes its transcript before the prompt, named by page or by its place in the prompt", () => {
  const history: HistoryMessage[] = [
    { role: "user", content: "Compare these", images: [photo("a", read("First photo")), page("b", 3, read("Page three")), photo("c", read("Second photo", { truncated: true }))] },
    { role: "assistant", content: "They differ." },
    { role: "user", content: "", images: [photo("d", read("Only an image, with </transcript> inside"))] },
  ];
  const sent = withTranscripts(history);
  assert.equal(sent[0].images, undefined);
  assert.equal(sent[0].content, [
    "Attachment: image 1 (transcribed by DeepSeek Flash)\n<transcript>\nFirst photo\n</transcript>",
    "Attachment: report.pdf, page 3 (transcribed by DeepSeek Flash)\n<transcript>\nPage three\n</transcript>",
    `Attachment: image 2 (transcribed by DeepSeek Flash)\n<transcript>\nSecond photo\n${TRUNCATED_TRANSCRIPT}\n</transcript>`,
    "Compare these",
  ].join("\n\n"));
  assert.deepEqual(sent[1], history[1]);
  // A prompt that is only images still sends text, and a quoted closing tag can't end the block.
  assert.equal(sent[2].content, "Attachment: image 1 (transcribed by DeepSeek Flash)\n<transcript>\nOnly an image, with <\\/transcript> inside\n</transcript>");
  // Files are inlined into the content first, so transcripts come before them.
  const withFile = withTranscripts([{ role: "user", content: withFiles("Prompt", [{ name: "a.txt", text: "file" }]), images: [photo("a", read("Seen"))] }]);
  assert.match(withFile[0].content, /^Attachment: image 1[\s\S]*<\/transcript>\n\nFile: a\.txt[\s\S]*Prompt$/);
  assert.throws(() => withTranscripts([{ role: "user", content: "x", images: [photo("e")] }]), /image 1 hasn’t been read yet/);
});

test("only unread images are read, once each, and saved transcripts fill the branch", () => {
  const unread = photo("x");
  const history: HistoryMessage[] = [
    { role: "user", content: "One", images: [photo("a", read("Seen")), unread] },
    { role: "assistant", content: "Answer" },
    { role: "user", content: "Again", images: [unread, page("p", 1)] },
  ];
  assert.deepEqual(untranscribed(history).map((image) => image.id), ["x", "p"]);
  const saved = new Map([["x", read("Read x")], ["p", read("Read p")]]);
  const filled = withSavedTranscripts(history, saved);
  assert.equal(filled[0].images![0].transcript!.text, "Seen", "an existing transcript is kept");
  assert.equal(filled[0].images![1].transcript!.text, "Read x");
  assert.equal(filled[2].images![0].transcript!.text, "Read x");
  assert.deepEqual(untranscribed(filled), []);
});

test("a transcript is saved on every reference to its image, and canvases without it are unchanged", () => {
  let canvas = addTurn(newCanvas(), "Look", null, { images: [photo("img")] }).canvas;
  canvas = { ...canvas, messages: [...canvas.messages, { ...canvas.messages[0], id: "copy", images: [photo("img"), photo("other")] }] };
  const next = setTranscript(canvas, "img", read("Text"));
  assert.notEqual(next, canvas);
  assert.equal(next.messages[0].images![0].transcript!.text, "Text");
  assert.equal(next.messages.find((m) => m.id === "copy")!.images![0].transcript!.text, "Text");
  assert.equal(next.messages.find((m) => m.id === "copy")!.images![1].transcript, undefined);
  assert.equal(setTranscript(canvas, "missing", read("Text")), canvas);
});

test("the context meter counts a transcribed image as its text on routes that read transcripts", () => {
  const message = { content: "", images: [photo("a", read("x".repeat(400))), photo("b")] };
  assert.equal(estimateTokens(message), 2 * IMAGE_TOKENS + 4);
  assert.equal(estimateTokens(message, true), 100 + 24 + IMAGE_TOKENS + 4);
  const canvas = addTurn(newCanvas(), "", null, { images: [photo("a", read("x".repeat(400)))] }).canvas;
  const prompt = canvas.messages[0];
  assert.equal(contextTokens(canvas, prompt.id), IMAGE_TOKENS + 4);
  assert.equal(contextTokens(canvas, prompt.id, true), 124 + 4);
});
