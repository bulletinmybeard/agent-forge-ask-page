import assert from "node:assert/strict";
import { test } from "node:test";
import type { PageSnapshot } from "../src/lib/types.ts";
import {
  addSnapshot,
  buildSendPlan,
  compactSeq,
  domainKey,
  hashSnapshot,
  MAX_SNAPSHOTS_PER_DOMAIN,
  newWorkspace,
  removeSnapshot,
  setIncluded,
  updateSnapshot,
} from "../src/lib/workspace.ts";

function snap(url: string, opts: { selector?: string; title?: string } = {}): PageSnapshot {
  const selector = opts.selector ?? "";
  return {
    scope_kind: selector ? "element" : "page",
    page_url: url,
    page_meta: { title: opts.title ?? `Title of ${url}` },
    element: selector ? { selector, label: "Nav" } : { selector: "body", label: null },
    anchors: [],
    images: [],
    scripts: [],
  } as unknown as PageSnapshot;
}

const FRAMING = "FRAMING TEXT";

function ws2() {
  let ws = newWorkspace("example.com", 1);
  for (const u of ["https://www.example.com/a", "https://www.example.com/b"]) {
    const r = addSnapshot(ws, snap(u), 2);
    assert.ok("ws" in r);
    ws = r.ws;
  }
  return ws;
}

test("domainKey strips www and lowercases", () => {
  assert.equal(domainKey("https://WWW.example.com/p/1"), "example.com");
});

test("domainKey rejects non-web urls", () => {
  assert.equal(domainKey("chrome://extensions"), null);
  assert.equal(domainKey("about:blank"), null);
  assert.equal(domainKey("not a url"), null);
});

test("addSnapshot appends with increasing seq", () => {
  const ws = ws2();
  assert.deepEqual(
    ws.snapshots.map((s) => s.seq),
    [1, 2],
  );
  assert.equal(ws.nextSeq, 3);
});

test("addSnapshot replaces same url+scope+selector in place", () => {
  const ws = ws2();
  const r = addSnapshot(ws, snap("https://www.example.com/a"), 99);
  assert.ok("ws" in r);
  assert.equal(r.ws.snapshots.length, 2);
  assert.equal(r.entry.seq, 1);
  assert.equal(r.entry.captured_at, 99);
  assert.equal(r.ws.snapshots[0].id, ws.snapshots[0].id);
});

test("addSnapshot refuses the 21st when all are included", () => {
  let ws = newWorkspace("example.com", 1);
  for (let i = 0; i < MAX_SNAPSHOTS_PER_DOMAIN; i++) {
    const r = addSnapshot(ws, snap(`https://example.com/${i}`), i);
    assert.ok("ws" in r);
    ws = r.ws;
  }
  const r = addSnapshot(ws, snap("https://example.com/new"), 100);
  assert.ok("error" in r);
  assert.equal(ws.snapshots.length, MAX_SNAPSHOTS_PER_DOMAIN);
});

test("addSnapshot evicts oldest excluded when full", () => {
  let ws = newWorkspace("example.com", 1);
  for (let i = 0; i < MAX_SNAPSHOTS_PER_DOMAIN; i++) {
    const r = addSnapshot(ws, snap(`https://example.com/${i}`), i);
    assert.ok("ws" in r);
    ws = r.ws;
  }
  const victim = ws.snapshots[5].id;
  ws = setIncluded(ws, victim, false);
  const r = addSnapshot(ws, snap("https://example.com/new"), 100);
  assert.ok("ws" in r);
  assert.equal(r.ws.snapshots.length, MAX_SNAPSHOTS_PER_DOMAIN);
  assert.ok(!r.ws.snapshots.some((s) => s.id === victim));
});

test("setIncluded and removeSnapshot", () => {
  let ws = ws2();
  const id = ws.snapshots[0].id;
  ws = setIncluded(ws, id, false);
  assert.equal(ws.snapshots[0].included, false);
  ws = { ...ws, activeId: id };
  ws = removeSnapshot(ws, id);
  assert.equal(ws.snapshots.length, 1);
  assert.equal(ws.activeId, null);
});

test("hashSnapshot is stable and changes with content", () => {
  const a = snap("https://example.com/a");
  assert.equal(hashSnapshot(a), hashSnapshot(structuredClone(a)));
  const b = { ...a, collected_items: { items: [1] } } as unknown as PageSnapshot;
  assert.notEqual(hashSnapshot(a), hashSnapshot(b));
});

