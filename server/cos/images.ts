// Images ChatGPT generated, as Chat On Steroids keeps them: a WebP preview of
// each, at most 1600 px a side and 384,000 bytes, read through IMAGE_ROUTE.
import type { Event, NativeImage } from "./protocol";

export const PREVIEW_BYTES = 384_000;
export const PREVIEW_EDGE = 1_600;
// Most images an answer keeps.
export const MAX_GENERATED = 20;
// Why CoS gave up on a preview for good. `not_loaded` and `ambiguous` may still
// turn into one when the page shows the image again.
const LOST = new Set(["tainted", "oversized", "invalid", "quota", "session_quota", "removed"]);

export type Generated = { data: Uint8Array; mime: string; width: number; height: number };

export const finished = (event: Event) => event.providerStatus === "finished_successfully";
export const kept = (event: Event) => event.previewStatus === "available";
export const lost = (event: Event) => event.previewStatus === "unavailable" && LOST.has(event.previewError ?? "");

const edge = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= PREVIEW_EDGE;

// The preview, when it is what its event says it is: WebP of the event's
// preview size from the same message, within CoS's own bounds.
export function checkedPreview(body: NativeImage, event: Event): Generated | undefined {
  if (!body || body.mimeType !== "image/webp" || typeof body.data !== "string" || body.messageId !== event.messageId) return;
  if (!edge(body.width) || !edge(body.height) || body.width !== event.previewWidth || body.height !== event.previewHeight) return;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body.data)) return;
  const data = Buffer.from(body.data, "base64");
  if (data.length !== body.bytes || data.length > PREVIEW_BYTES || data.length < 16) return;
  if (data.toString("latin1", 0, 4) !== "RIFF" || data.toString("latin1", 8, 12) !== "WEBP") return;
  return { data: new Uint8Array(data), mime: "image/webp", width: body.width, height: body.height };
}
