import { CHATGPT_PLAN, COS, COS_NAME, modelKey, type ModelInfo } from "../shared/models";
import { DEFAULT_TRANSCRIBER, parseTranscriber, TRANSCRIBER_OFF } from "../shared/transcripts";

const DEFAULT_KEY = modelKey(DEFAULT_TRANSCRIBER.provider, DEFAULT_TRANSCRIBER.id);

// Which model reads images and document pages as text for Chat On Steroids and
// for models that can't see images: DeepSeek Flash unless another is chosen.
export function TranscriberSettings({ value, models, connected, providerName, onChoose }: {
  // The saved preference, if any.
  value: string | undefined;
  models: ModelInfo[];
  connected: Set<string>;
  providerName: (id: string) => string;
  onChoose: (value: string) => void;
}) {
  const transcriber = parseTranscriber(value);
  const current = transcriber ? modelKey(transcriber.provider, transcriber.id) : TRANSCRIBER_OFF;
  // Models with a key that see images; Chat On Steroids and the ChatGPT plan can't read attachments.
  const choices = models.filter((m) => m.vision && m.provider !== COS && m.provider !== CHATGPT_PLAN && modelKey(m.provider, m.id) !== DEFAULT_KEY);
  const known = current === TRANSCRIBER_OFF || current === DEFAULT_KEY || choices.some((m) => modelKey(m.provider, m.id) === current);
  const ready = transcriber && connected.has(transcriber.provider);
  return (
    <section className="chatgpt-plan-settings transcriber-settings" aria-labelledby="transcriber-title">
      <h3 id="transcriber-title">Reading attachments</h3>
      <p>{COS_NAME} and models that can’t see images get each image, PDF page and DOCX page as text, read once by a model that sees images. You can read what it wrote under each prompt.</p>
      <label className="transcriber-choice">
        <span>Read with</span>
        <select value={current} onChange={(event) => onChoose(event.target.value)}>
          <option value={DEFAULT_KEY}>DeepSeek Flash (default)</option>
          {!known && transcriber && <option value={current}>{transcriber.id} · {providerName(transcriber.provider)}</option>}
          {choices.map((m) => (
            <option key={modelKey(m.provider, m.id)} value={modelKey(m.provider, m.id)}>{m.label} · {m.providerName}</option>
          ))}
          <option value={TRANSCRIBER_OFF}>Off</option>
        </select>
      </label>
      {!transcriber ? (
        <p className="cos-note">Off: {COS_NAME} uploads images itself, and models that can’t see images get a note in place of each one.</p>
      ) : !ready ? (
        <p className="cos-note">Connect {providerName(transcriber.provider)} below to read attachments for {COS_NAME} and text-only models.</p>
      ) : null}
    </section>
  );
}
