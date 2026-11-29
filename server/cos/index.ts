import { createHash } from "node:crypto";
import type { ChatMessage, CoSLink, CoSState, CoSStatus, Completion, PlanIssue } from "../../shared/types";
import { COS, COS_NAME, MODEL_ID, REASONING_LEVELS, type ModelInfo } from "../../shared/models";
import { ApiError } from "../provider";
import { cosClient, CoSError, type CoSClient } from "./client";
import { cosDirectories, locate } from "./locate";
import { ATTACH_ROUTE, BRANCH_FEATURE, IMAGE_ROUTE, IMAGES_FEATURE, PLAIN_FEATURE, PROTOCOL, TEXT_ROUTE, type Event, type Events, type Health, type Input, type Inputs, type MessageText, type Models, type NativeImage, type SessionDetail, type Staged } from "./protocol";
import { checkedPreview, finished, kept, lost, MAX_GENERATED, type Generated } from "./images";
import { digest, followUpMessage, isSummaryRequest, openingMessage, type Outgoing } from "./transcript";
import { withGeneratedNote } from "../../shared/generated";

const ISSUES: Record<Exclude<CoSStatus, "off" | "connected">, PlanIssue> = {
  not_found: { code: "cos_not_found", message: "Chat On Steroids isn’t running with its local control API. Open it and turn on Settings → General → For developers → Local control API." },
  unreachable: { code: "cos_unreachable", message: "Canvas couldn’t reach Chat On Steroids. Make sure it’s running with its local control API on, then try again." },
  protocol: { code: "cos_protocol", message: "This Chat On Steroids version uses a control API Canvas doesn’t know. Update Canvas or Chat On Steroids." },
  actions_off: { code: "cos_actions_off", message: "Turn on Allow actions under Local control API in Chat On Steroids, so Canvas can send messages." },
  outdated: { code: "cos_outdated", message: "This Chat On Steroids build adds its own coding instructions to every message and cuts long answers. Run the Canvas build of Chat On Steroids, then check again." },
};
const MODELS_UNKNOWN = "Chat On Steroids hasn’t read your ChatGPT models yet. Open its model picker once, then refresh.";
const TEXT_ONLY = "This Chat On Steroids build sends text only. Update it to send images, or choose a model that sees images.";

export const cosIssue = (error: unknown): PlanIssue =>
  error instanceof ApiError ? { code: error.code, message: error.message } : ISSUES.unreachable;

// Thrown into a request's signal when the person disconnects Chat On Steroids.
export const cosDisconnected = () => new ApiError(503, "cos_disconnected", "Chat On Steroids was disconnected. Your prompt is saved; connect it again to retry.");

const EVENT_KINDS = ["user_message", "assistant_message", "turn_end", "chat_error"];
// Turn outcomes whose answer is saved.
const ANSWERED = ["completed", "unknown", "interrupted"];
// ChatGPT's own conversation and message ids. Only these name a reply ChatGPT can branch at.
const NATIVE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID = /^[0-9a-z-]{8,64}$/;
// How CoS says a page couldn't make a branch (its BRANCH_ERRORS): nothing was sent.
const BRANCH_FAILURES = ["ChatGPT did not offer Branch in new chat", "That reply is no longer in the original ChatGPT chat"];
const TOO_LONG = "Chat On Steroids couldn’t take a prompt this long. Shorten it, or Branch off and choose Summarize it, then retry.";
const LEVELS = new Set<string>(REASONING_LEVELS);
const failedRow = (row: Input) => ["failed", "cancelled"].includes(row.state) && row.delivery === "not_sent";
const branchFailure = (row: Input) => BRANCH_FAILURES.some(start => row.error?.startsWith(start));
// A message CoS proved it never sent, with its row, so a failed branch can fall back.
class NotSent extends ApiError {
  constructor(public row: Input) {
    super(502, "cos_not_sent", `Chat On Steroids couldn’t send this message to ChatGPT${row.error ? `: ${row.error.slice(0, 300)}` : ""}. Your prompt is saved; you can retry.`);
  }
}
// ChatGPT showed an error card in the chat instead of an answer, such as "The message you submitted was too long".
const shownError = (text: string) =>
  `ChatGPT showed an error instead of an answer: “${text.trim().slice(0, 300)}”. If your prompt is very long, shorten it or Branch off and choose Summarize it. Your prompt is saved; you can retry.`;