test("buildSendPlan sends framing and all included on first message", () => {
  const ws = ws2();
  const p = buildSendPlan(ws, "compare", FRAMING, false);
  assert.ok(p.text.startsWith("@agent "));
  assert.equal(p.text.split(FRAMING).length - 1, 1);
  assert.ok(p.text.includes("[Snapshot #1: https://www.example.com/a | "));
  assert.ok(p.text.includes("[Snapshot #2: https://www.example.com/b | "));
  assert.ok(p.text.endsWith("User: compare"));
  assert.equal(p.framed, true);
});

function sentWs() {
  const ws = ws2();
  const p = buildSendPlan(ws, "q1", FRAMING, false);
  return { ...ws, sent: p.sentUpdate, framed: p.framed };
}

test("buildSendPlan skips unchanged sent snapshots", () => {
  const p = buildSendPlan(sentWs(), "q2", FRAMING, false);
  assert.equal(p.text, "@agent q2");
});

test("buildSendPlan resends a changed snapshot with a supersedes note", () => {
  const ws = sentWs();
  const changed = { ...ws.snapshots[0].snapshot, collected_items: { items: [1] } };
  const p = buildSendPlan(
    updateSnapshot(ws, ws.snapshots[0].id, changed as unknown as PageSnapshot),
    "q2",
    FRAMING,
    false,
  );
  assert.ok(p.text.includes("Snapshot #1 below REPLACES the earlier #1"));
  assert.ok(!p.text.includes("[Snapshot #2:"));
  assert.ok(!p.text.includes(FRAMING));
});

test("buildSendPlan adds an ignore note for unchecked sent snapshots", () => {
  const ws = sentWs();
  const id2 = ws.snapshots[1].id;
  const p = buildSendPlan(setIncluded(ws, id2, false), "q2", FRAMING, false);
  assert.ok(p.text.includes("Ignore snapshot #2 from now on."));
  assert.ok(!(id2 in p.sentUpdate));
});

test("buildSendPlan adds an ignore note for removed sent snapshots", () => {
  const ws = sentWs();
  const p = buildSendPlan(removeSnapshot(ws, ws.snapshots[0].id), "q2", FRAMING, false);
  assert.ok(p.text.includes("Ignore snapshot #1 from now on."));
});

test("buildSendPlan treats everything as unsent when restored", () => {
  const p = buildSendPlan(sentWs(), "q2", FRAMING, true);
  assert.ok(p.text.includes(FRAMING));
  assert.ok(p.text.includes("[Snapshot #1:"));
  assert.ok(p.text.includes("[Snapshot #2:"));
});

test("buildSendPlan chars equals text length", () => {
  const p = buildSendPlan(ws2(), "q", FRAMING, false);
  assert.equal(p.chars, p.text.length);
});

test("removing every snapshot restarts numbering when nothing was sent", () => {
  let ws = ws2();
  for (const s of ws.snapshots) ws = removeSnapshot(ws, s.id);
  assert.equal(ws.nextSeq, 1);
  const r = addSnapshot(ws, snap("https://example.com/new"), 5);
  assert.ok("ws" in r);
  assert.equal(r.entry.seq, 1);
});

test("removing one snapshot renumbers the rest when nothing was sent", () => {
  let ws = ws2();
  ws = removeSnapshot(ws, ws.snapshots[0].id);
  assert.deepEqual(
    ws.snapshots.map((s) => s.seq),
    [1],
  );
  assert.equal(ws.nextSeq, 2);
});

test("numbers stay stable once the agent has seen snapshots", () => {
  let ws = sentWs();
  ws = removeSnapshot(ws, ws.snapshots[0].id);
  assert.deepEqual(
    ws.snapshots.map((s) => s.seq),
    [2],
  );
  assert.equal(ws.nextSeq, 3);
});

test("compactSeq renumbers after the sent record is cleared", () => {
  let ws = sentWs();
  ws = removeSnapshot(ws, ws.snapshots[0].id);
  ws = compactSeq({ ...ws, sent: {}, framed: false });
  assert.deepEqual(
    ws.snapshots.map((s) => s.seq),
    [1],
  );
});
