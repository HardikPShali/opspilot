"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { CircleStop, Copy, Download, RotateCcw, Sparkles } from "lucide-react";
import { buildPostmortemRequest } from "@/lib/ai/postmortem";
import type { Incident } from "@/lib/ops/types";
import { useOps } from "./store";

type Status = "idle" | "streaming" | "done" | "error";

/** Streams an AI-drafted, blameless postmortem for the incident, built from its decision log. */
export function AiPostmortem({ incident }: { incident: Incident }) {
  const { state, now } = useOps();
  const [status, setStatus] = useState<Status>("idle");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const open = incident.status !== "Resolved";

  // Cancel an in-flight draft on unmount; the drawer keys this component by incident id.
  useEffect(() => () => abortRef.current?.abort(), []);

  async function start() {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setStatus("streaming");
    setText("");
    setError("");
    try {
      const res = await fetch("/api/ai/postmortem", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildPostmortemRequest(incident, state, now)),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? `Request failed (${res.status}).`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        setText((t) => t + decoder.decode(value, { stream: true }));
      }
      setStatus("done");
    } catch (e) {
      if (controller.signal.aborted) {
        setStatus("done");
        return;
      }
      setError(e instanceof Error ? e.message : "Something went wrong.");
      setStatus("error");
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Postmortem copied");
    } catch {
      toast.error("Copy failed. Select the text instead.");
    }
  }

  function download() {
    const url = URL.createObjectURL(new Blob([`# Postmortem ${incident.id}: ${incident.title}\n\n${text}\n`], { type: "text/markdown" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `postmortem-${incident.id}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <section className="detail ai-postmortem" aria-labelledby={`pm-${incident.id}`}>
      <span id={`pm-${incident.id}`}><Sparkles size={14} /> AI postmortem</span>
      <p className="muted">
        {open ? "Draft a blameless postmortem from the log so far. It will be marked as a draft while the incident is open." : "Draft a blameless postmortem from this incident's decision log, remediations and runbook."}
      </p>
      <div className="ai-actions">
        {status === "streaming" ? (
          <button className="secondary" onClick={() => abortRef.current?.abort()}><CircleStop size={15} />Stop</button>
        ) : (
          <button className={status === "idle" ? "primary" : "secondary"} onClick={start}>
            {status === "idle" ? <><Sparkles size={15} />Draft postmortem</> : <><RotateCcw size={15} />Draft again</>}
          </button>
        )}
        {status === "done" && text ? (
          <>
            <button className="secondary" onClick={copy}><Copy size={15} />Copy</button>
            <button className="secondary" onClick={download}><Download size={15} />.md</button>
          </>
        ) : null}
      </div>
      <div aria-live="polite" aria-busy={status === "streaming"}>
        {status === "error" ? <p className="ai-error" role="alert">{error}</p> : null}
        {text ? <pre className="ai-output">{text}{status === "streaming" ? <span className="caret" aria-hidden="true">▍</span> : null}</pre> : null}
        {status === "streaming" && !text ? <p className="muted">Reading the decision log…</p> : null}
      </div>
    </section>
  );
}
