/**
 * Domain-scoped workspaces: a tray of snapshots plus one conversation per
 * domain. Everything here is pure (no chrome.*, no DOM) so it runs under
 * `node --test`. Only `import type` is allowed: Node strips types but does not
 * resolve extensionless runtime imports.
 */

import type { PageSnapshot, Turn } from "./types";

export const MAX_SNAPSHOTS_PER_DOMAIN = 20;

export interface StoredSnapshot {
  id: string;
  /** Stable per-workspace number (#1, #2, ...) used in prompts and the UI. */
  seq: number;
  url: string;
  title: string;
  scope_kind: "page" | "element";
  selector: string;
  label: string;
  captured_at: number;
  included: boolean;
  chars: number;
  snapshot: PageSnapshot;
}

export interface Workspace {
  domain: string;
  snapshots: StoredSnapshot[];
  turns: Turn[];
  sessionId: string | null;
  /** What the agent has received in the current session, by snapshot id. The
   *  seq is kept so an ignore note still works after the snapshot is removed. */
  sent: Record<string, { seq: number; hash: string }>;
  /** True once the framing text went out in the current session. */
  framed: boolean;
  nextSeq: number;
  activeId: string | null;
  updatedAt: number;
}

/** Hostname without a leading `www.`; null for anything that is not http(s). */
export function domainKey(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.hostname.toLowerCase().replace(/^www\./, "") || null;
  } catch {
    return null;
  }
}

export function newWorkspace(domain: string, now: number): Workspace {
  return {
    domain,
    snapshots: [],
    turns: [],
    sessionId: null,
    sent: {},
    framed: false,
    nextSeq: 1,
    activeId: null,
    updatedAt: now,
  };
}

/** FNV-1a over the JSON text. Not cryptographic; only detects changes. */
export function hashSnapshot(snap: PageSnapshot): string {
  const text = JSON.stringify(snap);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${h.toString(16)}-${text.length}`;
}

function describe(
  snap: PageSnapshot,
): Pick<StoredSnapshot, "url" | "title" | "scope_kind" | "selector" | "label" | "chars"> {
  const title = snap.page_meta?.title?.trim() || domainKey(snap.page_url) || snap.page_url;
  return {
    url: snap.page_url,
    title,
    scope_kind: snap.scope_kind,
    selector: snap.element?.selector ?? "",
    label: snap.element?.label || title,
    chars: JSON.stringify(snap).length,
  };
}

export function addSnapshot(
  ws: Workspace,
  snap: PageSnapshot,
  now: number,
): { ws: Workspace; entry: StoredSnapshot } | { error: string } {
  const d = describe(snap);
  const same = ws.snapshots.findIndex(
    (s) => s.url === d.url && s.scope_kind === d.scope_kind && s.selector === d.selector,
  );
  if (same >= 0) {
    const entry: StoredSnapshot = { ...ws.snapshots[same], ...d, captured_at: now, snapshot: snap };
    const snapshots = ws.snapshots.slice();
    snapshots[same] = entry;
    return { ws: { ...ws, snapshots, activeId: entry.id, updatedAt: now }, entry };
  }

  let snapshots = ws.snapshots;
  if (snapshots.length >= MAX_SNAPSHOTS_PER_DOMAIN) {
    const excluded = snapshots.filter((s) => !s.included);
    if (excluded.length === 0) {
      return {
        error: `Limit of ${MAX_SNAPSHOTS_PER_DOMAIN} snapshots for ${ws.domain} reached. Remove or uncheck one first.`,
      };
    }
    const oldest = excluded.reduce((a, b) => (b.captured_at < a.captured_at ? b : a));
    snapshots = snapshots.filter((s) => s.id !== oldest.id);
  }
  const entry: StoredSnapshot = {
    id: crypto.randomUUID(),
    seq: ws.nextSeq,
    included: true,
    captured_at: now,
    snapshot: snap,
    ...d,
  };
  return {
    ws: {
      ...ws,
      snapshots: [...snapshots, entry],
      nextSeq: ws.nextSeq + 1,
      activeId: entry.id,
      updatedAt: now,
    },
    entry,
  };
}

export function setIncluded(ws: Workspace, id: string, included: boolean): Workspace {
  return {
    ...ws,
    snapshots: ws.snapshots.map((s) => (s.id === id ? { ...s, included } : s)),
  };
}

/**
 * Renumber snapshots 1..n in tray order, but only while the agent has seen none
 * of them: once a number went out in a message, reusing it would be ambiguous.
 */
export function compactSeq(ws: Workspace): Workspace {
  if (Object.keys(ws.sent).length > 0) return ws;
  return {
    ...ws,
    snapshots: ws.snapshots.map((s, i) => ({ ...s, seq: i + 1 })),
    nextSeq: ws.snapshots.length + 1,
  };
}

export function removeSnapshot(ws: Workspace, id: string): Workspace {
  return compactSeq({
    ...ws,
    snapshots: ws.snapshots.filter((s) => s.id !== id),
    activeId: ws.activeId === id ? null : ws.activeId,
  });
}

/** Replace the snapshot body (for example after auto-collect); keeps id and seq. */
export function updateSnapshot(ws: Workspace, id: string, snap: PageSnapshot): Workspace {
  return {
    ...ws,
    snapshots: ws.snapshots.map((s) =>
      s.id === id ? { ...s, ...describe(snap), snapshot: snap } : s,
    ),
  };
}

export interface SendPlan {
  text: string;
  chars: number;
  /** New value for `Workspace.sent` once this message went out successfully. */
  sentUpdate: Record<string, { seq: number; hash: string }>;
  /** New value for `Workspace.framed`. */
  framed: boolean;
}

/**
 * Build the next query text: framing once per session, every included snapshot
 * that is new or changed, and notes for snapshots the agent should now ignore.
 * `restored` means the workspace was reloaded from storage: nothing counts as
 * sent, so everything included goes out again with the framing.
 */
export function buildSendPlan(
  ws: Workspace,
  question: string,
  framing: string,
  restored: boolean,
): SendPlan {
  const sent = restored ? {} : ws.sent;
  const needsFraming = restored || !ws.framed;
  const notes: string[] = [];
  const blocks: string[] = [];
  const sentUpdate: Record<string, { seq: number; hash: string }> = {};

  for (const s of ws.snapshots) {
    if (!s.included) continue;
    const hash = hashSnapshot(s.snapshot);
    const prev = sent[s.id];
    sentUpdate[s.id] = { seq: s.seq, hash };
    if (prev && prev.hash === hash) continue;
    if (prev) notes.push(`Snapshot #${s.seq} below REPLACES the earlier #${s.seq}.`);
    blocks.push(
      `[Snapshot #${s.seq}: ${s.url} | ${s.title} | ${s.scope_kind}]\n${JSON.stringify(s.snapshot)}`,
    );
  }
  for (const [id, prev] of Object.entries(sent)) {
    const live = ws.snapshots.find((s) => s.id === id);
    if (!live?.included) notes.push(`Ignore snapshot #${prev.seq} from now on.`);
  }

  const parts: string[] = [];
  if (needsFraming) parts.push(framing);
  parts.push(...notes, ...blocks);
  const text =
    parts.length === 0 ? `@agent ${question}` : `@agent ${parts.join("\n\n")}\n\nUser: ${question}`;
  return { text, chars: text.length, sentUpdate, framed: true };
}
