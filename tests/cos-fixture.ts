// A stand-in for the Chat On Steroids local control API, for tests only. It
// keeps sessions in memory and answers each message after a short delay. By
// default it is the Canvas build (plain messages, ChatGPT branches, whole
// answers); `stock` is a build without those.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ATTACH_ROUTE, BRANCH_FEATURE, IMAGE_ROUTE, IMAGES_FEATURE, PLAIN_FEATURE, TEXT_CAP, TEXT_ROUTE } from "../server/cos/protocol";

type Row = Record<string, unknown> & { seq: number; position: number; kind: string; text?: string };
type Session = { id: string; conversationId: string | null; events: Row[]; activeTurnId: string | null };
type Input = {
  id: string; sessionId: string | null; deliveredSessionId: string | null; conversationId: string | null;
  state: string; delivery: string; messageId: string | null; error: string | null; text: string; model?: string; reasoningEffort?: string;
  attachmentIds?: string[]; branch?: { sessionId: string; conversationId: string; messageId: string };
};
// The fields POST /v1/inputs takes; real CoS refuses any other.
const SEND_FIELDS = ["id", "sessionId", "projectId", "text", "interrupt", "model", "reasoningEffort"];
// What CoS's page says when ChatGPT offers no Branch in new chat (BRANCH_ERRORS).
export const BRANCH_UNAVAILABLE = "ChatGPT did not offer Branch in new chat for that reply. Open the original chat, then try again.";
// A real 1×1 lossless WebP; `webp(salt)` appends bytes that decoders ignore, so
// each image is its own file.
const PIXEL = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");
export const webp = (salt: string) => Buffer.concat([PIXEL, Buffer.from(salt)]);
// Images ChatGPT generates for a turn. The classic page records a final answer
// with them (empty unless `text`); the newer page records none for an answer
// that is only images. Each preview is kept `lagMs` after the turn ends, or
// stays pending, or is given up with that error.
export type ImageTurn = { count?: number; shell?: "classic" | "new"; text?: boolean; lagMs?: number; preview?: "available" | "pending" | string };
export type Behavior = {
  // The answer to a delivered message; `null` holds the turn open until release().
  reply: (text: string, session: string) => string | null;
  deliver: "sent" | "not_sent";
  outcome: string;
  chatError: boolean;
  // An error card ChatGPT shows instead of an answer; the turn then ends failed unless `cardHolds`.
  card: string | null;
  cardHolds: boolean;
  // The page can't make a branch, or CoS refuses one when it is sent.
  branchFails: boolean;
  refuseBranch: boolean;
  // How many whole-text reads answer 503 busy before one succeeds.
  textBusy: number;
  // The next turns make images, and how many image reads answer 503 busy.
  image: ImageTurn | null;
  imageBusy: number;
  delayMs: number;
};

