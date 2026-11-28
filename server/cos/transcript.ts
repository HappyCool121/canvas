import { createHash } from "node:crypto";
import type { ChatMessage } from "../../shared/types";
import { ApiError } from "../provider";
import { MAX_IMAGE_BYTES, MAX_IMAGES, MAX_TEXT } from "./protocol";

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

export const OPENING_NOTE =
  "This conversation continues from Canvas, a branching chat app. Its earlier turns are below. Reply only to my last message, as the assistant would continue.";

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

// The first message of a new chat for a path. A single prompt goes as written;
// a longer path is folded into one message, as the chat starts empty. Every
// image in the path goes with it.
export function openingMessage(messages: Turn[]): Outgoing {
  const files = uploads(messages);
  const images = checkedImages(files.flat(), messages.length > 1);
  const last = messages.at(-1)!;
  if (messages.length === 1) return { text: checked(last.content.trim() || attached(images), false), images };
  const turns = messages.slice(0, -1).map(({ role, content }, index) =>
    `<turn role="${role}">\n${marked(content, files[index])}\n</turn>`);
  return { text: checked(`${OPENING_NOTE}\n\n${turns.join("\n\n")}\n\nMy last message:\n\n${marked(last.content, files.at(-1)!)}`, true), images };
}

// A prompt into the chat that holds the rest of the path, with its own images.
export function followUpMessage(messages: Turn[]): Outgoing {
  const last = messages.at(-1)!;
  const images = checkedImages(uploads([last])[0], false);
  return { text: checked(last.content.trim() || attached(images), false), images };
}

function checked(text: string, folded: boolean): string {
  if (text.length <= MAX_TEXT) return text;
  throw new ApiError(
    413,
    "cos_too_long",
    folded
      ? `This branch is too long to open as a new ChatGPT chat: Chat On Steroids takes ${MAX_TEXT.toLocaleString("en-US")} characters per message. Branch off and choose Summarize it, then retry.`
      : `This prompt is longer than the ${MAX_TEXT.toLocaleString("en-US")} characters Chat On Steroids takes per message. Shorten it or attach less text.`,
  );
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
