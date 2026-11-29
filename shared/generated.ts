// Images a model generated with an answer (ChatGPT, through Chat On Steroids)
// are saved on the answer. As context they go where each route can take them:
// OpenAI-style APIs refuse images on an assistant turn, and a ChatGPT chat that
// made them already has them.
import type { HistoryMessage } from "./graph";
import type { ImageRef } from "./types";

// How a route takes the images of answers in its context.
// - "cos": Chat On Steroids. The ChatGPT chat that made them has them; a new
//   chat gets the note alone. Never read as text, never uploaded.
// - "vision": a model that sees images gets them with the next prompt.
// - "text": a model that can't see images; Reading attachments turns them into
//   transcripts, or each into a note when it is off.
export type GeneratedRoute = "cos" | "vision" | "text";

// Kept word for word: a Chat On Steroids answer's digest includes this note, so
// changing it would open a new ChatGPT chat below every saved image answer.
export function generatedNote(count: number, moved = false): string {
  const what = count === 1 ? "An image was" : `${count} images were`;
  const where = moved ? `; ${count === 1 ? "it is" : "they are"} attached to the next message` : "";
  return `[${what} generated with this reply${where}.]`;
}

// An answer's text with the note after it. Without images it is unchanged, so
// text-only answers keep the digests they were saved with.
export function withGeneratedNote(content: string, count: number, moved = false): string {
  return count ? [content, generatedNote(count, moved)].filter((part) => part.trim()).join("\n\n") : content;
}

// The history a route is sent. After "cos" or "vision", no assistant turn
// carries images, and one that had only images still has text.
export function placeGenerated(history: HistoryMessage[], route: GeneratedRoute): HistoryMessage[] {
  if (route === "text") return history;
  let carried: ImageRef[] = [];
  return history.map((message) => {
    if (message.role === "assistant") {
      if (!message.images?.length) return message;
      const { images, ...rest } = message;
      if (route === "vision") carried = [...carried, ...images];
      return { ...rest, content: withGeneratedNote(message.content, images.length, route === "vision") };
    }
    // A history ends with a prompt, so what an answer carries always lands.
    if (!carried.length) return message;
    const moved = carried;
    carried = [];
    return { ...message, images: [...moved, ...(message.images ?? [])] };
  });
}