export async function fakeCoS(options: { actions?: boolean; modelsReady?: boolean; fullText?: boolean; attachments?: boolean; protocol?: number; streamLifeMs?: number; streamsBusy?: boolean; stock?: boolean; branching?: boolean; images?: boolean } = {}) {
  const settings = { actions: true, modelsReady: true, fullText: true, attachments: true, protocol: 1, streamLifeMs: 30_000, streamsBusy: false, stock: false, branching: true, images: true, ...options };
  const directory = await mkdtemp(path.join(tmpdir(), "canvas-cos-"));
  let token = randomBytes(24).toString("base64url");
  const behavior: Behavior = {
    reply: (text) => `Answer to: ${text.split("\n").at(-1)}`,
    deliver: "sent",
    outcome: "completed",
    chatError: false,
    card: null,
    cardHolds: false,
    branchFails: false,
    refuseBranch: false,
    textBusy: 0,
    image: null,
    imageBusy: 0,
    delayMs: 20,
  };
  const sessions = new Map<string, Session>();
  const inputs: Input[] = [];
  // Images staged by POST /v1/attachments, by id.
  const staged = new Map<string, { name: string; bytes: Buffer }>();
  // Kept previews of generated images, by session and event position.
  const previews = new Map<string, Buffer>();
  let pictures = 0;
  const requests: Array<{ method: string; path: string; headers: IncomingMessage["headers"]; body?: Record<string, unknown> }> = [];
  const listeners = new Map<string, Set<(row: Row) => void>>();
  const held = new Map<string, () => void>();
  let turns = 0;

  const cut = (text: string) => ({ text: text.slice(0, TEXT_CAP), chars: text.length, truncated: text.length > TEXT_CAP });
  const project = ({ text, ...row }: Row) => text === undefined ? row : { ...row, message: cut(text) };
  function record(session: Session, row: Record<string, unknown> & { kind: string; text?: string }) {
    const seq = session.events.length;
    // A revised row keeps its first position and takes a new seq.
    const full: Row = { ...row, seq, position: typeof row.position === "number" ? row.position : seq, time: Date.now() };
    session.events.push(full);
    for (const listener of listeners.get(session.id) ?? []) listener(full);
    return full;
  }
  function deliver(input: Input) {
    if (behavior.deliver === "not_sent" || (input.branch && behavior.branchFails)) {
      Object.assign(input, { state: "failed", delivery: "not_sent", error: input.branch && behavior.branchFails ? BRANCH_UNAVAILABLE : "The browser extension isn’t connected" });
      return;
    }
    const sessionId = input.sessionId ?? input.id;
    let session = sessions.get(sessionId);
    if (!session) {
      sessions.set(sessionId, session = { id: sessionId, conversationId: null, events: [], activeTurnId: null });
      // ChatGPT's branch holds its source chat's history up to the reply it was made at.
      const source = input.branch && sessions.get(input.branch.sessionId);
      if (source) {
        const end = source.events.findIndex(row => row.messageId === input.branch!.messageId);
        for (const { seq: _seq, position: _position, time: _time, ...row } of source.events.slice(0, end + 1))
          if (row.kind === "user_message" || row.kind === "assistant_message" || row.kind === "native_image") record(session, { ...row, inputId: undefined, branched: true });
      }
    }
    session.conversationId ??= crypto.randomUUID();
    const turnId = `turn-${++turns}`;
    const user = record(session, { kind: "user_message", turnId, text: input.text, messageId: crypto.randomUUID(), inputId: input.id, attachments: input.attachmentIds?.length ?? 0 });
    Object.assign(input, { state: "sent", delivery: "sent", deliveredSessionId: sessionId, conversationId: session.conversationId, messageId: user.messageId });
    session.activeTurnId = turnId;
    const finish = (answer: string) => setTimeout(() => {
      if (behavior.card) {
        record(session, { kind: "chat_error", turnId, text: behavior.card, blocking: false, recoverable: false });
        if (behavior.cardHolds) return;
        record(session, { kind: "turn_end", turnId, outcome: "failed" });
        session.activeTurnId = null;
        return;
      }
      const image = behavior.image;
      if (behavior.chatError) record(session, { kind: "chat_error", turnId, text: "You’ve reached the usage limit", blocking: true, recoverable: false });
      else if (image) {
        // Each image is ChatGPT's own message, recorded pending until its preview is kept.
        const made = Array.from({ length: image.count ?? 1 }, () => record(session, {
          kind: "native_image", turnId, messageId: crypto.randomUUID(), providerStatus: "finished_successfully",
          previewStatus: "pending", width: 1024, height: 1024,
        }));
        if (image.shell !== "new" || image.text)
          record(session, { kind: "assistant_message", turnId, text: image.text ? answer : "", messageId: crypto.randomUUID(), final: true, state: "final", resolvedModel: input.model });
        setTimeout(() => {
          for (const { seq: _seq, time: _time, ...row } of made) {
            if (image.preview === "pending") continue;
            if (image.preview && image.preview !== "available") { record(session, { ...row, previewStatus: "unavailable", previewError: image.preview }); continue; }
            previews.set(`${session.id}/${row.position}`, webp(`image-${++pictures}`));
            record(session, { ...row, previewStatus: "available", previewWidth: 1, previewHeight: 1 });
          }
        }, image.lagMs ?? 0);
      } else record(session, { kind: "assistant_message", turnId, text: answer, messageId: crypto.randomUUID(), final: true, state: "final", resolvedModel: input.model });
      record(session, { kind: "turn_end", turnId, outcome: behavior.chatError ? "failed" : behavior.outcome });
      session.activeTurnId = null;
    }, behavior.delayMs);
    const answer = behavior.reply(input.text, sessionId);
    if (answer === null) held.set(input.id, () => finish(`Held answer to: ${input.text.split("\n").at(-1)}`));
    else finish(answer);
  }

  function reply(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
    res.end(JSON.stringify(body));
  }
  async function readBody(req: IncomingMessage) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    return { size: Buffer.byteLength(text), body: text ? JSON.parse(text) : undefined };
  }
  const server = createServer(async (req, res) => {
    const port = (server.address() as AddressInfo).port;
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const { size, body } = req.method === "POST" ? await readBody(req) : { size: 0, body: undefined };
    // CoS's body limit: 512 KiB, 16 MiB for a message to the Canvas build, or 17 MiB for staging an image.
    const limit = url.pathname === "/v1/attachments" ? 17 : url.pathname === "/v1/inputs" && !settings.stock ? 16 : 0.5;
    if (size > limit * 1024 * 1024) return reply(res, 413, { error: "body_too_large" });
    requests.push({ method: req.method ?? "", path: url.pathname + url.search, headers: req.headers, ...(body ? { body } : {}) });
    if (req.headers.origin !== undefined) return reply(res, 403, { error: "origin_forbidden" });
    if (req.headers.host !== `127.0.0.1:${port}`) return reply(res, 403, { error: "host_forbidden" });
    if (req.headers.authorization !== `Bearer ${token}`) return reply(res, 401, { error: "unauthorized" });
    const route = url.pathname;
    let match: RegExpMatchArray | null;
    if (req.method === "GET" && route === "/v1/health")
      return reply(res, 200, {
        ok: true, protocol: settings.protocol, appVersion: "2.1.55-test",
        routes: ["/v1/health", "/v1/sessions/{id}/events", ...(settings.fullText ? [TEXT_ROUTE] : []), ...(settings.images && !settings.stock ? [IMAGE_ROUTE] : [])],
        actions: { enabled: settings.actions, routes: ["POST /v1/inputs", ...(settings.attachments ? [ATTACH_ROUTE] : [])] },
        ...(settings.stock ? {} : { features: [PLAIN_FEATURE, "whole-text-events", ...(settings.branching ? [BRANCH_FEATURE] : []), ...(settings.images ? [IMAGES_FEATURE] : [])] }),
      });
    if (req.method === "GET" && route === "/v1/models")
      return reply(res, 200, settings.modelsReady ? {
        state: "ready", observedAt: Date.now(), models: [
          { id: "gpt-6", label: "GPT-6", efforts: ["low", "medium", "high", "pro"] },
          { id: "gpt-6-mini", label: "GPT-6 Mini", efforts: ["none", "low"] },
          { id: "gpt-6-pro", label: "GPT-6 Pro", efforts: ["pro"] },
        ],
      } : { state: "pending", observedAt: null, models: [] });
    if (req.method === "GET" && route === "/v1/inputs")
      return reply(res, 200, { inputs: inputs.map(({ text: _text, attachmentIds, branch: _branch, ...row }) => ({ ...row, attachments: attachmentIds?.length ?? 0 })), total: inputs.length });
    if (req.method === "POST" && route === "/v1/attachments" && settings.attachments) {
      if (!settings.actions) return reply(res, 403, { error: "actions_disabled" });
      if (!/^[^/\\]{1,250}\.(png|jpe?g|webp|gif)$/i.test(body?.name ?? "")) return reply(res, 400, { error: "unsupported_attachment" });
      if (typeof body.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.data)) return reply(res, 400, { error: "invalid_body" });
      const bytes = Buffer.from(body.data, "base64");
      if (bytes.length > 12 * 1024 * 1024) return reply(res, 413, { error: "attachment_too_large" });
      const id = crypto.randomUUID();
      staged.set(id, { name: body.name, bytes });
      return reply(res, 201, { attachment: { id, name: body.name, size: bytes.length, mimeType: `image/${body.name.split(".").at(-1).toLowerCase().replace("jpg", "jpeg")}` } });
    }
    if (req.method === "POST" && route === "/v1/inputs") {
      if (!settings.actions) return reply(res, 403, { error: "actions_disabled" });
      const fields = [...SEND_FIELDS, ...(settings.attachments ? ["attachmentIds"] : []), ...(settings.stock ? [] : ["plain"]), ...(settings.branching && !settings.stock ? ["branch"] : [])];
      if (!body || Object.keys(body).some(key => !fields.includes(key))) return reply(res, 400, { error: "invalid_body", detail: "unknown field" });
      if (typeof body.text !== "string" || !body.text.trim() || (!body.plain && body.text.length > 64_000)) return reply(res, 400, { error: "invalid_body", detail: "text is not valid" });
      if (body.branch !== undefined && body.sessionId !== undefined) return reply(res, 400, { error: "invalid_body", detail: "branch is not valid" });
      if (body.attachmentIds?.some((id: string) => !staged.has(id))) return reply(res, 409, { error: "attachment_missing" });
      const existing = inputs.find(row => row.id === body.id);
      if (existing) return reply(res, 200, { input: existing, replayed: true });
      if (body.sessionId !== undefined) {
        const session = sessions.get(body.sessionId);
        if (!session) return reply(res, 404, { error: "session_not_found" });
        if (session.activeTurnId) return reply(res, 409, { error: "would_interrupt" });
      } else if (sessions.get(body.id)?.conversationId) return reply(res, 409, { error: "already_delivered" });
      if (body.branch) {
        const source = sessions.get(body.branch.sessionId);
        if (!source || behavior.refuseBranch) return reply(res, 409, { error: "branch_refused", detail: "This chat cannot be branched" });
        if (source.conversationId !== body.branch.conversationId) return reply(res, 409, { error: "branch_refused", detail: "The chat you branched from changed; branch again from its reply" });
        if (source.activeTurnId) return reply(res, 409, { error: "branch_refused", detail: "Wait until the chat you branch from finishes its turn, then send again" });
      }
      if (body.model && !["gpt-6", "gpt-6-mini"].includes(body.model)) return reply(res, 409, { error: "model_unknown" });
      const input: Input = {
        id: body.id, sessionId: body.sessionId ?? null, deliveredSessionId: null, conversationId: null,
        state: "queued", delivery: "pending", messageId: null, error: null, text: body.text, model: body.model, reasoningEffort: body.reasoningEffort,
        ...(body.attachmentIds ? { attachmentIds: body.attachmentIds } : {}),
        ...(body.branch ? { branch: body.branch } : {}),
      };
      inputs.push(input);
      setTimeout(() => deliver(input), behavior.delayMs);
      return reply(res, 202, { input, replayed: false });
    }
    if (req.method === "POST" && (match = route.match(/^\/v1\/inputs\/([^/]+)\/cancel$/))) {
      const input = inputs.find(row => row.id === match![1]);
      if (input && input.delivery === "pending") Object.assign(input, { state: "cancelled", delivery: "not_sent" });
      return reply(res, input ? 200 : 404, input ? { input, cancelled: true } : { error: "input_not_found" });
    }
    if ((match = route.match(/^\/v1\/sessions\/([0-9a-z-]+)(\/.*)?$/))) {
      const session = sessions.get(match[1]);
      if (!session) return reply(res, 404, { error: "session_not_found" });
      const rest = match[2] ?? "";
      const kinds = url.searchParams.get("kinds")?.split(",");
      const shown = (row: Row) => !kinds || kinds.includes(row.kind);
      if (req.method === "GET" && rest === "")
        return reply(res, 200, {
          session: { id: session.id, conversationId: session.conversationId, userMessages: session.events.filter(e => e.kind === "user_message").length, activeTurnId: session.activeTurnId },
          ...(url.searchParams.get("live") === "1" ? { live: { activeTurnId: session.activeTurnId, stopPending: false } } : {}),
        });
      if (req.method === "POST" && rest === "/stop") {
        const release = [...held.entries()].find(([id]) => inputs.find(row => row.id === id)?.deliveredSessionId === session.id);
        if (release) { held.delete(release[0]); behavior.outcome = "stopped"; release[1](); }
        return reply(res, 202, { live: { activeTurnId: session.activeTurnId, stopPending: true } });
      }
      if (req.method === "GET" && rest === "/events") {
        const limit = Number(url.searchParams.get("limit") ?? 50);
        const from = url.searchParams.get("from");
        const rows = session.events.filter(shown);
        const page = from === null ? rows.slice(-limit) : rows.filter(row => row.seq >= Number(from)).slice(0, limit);
        const nextFrom = page.reduce((next, row) => Math.max(next, row.seq + 1), from === null ? 0 : Number(from));
        return reply(res, 200, { events: page.map(project), total: session.events.length, nextFrom });
      }
      if (req.method === "GET" && rest === "/events/stream") {
        if (settings.streamsBusy) return reply(res, 503, { error: "busy", detail: "too many event streams are open" });
        const from = Number(url.searchParams.get("from") ?? 0);
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "close" });
        res.write(": stream open\n\n");
        const send = (row: Row) => { if (shown(row)) res.write(`id: ${row.seq}\nevent: ${row.kind}\ndata: ${JSON.stringify(project(row))}\n\n`); };
        for (const row of session.events) if (row.seq >= from) send(row);
        const set = listeners.get(session.id) ?? new Set();
        listeners.set(session.id, set.add(send));
        const end = setTimeout(() => res.end(`event: end\ndata: {"reason":"max_duration"}\n\n`), settings.streamLifeMs);
        res.on("close", () => { clearTimeout(end); set.delete(send); });
        return;
      }
      if (req.method === "GET" && (match = rest.match(/^\/messages\/([^/]+)\/text$/)) && settings.fullText) {
        if (behavior.textBusy > 0) { behavior.textBusy--; return reply(res, 503, { error: "busy", detail: "too many journal reads in flight; retry shortly" }); }
        const messageId = decodeURIComponent(match[1]);
        const row = session.events.filter(e => e.kind === "assistant_message" && e.messageId === messageId).at(-1);
        if (!row) return reply(res, 404, { error: "message_not_found" });
        return reply(res, 200, { messageId, turnId: row.turnId ?? null, final: row.final, text: `${row.text}`, chars: row.text!.length, truncated: false });
      }
      if (req.method === "GET" && (match = rest.match(/^\/images\/(\d+)$/)) && settings.images && !settings.stock) {
        if (behavior.imageBusy > 0) { behavior.imageBusy--; return reply(res, 503, { error: "busy", detail: "too many journal reads in flight; retry shortly" }); }
        const position = Number(match[1]);
        const bytes = previews.get(`${session.id}/${position}`);
        const row = session.events.filter(e => e.kind === "native_image" && e.position === position).at(-1);
        if (!bytes || !row) return reply(res, 404, { error: "image_not_found" });
        return reply(res, 200, { position, messageId: row.messageId, turnId: row.turnId ?? null, mimeType: "image/webp", width: 1, height: 1, bytes: bytes.length, data: bytes.toString("base64") });
      }
    }
    return reply(res, 404, { error: "not_found" });
  });
  async function publish() {
    const port = (server.address() as AddressInfo).port;
    await writeFile(path.join(directory, "token"), `${token}\n`, { mode: 0o600 });
    await writeFile(path.join(directory, "endpoint.json"), JSON.stringify({ protocol: settings.protocol, port, pid: process.pid, appVersion: "2.1.55-test", startedAt: new Date().toISOString() }));
  }
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  await publish();
  return {
    directory,
    settings,
    behavior,
    sessions,
    inputs,
    staged,
    previews,
    requests,
    get token() { return token; },
    // Finishes a held answer.
    release(inputId: string) { held.get(inputId)?.(); held.delete(inputId); },
    // CoS writes a new token each launch.
    async restart() { token = randomBytes(24).toString("base64url"); await publish(); },
    async close() {
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
      await rm(directory, { recursive: true, force: true });
    },
  };
}
export type FakeCoS = Awaited<ReturnType<typeof fakeCoS>>;
