import type { Located } from "./locate";
import type { Event } from "./protocol";

// A refusal from the control API, by its own error code. `status` 0 means it
// could not be reached.
export class CoSError extends Error {
  constructor(public status: number, public code: string, public detail?: string) {
    super(detail || code);
  }
}

export type CoSClient = ReturnType<typeof cosClient>;

// Requests go to the loopback listener only. Node's fetch sends no Origin and
// the Host is the listener's own address, which CoS requires.
export function cosClient({ port, token }: Located, fetcher: typeof fetch = fetch) {
  const base = `http://127.0.0.1:${port}`;
  const headers = (json: boolean) => ({
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    ...(json ? { "Content-Type": "application/json" } : {}),
  });
  async function request(method: "GET" | "POST", route: string, body: unknown, signal: AbortSignal | undefined, accept?: string) {
    try {
      return await fetcher(base + route, {
        method,
        headers: { ...headers(body !== undefined), ...(accept ? { Accept: accept } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new CoSError(0, "unreachable");
    }
  }
  async function refusal(response: Response): Promise<never> {
    // CoS answers `{ error: code, detail? }`.
    const data = await response.json().catch(() => null) as { error?: unknown; detail?: unknown } | null;
    throw new CoSError(
      response.status,
      typeof data?.error === "string" ? data.error : "error",
      typeof data?.detail === "string" ? data.detail.slice(0, 500) : undefined,
    );
  }
  async function call<T>(method: "GET" | "POST", route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await request(method, route, body, signal);
    if (!response.ok) await refusal(response);
    const data = await response.json().catch(() => null);
    if (!data || typeof data !== "object") throw new CoSError(response.status, "invalid_response");
    return data as T;
  }
  // Server-Sent Events from /events/stream. Ends at CoS's `end` frame or when
  // the connection closes. A refusal before the first byte throws.
  async function* stream(sessionId: string, from: number, kinds: string[], signal: AbortSignal): AsyncGenerator<Event> {
    const query = new URLSearchParams({ from: String(from), kinds: kinds.join(",") });
    const response = await request("GET", `/v1/sessions/${sessionId}/events/stream?${query}`, undefined, signal, "text/event-stream");
    if (!response.ok) await refusal(response);
    if (!response.body) return;
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          let kind = "message";
          const data: string[] = [];
          for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) kind = line.slice(6).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
          }
          if (kind === "end") return;
          if (!data.length) continue;
          try { yield JSON.parse(data.join("\n")) as Event; } catch { /* A frame that isn't JSON carries nothing Canvas reads. */ }
        }
        if (buffer.length > 4 * 1024 * 1024) throw new CoSError(502, "invalid_response");
      }
    } finally {
      reader.cancel().catch(() => {});
    }
  }
  return {
    get: <T>(route: string, signal?: AbortSignal) => call<T>("GET", route, undefined, signal),
    post: <T>(route: string, body: unknown, signal?: AbortSignal) => call<T>("POST", route, body, signal),
    stream,
  };
}
