import { createHash } from "node:crypto";
import { SUMMARY_PROMPT } from "../../shared/graph";
import type { ChatMessage } from "../../shared/types";
import { ApiError } from "../provider";
import { MAX_IMAGE_BYTES, MAX_IMAGES } from "./protocol";

type Turn = Pick<ChatMessage, "role" | "content" | "images">;
// An image as CoS stages it: a file name and the data URL's base64.
export type Upload = { name: string; data: string };
export type Outgoing = { text: string; images: Upload[] };

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

// Fingerprints what a ChatGPT chat has seen. Two paths with the same digest
// carry the same turns, whatever happened to their bubbles in between. Images
// count only where there are some, so a text-only path keeps its digest.
export function digest(messages: Turn[]): string {
  return sha256(JSON.stringify(messages.map(({ role, content, images }) =>
    images?.length ? [role, content, images.map(sha256)] : [role, content])));
}

// A new chat starts from the message its prompt follows, not the whole branch.
export const OPENING_NOTE =
  "This conversation continues from Canvas, a branching chat app. The message I'm replying to is below. Reply only to my last message, as the assistant would continue.";
// A summary has to see everything it summarizes.
export const SUMMARY_OPENING_NOTE =
  "This conversation continues from Canvas, a branching chat app. Its earlier turns are below. Reply only to my last message, as the assistant would continue.";

// Asks ChatGPT to summarize the branch, as "Branch off → Summarize it" does.
export const isSummaryRequest = (messages: Turn[]) => messages.at(-1)?.content === SUMMARY_PROMPT;

const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

// Each message's images as the files they upload as, numbered through what is sent.
function uploads(messages: Turn[]): Upload[][] {
  let count = 0;
  return messages.map(({ images }) => (images ?? []).map(url => {
    const [head, data = ""] = url.split(",", 2);
    const mime = /^data:([^;]+);base64$/.exec(head)?.[1] ?? "";
    return { name: `image-${++count}.${EXTENSIONS[mime] ?? "png"}`, data };
  }));
}
const attached = (files: Upload[]) => files.length ? `[Attached: ${files.map(file => file.name).join(", ")}]` : "";
// A folded turn names its images, so ChatGPT can tell which turn each upload belongs to.
const marked = (content: string, files: Upload[]) => [content.trim(), attached(files)].filter(Boolean).join("\n\n");

// The first message of a new chat for a path. A single prompt goes as written.
// Otherwise the chat starts from the message the prompt follows: that message
// and the prompt are folded into one, with their images. A summary request
// folds the whole branch, since it summarizes all of it. There is no length
// limit here: what ChatGPT refuses comes back as an error on the answer.
export function openingMessage(messages: Turn[]): Outgoing {
  const summary = isSummaryRequest(messages);
  const sent = summary || messages.length < 2 ? messages : messages.slice(-2);
  const files = uploads(sent);
  const images = checkedImages(files.flat(), sent.length > 1);
  const last = sent.at(-1)!;
  if (sent.length === 1) return { text: last.content.trim() || attached(images), images };
  const turns = sent.slice(0, -1).map(({ role, content }, index) =>
    `<turn role="${role}">\n${marked(content, files[index])}\n</turn>`);
  return { text: `${summary ? SUMMARY_OPENING_NOTE : OPENING_NOTE}\n\n${turns.join("\n\n")}\n\nMy last message:\n\n${marked(last.content, files.at(-1)!)}`, images };
}

// A prompt into a chat that already holds what came before it: a continued
// chat, or ChatGPT's own branch of one. Only the prompt and its own images.
export function followUpMessage(messages: Turn[]): Outgoing {
  const last = messages.at(-1)!;
  const images = checkedImages(uploads([last])[0], false);
  return { text: last.content.trim() || attached(images), images };
}

function checkedImages(images: Upload[], folded: boolean): Upload[] {
  if (images.length > MAX_IMAGES)
    throw new ApiError(
      413,
      "cos_too_many_images",
      folded
        ? `This branch has ${images.length} images, and a new ChatGPT chat gets them all in its first message: Chat On Steroids takes ${MAX_IMAGES} per message. Branch off and choose Summarize it, or attach fewer pages, then retry.`
        : `This prompt has ${images.length} images: Chat On Steroids takes ${MAX_IMAGES} per message. Attach fewer images or pages.`,
    );
  if (images.some(image => Buffer.byteLength(image.data, "base64") > MAX_IMAGE_BYTES))
    throw new ApiError(413, "attachment_limit", `Chat On Steroids takes images up to ${MAX_IMAGE_BYTES / 1024 / 1024} MB. Attach a smaller one.`);
  return images;
}
