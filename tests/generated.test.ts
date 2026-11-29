import { test } from "node:test";
import assert from "node:assert/strict";
import { contextMessages, CONTINUE_NOTE, SUMMARY_PROMPT, type HistoryMessage } from "../shared/graph";
import { generatedNote, placeGenerated, withGeneratedNote } from "../shared/generated";
import { withTranscripts } from "../shared/transcripts";
import { messageTitle } from "../shared/titles";
import type { ImageRef, Message } from "../shared/types";

const image = (id: string, transcript?: string): ImageRef => ({ id, mime: "image/webp", width: 1, height: 1, ...(transcript ? { transcript: { text: transcript, provider: "deepseek", model: "deepseek-flash" } } : {}) });
const message = (id: string, role: Message["role"], content: string, parentId: string | null, images?: ImageRef[]): Message => ({
  id, role, content, parentId, position: { x: 0, y: 0 }, createdAt: 0, status: "complete", ...(images ? { images } : {}),
});
// What the server's validMessage accepts on an assistant turn.
const sendable = (history: HistoryMessage[]) => history.every((m) => m.role === "user" || (!m.images && m.content.trim()));

test("the note for generated images is kept word for word, and text-only answers are unchanged", () => {
  assert.equal(generatedNote(1), "[An image was generated with this reply.]");
  assert.equal(generatedNote(3), "[3 images were generated with this reply.]");
  assert.equal(generatedNote(1, true), "[An image was generated with this reply; it is attached to the next message.]");
  assert.equal(generatedNote(2, true), "[2 images were generated with this reply; they are attached to the next message.]");
  assert.equal(withGeneratedNote("A boat.", 1), "A boat.\n\n[An image was generated with this reply.]");
  assert.equal(withGeneratedNote("", 1), "[An image was generated with this reply.]");
  assert.equal(withGeneratedNote("A boat.", 0), "A boat.");
  assert.equal(withGeneratedNote("", 0), "");
});

test("each route gets an answer's images where it can take them", () => {
  const boat = image("generated-a");
  const photo = image("photo");
  const history: HistoryMessage[] = [
    { role: "user", content: "Draw a boat" },
    { role: "assistant", content: "", images: [boat] },
    { role: "user", content: "Is it red?", images: [photo] },
  ];
  // Chat On Steroids: a note, never the image.
  const cos = placeGenerated(history, "cos");
  assert.deepEqual(cos, [history[0], { role: "assistant", content: generatedNote(1) }, history[2]]);
  // A model that sees images gets them with the next prompt, before its own.
  const vision = placeGenerated(history, "vision");
  assert.deepEqual(vision, [history[0], { role: "assistant", content: generatedNote(1, true) }, { role: "user", content: "Is it red?", images: [boat, photo] }]);
  // Any other model reads them as text like attached images, named as generated.
  assert.equal(placeGenerated(history, "text"), history);
  const read = withTranscripts([history[0], { ...history[1], images: [image("generated-a", "A red boat")] }, { role: "user", content: "Is it red?" }]);
  assert.match(read[1].content, /^Attachment: generated image 1 \(transcribed by deepseek-flash\)\n<transcript>\nA red boat\n<\/transcript>$/);
  for (const placed of [cos, vision]) assert.ok(sendable(placed));
  assert.ok(!sendable(history));
});

test("images reach the turn after their answer: a summary request, or the prompt below a branch's first answer", () => {
  const boat = image("generated-a");
  // A branch cut loose starts with the answer: CONTINUE_NOTE comes before it, the prompt after.
  const path = [message("a1", "assistant", "Here it is.", null, [boat]), message("p2", "user", "Bluer", "a1")];
  const history = contextMessages(path);
  assert.equal(history[0].content, CONTINUE_NOTE);
  assert.deepEqual(placeGenerated(history, "vision"), [
    { role: "user", content: CONTINUE_NOTE },
    { role: "assistant", content: withGeneratedNote("Here it is.", 1, true) },
    { role: "user", content: "Bluer", images: [boat] },
  ]);
  const summary: HistoryMessage[] = [{ role: "user", content: "Draw" }, { role: "assistant", content: "", images: [boat, image("generated-b")] }, { role: "user", content: SUMMARY_PROMPT }];
  const placed = placeGenerated(summary, "vision");
  assert.deepEqual(placed[2], { role: "user", content: SUMMARY_PROMPT, images: [boat, image("generated-b")] });
  assert.equal(placed[1].content, generatedNote(2, true));
});

test("an answer that is only images is titled as one", () => {
  assert.equal(messageTitle(message("a", "assistant", "", "p", [image("x")])), "Generated image");
  assert.equal(messageTitle(message("a", "assistant", "", "p", [image("x"), image("y")])), "2 generated images");
  assert.equal(messageTitle(message("a", "assistant", "A boat", "p", [image("x")])), "A boat");
  assert.equal(messageTitle(message("p", "user", "", null, [image("x")])), "Image attachment");
});
