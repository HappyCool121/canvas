# Canvas — MVP Spec

## Summary

**Canvas** is a web app for interacting with AI through a visual conversation tree. Users can follow a conversation downward, explore alternatives sideways, and return to earlier messages without losing their place.

**MVP success:** A user starts a conversation, creates multiple branches, and resumes any branch with the correct conversation context.

Canvas runs on the user's own machine, with no sign-in or credit limits. The user brings their own keys for any of about 30 OpenAI-compatible providers (OpenAI, Anthropic and Gemini through their compatibility endpoints, DeepSeek, OpenRouter, local servers such as Ollama, or a custom endpoint), connected in the app for the server session or set in `.env`. A hosted version with sign-in, sharing and collaboration lives outside this repository.

## Core Experience

1. **Start a canvas:** Show a prompt composer in the center of an empty workspace. Submitting creates the root user-message bubble.
2. **Receive an answer:** Show a loading placeholder directly below the prompt, then render the completed answer there.
3. **Continue a conversation:** Click an answer to select it and open a follow-up composer. The first follow-up continues downward in that conversation’s column.
4. **Create an alternative:** Submitting another follow-up from a message that already has a continuation creates a branch beside the existing path.
5. **Revisit any message:** Users can select any completed user or assistant bubble and create a follow-up. Branches from user bubbles appear sideways, preserving the original prompt-and-answer pair.
6. **Edit a prompt (v0.2):** Editing a prompt creates a rewritten prompt that branches sideways from the original bubble; its new answer hangs below it. The rewrite replaces the original in context, and the original and its replies stay unchanged.
7. **Attach images (v0.2):** Prompts can include up to six images (picker, paste or drop), shown whole in the prompt bubble. They are sent as PNG, JPEG, GIF or WebP; other formats the browser can decode are converted first. Models that see images receive them as image inputs; image-only prompts are allowed.
8. **Choose a model (v0.3):** Any model from any connected provider, grouped by provider in a searchable menu, or a typed model id. Each answer records its provider and model. Models that cannot see images, and Chat On Steroids, receive each image or page in the branch as text read by the transcriber (see Reading attachments); with Reading attachments off, models that cannot see images receive a text note in place of each image, and attaching is disabled while one is selected.

Visible connectors show each message’s parent: continuations connect bottom to top, and side branches connect bubble sides. Selecting a bubble highlights its path back to the root and shows that path as a flowchart in the top bar. A “Go to root” control returns the viewport to the initial prompt.

**Selection (v0.2):** Selecting a bubble turns it green, opens it in the reading panel and shows the composer; selecting another replaces the panel. Clicking empty canvas or pressing Escape deselects, closing the panel and hiding the composer for an unobstructed map.

## MVP Requirements

**Workspace**

- Desktop-first, pannable and zoomable canvas with a subtle grid, draggable message bubbles, and floating top controls (zoom, fit to view, go to root, minimap, help). The collapsible minimap numbers root bubbles and highlights the selected path.
- A live force layout keeps bubbles apart and arranges them as a mind map. While selected, only that bubble simulates against stationary neighbours; direct dragging moves just the dragged bubble. Deselecting resumes whole-map settling only when needed; a dropped bubble keeps its place relative to its parent. Settled positions are saved, and reopening a canvas does not restart motion.
- Flat, borderless bubbles with no header or footer: white for prompts, larger grey bubbles for answers, green when selected. Each bubble shows a subtle timestamp in its bottom-left corner.
- Answer bubbles have bounded Markdown previews. The full content opens in a right-hand reading panel without moving the graph.
- A collapsible sidebar; the collapsed state is remembered in the local workspace.
- A context meter anchored bottom-left shows the selected branch’s tokens against the chosen model’s context window (from the bundled models.dev catalog; tokens only when unknown), using the provider’s reported usage where available and an estimate otherwise.
- Assistant responses support Markdown headings, nested lists, links, blockquotes, tables, inline code, and fenced code blocks. Raw HTML is disabled.
- The sidebar lists saved canvases, in folders or in “Your space”, and provides “New canvas” (blank or imported from a JSON export), “New folder”, and per-canvas rename, move and delete (with confirmation). Folders and saved custom colors are workspace preferences.
- The reading panel expands from its top-left corner into chat mode: the selected branch as a chat over the whole canvas, with the composer still available; the graph keeps rendering behind it.
- Answers containing an HTML page show a preview in the bubble and the live page in the reader, in a sandboxed frame with scripts allowed and every outside request blocked.

**Conversation behavior**

