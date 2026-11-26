import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_REQUEST_BYTES, buildPostmortemRequest, parseSseChunk, postmortemUserMessage } from "../lib/ai/postmortem.ts";
import { createSeed } from "../lib/ops/seed.ts";

const NOW = new Date("2026-10-22T10:00:00Z");
const seed = createSeed(NOW);
const open = seed.incidents.find((i) => i.status !== "Resolved");
const resolved = seed.incidents.find((i) => i.status === "Resolved" && i.mitigatedAt);

test("request carries the decision log, remediations and SLA state", () => {
  const req = buildPostmortemRequest(open, seed, NOW.getTime());
  assert.equal(req.timeline.length, open.timeline.length);
  assert.equal(req.actions.length, open.actions.length);
  assert.notEqual(req.owner, open.ownerId, "owner is a name, not an id");
  assert.ok(JSON.stringify(req).length < MAX_REQUEST_BYTES);
});

test("open incidents report time so far; mitigated ones report whether the SLA was met", () => {
  const openReq = buildPostmortemRequest(open, seed, NOW.getTime());
  assert.equal(openReq.slaMet, null);
  assert.match(openReq.timeToMitigate, /not mitigated yet/);
  if (resolved) {
    const done = buildPostmortemRequest(resolved, seed, NOW.getTime());
    assert.equal(typeof done.slaMet, "boolean");
  }
});

test("user message has a UTC decision log and runbook progress", () => {
  const msg = postmortemUserMessage(buildPostmortemRequest(open, seed, NOW.getTime()));
  assert.match(msg, /Decision log \(UTC\):\n\d\d:\d\d \[/);
  assert.match(msg, /Runbook/);
});

test("SSE parser joins deltas and keeps partial lines", () => {
  const a = parseSseChunk('data: {"choices":[{"delta":{"content":"Sum"}}]}\ndata: {"choices":[{"delta":{"content":"mary"}}]}\ndata: {"ch');
  assert.equal(a.text, "Summary");
  const b = parseSseChunk(a.rest + 'oices":[{"delta":{"content":"!"}}]}\ndata: [DONE]\n');
  assert.equal(b.text, "!");
  assert.equal(b.done, true);
});
