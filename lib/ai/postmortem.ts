import { formatDuration, MITIGATE_TARGET_MIN } from "../ops/engine.ts";
import type { Incident, OpsState } from "../ops/types.ts";

/** Hard cap on the request body the worker accepts. */
export const MAX_REQUEST_BYTES = 24_000;
const MAX_TIMELINE = 60;
const MAX_TEXT = 300;

export type PostmortemRequest = {
  id: string;
  title: string;
  service: string;
  serviceTier: number;
  sloTarget: number;
  priority: string;
  status: string;
  owner: string;
  signal: string;
  impact: string;
  timeToMitigate: string;
  mitigationTarget: string;
  slaMet: boolean | null;
  actions: { title: string; kind: string; risk: string; status: string; decidedBy?: string; reason?: string }[];
  runbook: { done: string[]; skipped: string[] } | null;
  timeline: { at: string; kind: string; author: string; text: string }[];
};

const clip = (text: string) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text);
const name = (state: Pick<OpsState, "members">, id?: string) => state.members.find((m) => m.id === id)?.name ?? id ?? "unknown";

/**
 * Turns one incident and its context into the compact request the AI reads.
 * People are referred to by name; times are ISO strings so the model can reason about order and gaps.
 * Pure and unit-tested.
 */
export function buildPostmortemRequest(incident: Incident, state: Pick<OpsState, "services" | "members" | "runbooks">, now: number): PostmortemRequest {
  const service = state.services.find((s) => s.id === incident.serviceId);
  const runbook = state.runbooks.find((r) => r.id === service?.runbookId);
  const declared = Date.parse(incident.declaredAt);
  const mitigated = incident.mitigatedAt ? Date.parse(incident.mitigatedAt) : null;
  const targetMs = MITIGATE_TARGET_MIN[incident.priority] * 60_000;
  return {
    id: incident.id,
    title: incident.title,
    service: service?.name ?? incident.serviceId,
    serviceTier: service?.tier ?? 3,
    sloTarget: service?.sloTarget ?? 99.9,
    priority: incident.priority,
    status: incident.status,
    owner: name(state, incident.ownerId),
    signal: clip(incident.signal),
    impact: clip(incident.impact || "Not yet assessed."),
    timeToMitigate: mitigated ? formatDuration(mitigated - declared) : `not mitigated yet (${formatDuration(now - declared)} so far)`,
    mitigationTarget: formatDuration(targetMs),
    slaMet: mitigated ? mitigated - declared <= targetMs : null,
    actions: incident.actions.map((a) => ({
      title: a.title,
      kind: a.kind,
      risk: a.risk,
      status: a.status,
      ...(a.decidedBy ? { decidedBy: name(state, a.decidedBy) } : {}),
      ...(a.reason ? { reason: clip(a.reason) } : {}),
    })),
    runbook: runbook
      ? {
          done: runbook.steps.filter((s) => incident.runbookDone.includes(s.id)).map((s) => s.text),
          skipped: runbook.steps.filter((s) => !incident.runbookDone.includes(s.id)).map((s) => s.text),
        }
      : null,
    timeline: incident.timeline.slice(-MAX_TIMELINE).map((t) => ({ at: t.at, kind: t.kind, author: t.author, text: clip(t.text) })),
  };
}

export const SYSTEM_PROMPT = `You are a senior site reliability engineer writing a blameless postmortem draft.
Use only the facts you are given. Never invent metrics, people, causes or times. If the root cause is not stated in the log, write "Not yet confirmed" and list the open questions instead.
Refer to people by role or name only when describing a decision; never assign blame.
Write plain text (no markdown tables, no code fences), under 320 words, with exactly these headings on their own lines:
Summary
Customer impact
Timeline
Root cause
What went well
What could be improved
Action items
Under "Timeline", list 4 to 7 key moments as "HH:MM UTC – event". Under "Action items", give 3 to 5 concrete, owner-free items starting with a verb.
If the incident is still open, start the Summary with "Draft – incident still open."`;

const hhmm = (iso: string) => new Date(iso).toISOString().slice(11, 16);

export function postmortemUserMessage(req: PostmortemRequest): string {
  return [
    `Incident ${req.id}: ${req.title}`,
    `Service: ${req.service} (tier ${req.serviceTier}, SLO ${req.sloTarget}%) | Priority: ${req.priority} | Status: ${req.status} | Owner: ${req.owner}`,
    `Signal: ${req.signal}`,
    `Customer impact: ${req.impact}`,
    `Time to mitigate: ${req.timeToMitigate} (target ${req.mitigationTarget}${req.slaMet === null ? "" : req.slaMet ? ", met" : ", missed"})`,
    `Remediations:\n${req.actions.map((a) => `- ${a.title} [${a.kind}, ${a.risk} risk] ${a.status}${a.decidedBy ? ` by ${a.decidedBy}` : ""}${a.reason ? ` – reason: ${a.reason}` : ""}`).join("\n") || "- none"}`,
    req.runbook ? `Runbook steps done: ${req.runbook.done.join("; ") || "none"}\nRunbook steps not done: ${req.runbook.skipped.join("; ") || "none"}` : "Runbook: none linked",
    `Decision log (UTC):\n${req.timeline.map((t) => `${hhmm(t.at)} [${t.kind}] ${t.author}: ${t.text}`).join("\n")}`,
  ].join("\n\n");
}

/**
 * Extracts the text deltas from a chunk of an OpenAI-compatible server-sent event stream.
 * Returns the text found and any incomplete trailing line to prepend to the next chunk.
 */
export function parseSseChunk(buffer: string): { text: string; rest: string; done: boolean } {
  const lines = buffer.split("\n");
  const rest = lines.pop() ?? "";
  let text = "";
  let done = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      done = true;
      continue;
    }
    try {
      const delta = JSON.parse(data)?.choices?.[0]?.delta?.content;
      if (typeof delta === "string") text += delta;
    } catch {
      // Ignore keep-alives and malformed lines rather than breaking the stream.
    }
  }
  return { text, rest, done };
}