- Each follow-up sends the root-to-selected-message history plus the new prompt.
- A canvas may have several roots. “Branch off” cuts a branch loose in place (“Continue here”) or copies it to a new canvas (“New chat”); its context then starts at its top bubble. A branch starting with an answer is preceded by a short user turn.
- When the bubble has earlier context, Branch off then asks what happens to it: “Leave it out”, or “Summarize it”. The option names the composer’s model and about how many tokens it will read. It is unavailable without a connected model, when the context exceeds that model’s window, or (on this canvas) while an answer is being written. A summary is a pending answer, saved before it is requested, that opens in the reader. On this canvas it summarizes the path above the cut and becomes the branch’s new root, beside the top bubble; the old link to the cut bubble stays as a dotted line, as that context is no longer sent. A new chat holds only the summary, written from the source canvas’s path up to and including the chosen bubble; no bubbles are copied. Requests below a summary send “Summarize our earlier conversation.” and the summary in place of the earlier messages; nothing can be sent from below it until it is written. A summary that fails or is interrupted offers Retry and “Leave it out”, which removes it and gives what leaving the context out up front would have: on this canvas the branch’s top bubble becomes its own root, and a new chat gets a copy of the branch from the source canvas (or starts blank if that canvas or bubble is gone). The context meter ignores usage reported before a summary.
- Prompts may carry code and text files, sent inline as fenced blocks before the prompt. Models get no tools.
- Each answer records the thinking level it requested; “Default” sends none.
- Sibling branches and messages after the selected message are excluded.
- Existing messages remain unchanged when new branches are added.
- One generation runs per canvas at a time.
- Failed requests preserve the prompt and show an error with a retry action.
- Retry reuses the existing answer placeholder; interrupted requests become retryable after reload.
- Completed responses remain attached to their original canvas when the user switches canvases.
- Responses appear when complete; streaming is deferred.

**Local server**

- One local server, listening on `127.0.0.1` only, serves the interface and API; provider requests pass through it. API requests for other hostnames or from other origins are refused.
- **Provider keys (session):** the user connects any number of providers in the app's provider dialog. The server checks each key without inference (DeepSeek's balance, OpenRouter's key endpoint, Vercel's credits, or the model list) and keeps it in process memory until **Disconnect** or a restart. A DeepSeek key that works but has no balance is refused with a distinct message. Each provider's standard variable in `.env` (for example `OPENAI_API_KEY`) connects it at startup. Keys are never returned by the API, stored in the browser, written to disk or logged. Base URLs must be https, except for loopback and private-network servers; entered base URLs are saved, and keyless local servers reconnect at startup. Without a connected provider, prompts can be drafted but not sent; a chat request for a disconnected provider fails with `not_connected` and the answer stays retryable. Disconnect stops that provider's answers in progress.
- **Chat On Steroids (v0.5):** an opt-in route through the Chat On Steroids desktop app's local control API, described below. It and the ChatGPT plan are the two routes that are not OpenAI-compatible.
- **Requests:** non-streaming Chat Completions with a 4,096-token output cap (16,384 for reasoning models, or when a thinking level is chosen) and a 300-second timeout. DeepSeek receives images through its Files API with thinking disabled; other providers receive them inline. Usage records an estimated cost from catalog list prices, or the provider's reported charge.
- **Reading attachments:** Chat On Steroids and models that cannot see images get every image, PDF page and DOCX page in the branch as text. Before the request, the transcriber (DeepSeek Flash by default; any connected API-key model that sees images can be chosen in the provider dialog, or Off) reads each image that has no transcript yet, one request per image, a few at a time, with its own system prompt (text verbatim as Markdown, tables, LaTeX math, figures described in brackets). Each transcript is saved on the image in the canvas (`ImageRef.transcript`: text, provider, model, label, truncated) as it arrives, and is reused whichever transcriber wrote it, so an image is read once. The request then carries each image as an `Attachment: <name> (transcribed by <model>)` block in `<transcript>` tags before the prompt text, and no image. The pending answer shows "Reading attachments… n/total". A failed reading fails the answer with a retryable error naming the page; a retry reads only what is missing. When the transcriber's provider isn't connected, attaching is refused and the composer asks to connect it; an answer retried then fails with `transcriber_unavailable`. The reader and chat mode show the transcripts under the prompt, collapsed. Off restores the behavior without transcripts. Models that see images and the ChatGPT plan are unchanged. Images an answer generated (see Generated images under the Chat On Steroids bridge) count here too, named "generated image 1": a text-only model reads them as transcripts, or gets the image note with Reading attachments off. A model that sees images, or the ChatGPT plan, gets them with the next prompt, since OpenAI-style APIs refuse images on an assistant turn; the answer's turn then ends with a note that they are attached to the next message. Chat On Steroids never reads or uploads them (see there).

**Storage**

