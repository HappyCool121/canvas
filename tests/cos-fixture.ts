// A stand-in for the Chat On Steroids local control API, for tests only. It
// keeps sessions in memory and answers each message after a short delay.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { TEXT_CAP, TEXT_ROUTE } from "../server/cos/protocol";

type Row = Record<string, unknown> & { seq: number; position: number; kind: string; text?: string };
type Session = { id: string; conversationId: string | null; events: Row[]; activeTurnId: string | null };
type Input = {
  id: string; sessionId: string | null; deliveredSessionId: string | null; conversationId: string | null;
  state: string; delivery: string; messageId: string | null; error: string | null; text: string; model?: string; reasoningEffort?: string;
};
export type Behavior = {
  // The answer to a delivered message; `null` holds the turn open until release().
  reply: (text: string, session: string) => string | null;
  deliver: "sent" | "not_sent";
  outcome: string;
  chatError: boolean;
  delayMs: number;
};

export async function fakeCoS(options: { actions?: boolean; modelsReady?: boolean; fullText?: boolean; protocol?: number; streamLifeMs?: number; streamsBusy?: boolean } = {}) {
  const settings = { actions: true, modelsReady: true, fullText: true, protocol: 1, streamLifeMs: 30_000, streamsBusy: false, ...options };
  const directory = await mkdtemp(path.join(tmpdir(), "canvas-cos-"));
  let token = randomBytes(24).toString("base64url");
  const behavior: Behavior = {
    reply: (text) => `Answer to: ${text.split("\n").at(-1)}`,
    deliver: "sent",
    outcome: "completed",
    chatError: false,
    delayMs: 20,
  };
  const sessions = new Map<string, Session>();
  const inputs: Input[] = [];
  const requests: Array<{ method: string; path: string; headers: IncomingMessage["headers"]; body?: Record<string, unknown> }> = [];
  const listeners = new Map<string, Set<(row: Row) => void>>();
  const held = new Map<string, () => void>();
  let turns = 0;

  const cut = (text: string) => ({ text: text.slice(0, TEXT_CAP), chars: text.length, truncated: text.length > TEXT_CAP });
  const project = ({ text, ...row }: Row) => text === undefined ? row : { ...row, message: cut(text) };
  function record(session: Session, row: Record<string, unknown> & { kind: string; text?: string }) {
    const seq = session.events.length;
    const full: Row = { ...row, seq, position: seq, time: Date.now() };
    session.events.push(full);
    for (const listener of listeners.get(session.id) ?? []) listener(full);
    return full;
  }
  function deliver(input: Input) {
    if (behavior.deliver === "not_sent") {
      Object.assign(input, { state: "failed", delivery: "not_sent", error: "The browser extension isn’t connected" });
      return;
    }
    const sessionId = input.sessionId ?? input.id;
    let session = sessions.get(sessionId);
    if (!session) sessions.set(sessionId, session = { id: sessionId, conversationId: null, events: [], activeTurnId: null });
    session.conversationId ??= `conversation-${sessionId}`;
    const turnId = `turn-${++turns}`;
    const user = record(session, { kind: "user_message", turnId, text: input.text, messageId: `user-${turns}`, inputId: input.id });
    Object.assign(input, { state: "sent", delivery: "sent", deliveredSessionId: sessionId, conversationId: session.conversationId, messageId: user.messageId });
    session.activeTurnId = turnId;
    const finish = (answer: string) => setTimeout(() => {
      if (behavior.chatError) record(session, { kind: "chat_error", turnId, text: "You’ve reached the usage limit", blocking: true, recoverable: false });
      else record(session, { kind: "assistant_message", turnId, text: answer, messageId: `answer-${turnId}`, final: true, state: "final", resolvedModel: input.model });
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
    return text ? JSON.parse(text) : undefined;
  }
  const server = createServer(async (req, res) => {
    const port = (server.address() as AddressInfo).port;
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const body = req.method === "POST" ? await readBody(req) : undefined;
    requests.push({ method: req.method ?? "", path: url.pathname + url.search, headers: req.headers, ...(body ? { body } : {}) });
    if (req.headers.origin !== undefined) return reply(res, 403, { error: "origin_forbidden" });
    if (req.headers.host !== `127.0.0.1:${port}`) return reply(res, 403, { error: "host_forbidden" });
    if (req.headers.authorization !== `Bearer ${token}`) return reply(res, 401, { error: "unauthorized" });
    const route = url.pathname;
    let match: RegExpMatchArray | null;
    if (req.method === "GET" && route === "/v1/health")
      return reply(res, 200, {
        ok: true, protocol: settings.protocol, appVersion: "2.1.55-test",
        routes: ["/v1/health", "/v1/sessions/{id}/events", ...(settings.fullText ? [TEXT_ROUTE] : [])],
        actions: { enabled: settings.actions, routes: ["POST /v1/inputs"] },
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
      return reply(res, 200, { inputs: inputs.map(({ text: _text, ...row }) => row), total: inputs.length });
    if (req.method === "POST" && route === "/v1/inputs") {
      if (!settings.actions) return reply(res, 403, { error: "actions_disabled" });
      const existing = inputs.find(row => row.id === body.id);
      if (existing) return reply(res, 200, { input: existing, replayed: true });
      if (body.sessionId !== undefined) {
        const session = sessions.get(body.sessionId);
        if (!session) return reply(res, 404, { error: "session_not_found" });
        if (session.activeTurnId) return reply(res, 409, { error: "would_interrupt" });
      } else if (sessions.get(body.id)?.conversationId) return reply(res, 409, { error: "already_delivered" });
      if (body.model && !["gpt-6", "gpt-6-mini"].includes(body.model)) return reply(res, 409, { error: "model_unknown" });
      const input: Input = {
        id: body.id, sessionId: body.sessionId ?? null, deliveredSessionId: null, conversationId: null,
        state: "queued", delivery: "pending", messageId: null, error: null, text: body.text, model: body.model, reasoningEffort: body.reasoningEffort,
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
        const messageId = decodeURIComponent(match[1]);
        const row = session.events.filter(e => e.kind === "assistant_message" && e.messageId === messageId).at(-1);
        if (!row) return reply(res, 404, { error: "message_not_found" });
        return reply(res, 200, { messageId, turnId: row.turnId ?? null, final: row.final, text: `${row.text}`, chars: row.text!.length, truncated: false });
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