// The outbox id of the new chat a branch falls back to. It follows from the
// branch's own id, so a retry after a reload finds that chat instead of opening another.
export function fallbackId(inputId: string): string {
  const hex = createHash("sha256").update(`canvas-cos-fallback:${inputId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${(8 | (parseInt(hex[16], 16) & 3)).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
  const stop = () => { clearTimeout(timer); reject(signal.reason); };
  if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
});

type Link = { client: CoSClient; health: Health };
export type GenerateRequest = {
  model: string;
  reasoning?: string;
  messages: ChatMessage[];
  // The prompt's parent answer, when it came from Chat On Steroids.
  parent?: CoSLink;
  // This attempt's outbox id, saved on the answer before the request.
  inputId: string;
  signal: AbortSignal;
};

export function createCoSBridge({
  directories = cosDirectories(),
  fetcher = fetch,
  waitMs = 30 * 60_000,
  pollMs = 2_000,
  streamMs = 60_000,
  // How long a ChatGPT error card may stand with no answer after it before the attempt fails.
  errorMs = 60_000,
  // How long after the turn ends CoS may still be copying a generated image,
  // and how long an answer waits for images recorded just after its end.
  imageMs = 60_000,
  settleMs = 1_000,
}: { directories?: string[]; fetcher?: typeof fetch; waitMs?: number; pollMs?: number; streamMs?: number; errorMs?: number; imageMs?: number; settleMs?: number } = {}) {
  let enabled = false;
  let status: CoSStatus = "off";
  // This CoS build stages images for a message.
  let images = false;
  // This CoS build starts a new chat as ChatGPT's own branch of another.
  let branching = false;
  // This CoS build returns the images ChatGPT generates.
  let generated = false;
  let link: Link | undefined;
  let catalog: { until: number; images: boolean; models: ModelInfo[] } | undefined;

  function state(): CoSState {
    return {
      enabled,
      status,
      ...(images && status === "connected" ? { images } : {}),
      ...(status !== "off" && status !== "connected" ? { issue: ISSUES[status] } : {}),
    };
  }
  function failed(next: Exclude<CoSStatus, "off" | "connected">): never {
    status = next;
    link = undefined;
    const issue = ISSUES[next];
    throw new ApiError(next === "actions_off" ? 403 : 503, next === "actions_off" ? "cos_actions_off" : next === "outdated" ? "cos_outdated" : "cos_unavailable", issue.message);
  }
  // Reads the endpoint and token again each time: CoS writes a new token per launch.
  async function open(signal?: AbortSignal): Promise<Link> {
    const found = await locate(directories);
    if ("missing" in found) failed("not_found");
    if ("protocol" in found) failed("protocol");
    const client = cosClient(found.found, fetcher);
    let health: Health;
    try {
      health = await client.get<Health>("/v1/health", signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      failed("unreachable");
    }
    if (health.protocol !== PROTOCOL) failed("protocol");
    // Only the Canvas build sends messages as written and returns answers whole.
    const features = Array.isArray(health.features) ? health.features : [];
    if (!Array.isArray(health.routes) || !health.routes.includes(TEXT_ROUTE) || !features.includes(PLAIN_FEATURE)) failed("outdated");
    branching = features.includes(BRANCH_FEATURE);
    generated = features.includes(IMAGES_FEATURE) && health.routes.includes(IMAGE_ROUTE);
    images = Array.isArray(health.actions?.routes) && health.actions.routes.includes(ATTACH_ROUTE);
    link = { client, health };
    status = health.actions?.enabled ? "connected" : "actions_off";
    return link;
  }
  // Runs `work` with a connection, opening it again once if CoS restarted.
  async function withClient<T>(work: (client: CoSClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!enabled) throw new ApiError(401, "not_connected", `Connect ${COS_NAME} first, then retry. Your prompt is saved.`);
    const current = link ?? await open(signal);
    try {
      return await work(current.client);
    } catch (error) {
      if (!(error instanceof CoSError) || (error.status !== 0 && error.status !== 401)) throw error;
      const fresh = await open(signal);
      try {
        return await work(fresh.client);
      } catch (again) {
        if (again instanceof CoSError && (again.status === 0 || again.status === 401)) failed("unreachable");
        throw again;
      }
    }
  }
  async function refresh(signal?: AbortSignal): Promise<CoSState> {
    if (!enabled) return state();
    try { await open(signal); } catch { /* The status says why. */ }
    return state();
  }
  async function connect(signal?: AbortSignal) {
    enabled = true;
    catalog = undefined;
    await open(signal);
    return state();
  }
  function disconnect() {
    enabled = false;
    status = "off";
    link = undefined;
    catalog = undefined;
    images = false;
    branching = false;
    generated = false;
  }

  async function models(signal?: AbortSignal): Promise<ModelInfo[]> {
    if (!enabled) return [];
    if (catalog && catalog.until > Date.now() && catalog.images === images) return catalog.models;
    const listed = await withClient(client => client.get<Models>("/v1/models", signal), signal);
    if (listed.state !== "ready" || !Array.isArray(listed.models) || !listed.models.length)
      throw new ApiError(409, "cos_models_unknown", MODELS_UNKNOWN);
    const result = listed.models.flatMap(({ id, label, efforts }) => {
      if (typeof id !== "string" || !MODEL_ID.test(id) || !Array.isArray(efforts)) return [];
      // CoS needs a model and one of its levels together; pro and ultra have no Canvas level.
      const levels = efforts.filter(effort => LEVELS.has(effort));
      if (!levels.length) return [];
      return [{
        provider: COS,
        providerName: COS_NAME,
        id,
        label: typeof label === "string" && label.trim() ? label.trim().slice(0, 80) : id,
        description: images ? "ChatGPT in Chat On Steroids" : "ChatGPT in Chat On Steroids · text only",
        vision: images,
        efforts: levels,
        defaultEffort: levels.includes("medium") ? "medium" : levels[0],
      } satisfies ModelInfo];
    });
    catalog = { until: Date.now() + 30_000, images, models: result };
    return result;
  }

  // CoS's refusals, in the words Canvas shows on the answer.
  function refusal(error: unknown): unknown {
    if (!(error instanceof CoSError)) return error;
    switch (error.code) {
      case "actions_disabled": status = "actions_off"; return new ApiError(403, "cos_actions_off", ISSUES.actions_off.message);
      case "models_unknown": return new ApiError(409, "cos_models_unknown", MODELS_UNKNOWN);
      case "model_unknown":
      case "effort_unavailable": catalog = undefined; return new ApiError(404, "model_unavailable", `${COS_NAME} doesn’t offer this model or thinking level for your ChatGPT account now. Choose another, then retry.`);
      case "busy":
      case "would_interrupt": return new ApiError(409, "generation_active", "This ChatGPT chat is busy in Chat On Steroids. Wait for it to finish, then retry.");
      case "id_conflict": return new ApiError(409, "cos_conflict", "Chat On Steroids already holds a different message for this attempt. Retry to send it again.");
      case "chat_blocked": return new ApiError(409, "cos_not_sent", "This chat is blocked in Chat On Steroids. Unblock it there, or branch to start a new chat.");
      case "not_delivered":
      case "no_chat":
      case "session_not_found":
      case "session_not_controllable": return new ApiError(409, "cos_not_sent", "Chat On Steroids couldn’t send this message into its chat. Retry to send it again.");
      case "attachment_missing": return new ApiError(409, "cos_not_sent", "Chat On Steroids lost an image before sending this message. Retry to send it again.");
      case "unsupported_attachment":
      case "attachment_too_large":
      case "body_too_large": return new ApiError(413, "attachment_limit", "Chat On Steroids refused an image: it takes PNG, JPEG, WebP and GIF images up to 12 MB.");
      case "attachment_storage_full": return new ApiError(503, "cos_unavailable", "Chat On Steroids’ attachment storage is full. Let its pending messages finish, then retry.");
      case "queue_full":
      case "shutting_down": return new ApiError(503, "cos_unavailable", "Chat On Steroids can’t take a message right now. Wait a moment, then retry.");
      default: return error.status === 429 || error.code === "busy"
        ? new ApiError(503, "cos_unavailable", "Chat On Steroids can’t take a message right now. Wait a moment, then retry.")
        : new ApiError(502, "cos_unavailable", "Chat On Steroids refused this request. Your prompt is saved; you can retry.");
    }
  }

  async function findInput(client: CoSClient, id: string, signal: AbortSignal) {
    const { inputs } = await client.get<Inputs>("/v1/inputs?limit=500", signal);
    return Array.isArray(inputs) ? inputs.find(row => row.id === id) : undefined;
  }

  // The chat to continue: only one whose history is exactly the context sent now,
  // and whose latest answer is still the prompt's parent.
  async function continuation(client: CoSClient, parent: CoSLink | undefined, messages: ChatMessage[], signal: AbortSignal) {
    const sessionId = parent?.sessionId;
    // A summary always opens a new chat with the whole branch: a chat may hold only part of it.
    if (!sessionId || !parent.messageId || !parent.digest || messages.length < 3 || isSummaryRequest(messages)) return;
    if (!/^[0-9a-z-]{8,64}$/.test(sessionId) || digest(messages.slice(0, -1)) !== parent.digest) return;
    let detail: SessionDetail;
    try {
      detail = await client.get<SessionDetail>(`/v1/sessions/${sessionId}?live=1`, signal);
    } catch (error) {
      if (error instanceof CoSError && error.status === 404) return;
      throw error;
    }
    if (!detail.session?.conversationId || detail.live?.activeTurnId || detail.live?.stopPending) return;
    const kinds = generated ? "user_message,assistant_message,native_image" : "user_message,assistant_message";
    const tail = await client.get<Events>(`/v1/sessions/${sessionId}/events?kinds=${kinds}&limit=${generated ? 40 : 20}`, signal);
    const rows = tail.events.filter(event => !event.unreadable).sort((a, b) => a.position - b.position || a.seq - b.seq);
    const lastFinal = rows.filter(event => event.kind === "assistant_message" && event.final).at(-1);
    const lastUser = rows.filter(event => event.kind === "user_message").at(-1);
    const latest = (event: Event) => !lastUser || event.position > lastUser.position;
    // The answer is the chat's latest: its final text, or for an answer that is
    // only images (ChatGPT's newer page records no text for it), its image.
    const text = Boolean(lastFinal && lastFinal.messageId === parent.messageId && latest(lastFinal));
    const picture = rows.some(event => event.kind === "native_image" && event.messageId === parent.messageId && latest(event));
    if (!text && !picture) return;
    const head = await client.get<Events>(`/v1/sessions/${sessionId}/events?limit=1`, signal);
    return { sessionId, from: head.nextFrom };
  }

  // Where ChatGPT can branch for this prompt: the parent answer, in its chat, when
  // that chat still holds exactly the context Canvas would send (the same digest
  // gate as continuing) and isn't writing. A busy source isn't waited for.
  async function branchPoint(client: CoSClient, parent: CoSLink | undefined, messages: ChatMessage[], signal: AbortSignal) {
    const sessionId = parent?.sessionId;
    const messageId = parent?.messageId;
    if (!branching || !sessionId || !messageId || !parent.digest || messages.length < 3 || isSummaryRequest(messages)) return;
    if (!SESSION_ID.test(sessionId) || !NATIVE_ID.test(messageId) || digest(messages.slice(0, -1)) !== parent.digest) return;
    let detail: SessionDetail;
    try {
      detail = await client.get<SessionDetail>(`/v1/sessions/${sessionId}?live=1`, signal);
    } catch (error) {
      if (error instanceof CoSError && error.status === 404) return;
      throw error;
    }
    const conversationId = detail.session?.conversationId;
    if (!conversationId || !NATIVE_ID.test(conversationId) || detail.live?.activeTurnId || detail.live?.stopPending) return;
    return { sessionId, conversationId, messageId };
  }

  // Follows the chat until the turn our message started ends.
  async function answer(client: CoSClient, sessionId: string, inputId: string, from: number, signal: AbortSignal) {
    const deadline = Date.now() + waitMs;
    // Generated images are followed only with a build that returns them.
    const withImages = generated;
    const kinds = withImages ? [...EVENT_KINDS, "native_image"] : EVENT_KINDS;
    let cursor = from;
    let started = false;
    // Where our message sits: images recorded before it belong to earlier answers.
    let asked = -1;
    let turnId: string | undefined;
    let final: Event | undefined;
    // This turn's generated images by position, each at its newest revision.
    const pictures = new Map<number, Event>();
    let ended: Event | undefined;
    let endedAt = 0;
    let delivered = false;
    // The last error card ChatGPT showed in this turn, and since when it stands with no answer.
    let shown: string | undefined;
    let shownAt = 0;
    const read = (event: Event) => {
      if (typeof event.seq === "number") cursor = Math.max(cursor, event.seq + 1);
      if (event.unreadable) return;
      if (event.kind === "user_message" && event.inputId === inputId) {
        started = true;
        turnId = event.turnId;
        asked = event.position;
        return;
      }
      if (!started || (turnId && event.turnId && event.turnId !== turnId)) return;
      if (event.kind === "native_image") {
        if (!withImages || !event.messageId || !(event.position > asked)) return;
        const known = pictures.get(event.position);
        if (!known || event.seq > known.seq) pictures.set(event.position, event);
        shownAt = 0;
      } else if (event.kind === "assistant_message") {
        shownAt = 0;
        if (event.final) final = event;
      } else if (event.kind === "chat_error" && event.blocking)
        throw new ApiError(502, "cos_chat_error", `ChatGPT reported an error in Chat On Steroids: ${event.message?.text?.slice(0, 300) || "no details"}. Your prompt is saved; you can retry.`);
      else if (event.kind === "chat_error" && event.message?.text?.trim()) {
        shown = event.message.text;
        if (!event.recoverable) shownAt = Date.now();
      } else if (event.kind === "turn_end" && !ended) { ended = event; endedAt = Date.now(); }
    };
    // An answer is its final text, its generated images, or both.
    const answered = () => Boolean(final) || pictures.size > 0;
    // An image still to be copied: finished in ChatGPT, or just ended, and
    // neither kept by CoS nor given up for good.
    const awaited = (picture: Event) => !kept(picture) && !lost(picture) && (finished(picture) || Date.now() - endedAt < 5_000);
    // Done at the turn's end once its answer is in, or a moment later without
    // one. Images may be recorded just after the end, and copied a while after.
    const done = () => {
      if (!ended) return false;
      const since = Date.now() - endedAt;
      if (!answered()) return since > 5_000;
      if (!withImages || !ANSWERED.includes(ended.outcome ?? "")) return true;
      return since >= settleMs && (since > imageMs || ![...pictures.values()].some(awaited));
    };
    // An error card that ChatGPT keeps showing, with no answer after it, ends the wait.
    const refused = () => Boolean(shownAt && !answered() && Date.now() - shownAt > errorMs);
    const poll = async () => {
      const page = await client.get<Events>(`/v1/sessions/${sessionId}/events?from=${cursor}&kinds=${kinds.join(",")}&limit=100`, signal);
      for (const event of [...page.events].sort((a, b) => a.seq - b.seq)) read(event);
      cursor = Math.max(cursor, page.nextFrom);
    };
    while (!done()) {
      if (refused()) throw new ApiError(502, "cos_chat_error", shownError(shown!));
      if (Date.now() > deadline)
        throw new ApiError(504, "cos_waiting", delivered || started
          ? "ChatGPT is still answering in Chat On Steroids. Retry to keep waiting for this answer; it won’t be sent again."
          : "Chat On Steroids hasn’t confirmed this message reached ChatGPT. Retry to keep waiting; it won’t be sent twice.");
      if (!started) {
        // Until ChatGPT has the message, watch the outbox so a message that
        // can't be sent fails now instead of at the deadline.
        try { await poll(); } catch (error) {
          if (!(error instanceof CoSError && (error.status === 404 || error.code === "busy"))) throw error;
        }
        if (started) continue;
        const row = await findInput(client, inputId, signal);
        if (row && failedRow(row)) throw new NotSent(row);
        if (row?.delivery === "sent") delivered = true;
        await sleep(pollMs, signal);
        continue;
      }
      if (ended) { await sleep(Math.min(pollMs, 1_000), signal); await poll(); continue; }
      // Then follow the chat's live events, falling back to polling when CoS
      // has no stream to spare.
      const until = Math.min(deadline, shownAt ? shownAt + errorMs + 1 : Infinity);
      const life = AbortSignal.any([signal, AbortSignal.timeout(Math.min(streamMs, Math.max(1, until - Date.now())))]);
      try {
        for await (const event of client.stream(sessionId, cursor, kinds, life)) {
          const before = shownAt;
          read(event);
          // An error card shortens how long to listen for an answer.
          if (ended || shownAt !== before) break;
        }
      } catch (error) {
        if (signal.aborted) throw error;
        if (life.aborted) continue;
        if (!(error instanceof CoSError) || error.status === 0 || error.status === 401) throw error;
        await sleep(pollMs, signal);
        await poll();
      }
    }
    const outcome = (ended as Event | undefined)?.outcome;
    // What ChatGPT showed instead of an answer says more than the turn's outcome.
    if (!answered() && shown) throw new ApiError(502, "cos_chat_error", shownError(shown));
    // Images ChatGPT never finished aren't part of the answer.
    const images = [...pictures.values()].filter(finished).sort((a, b) => a.position - b.position);
    if ((!final && !images.length) || !ANSWERED.includes(outcome ?? ""))
      throw new ApiError(502, "cos_turn_failed", outcome && outcome !== "completed"
        ? `ChatGPT’s answer ${outcome === "stopped" ? "was stopped" : outcome === "failed" ? "failed" : "stalled"} in Chat On Steroids. Your prompt is saved; you can retry.`
        : "Chat On Steroids recorded no answer for this message. Your prompt is saved; you can retry.");
    if (images.some(picture => !kept(picture) && !lost(picture)))
      throw new ApiError(502, "cos_images_pending", "ChatGPT made an image, but Chat On Steroids hasn’t copied it yet. Keep the chat open in ChatGPT, then retry; your prompt won’t be sent again.");
    return { final, images, interrupted: outcome === "interrupted" };
  }

  // The kept previews of the answer's images, in order. One CoS no longer has
  // or that isn't what its event says is left out; a read that keeps failing
  // is an error to retry, which reads again and never sends the message twice.
  async function generatedImages(client: CoSClient, sessionId: string, pictures: Event[], signal: AbortSignal): Promise<Generated[]> {
    const result: Generated[] = [];
    for (const picture of pictures.filter(kept).slice(0, MAX_GENERATED)) {
      for (let attempt = 0; ; attempt++) {
        try {
          const image = checkedPreview(await client.get<NativeImage>(`/v1/sessions/${sessionId}/images/${picture.position}`, signal), picture);
          if (image) result.push(image);
          break;
        } catch (error) {
          if (signal.aborted) throw error;
          if (error instanceof CoSError && error.status === 404) break;
          const transient = error instanceof CoSError && (error.status === 0 || error.status === 503 || error.status === 504);
          if (!transient || attempt >= 5)
            throw new ApiError(502, "cos_image_read_failed", "Chat On Steroids couldn’t return an image from this answer just now. Retry to read it again; your prompt won’t be sent twice.");
          await sleep(Math.min(pollMs * 2 ** attempt, 8_000), signal);
        }
      }
    }
    return result;
  }

  // The answer whole, as Markdown export reads it: links and drawn tables as
  // Markdown, never the event's text cut at 4,000 characters. A busy read is
  // tried again; one that still fails is an error to retry, which reads again
  // and never sends the message a second time.
  async function wholeText(client: CoSClient, sessionId: string, event: Event, signal: AbortSignal) {
    const unread = () => new ApiError(502, "cos_read_failed", "Chat On Steroids couldn’t return this whole answer just now. Retry to read it again; your prompt won’t be sent twice.");
    if (!event.messageId) {
      const text = event.message?.text;
      if (typeof text === "string" && !event.message?.truncated) return { content: text, cut: false };
      throw unread();
    }
    for (let attempt = 0; ; attempt++) {
      try {
        const whole = await client.get<MessageText>(`/v1/sessions/${sessionId}/messages/${encodeURIComponent(event.messageId)}/text`, signal);
        if (typeof whole.text !== "string") throw unread();
        return { content: whole.text, cut: whole.truncated === true };
      } catch (error) {
        if (signal.aborted) throw error;
        const transient = error instanceof CoSError && (error.status === 0 || error.status === 503 || error.status === 504);
        if (!transient || attempt >= 5) throw unread();
        await sleep(Math.min(pollMs * 2 ** attempt, 8_000), signal);
      }
    }
  }

  // Ends what Canvas started when the person disconnects mid-answer.
  async function abandon(client: CoSClient, sessionId: string, inputId: string) {
    const signal = AbortSignal.timeout(5_000);
    const row = await findInput(client, inputId, signal);
    if (row && row.delivery === "pending") await client.post(`/v1/inputs/${inputId}/cancel`, {}, signal);
    const detail = await client.get<SessionDetail>(`/v1/sessions/${sessionId}?live=1`, signal);
    const turnId = detail.live?.activeTurnId;
    if (turnId) await client.post(`/v1/sessions/${sessionId}/stop`, { turnId }, signal);
  }

  async function generate({ model, reasoning, messages, parent, inputId, signal }: GenerateRequest): Promise<Completion & { cos: CoSLink; generated?: Generated[] }> {
    // Allow actions may have been switched on since the last look.
    if (enabled && status !== "connected") await open(signal).catch(() => {});
    const offered = (await models(signal)).find(m => m.id === model);
    if (!offered) throw new ApiError(404, "model_unavailable", `${COS_NAME} doesn’t list this model for your ChatGPT account. Choose another model.`);
    const effort = reasoning && offered.efforts?.includes(reasoning) ? reasoning : offered.defaultEffort!;
    let sessionId = inputId;
    // The outbox id being waited for: this attempt's, or its fresh-chat fallback's.
    let id = inputId;
    let used: CoSClient | undefined;
    try {
      return await withClient(async client => {
        used = client;
        if (status === "actions_off") failed("actions_off");
        // Run again from the start when CoS restarted mid-request.
        ({ id, sessionId } = { id: inputId, sessionId: inputId });
        let from = 0;
        // Every message goes plain: exactly what Canvas sends, nothing added by CoS.
        async function send(body: Record<string, unknown>, { text, images: uploads }: Outgoing) {
          if (uploads.length && !images) throw new ApiError(400, "image_unsupported", TEXT_ONLY);
          // Staged one at a time, each within CoS's body limit, then named on the send.
          const attachmentIds: string[] = [];
          for (const upload of uploads)
            attachmentIds.push((await client.post<Staged>("/v1/attachments", upload, signal)).attachment.id);
          try {
            await client.post("/v1/inputs", {
              ...body,
              plain: true,
              text,
              model,
              reasoningEffort: effort,
              ...(attachmentIds.length ? { attachmentIds } : {}),
            }, signal);
          } catch (error) {
            // A new chat named by this id already got it: wait for its answer.
            if (error instanceof CoSError && error.code === "already_delivered") return;
            if (error instanceof CoSError && error.code === "body_too_large") throw new ApiError(413, "cos_too_long", TOO_LONG);
            throw error;
          }
        }
        // A new chat that starts from the message the prompt follows.
        const fresh = async (outboxId: string) => {
          await send({ id: outboxId }, openingMessage(messages));
          ({ id, sessionId, from } = { id: outboxId, sessionId: outboxId, from: 0 });
        };
        const fallback = fallbackId(inputId);
        let branched = false;
        const existing = await findInput(client, inputId, signal);
        if (existing && failedRow(existing)) {
          // A branch the page couldn't make went on as a new chat, or goes on as one now.
          const again = await findInput(client, fallback, signal);
          if (again) {
            if (failedRow(again)) throw new NotSent(again);
            ({ id, sessionId } = { id: fallback, sessionId: again.deliveredSessionId ?? again.sessionId ?? fallback });
          } else if (branchFailure(existing)) await fresh(fallback);
          else throw new NotSent(existing);
        } else if (existing) {
          // A retry of an attempt CoS already holds: wait for it, never send again.
          sessionId = existing.deliveredSessionId ?? existing.sessionId ?? inputId;
        } else {
          const target = await continuation(client, parent, messages, signal);
          const point = target ? undefined : await branchPoint(client, parent, messages, signal);
          if (target) {
            ({ sessionId, from } = target);
            await send({ id: inputId, sessionId }, followUpMessage(messages));
          } else if (point) {
            // ChatGPT's own branch keeps the chat's history up to that answer: only the prompt goes.
            try {
              await send({ id: inputId, branch: point }, followUpMessage(messages));
              branched = true;
            } catch (error) {
              if (!(error instanceof CoSError && error.code === "branch_refused")) throw error;
              await fresh(fallback);
            }
          } else await fresh(inputId);
        }
        let turn: Awaited<ReturnType<typeof answer>>;
        try {
          turn = await answer(client, sessionId, id, from, signal);
        } catch (error) {
          // Nothing reached ChatGPT from a branch it couldn't make: open a new chat instead.
          if (!(error instanceof NotSent) || id !== inputId || !(branched || branchFailure(error.row))) throw error;
          await fresh(fallback);
          turn = await answer(client, sessionId, id, from, signal);
        }
        const { final, images: pictures, interrupted } = turn;
        // An answer that is only images may have no text at all.
        const { content, cut } = final ? await wholeText(client, sessionId, final, signal) : { content: "", cut: false };
        const saved = pictures.length ? await generatedImages(client, sessionId, pictures, signal) : [];
        if (!content.trim() && !saved.length)
          throw pictures.length
            ? new ApiError(502, "cos_images_unavailable", "ChatGPT made an image, but Chat On Steroids couldn’t keep a copy of it (its image storage may be full). Open the chat in ChatGPT to see it, or retry to ask ChatGPT again.")
            : new ApiError(502, "invalid_response", "Chat On Steroids returned an empty answer. Your prompt is saved; you can retry.");
        // Where a follow-up continues: the final text, or the last image of an answer without one.
        const messageId = final?.messageId ?? pictures.at(-1)?.messageId;
        return {
          content,
          model: typeof final?.resolvedModel === "string" && MODEL_ID.test(final.resolvedModel) ? final.resolvedModel : model,
          finishReason: cut || interrupted ? "length" : "stop",
          cos: {
            sessionId,
            ...(messageId ? { messageId } : {}),
            // The answer as Canvas sends it later: its text, and a note for its images.
            digest: digest([...messages, { role: "assistant", content: withGeneratedNote(content, saved.length) }]),
          },
          ...(saved.length ? { generated: saved } : {}),
        };
      }, signal);
    } catch (error) {
      if (signal.aborted && signal.reason instanceof ApiError && signal.reason.code === "cos_disconnected" && used)
        await abandon(used, sessionId, id).catch(() => {});
      throw refusal(error);
    }
  }

  return { state, refresh, connect, disconnect, models, generate };
}

export type CoSBridge = ReturnType<typeof createCoSBridge>;