- Persist canvases, messages, positions, selection, unsent drafts, viewport and preferences in the platform's application-data folder (`~/Library/Application Support/Canvas` on macOS, `%APPDATA%\Canvas` on Windows, `$XDG_DATA_HOME/canvas` or `~/.local/share/canvas` elsewhere), or `CANVAS_DATA_DIR`. Keep one JSON per canvas and separate attachment bytes. Serialize disk writes, sync temporary files and atomically replace snapshots. Copy IndexedDB non-destructively with idempotent receipts and separate conflict histories; browser originals remain intact. One active editing tab is supported.
- Save optional message `color`, `displayMode`, and `sizes` fields (`preview`, `compact`, `expanded` → `{ width, height }`); missing fields retain the current appearance. Provide zoom-independent color, compact-title and expanded-content controls around the selected bubble. Resizing must leave unselected bubbles stationary and refresh edge connectors.
- Center the measured branch pill, omit oldest ancestors first and keep an ellipsis navigation menu. Derive titles from the first Markdown heading, otherwise an excerpt of up to 80 characters or an attachment/status label. Frame the first answer in the usable area and cancel camera control on user pan/zoom.
- Save a prompt and pending answer before requesting inference; visibly report storage failures.
- The server keeps no transcripts.

**Deferred:** Native (non-OpenAI-compatible) provider APIs, cloud sync, collaboration, binary non-image attachments, tools, search, branch merging, in-place message editing, response regeneration, showing a model's thinking, and mobile optimization.

## Acceptance Scenarios

- A root prompt produces an answer directly below it.
- A first follow-up continues downward; a second follow-up from the same answer creates a side branch.
- Follow-ups work from both user and assistant messages.
- Each branch receives only its ancestor history.
- Creating or retrying a branch leaves existing branches intact.
- Saved canvases and their layout survive a page reload.
- Key and network failures preserve the user’s work and allow retry.
- A key entered in the app enables sending, survives a page reload, never appears in browser storage, and is cleared by Disconnect.
- Pan, zoom, selection, and “Go to root” make earlier conversations accessible.
- Full Markdown answers can be read in the reading panel without changing node positions.
- Deselecting hides the panel and composer; selecting another bubble replaces the panel content.
- An edited prompt branches from the original and its request excludes the original prompt.
- An attached image reaches a model that sees images as an image input and survives a reload.
- Several providers can be connected at once; an answer uses the provider and model it was requested with, and disconnecting one provider leaves the others connected.
- The context meter and the top-bar path follow the selected bubble.
- Branching off with a summary sends only the summary and the branch, and a new chat starts from the summary alone; a failed summary can be retried or left out, with the same result as leaving it out up front.


## Chat On Steroids bridge (v0.5)

Chat On Steroids (CoS) drives ChatGPT chats in the browser and offers an opt-in local control API: a loopback listener with a per-launch Bearer token in its app-data folder. Canvas uses it as a chat endpoint, with no tools of its own, and needs the Canvas build of CoS: its health lists `plain-inputs` and the whole-text route. Any other build is `outdated`: the card says to run the Canvas build, and nothing is sent.

- **Plain:** every message is sent with `plain: true`, exactly as Canvas builds it. CoS adds no setup, project instructions, Skills, finish instruction or app mention, keeps Goal and Loop off for the chat, and sets no character limit. Neither does Canvas. A prompt CoS can't take (`413`) is `cos_too_long`, and an error card ChatGPT shows instead of an answer (such as "The message you submitted was too long") is `cos_chat_error` with its text. Both are warnings on the answer with Retry, which sends again.

