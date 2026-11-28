import { useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { COS, COS_NAME, COS_URL } from "../shared/models";
import type { CoSState, PlanIssue, ProvidersState } from "../shared/types";
import { api } from "./api";

const COS_PATH = `/api/providers/${COS}`;

const statusLabel: Record<CoSState["status"], string> = {
  off: "Not connected",
  not_found: "Not running with its control API",
  unreachable: "Not reachable",
  protocol: "Unsupported version",
  actions_off: "Waiting for Allow actions",
  connected: "Connected",
};

// Chat On Steroids is a desktop app that drives ChatGPT chats. Canvas reaches it
// only through its local control API, and only once connected here.
export function CoSSettings({ cos, catalogIssue, onChange, onRefreshModels }: {
  cos: CoSState;
  catalogIssue?: PlanIssue;
  onChange: (state: ProvidersState) => void;
  onRefreshModels: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const connected = cos.status === "connected";
  const issue = cos.issue ?? (connected ? catalogIssue : undefined);
  async function change(method: "POST" | "DELETE") {
    setBusy(true);
    setError("");
    try {
      onChange(await api<ProvidersState>(COS_PATH, { method, body: "{}" }));
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  return (
    <section className="chatgpt-plan-settings cos-settings" aria-labelledby="cos-title">
      <h3 id="cos-title">Use ChatGPT through {COS_NAME}</h3>
      <p>Send branches to ChatGPT chats in the {COS_NAME} desktop app, with their images as uploads. Canvas shows each chat’s final answer.</p>
      {!connected && <ol className="cos-steps">
        <li>Open {COS_NAME}, then Settings → General → For developers.</li>
        <li>Turn on Local control API and Allow actions.</li>
        <li>Open its model picker once, so it knows your ChatGPT models.</li>
      </ol>}
      {cos.enabled && <p className="plan-active">
        <span className={`status-dot${connected ? " online" : ""}`} /> {statusLabel[cos.status]}
      </p>}
      {connected && !cos.fullText && <p className="cos-note">
        This {COS_NAME} build returns only the first 4,000 characters of each answer.
      </p>}
      {connected && !cos.images && <p className="cos-note">
        This {COS_NAME} build sends text only: images in a branch become notes. Update it to send images.
      </p>}
      {(error || issue) && <p className="form-error" role="alert">{error || issue?.message}</p>}
      <p className="cos-note">
        {COS_NAME} adds its own instructions to each message and may use its tools, as its settings allow.{" "}
        <a href={COS_URL} target="_blank" rel="noreferrer">Usage notice <ArrowUpRight size={12} /></a>
      </p>
      <div className="plan-actions">
        <button type="button" disabled={busy} onClick={() => void change("POST")}>
          {cos.enabled ? "Check again" : `Connect ${COS_NAME}`}
        </button>
        {cos.enabled && <button type="button" className="disconnect" disabled={busy} onClick={() => void change("DELETE")}>Disconnect</button>}
        {connected && catalogIssue?.code === "cos_models_unknown" && !busy &&
          <button type="button" onClick={onRefreshModels}>Refresh models</button>}
      </div>
    </section>
  );
}
