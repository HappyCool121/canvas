// Reading attachments: Chat On Steroids and models that can't see images get
// each image or document page as text, transcribed once by a model that sees
// images (DeepSeek Flash unless the person chooses another, or Off). The
// transcript is saved on the image, so a page is never read twice.
import type { HistoryMessage } from "./graph";
import { CHATGPT_PLAN, COS, MODEL_ID, parseModelKey } from "./models";
import type { Canvas, ImageRef, Transcript } from "./types";

export const TRANSCRIBER_KEY = "canvas.transcriber";
export const TRANSCRIBER_OFF = "off";
export type Transcriber = { provider: string; id: string };
export const DEFAULT_TRANSCRIBER: Transcriber = { provider: "deepseek", id: "deepseek-flash" };

export const validTranscriberPreference = (value: unknown) =>
  value === TRANSCRIBER_OFF ||
  (typeof value === "string" && value.length <= 300 && value.indexOf("/") > 0 && MODEL_ID.test(value.slice(value.indexOf("/") + 1)));

// The chosen transcriber, the default when none is saved, or undefined when off.
export function parseTranscriber(value: string | undefined): Transcriber | undefined {
  if (value === TRANSCRIBER_OFF) return undefined;
  if (!value || !validTranscriberPreference(value)) return DEFAULT_TRANSCRIBER;
  const parsed = parseModelKey(value)!;
  // Chat On Steroids and the ChatGPT plan can't be transcribers.
  return parsed.provider === COS || parsed.provider === CHATGPT_PLAN ? DEFAULT_TRANSCRIBER : parsed;
}

// Whether a route gets transcripts in place of images: Chat On Steroids, and
// models that can't see images. The ChatGPT plan keeps its own handling.
export function transcribes(provider: string, vision: boolean, transcriber: Transcriber | undefined) {
  return Boolean(transcriber) && provider !== CHATGPT_PLAN && (provider === COS || !vision);
}

export const TRANSCRIBE_PROMPT = [
  "You transcribe one attached image or document page for another assistant that cannot see it.",
  "Write out every piece of text in it, verbatim and in reading order, as Markdown: keep headings, lists and emphasis, write tables as Markdown tables, and write math as LaTeX between single dollar signs inline or double dollar signs on their own lines.",
  "Describe each figure, chart, diagram, photo or handwriting in square brackets where it appears, with its labels, values, axes and anything else needed to answer questions about it.",
  "Don't summarize, translate, answer, explain or add commentary. If nothing in the image can be read or described, reply only [No readable content].",
].join(" ");
export const TRANSCRIBE_REQUEST = "Transcribe this attachment.";
export const TRUNCATED_TRANSCRIPT = "[Transcript cut at the length limit]";

const page = (image: ImageRef) => image.docx ?? image.pdf;

// How an image is named to the model and in the reader: its document page, or
// its place among the plain images of its prompt ("image 2"), or of its answer
// for images a model generated ("generated image 2").
export function attachmentNames(images: ImageRef[], generated = false): string[] {
  let count = 0;
  return images.map((image) => {
    const source = page(image);
    return source ? `${source.name.replace(/[\r\n]+/g, " ")}, page ${source.page}` : `${generated ? "generated image" : "image"} ${++count}`;
  });
}

export function transcriptBlock(name: string, transcript: Transcript) {
  // A page that quotes the closing tag can't end the block early.
  const text = transcript.text.trim().replace(/<\/transcript>/gi, "<\\/transcript>");
  const by = transcript.label || transcript.model;
  return [
    `Attachment: ${name} (transcribed by ${by})`,
    "<transcript>",
    text,
    ...(transcript.truncated ? [TRUNCATED_TRANSCRIPT] : []),
    "</transcript>",
  ].join("\n");
}

// The counterpart of withoutImages: each image becomes its transcript, placed
// before the message's own text. Every image must have one.
export function withTranscripts(history: HistoryMessage[]): HistoryMessage[] {
  return history.map(({ images, ...message }) => {
    if (!images?.length) return message;
    const names = attachmentNames(images, message.role === "assistant");
    const blocks = images.map((image, index) => {
      const name = names[index];
      if (!image.transcript) throw new Error(`${name} hasn’t been read yet. Retry to read it.`);
      return transcriptBlock(name, image.transcript);
    });
    return { ...message, content: [...blocks, message.content].filter((part) => part.trim()).join("\n\n") };
  });
}

// The images of a branch that still need reading, each once.
export function untranscribed(history: HistoryMessage[]): ImageRef[] {
  const seen = new Map<string, ImageRef>();
  for (const image of history.flatMap((message) => message.images ?? []))
    if (!image.transcript && !seen.has(image.id)) seen.set(image.id, image);
  return [...seen.values()];
}

// Saves a transcript on every reference to that image on a canvas.
export function setTranscript(canvas: Canvas, imageId: string, transcript: Transcript): Canvas {
  const holds = (images?: ImageRef[]) => images?.some((image) => image.id === imageId);
  const patch = (images: ImageRef[]) => images.map((image) => (image.id === imageId ? { ...image, transcript } : image));
  if (!canvas.messages.some((m) => holds(m.images))) return canvas;
  return {
    ...canvas,
    updatedAt: Date.now(),
    messages: canvas.messages.map((m) => (holds(m.images) ? { ...m, images: patch(m.images!) } : m)),
  };
}

// Fills in transcripts saved since a branch's history was read.
export function withSavedTranscripts(history: HistoryMessage[], saved: Map<string, Transcript>): HistoryMessage[] {
  return history.map((message) =>
    message.images?.some((image) => !image.transcript && saved.has(image.id))
      ? { ...message, images: message.images.map((image) => image.transcript || !saved.has(image.id) ? image : { ...image, transcript: saved.get(image.id) }) }
      : message,
  );
}