- **Opt-in:** Canvas reads CoS's endpoint and token only after **Connect Chat On Steroids** in the provider dialog; the choice is remembered and reconnects at startup until **Disconnect**. The token is read again on each connection and after a refusal, is never returned, logged or written, and requests carry no Origin. The card says why CoS can't be used yet: not running with its control API, unreachable, an unknown protocol, Allow actions off, or models not read yet.
- **Models:** the account's models as CoS last read them, with the thinking levels Canvas also knows (CoS's `pro` and `ultra` are left out). CoS takes a model and a level together, so a model's default is Medium, or its first level. Answers are text, and the images ChatGPT generates with them when the build lists `native-images`.
- **Images:** with Reading attachments on (the default), CoS gets images as transcripts, as text, and stages no uploads. With it off, a CoS build that lists `POST /v1/attachments` takes images, PDF pages and DOCX pages, which ChatGPT receives as uploads with the message (PNG, JPEG, WebP or GIF, up to 12 MB each, at most 20 per message). A follow-up uploads only its own images. A new chat uploads every image in its branch, and its folded message names each turn's uploads (`[Attached: image-1.png]`); a prompt that is only images sends that line as its text. More than 20 is refused with the way out (Summarize it, or fewer pages), never trimmed. Images count in the chat's digest only where there are some, so text-only answers saved earlier still continue their chats. With an older CoS build its models stay text only: images in the branch become notes, attaching is off, and the card says to update CoS.
- **Branches to chats:** a CoS chat is linear. A completed CoS answer saves its chat, its message and a digest of the Canvas path up to it. A prompt below it, when the context Canvas would send still has that digest:
  1. continues that chat with only the new prompt when the answer is still the chat's latest, with nothing after it and nothing running;
  2. otherwise (a side branch, an edited prompt, a chat that moved on) becomes ChatGPT's own branch of that chat at the answer (`branch` on the send, when health lists `branch-inputs`, the answer's message and the chat's conversation are ChatGPT ids, and the chat isn't writing). ChatGPT keeps the history up to there, and only the prompt is sent;
  3. otherwise a new chat opens. Its first message is the prompt alone, or the message the prompt follows and the prompt folded into one (a note, that message in `<turn>` tags, then "My last message:"). A branch cut loose, an answer from another route, a changed path, or a busy source go this way.
  A branch the page can't make, or CoS refuses, goes on as that new chat at once, under an outbox id derived from the branch's, so a retry after a reload waits for it instead of opening another. A summary request always opens a new chat with the whole branch folded in: the chats Canvas opens may hold only part of it.
- **Once only:** each attempt gets an outbox id saved on the pending answer before the request. A retry after a reload, an interruption or a timeout reuses it and waits for that message; a retry after a definite failure (not sent, a failed or stopped turn, a ChatGPT error) uses a new one.
- **Generated images:** with a build whose health lists `native-images` and the image route, Canvas also follows the turn's `native_image` events (recorded after its own message, for its turn) and saves each image ChatGPT finished as CoS's kept preview: WebP, at most 1600 px a side and 384,000 bytes, read through `GET /v1/sessions/{id}/images/{position}` and checked against its event. The server stores each one as an attachment named by its bytes (`generated-<hash>`) before returning the answer, and the answer shows them above its text in the bubble, the reader and chat mode (alt "Generated image"); an answer that is only images is titled "Generated image". The turn may end before CoS has copied an image, so the wait goes on for up to a minute after the end while an image is finished but neither kept nor given up for good. One still not kept then is `cos_images_pending`: Retry reads again and never sends again. An image CoS gave up on (storage full, too large, unreadable or cleared) is left out; an answer with no text and no image left is `cos_images_unavailable`, whose Retry asks ChatGPT again. ChatGPT's newer page records no text for an answer that is only images, so such an answer links its chat at its last image, and both continuing and branching work from it. In context, Chat On Steroids gets each such answer as its text followed by a fixed note, "[An image was generated with this reply.]" (or "[N images were generated with this reply.]"), never the image: the chat that made it already has it, and a new chat gets only the note. The answer's digest is taken over that same text, so follow-ups still continue its chat; the note is kept word for word for that reason. With CoS chosen, these images neither count against the composer's image budget nor need the transcriber. Older Canvas builds of CoS keep text-only answers, exactly as before.
- **Waiting:** Canvas follows the chat's events until the turn ends, for up to 30 minutes, and saves the final answer, read whole through the whole-text route as Markdown export reads it (up to 1,000,000 characters; beyond that it is marked truncated). A busy read is tried again, and one that still fails is `cos_read_failed`, retried without sending again; an answer is never saved cut. An error card with no answer after it for a minute ends the wait. Leaving the page does not stop ChatGPT; Disconnect cancels an unsent message and stops a running answer.
- Answers record no usage and add no cost.

## Motion and corner resizing

The selected path fades over 550ms with 12px downward entry/upward exit, retaining its contents throughout exit. The 32px color, compact, expand and branch-off controls animate for 520ms from the bubble’s top-right corner onto an arc concentric with its 24px corner (radius 60 screen pixels, at 112.5°, 67.5°, 22.5° and -22.5°): two above the bubble and two beside it. Exiting controls are inert immediately. Reduced motion disables movement/scaling.

Four selected-only lavender corner brackets use React Flow resize controls with touch targets and keyboard arrows (8 units, Shift 32), free axes, fixed opposite corners and a 160 × 72 minimum. Each display mode remembers its own optional rectangle. Live resizing suspends camera/physics, updates edges and leaves neighbours stationary. Release saves the exact size, position and parent offset; deselection permits whole-map settling. Manually sized content reflows and scrolls with timestamps outside the content. The reading panel remains unchanged. Old messages auto-size; canvas version and API routes are unchanged.
