import { createHash } from "node:crypto";
import type { ChatMessage } from "../../shared/types";
import { ApiError } from "../provider";
import { MAX_TEXT } from "./protocol";

type Turn = Pick<ChatMessage, "role" | "content">;

// Fingerprints what a ChatGPT chat has seen. Two paths with the same digest
// carry the same turns, whatever happened to their bubbles in between.
export function digest(messages: Turn[]): string {
  return createHash("sha256")
    .update(JSON.stringify(messages.map(({ role, content }) => [role, content])))
    .digest("hex");
}

export const OPENING_NOTE =
  "This conversation continues from Canvas, a branching chat app. Its earlier turns are below. Reply only to my last message, as the assistant would continue.";

// The first message of a new chat for a path. A single prompt goes as written;
// a longer path is folded into one message, as the chat starts empty.
export function openingText(messages: Turn[]): string {
  const last = messages.at(-1)!;
  if (messages.length === 1) return checked(last.content.trim(), false);
  const turns = messages.slice(0, -1).map(({ role, content }) =>
    `<turn role="${role}">\n${content.trim()}\n</turn>`);
  return checked(`${OPENING_NOTE}\n\n${turns.join("\n\n")}\n\nMy last message:\n\n${last.content.trim()}`, true);
}

export function followUpText(messages: Turn[]): string {
  return checked(messages.at(-1)!.content.trim(), false);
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
