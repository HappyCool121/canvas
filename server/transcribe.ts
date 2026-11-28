import { MAX_REQUEST_BYTES } from "../shared/attachments";
import { CHATGPT_PLAN, COS, MODEL_ID } from "../shared/models";
import { presetById, type Preset } from "../shared/providers";
import { TRANSCRIBE_PROMPT, TRANSCRIBE_REQUEST } from "../shared/transcripts";
import type { ChatMessage, Usage } from "../shared/types";
import { modelInfo } from "./catalog";
import { ApiError, type ProviderAdapter } from "./provider";
import type { createWorkspace } from "./workspace";
import { validId } from "./workspace";

export type TranscriptResult = { text: string; model: string; label: string; truncated: boolean; usage?: Usage };
type Workspace = Pick<ReturnType<typeof createWorkspace>, "attachmentInfo" | "getAttachment">;
type Options = {
  workspace: Workspace;
  // The adapter of a connected provider with a key, if any.
  adapter: (providerId: string) => ProviderAdapter | undefined;
  timeoutMs: number;
};
type Job = { promise: Promise<TranscriptResult>; controller: AbortController; provider: string; waiters: number };

const IMAGE_MIME = /^image\/(png|jpeg|gif|webp)$/;

const unavailable = (name: string) => new ApiError(
  401,
  "transcriber_unavailable",
  `Connect ${name} to read attachments for this model, or turn off Reading attachments in the provider settings. Your prompt is saved.`,
);

// Reads one stored image or document page with a model that sees images.
// Requests for the same image and model while one is running share it; the
// transcript itself is saved by the browser, on the image, never here.
export function createTranscriber({ workspace, adapter, timeoutMs }: Options) {
  const jobs = new Map<string, Job>();

  async function read(preset: Preset, provider: ProviderAdapter, model: string, attachmentId: string, signal: AbortSignal): Promise<TranscriptResult> {
    const asset = await workspace.getAttachment(attachmentId);
    if (!asset || !IMAGE_MIME.test(asset.mime)) throw new ApiError(400, "missing_attachment", "An image is missing or unreadable in local storage. Attach it again.");
    const message: ChatMessage = { role: "user", content: TRANSCRIBE_REQUEST };
    if (provider.upload) message.fileIds = [await provider.upload(asset.bytes, asset.mime, signal)];
    else {
      if (asset.bytes.length * 4 / 3 > MAX_REQUEST_BYTES - 1024 * 1024)
        throw new ApiError(413, "attachment_limit", `${preset.name} receives images inside each request, which leaves room for about 35 MiB. Attach a smaller image.`);
      message.images = [`data:${asset.mime};base64,${Buffer.from(asset.bytes).toString("base64")}`];
    }
    const result = await provider.generate(model, [message], signal, { system: TRANSCRIBE_PROMPT });
    return {
      text: result.content.trim(),
      model: result.model,
      label: modelInfo(preset, model).label,
      truncated: result.finishReason === "length",
      ...(result.usage ? { usage: result.usage } : {}),
    };
  }

  async function transcribe(body: unknown, signal: AbortSignal): Promise<TranscriptResult> {
    const { attachmentId, provider: providerId, model } = (body ?? {}) as Record<string, unknown>;
    if (!validId(attachmentId) || typeof providerId !== "string" || !validId(providerId) || typeof model !== "string" || !MODEL_ID.test(model))
      throw new ApiError(400, "invalid_request", "The attachment request is invalid.");
    const preset = providerId === COS || providerId === CHATGPT_PLAN ? undefined : presetById(providerId);
    if (!preset) throw new ApiError(400, "unknown_provider", "Choose a model from a connected provider to read attachments.");
    const provider = adapter(preset.id);
    if (!provider) throw unavailable(preset.name);
    const info = modelInfo(preset, model);
    if (!info.vision) throw new ApiError(400, "image_unsupported", `${info.label} can’t read images. Choose a model that sees images to read attachments.`);
    const stored = await workspace.attachmentInfo(attachmentId);
    if (!stored || !IMAGE_MIME.test(stored.mime)) throw new ApiError(400, "missing_attachment", "An image is missing or unreadable in local storage. Attach it again.");

    const key = `${stored.hash}\n${preset.id}\n${model}`;
    let job = jobs.get(key);
    if (!job) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new ApiError(504, "timeout", `${info.label} took too long to read an attachment. Your prompt is saved; you can retry.`)), timeoutMs);
      const created: Job = {
        controller,
        provider: preset.id,
        waiters: 0,
        promise: read(preset, provider, model, attachmentId, controller.signal).finally(() => {
          clearTimeout(timer);
          if (jobs.get(key) === created) jobs.delete(key);
        }),
      };
      created.promise.catch(() => {});
      jobs.set(key, created);
      job = created;
    }
    const current = job;
    current.waiters++;
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      // The upstream request stops once nobody waits for it.
      if (--current.waiters === 0) current.controller.abort();
    };
    try {
      return await new Promise<TranscriptResult>((resolve, reject) => {
        if (signal.aborted) return reject(new Error("aborted"));
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        current.promise.then(resolve, (error) => {
          const reason = current.controller.signal.reason;
          reject(current.controller.signal.aborted && reason instanceof ApiError ? reason : error);
        });
      });
    } finally {
      leave();
    }
  }

  // Disconnecting a provider stops the attachments it is reading.
  function stop(providerId: string) {
    for (const [key, job] of jobs) {
      if (job.provider !== providerId) continue;
      job.controller.abort(unavailable(presetById(providerId)?.name ?? providerId));
      jobs.delete(key);
    }
  }

  return { transcribe, stop };
}
