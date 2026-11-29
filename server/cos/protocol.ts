// The parts of the Chat On Steroids local control API (protocol 1) that Canvas
// uses. Shapes follow src/shared/control-api.ts in
// https://github.com/totec448-spec/chat-on-steroids (MIT License).

export const PROTOCOL = 1;
// The route a CoS build offers for an answer's whole text, listed in /v1/health.
export const TEXT_ROUTE = "/v1/sessions/{id}/messages/{messageId}/text";
// Longest text the event and outbox reads return.
export const TEXT_CAP = 4_000;
// What a CoS build does beyond its routes, listed in /v1/health's `features`.
// Canvas needs plain messages: sent as written, with no instructions, Skills or
// app mention added and no length limit of CoS's own.
export const PLAIN_FEATURE = "plain-inputs";
// A new chat may start as ChatGPT's own branch of a recorded chat at one reply.
export const BRANCH_FEATURE = "branch-inputs";
// `native_image` events name their message and state, and IMAGE_ROUTE returns
// the preview CoS kept of each image ChatGPT generated.
export const IMAGES_FEATURE = "native-images";
export const IMAGE_ROUTE = "/v1/sessions/{id}/images/{position}";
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
  features?: string[];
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
  // `native_image`: an image ChatGPT generated, revised in place (same position,
  // new seq) as it finishes and its preview is kept.
  providerStatus?: string;
  previewStatus?: string;
  previewError?: string;
  width?: number;
  height?: number;
  previewWidth?: number;
  previewHeight?: number;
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

// One generated image's kept preview, from IMAGE_ROUTE: WebP as base64.
export type NativeImage = { position: number; messageId: string; turnId: string | null; mimeType: string; width: number; height: number; bytes: number; data: string };

// The whole-answer read, in CoS builds that list TEXT_ROUTE.
export type MessageText = { messageId: string; turnId: string | null; final: boolean; text: string; chars: number; truncated: boolean };
