// The parts of the Chat On Steroids local control API (protocol 1) that Canvas
// uses. Shapes follow src/shared/control-api.ts in
// https://github.com/totec448-spec/chat-on-steroids (MIT License).

export const PROTOCOL = 1;
// The route a CoS build offers for an answer's whole text, listed in /v1/health.
export const TEXT_ROUTE = "/v1/sessions/{id}/messages/{messageId}/text";
// Longest message POST /v1/inputs accepts.
export const MAX_TEXT = 64_000;
// Longest text the other read routes return.
export const TEXT_CAP = 4_000;
// The action a CoS build offers for staging an image, listed in /v1/health's actions.
export const ATTACH_ROUTE = "POST /v1/attachments";
// Images a message may carry, and the largest one CoS stages.
export const MAX_IMAGES = 20;
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

export type Health = {
  ok: true;
  protocol: number;
  routes: string[];
  actions: { enabled: boolean; routes: string[] };
  appVersion: string;
};

export type Models = {
  // `ready` once CoS has read ChatGPT's model picker.
  state: string;
  models: Array<{ id: string; label: string; efforts: string[] }>;
};

export type Text = { text: string; chars: number; truncated: boolean };

export type Live = {
  activeTurnId: string | null;
  stopPending: boolean;
};

export type SessionDetail = {
  session: { id: string; conversationId: string | null; userMessages: number; activeTurnId: string | null };
  live?: Live | null;
};

export type Event = {
  seq: number;
  position: number;
  time: number;
  kind: string;
  turnId?: string;
  unreadable?: true;
  message?: Text;
  messageId?: string;
  inputId?: string;
  final?: boolean;
  state?: string;
  resolvedModel?: string;
  outcome?: string;
  detail?: string;
  recoverable?: boolean;
  blocking?: boolean;
};

export type Events = { events: Event[]; total: number; nextFrom: number };

export type Input = {
  id: string;
  sessionId: string | null;
  deliveredSessionId: string | null;
  conversationId: string | null;
  // queued, browser, tool, sent, cancelled or failed
  state: string;
  delivery: "sent" | "not_sent" | "unconfirmed" | "pending";
  messageId: string | null;
  error: string | null;
};

export type Inputs = { inputs: Input[]; total: number };

// An image staged by ATTACH_ROUTE, named by `attachmentIds` on a send.
export type Staged = { attachment: { id: string; name: string; size: number; mimeType: string } };

// The whole-answer read, in CoS builds that list TEXT_ROUTE.
export type MessageText = { messageId: string; turnId: string | null; final: boolean; text: string; chars: number; truncated: boolean };
