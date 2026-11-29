import { createContext, useContext, useState } from "react";
import type { ImageRef, Message } from "../shared/types";
import { attachmentNames } from "../shared/transcripts";
import { Markdown } from "./Markdown";

// Attachments being read for a pending answer, before its request is sent.
export type Reading = { canvasId: string; answerId: string; done: number; total: number };
export const ReadingContext = createContext<Reading | undefined>(undefined);

// The pending answer's dots, with what is being read while attachments are.
export function PendingDots({ message }: { message: Pick<Message, "id" | "summary"> }) {
  const reading = useContext(ReadingContext);
  const progress = reading?.answerId === message.id ? reading : undefined;
  const label = progress
    ? `Reading attachments… ${progress.done}/${progress.total}`
    : message.summary ? "Writing a summary" : "Writing an answer";
  return (
    <div className="pending-answer">
      {progress && <span className="reading-label">{label}</span>}
      <div className="typing" role="status" aria-label={label}>
        <span />
        <span />
        <span />
      </div>
    </div>
  );
}

// What the model that read a prompt's images wrote for each, collapsed.
export function Transcripts({ images, generated = false }: { images: ImageRef[]; generated?: boolean }) {
  // Rendered only while open: a long document's transcripts are a lot of
  // Markdown and math to lay out for a closed section.
  const [open, setOpen] = useState(false);
  const read = images.filter((image) => image.transcript);
  if (!read.length) return null;
  const names = attachmentNames(images, generated);
  const by = [...new Set(read.map((image) => image.transcript!.label || image.transcript!.model))].join(", ");
  return (
    <details className="transcripts" onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}>
      <summary>Transcript · {by}</summary>
      {open && images.map((image, index) => image.transcript && (
        <section key={image.id} aria-label={`Transcript of ${names[index]}`}>
          <h4>{names[index][0].toUpperCase() + names[index].slice(1)}</h4>
          <Markdown content={image.transcript.text} />
          {image.transcript.truncated && <p className="truncation-note">The transcript reached the output token limit.</p>}
        </section>
      ))}
    </details>
  );
}
