/**
 * Side panel script — AskPage (conversation mode over the agent WebSocket).
 *
 * Flow:
 *  1. Snapshot lands (live broadcast or session-storage drain) → new session.
 *  2. User types a question + Ask (or Enter).
 *  3. We send an `@agent` query over /ws/chat. The first query of a session
 *     carries the page snapshot as context; follow-ups rely on server-side
 *     session memory.
 *  4. The agent loop runs with the full tool registry — downloads (download_file)
 *     and other tools execute on the AgentForge workers, not in the browser.
 *  5. The final answer (agent.result.text) renders as Markdown.
 *
 * Snapshots live in a per-domain workspace (tray + conversation, persisted in
 * chrome.storage.local). A new scan or pick adds to the tray; "Clear
 * conversation" starts a fresh session and keeps the snapshots.
 */

import { AgentWS, type QueryOverrides } from "./lib/agent_ws";
import { loadSettings, uploadFile } from "./lib/api";
import { renderMarkdown } from "./lib/markdown";
import type { Attachment, MsgSnapshot, PageSnapshot, Turn, TurnMeta } from "./lib/types";
import {
  addSnapshot,
  buildSendPlan,
  compactSeq,
  domainKey,
  removeSnapshot,
  type StoredSnapshot,
  setIncluded,
  updateSnapshot,
  type Workspace,
} from "./lib/workspace";
import { deleteWorkspace, loadWorkspace, saveWorkspace } from "./lib/workspace_store";

const emptyEl = document.getElementById("empty") as HTMLDivElement;
const contentEl = document.getElementById("content") as HTMLDivElement;
const metaEl = document.getElementById("meta") as HTMLParagraphElement;
const snapshotEl = document.getElementById("snapshot") as HTMLPreElement;
const promptEl = document.getElementById("prompt") as HTMLTextAreaElement;
const askBtn = document.getElementById("ask") as HTMLButtonElement;
const copySnapshotBtn = document.getElementById("copy-snapshot") as HTMLButtonElement;
const clearBtn = document.getElementById("clear") as HTMLButtonElement;
const statusEl = document.getElementById("status") as HTMLParagraphElement;
const chatEl = document.getElementById("chat") as HTMLDivElement;

const collectSection = document.getElementById("collect-section") as HTMLDetailsElement;
const snapshotSelectorEl = document.getElementById("snapshot-selector") as HTMLParagraphElement;
const collectSelectorEl = document.getElementById("collect-selector") as HTMLInputElement;
const collectBtn = document.getElementById("collect-btn") as HTMLButtonElement;
const openSettingsBtn = document.getElementById("open-settings") as HTMLButtonElement;
const collectSuggestEl = document.getElementById("collect-suggest") as HTMLDivElement;
const collectSuggestDismissBtn = document.getElementById(
  "collect-suggest-dismiss",
) as HTMLButtonElement;
const collectSuggestBtn = document.getElementById("collect-suggest-btn") as HTMLButtonElement;
const collectCancelBtn = document.getElementById("collect-cancel-btn") as HTMLButtonElement;
const collectStatusEl = document.getElementById("collect-status") as HTMLParagraphElement;
const scopePickBtn = document.getElementById("scope-pick") as HTMLButtonElement;
const scopePageBtn = document.getElementById("scope-page") as HTMLButtonElement;
const rescanBtn = document.getElementById("scope-rescan") as HTMLButtonElement;
const staleEl = document.getElementById("stale") as HTMLDivElement;
const stalePickBtn = document.getElementById("stale-pick") as HTMLButtonElement;
const stalePageBtn = document.getElementById("stale-page") as HTMLButtonElement;
const attachScreenshotEl = document.getElementById("attach-screenshot") as HTMLInputElement;
const toolPolicyEl = document.getElementById("tool-policy") as HTMLSelectElement;
const hostEl = document.getElementById("host") as HTMLSpanElement;
const menuBtn = document.getElementById("menu-btn") as HTMLButtonElement;
const menuEl = document.getElementById("menu") as HTMLDivElement;
const menuSettingsBtn = document.getElementById("menu-settings") as HTMLButtonElement;
const tabConversationBtn = document.getElementById("tab-conversation") as HTMLButtonElement;
const tabSnapshotBtn = document.getElementById("tab-snapshot") as HTMLButtonElement;
const paneConversationEl = document.getElementById("pane-conversation") as HTMLDivElement;
const paneSnapshotEl = document.getElementById("pane-snapshot") as HTMLDivElement;
const snapshotCountsEl = document.getElementById("snapshot-counts") as HTMLParagraphElement;
const composerEl = document.getElementById("composer") as HTMLDivElement;
const trayChipsEl = document.getElementById("tray-chips") as HTMLUListElement;
const trayMeterEl = document.getElementById("tray-meter") as HTMLParagraphElement;
const menuDeleteBtn = document.getElementById("menu-delete-snapshots") as HTMLButtonElement;
const emptyPickBtn = document.getElementById("empty-pick") as HTMLButtonElement;
const emptyPageBtn = document.getElementById("empty-page") as HTMLButtonElement;
const emptyNoteEl = document.getElementById("empty-note") as HTMLParagraphElement;
const newChatBtn = document.getElementById("new-chat") as HTMLButtonElement;
const confirmModal = document.getElementById("confirm-modal") as HTMLDivElement;
const confirmText = document.getElementById("confirm-text") as HTMLParagraphElement;
const confirmOk = document.getElementById("confirm-ok") as HTMLButtonElement;
const confirmCancel = document.getElementById("confirm-cancel") as HTMLButtonElement;
const secretModal = document.getElementById("secret-modal") as HTMLDivElement;
const secretPrompt = document.getElementById("secret-prompt") as HTMLParagraphElement;
const secretInput = document.getElementById("secret-input") as HTMLInputElement;

// The current domain's workspace: tray of snapshots plus the conversation.
let workspace: Workspace | null = null;
// True after a workspace was loaded from storage: the next send resends everything.
let restored = false;
// Domain switch requested while a question was running; applied when it ends.
let followPending = false;
let inFlight = false;
let pendingTurnEl: HTMLDivElement | null = null;
let collecting = false;
let trackedTabId: number | null = null;

// Agent WebSocket — one session per snapshot/conversation.
let ws: AgentWS | null = null;
// Stand-in for "no limit" in history_char_limit (the server needs a number).
const NO_LIMIT_CHARS = 1_000_000_000;

const AGENT_FRAMING =
  "You are helping with the web page the user is currently viewing. Below is a structured " +
  "snapshot of that page (text, links, images, scripts, metadata). Treat it as the primary " +
  "context. When the user asks you to act, call your tools as real structured tool calls. Never " +
  "write a tool invocation as shell text. To download a file from a URL use download_file (once " +
  "per URL; it follows the JS/redirect download gates that raw curl saves as HTML). To save or " +
  "write content to a file (JSON, extracted text, and so on) use write_file. For the destination " +
  "path, pass the literal '~/Downloads/<filename>' and let the server expand the tilde. Do not " +
  "build an absolute '/Users/...' path yourself. If the snapshot includes a 'collected_items' " +
  "object, its 'items' array is the COMPLETE, authoritative list gathered by scrolling the page — " +
  "it supersedes any list you infer from the page text, which may be truncated to the rows that " +
  "happened to be visible. When asked to extract or save such a list, use EVERY entry in " +
  "collected_items.items, never summarize or sample, and report the true count. Use the exact " +
  "filename the user gives; if none is given, pick one and state the real name you actually wrote " +
  "(never report a different, invented name). Answer questions from the snapshot and the " +
  "conversation so far — that is your context. If the answer is not in them, say so plainly " +
  "rather than fetching or guessing. Only use web_fetch or other tools when the user explicitly " +
  "asks you to fetch, download, or save something. Answer in Markdown, lead with the answer, no preamble.";

// -- Session / WebSocket lifecycle ------------------------------------------

function activeEntry(): StoredSnapshot | null {
  if (!workspace) return null;
  const id = workspace.activeId;
  return workspace.snapshots.find((x) => x.id === id) ?? null;
}

function activeSnap(): PageSnapshot | null {
  return activeEntry()?.snapshot ?? null;
}

function turnsList(): Turn[] {
  return workspace?.turns ?? [];
}

function setTurns(next: Turn[]): void {
  if (workspace) workspace = { ...workspace, turns: next };
}

/** Save the workspace; a storage failure is shown, never thrown. */
async function persist(): Promise<void> {
  if (!workspace) return;
  const r = await saveWorkspace(workspace);
  if (!r.ok) setStatus(`x ${r.error}`, "err");
}

/** New AgentForge session for the current workspace: nothing counts as sent. */
function resetSession(): void {
  ws?.disconnect();
  ws = null;
  restored = false;
  if (workspace) {
    workspace = { ...workspace, sessionId: crypto.randomUUID(), sent: {}, framed: false };
  }
}

async function activeTabId(): Promise<number | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id ?? null;
}

async function ensureConnected(): Promise<AgentWS> {
  const settings = await loadSettings();
  if (!settings.agentforge_base_url.trim()) {
    throw new Error("agentforge_base_url is not configured");
  }
  if (!ws) ws = new AgentWS(settings.agentforge_base_url, settings.agentforge_token);
  if (!ws.isOpen()) {
    const socket = ws;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out connecting to AgentForge")), 15_000);
    });
    try {
      await Promise.race([socket.connect(workspace?.sessionId ?? null), timeout]);
    } catch (e) {
      socket.disconnect();
      if (ws === socket) ws = null;
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  return ws;
}

// -- Rendering helpers ------------------------------------------------------

/** Paint the chat from the workspace's stored turns. */
function renderChat(): void {
  pendingTurnEl = null;
  chatEl.replaceChildren();
  for (const t of turnsList()) {
    if (t.role === "user") renderUserTurn(t.content);
    else renderAssistantTurn(t);
  }
}

/** Show the empty state (no snapshots for this domain, or a non-web page). */
function showEmpty(canScan = true): void {
  contentEl.hidden = true;
  emptyEl.hidden = false;
  staleEl.hidden = true;
  newChatBtn.disabled = true;
  emptyPickBtn.disabled = !canScan;
  emptyPageBtn.disabled = !canScan;
  emptyNoteEl.textContent = canScan ? "" : "This page can't be scanned.";
  hostEl.textContent = workspace?.domain ?? "";
}

/** Ask the user to confirm a destructive action; resolves true on Confirm. */
function askConfirm(message: string, okLabel: string): Promise<boolean> {
  return new Promise((resolve) => {
    confirmText.textContent = message;
    confirmOk.textContent = okLabel;
    confirmModal.hidden = false;
    confirmCancel.focus();
    const done = (value: boolean): void => {
      confirmModal.hidden = true;
      confirmOk.removeEventListener("click", onOk);
      confirmCancel.removeEventListener("click", onCancel);
      resolve(value);
    };
    const onOk = (): void => done(true);
    const onCancel = (): void => done(false);
    confirmOk.addEventListener("click", onOk);
    confirmCancel.addEventListener("click", onCancel);
  });
}

/** Make `domain`'s workspace the current one. */
async function switchTo(domain: string): Promise<void> {
  if (workspace?.domain === domain) return;
  await persist();
  ws?.disconnect();
  ws = null;
  collecting = false;
  workspace = await loadWorkspace(domain);
  restored =
    workspace.turns.length > 0 || workspace.framed || Object.keys(workspace.sent).length > 0;
  if (!workspace.sessionId) workspace = { ...workspace, sessionId: crypto.randomUUID() };
  renderChat();
  renderActive();
}

/** A scan, pick or re-scan arrived: add it to its domain's tray. */
async function onCaptured(snap: PageSnapshot): Promise<void> {
  const domain = domainKey(snap.page_url);
  if (!domain) {
    setStatus("i This page can't be scanned.", "");
    return;
  }
  if (inFlight && workspace && workspace.domain !== domain) {
    setStatus("i Wait for the running question before scanning another site.", "");
    return;
  }
  await switchTo(domain);
  if (!workspace) return;
  const before = workspace.snapshots.length;
  const r = addSnapshot(workspace, snap, Date.now());
  if ("error" in r) {
    setStatus(`x ${r.error}`, "err");
    return;
  }
  const replaced = r.ws.snapshots.length === before;
  workspace = r.ws;
  if (trackedTabId === null) {
    activeTabId().then((id) => {
      trackedTabId = id;
    });
  }
  renderActive();
  setStatus(replaced ? "Snapshot updated." : `Added snapshot #${r.entry.seq}.`, "ok");
  await persist();
}

/** Paint the tray chips and the size meter. */
async function renderTray(): Promise<void> {
  const current = workspace;
  if (!current) return;
  trayChipsEl.replaceChildren();
  for (const sn of current.snapshots) {
    const chip = document.createElement("li");
    chip.className = "tray-chip";
    chip.setAttribute("aria-current", String(sn.id === current.activeId));

    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = sn.included;
    box.setAttribute("aria-label", `Include snapshot #${sn.seq}`);
    box.addEventListener("change", () => {
      if (!workspace) return;
      workspace = setIncluded(workspace, sn.id, box.checked);
      void persist();
      void renderTray();
    });

    const pick = document.createElement("button");
    pick.type = "button";
    pick.className = "tray-pick";
    pick.textContent = `#${sn.seq} ${sn.label} (${sn.scope_kind})`;
    pick.title = sn.url;
    pick.addEventListener("click", () => {
      if (!workspace) return;
      workspace = { ...workspace, activeId: sn.id };
      void persist();
      renderActive();
    });

    const x = document.createElement("button");
    x.type = "button";
    x.className = "tray-x";
    x.textContent = "\u00d7";
    x.setAttribute("aria-label", `Remove snapshot #${sn.seq}`);
    x.addEventListener("click", async () => {
      if (!workspace) return;
      const ok = await askConfirm(
        `Remove snapshot #${sn.seq} (${sn.label})? Its saved copy is deleted.`,
        "Remove",
      );
      if (!ok || !workspace) return;
      workspace = removeSnapshot(workspace, sn.id);
      if (!workspace.activeId && workspace.snapshots.length > 0) {
        workspace = {
          ...workspace,
          activeId: workspace.snapshots[workspace.snapshots.length - 1].id,
        };
      }
      void persist();
      renderActive();
    });

    chip.append(box, pick, x);
    trayChipsEl.append(chip);
  }

  const settings = await loadSettings();
  const limit = settings.context_chars;
  const included = current.snapshots.filter((x) => x.included);
  const total = included.reduce((n, x) => n + x.chars, 0);
  const next = buildSendPlan(current, "", AGENT_FRAMING, restored).chars;
  trayMeterEl.textContent =
    `${included.length} included \u00b7 ${total} chars \u00b7 next question about ${next}` +
    ` / limit ${limit > 0 ? limit : "none"}`;
  trayMeterEl.classList.toggle("over", limit > 0 && next > limit);
}

/** Paint the scope bar, snapshot pane and collect row from the active snapshot. */
function renderActive(): void {
  const snap = activeSnap();
  if (!snap) {
    showEmpty();
    return;
  }
  emptyEl.hidden = true;
  staleEl.hidden = true;
  contentEl.hidden = false;
  newChatBtn.disabled = false;
  void renderTray();

  if (snap.scope_kind === "element" && snap.element) {
    const e = snap.element;
    const cls = e.classes.length ? `.${e.classes.slice(0, 2).join(".")}` : "";
    const id = e.id ? `#${e.id}` : "";
    const rect = e.bounding_rect;
    setScopeChips(e.label ? `${e.tag} / ${e.label}` : `${e.tag}${id}${cls}`, "element", e.selector);
    metaEl.textContent =
      `${Math.round(rect.width)}×${Math.round(rect.height)} · ` +
      `${snap.anchors.length} links · ${snap.images.length} images`;
    snapshotSelectorEl.textContent = `Selector: ${e.selector}`;
    snapshotSelectorEl.hidden = false;
    const suggestion = e.classes.length ? `.${e.classes[0]}` : e.tag;
    collectSelectorEl.value = suggestion;
    collectSection.hidden = false;
  } else {
    setScopeChips("Pick element", "page", "");
    metaEl.textContent = `${snap.anchors.length} links · ${snap.images.length} images · ${snap.scripts.length} scripts`;
    snapshotSelectorEl.hidden = true;
    collectSection.hidden = true;
    collectSection.open = false;
    collectSelectorEl.value = "";
  }
  snapshotEl.textContent = JSON.stringify(snap, null, 2);
  snapshotCountsEl.textContent = describeSnapshot(snap);
  hostEl.textContent = hostnameOf(snap.page_url);
  collectSuggestEl.hidden = true;
  void clearSelectorHighlight();
  resetCollectUI();
  promptEl.focus();
}

function setStatus(text: string, kind: "" | "running" | "ok" | "err" = ""): void {
  statusEl.textContent = text;
  statusEl.className = kind === "err" ? "status err" : kind === "ok" ? "status ok" : "status";
}

/** The pick chip carries the element label while an element is the scope; the
 *  page chip is the way back to whole-page scope. */
function setScopeChips(pickLabel: string, active: "element" | "page", selector: string): void {
  scopePickBtn.textContent = pickLabel;
  scopePickBtn.title = selector || "Pick an element on the page";
  scopePickBtn.setAttribute("aria-pressed", String(active === "element"));
  scopePageBtn.setAttribute("aria-pressed", String(active === "page"));
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

/** "Whole page / 23 links / 0 images / 8 scripts" style summary line. */
function describeSnapshot(snap: PageSnapshot): string {
  const scope =
    snap.scope_kind === "element" && snap.element
      ? `${snap.element.tag}${snap.element.id ? `#${snap.element.id}` : ""}`
      : "Whole page";
  return `${scope} / ${snap.anchors.length} links / ${snap.images.length} images / ${snap.scripts.length} scripts`;
}

/** Latency as seconds from one second up, tokens only when reported. */
function formatTurnMeta(meta: TurnMeta): string {
  const parts = [meta.model || "agent"];
  if (meta.latency_ms > 0) {
    parts.push(
      meta.latency_ms >= 1000
        ? `${(meta.latency_ms / 1000).toFixed(1)} s`
        : `${meta.latency_ms} ms`,
    );
  }
  if (meta.completion_tokens > 0) parts.push(`${meta.completion_tokens} tok`);
  return parts.join(" / ");
}

function makeLabel(text: string): HTMLSpanElement {
  const label = document.createElement("span");
  label.className = "turn-label";
  label.textContent = text;
  return label;
}

function renderUserTurn(content: string): HTMLDivElement {
  const wrap = document.createElement("div");
  wrap.className = "turn-user";
  const body = document.createElement("div");
  body.className = "turn-user-body";
  body.textContent = content;
  wrap.append(makeLabel("You"), body);
  chatEl.appendChild(wrap);
  scrollToBottom();
  return wrap;
}

function renderAssistantTurn(turn: Turn): void {
  const wrap = document.createElement("div");
  wrap.className = "turn-assistant";

  const head = document.createElement("div");
  head.className = "turn-assistant-head";
  head.appendChild(makeLabel("AskPage"));

  const copy = document.createElement("button");
  copy.className = "turn-copy";
  copy.type = "button";
  copy.textContent = "Copy";
  copy.title = "Copy answer markdown to clipboard";
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(turn.content);
      const orig = copy.textContent;
      copy.textContent = "Copied!";
      setTimeout(() => {
        copy.textContent = orig;
      }, 1200);
    } catch (e) {
      console.warn("[askpage-sidepanel] clipboard write failed", e);
    }
  });
  head.appendChild(copy);
  wrap.appendChild(head);

  const body = document.createElement("div");
  body.className = "answer";
  body.append(renderMarkdown(turn.content));
  wrap.appendChild(body);

  if (turn.meta) {
    const meta = document.createElement("p");
    meta.className = "turn-meta";
    meta.textContent = formatTurnMeta(turn.meta);
    wrap.appendChild(meta);
  }

  chatEl.appendChild(wrap);
  scrollToBottom();
}

/** Insert a node above the pending line so it reads in the order it happened. */
function insertInChat(node: HTMLElement): void {
  if (pendingTurnEl && pendingTurnEl.parentElement === chatEl) {
    chatEl.insertBefore(node, pendingTurnEl);
  } else {
    chatEl.appendChild(node);
  }
  scrollToBottom();
}

function addToolNote(text: string, kind: "ok" | "err"): void {
  const note = document.createElement("div");
  note.className = kind === "err" ? "tool-note err" : "tool-note";
  note.textContent = text;
  insertInChat(note);
}

/** Last path segment, for "Downloaded <file>" lines. */
function baseName(value: string): string {
  const clean = value.split(/[?#]/)[0].replace(/\/+$/, "");
  return clean.slice(clean.lastIndexOf("/") + 1) || value;
}

const openApprovals = new Map<string, { card: HTMLDivElement; prompt: string }>();

function settleApproval(requestId: string, outcome: string): void {
  const entry = openApprovals.get(requestId);
  if (!entry) return;
  openApprovals.delete(requestId);
  entry.card.className = "approval settled";
  const line = document.createElement("p");
  line.textContent = `${outcome}: ${entry.prompt}`;
  entry.card.replaceChildren(line);
}

function expireApprovals(): void {
  for (const id of [...openApprovals.keys()]) settleApproval(id, "No answer");
}

function showApprovalCard(conn: AgentWS, requestId: string, prompt: string): void {
  const card = document.createElement("div");
  card.className = "approval";
  const text = document.createElement("p");
  text.textContent = `AgentForge wants to: ${prompt}`;
  const row = document.createElement("div");
  row.className = "row";
  const allow = document.createElement("button");
  allow.type = "button";
  allow.className = "btn-small";
  allow.textContent = "Allow";
  const deny = document.createElement("button");
  deny.type = "button";
  deny.className = "btn-small";
  deny.textContent = "Deny";
  allow.addEventListener("click", () => {
    conn.sendConfirmResponse(requestId, true, false);
    settleApproval(requestId, "Allowed");
  });
  deny.addEventListener("click", () => {
    conn.sendConfirmResponse(requestId, false, false);
    settleApproval(requestId, "Denied");
  });
  row.append(allow, deny);
  card.append(text, row);
  openApprovals.set(requestId, { card, prompt });
  insertInChat(card);
  allow.focus();
}

function renderTurnError(message: string, question: string, userEl: HTMLElement): void {
  const cancelled = message === "cancelled";
  const box = document.createElement("div");
  box.className = cancelled ? "turn-error neutral" : "turn-error";
  const text = document.createElement("p");
  text.textContent = cancelled ? "Cancelled." : `Error · ${message}`;
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "btn-small";
  retry.textContent = "Retry";
  retry.addEventListener("click", () => {
    if (inFlight) return;
    userEl.remove();
    box.remove();
    // ask() reads the field synchronously, so a draft typed meanwhile survives.
    const draft = promptEl.value;
    promptEl.value = question;
    ask().catch(console.error);
    promptEl.value = draft;
    autosizePrompt();
  });
  box.append(text, retry);
  chatEl.appendChild(box);
  scrollToBottom();
}

function showPending(text = "thinking…"): void {
  const div = document.createElement("div");
  div.className = "turn-pending";
  div.textContent = text;
  chatEl.appendChild(div);
  pendingTurnEl = div;
  scrollToBottom();
}

function updatePending(text: string): void {
  if (pendingTurnEl) pendingTurnEl.textContent = text;
}

function clearPending(): void {
  pendingTurnEl?.remove();
  pendingTurnEl = null;
}

function scrollToBottom(): void {
  requestAnimationFrame(() => {
    paneConversationEl.scrollTo({ top: paneConversationEl.scrollHeight, behavior: "smooth" });
  });
}

function clearConversation(): void {
  closeMenu();
  if (inFlight) {
    setStatus("A question is still running. Press Stop first.", "err");
    return;
  }
  setTurns([]);
  pendingTurnEl = null;
  chatEl.replaceChildren();
  resetSession();
  if (workspace) workspace = compactSeq(workspace);
  void renderTray();
  setStatus("Conversation cleared. Ask anything about these snapshots.", "");
  promptEl.focus();
  void persist();
}

// -- Auto-collect ----------------------------------------------------------

function resetCollectUI(): void {
  collectBtn.disabled = false;
  collectBtn.textContent = "Collect";
  collectCancelBtn.hidden = true;
  collectStatusEl.textContent = "";
  collectStatusEl.className = "muted";
  collecting = false;
}

async function startCollect(): Promise<void> {
  if (collecting || !activeSnap()) return;
  const selector = collectSelectorEl.value.trim();
  if (!selector) {
    const m = "Auto-collect needs a CSS selector — inspect a list item first.";
    collectStatusEl.textContent = m;
    collectStatusEl.className = "err";
    setStatus(m, "err"); // also surface in the always-visible status line
    return;
  }
  // Tuning lives in the options page (chrome.storage), not inline any more.
  const s = await loadSettings();
  const max_items = Math.max(1, s.collect_max_items || 1000);
  const max_scrolls = Math.max(1, s.collect_max_scrolls || 50);
  const idle_threshold = Math.max(1, s.collect_idle || 3);
  const timeout_ms = Math.max(1, s.collect_timeout_s || 60) * 1000;
  const scroll_wait_ms = Math.max(200, s.collect_wait_ms || 1200);

  const tabId = await activeTabId();
  if (!tabId) {
    collectStatusEl.textContent = "No active tab.";
    collectStatusEl.className = "err";
    return;
  }
  collecting = true;
  collectSection.open = true;
  collectBtn.disabled = true;
  collectBtn.textContent = "Collecting…";
  collectCancelBtn.hidden = false;
  collectStatusEl.className = "muted";
  collectStatusEl.textContent = "Starting…";
  collectSuggestEl.hidden = true;
  void clearSelectorHighlight(); // drop the dashed outline while the page scrolls
  // The content script may be absent/orphaned (extension reloaded, fresh SPA
  // nav). Inject on demand (idempotent) before messaging it, like the popup.
  await ensureContentScript(tabId);
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: "auto-collect",
      options: { selector, max_items, max_scrolls, idle_threshold, timeout_ms, scroll_wait_ms },
    });
  } catch (e) {
    const m = `Couldn't reach the page — reload the tab and try again. (${e})`;
    collectStatusEl.textContent = m;
    collectStatusEl.className = "err";
    setStatus(m, "err"); // also surface in the always-visible status line
    resetCollectUI();
  }
}

async function cancelCollect(): Promise<void> {
  if (!collecting) return;
  const tabId = await activeTabId();
  if (!tabId) return;
  await chrome.tabs.sendMessage(tabId, { type: "auto-collect-cancel" }).catch(() => {});
  collectStatusEl.textContent = "Cancelling…";
}

interface CollectProgress {
  type: "collect-progress";
  count: number;
  scrolls: number;
}
interface CollectDone {
  type: "collect-done";
  selector: string;
  items?: Array<{ text: string; attributes: Record<string, string>; href: string | null }>;
  scrolls?: number;
  elapsed_ms?: number;
  stopped_reason?: "idle" | "max_items" | "max_scrolls" | "timeout" | "cancelled";
  error?: string;
}

function handleCollectProgress(msg: CollectProgress): void {
  collectStatusEl.className = "muted";
  collectStatusEl.textContent = `Collecting · ${msg.count} items · ${msg.scrolls} scrolls`;
}

function handleCollectDone(msg: CollectDone): void {
  const current = activeEntry();
  if (!workspace || !current) return;
  if (msg.error) {
    collectStatusEl.textContent = `Error · ${msg.error}`;
    collectStatusEl.className = "err";
    resetCollectUI();
    return;
  }
  const items = msg.items ?? [];
  const collected: PageSnapshot = {
    ...current.snapshot,
    collected_items: {
      selector: msg.selector,
      items,
      scrolls: msg.scrolls ?? 0,
      elapsed_ms: msg.elapsed_ms ?? 0,
      stopped_reason: msg.stopped_reason ?? "idle",
    },
  };
  // Collected items change the snapshot JSON, so the next query resends it.
  workspace = updateSnapshot(workspace, current.id, collected);
  void persist();
  snapshotEl.textContent = JSON.stringify(collected, null, 2);
  collectStatusEl.className = "ok";
  collectStatusEl.textContent =
    `Done · ${items.length} item${items.length === 1 ? "" : "s"} ` +
    `· ${msg.scrolls} scrolls · ${msg.elapsed_ms} ms · stopped: ${msg.stopped_reason}`;
  collectBtn.disabled = false;
  collectBtn.textContent = "Re-collect";
  collectCancelBtn.hidden = true;
  collecting = false;
  collectSuggestEl.hidden = true; // collected — suggestion no longer relevant
}

// -- Selector highlight + collect suggestion -------------------------------

let highlightTimer: ReturnType<typeof setTimeout> | null = null;

/** Inject content.js on demand (idempotent — the content script guards against
 *  double-load). Needed because the side panel may message a tab whose content
 *  script is missing/orphaned (extension reload, SPA navigation). Mirrors the
 *  popup's inject-before-message pattern. */
async function ensureContentScript(tabId: number): Promise<boolean> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["content.js"],
    });
    return true;
  } catch {
    return false; // chrome:// / web-store / restricted page
  }
}

/** Outline every element matching `selector` on the page in red dashed, so the
 *  user sees exactly what the collect selector targets. */
async function sendSelectorHighlight(selector: string): Promise<void> {
  const tabId = await activeTabId();
  if (!tabId) return;
  await ensureContentScript(tabId);
  chrome.tabs.sendMessage(tabId, { type: "highlight-selector", selector }).catch(() => {});
}

async function clearSelectorHighlight(): Promise<void> {
  const tabId = await activeTabId();
  if (!tabId) return;
  chrome.tabs.sendMessage(tabId, { type: "highlight-clear" }).catch(() => {});
}

// Set by "Dismiss": hides the suggestion for the question being typed. Cleared
// when the prompt is empty again (after sending), so the next question re-checks.
let collectSuggestDismissed = false;

// Heuristic: does the question imply collecting a whole / lazy list?
const COLLECT_INTENT_RE =
  /\b(all|every|each|entire|complete|full list|list (?:all|every|of|the)|count|how many|number of)\b/i;

/** Show the "collect first?" suggestion when the prompt looks like a full-list
 *  question, a selector is available, and we haven't collected yet. Suggest
 *  only — never auto-runs. */
function evaluateCollectSuggest(): void {
  // A new, empty prompt is a new question: the dismissal no longer applies.
  if (!promptEl.value.trim()) collectSuggestDismissed = false;
  const intent = COLLECT_INTENT_RE.test(promptEl.value);
  const hasSelector = !collectSection.hidden && !!collectSelectorEl.value.trim();
  const alreadyCollected = !!activeSnap()?.collected_items;
  collectSuggestEl.hidden =
    !(intent && hasSelector && !alreadyCollected) || collectSuggestDismissed;
}

collectBtn.addEventListener("click", () => {
  startCollect().catch(console.error);
});
collectCancelBtn.addEventListener("click", () => {
  cancelCollect().catch(console.error);
});
openSettingsBtn.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});
collectSuggestDismissBtn.addEventListener("click", () => {
  collectSuggestDismissed = true;
  collectSuggestEl.hidden = true;
  promptEl.focus();
});
collectSuggestBtn.addEventListener("click", () => {
  collectSuggestEl.hidden = true;
  startCollect().catch(console.error);
});

scopePickBtn.addEventListener("click", async () => {
  const tabId = await activeTabId();
  if (!tabId) return;
  await ensureContentScript(tabId);
  chrome.tabs.sendMessage(tabId, { type: "toggle-inspect" }).catch((e) => {
    setStatus(`Couldn't reach content script: ${e}`, "err");
  });
});

scopePageBtn.addEventListener("click", async () => {
  const tabId = await activeTabId();
  if (!tabId) return;
  await ensureContentScript(tabId);
  chrome.tabs.sendMessage(tabId, { type: "scan-page" }).catch((e) => {
    setStatus(`Couldn't reach content script: ${e}`, "err");
  });
});

rescanBtn.addEventListener("click", async () => {
  const tabId = await activeTabId();
  const current = activeSnap();
  if (!tabId || !current) return;
  await ensureContentScript(tabId);
  const selector = current.scope_kind === "element" ? current.element?.selector : "";
  const msg = selector ? { type: "rescan-element", selector } : { type: "scan-page" };
  chrome.tabs
    .sendMessage(tabId, msg)
    .then((res) => {
      if (res?.error === "element-not-found") {
        setStatus("Element not found on the page any more. Pick it again.", "err");
      }
    })
    .catch((e) => {
      setStatus(`Couldn't reach content script: ${e}`, "err");
    });
});

async function sendToActiveTab(type: "toggle-inspect" | "scan-page"): Promise<void> {
  const tabId = await activeTabId();
  if (!tabId) return;
  trackedTabId = tabId;
  try {
    await ensureContentScript(tabId);
    await chrome.tabs.sendMessage(tabId, { type });
  } catch (e) {
    setStatus(`Couldn't reach content script: ${e}`, "err");
    emptyNoteEl.textContent = "Couldn't reach this page. Reload it and try again.";
  }
}

for (const btn of [stalePickBtn, emptyPickBtn]) {
  btn.addEventListener("click", () => void sendToActiveTab("toggle-inspect"));
}
for (const btn of [stalePageBtn, emptyPageBtn]) {
  btn.addEventListener("click", () => void sendToActiveTab("scan-page"));
}

// Live red-dashed highlight of the targeted selector while editing it.
collectSelectorEl.addEventListener("focus", () => {
  void sendSelectorHighlight(collectSelectorEl.value.trim());
});
collectSelectorEl.addEventListener("blur", () => {
  void clearSelectorHighlight();
});
collectSelectorEl.addEventListener("input", () => {
  evaluateCollectSuggest();
  if (highlightTimer) clearTimeout(highlightTimer);
  highlightTimer = setTimeout(
    () => void sendSelectorHighlight(collectSelectorEl.value.trim()),
    250,
  );
});

// -- Ask -------------------------------------------------------------------

async function captureViewportBlob(): Promise<Blob | null> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.windowId === undefined) return null;
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    return await (await fetch(dataUrl)).blob();
  } catch (e) {
    console.warn("[askpage-sidepanel] captureVisibleTab failed", e);
    return null;
  }
}

function handleConfirm(conn: AgentWS, msg: Record<string, unknown>): void {
  const requestId = typeof msg.request_id === "string" ? msg.request_id : "";
  const prompt = typeof msg.prompt === "string" ? msg.prompt : "Allow this action?";
  if (!requestId) return;
  if (toolPolicyEl.value === "auto") {
    conn.sendConfirmResponse(requestId, true, true);
    updatePending(`auto-allowed: ${prompt}`);
    return;
  }
  showApprovalCard(conn, requestId, prompt);
}

function handleSecret(conn: AgentWS, msg: Record<string, unknown>): void {
  const requestId = typeof msg.request_id === "string" ? msg.request_id : "";
  if (!requestId) return;
  const prompt = typeof msg.prompt === "string" ? msg.prompt : "Enter sudo password";
  secretPrompt.textContent = prompt;
  secretInput.value = "";
  secretModal.hidden = false;
  secretInput.focus();

  const finish = (value: string | null): void => {
    secretModal.hidden = true;
    secretInput.value = "";
    conn.sendSecretResponse(requestId, value);
  };
  document.getElementById("secret-submit")!.onclick = () => finish(secretInput.value || null);
  document.getElementById("secret-cancel")!.onclick = () => finish(null);
}

interface TurnResult {
  text: string;
  meta: TurnMeta;
}

/** Send one query and resolve with the final answer. Wires per-run listeners
 *  and tears them down on completion. */
function runAgentTurn(
  conn: AgentWS,
  text: string,
  attachments?: Attachment[],
  overrides?: QueryOverrides,
): Promise<TurnResult> {
  return new Promise<TurnResult>((resolve, reject) => {
    let model = "";
    let latencyMs = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let answer: string | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (graceTimer) clearTimeout(graceTimer);
      conn.off("agent.config", onConfig);
      conn.off("tool.call", onTool);
      conn.off("agent.tool_exec", onToolExec);
      conn.off("confirm.timeout", onConfirmTimeout);
      conn.off("agent.summary", onSummary);
      conn.off("agent.result", onResult);
      conn.off("agent.error", onError);
      conn.off("agent.cancelled", onCancelled);
      conn.off("confirm.request", onConfirm);
      conn.off("secret.request", onSecret);
    };

    const finish = (): void => {
      if (answer === null) return;
      cleanup();
      resolve({
        text: answer,
        meta: {
          model: model || "agent",
          latency_ms: latencyMs,
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
        },
      });
    };

    const onConfig = (m: Record<string, unknown>): void => {
      if (typeof m.model === "string") model = m.model;
    };
    const onTool = (m: Record<string, unknown>): void => {
      const name = typeof m.name === "string" ? m.name : "tool";
      updatePending(`running ${name}…`);
    };
    const runningArgs = new Map<string, Record<string, unknown>>();
    const onToolExec = (m: Record<string, unknown>): void => {
      const name = typeof m.name === "string" ? m.name : "";
      const key = `${m.iteration}:${name}`;
      if (m.status === "running") {
        if (m.args && typeof m.args === "object") {
          runningArgs.set(key, m.args as Record<string, unknown>);
        }
        return;
      }
      if (m.status !== "done" || (name !== "download_file" && name !== "write_file")) return;
      if (m.is_error === true) {
        addToolNote(`x ${name} failed`, "err");
        return;
      }
      // Only report success the tool reported itself.
      const args = runningArgs.get(key) ?? {};
      const target = [args.destination, args.path, args.url].find(
        (v): v is string => typeof v === "string" && v.length > 0,
      );
      const verb = name === "download_file" ? "Downloaded" : "Saved";
      addToolNote(`* ${verb} ${target ? baseName(target) : "file"}`, "ok");
    };
    const onConfirmTimeout = (m: Record<string, unknown>): void => {
      if (typeof m.request_id === "string") settleApproval(m.request_id, "Timed out");
    };
    const onSummary = (m: Record<string, unknown>): void => {
      if (typeof m.elapsed === "number") latencyMs = Math.round(m.elapsed * 1000);
      if (typeof m.prompt_tokens === "number") promptTokens = m.prompt_tokens;
      if (typeof m.completion_tokens === "number") completionTokens = m.completion_tokens;
      if (answer !== null) finish();
    };
    const onResult = (m: Record<string, unknown>): void => {
      answer = typeof m.text === "string" ? m.text.trim() : "";
      if (typeof m.elapsed === "number" && !latencyMs) latencyMs = Math.round(m.elapsed * 1000);
      if (!answer) {
        cleanup();
        reject(new Error("Empty response from the agent."));
        return;
      }
      // Wait briefly for a trailing agent.summary (token stats); finish anyway.
      graceTimer = setTimeout(finish, 1200);
    };
    const onError = (m: Record<string, unknown>): void => {
      cleanup();
      reject(new Error(typeof m.message === "string" ? m.message : "agent error"));
    };
    const onCancelled = (): void => {
      cleanup();
      reject(new Error("cancelled"));
    };
    const onConfirm = (m: Record<string, unknown>): void => handleConfirm(conn, m);
    const onSecret = (m: Record<string, unknown>): void => handleSecret(conn, m);

    conn.on("agent.config", onConfig);
    conn.on("tool.call", onTool);
    conn.on("agent.tool_exec", onToolExec);
    conn.on("confirm.timeout", onConfirmTimeout);
    conn.on("agent.summary", onSummary);
    conn.on("agent.result", onResult);
    conn.on("agent.error", onError);
    conn.on("agent.cancelled", onCancelled);
    conn.on("confirm.request", onConfirm);
    conn.on("secret.request", onSecret);

    conn.sendQuery(text, attachments, overrides);
  });
}

async function ask(): Promise<void> {
  if (inFlight || !workspace) return;
  const question = promptEl.value.trim();
  if (!question) {
    setStatus("Please type a question first.", "err");
    promptEl.focus();
    return;
  }
  if (!workspace.snapshots.some((x) => x.included)) {
    setStatus("x Include at least one snapshot.", "err");
    return;
  }
  inFlight = true;
  askBtn.textContent = "Stop";
  promptEl.disabled = true;
  setStatus("Contacting agent…", "running");

  setTurns([...turnsList(), { role: "user", content: question }]);
  const userEl = renderUserTurn(question);
  promptEl.value = "";
  collectSuggestDismissed = false;
  autosizePrompt();
  showPending();

  try {
    let attachments: Attachment[] | undefined;
    let screenshotFailed = false;
    if (attachScreenshotEl.checked) {
      setStatus("Capturing viewport…", "running");
      const blob = await captureViewportBlob();
      if (!blob) {
        screenshotFailed = true;
        setStatus("Screenshot failed (could not capture the tab). Sending text only.", "err");
      } else if (!workspace?.sessionId) {
        screenshotFailed = true;
        setStatus("Screenshot skipped (no active session). Sending text only.", "err");
      } else {
        try {
          attachments = [await uploadFile(workspace.sessionId, blob, `viewport-${Date.now()}.png`)];
        } catch (e) {
          screenshotFailed = true;
          setStatus(`Screenshot upload failed. Sending text only. (${e})`, "err");
        }
      }
      // One-shot: reset so follow-ups don't silently re-capture.
      attachScreenshotEl.checked = false;
    }

    if (!screenshotFailed) setStatus("Contacting agent…", "running");
    const conn = await ensureConnected();

    const settings = await loadSettings();
    // Always request the shell-free "browser" tool profile so the agent calls
    // download_file / write_file as structured tools instead of shelling out.
    // (Origin auto-detect through traefik proved unreliable, so send it
    // explicitly; the backend only honours the literal "browser" value.)
    // Keep the first-turn page snapshot in server-side history across follow-ups.
    // A full whole-page snapshot (MAX_PAGE_TEXT_CHARS + links/meta/collected_items
    // + framing) can run ~40 KB; request enough to hold it. AgentForge clamps this
    // to its own safe ceiling, so over-asking is harmless.
    // context_chars 0 = no limit; AgentForge has no ceiling, so send a huge value.
    const overrides: QueryOverrides = {
      tool_profile: "browser",
      history_char_limit: settings.context_chars > 0 ? settings.context_chars : NO_LIMIT_CHARS,
    };
    if (settings.provider.trim()) overrides.provider = settings.provider.trim();
    if (settings.effort.trim()) overrides.effort = settings.effort.trim();

    const plan = buildSendPlan(workspace, question, AGENT_FRAMING, restored);
    const text = plan.text;

    setStatus("Agent working…", "running");
    const result = await runAgentTurn(conn, text, attachments, overrides);
    clearPending();
    restored = false;
    const assistantTurn: Turn = { role: "assistant", content: result.text, meta: result.meta };
    if (workspace) {
      workspace = {
        ...workspace,
        sent: plan.sentUpdate,
        framed: plan.framed,
        turns: [...workspace.turns, assistantTurn],
      };
    }
    renderAssistantTurn(assistantTurn);
    void persist();
    const exchanges = Math.floor(turnsList().length / 2);
    setStatus(`${exchanges} exchange${exchanges === 1 ? "" : "s"} in this conversation.`, "ok");
  } catch (e) {
    clearPending();
    const message = e instanceof Error ? e.message : String(e);
    setStatus(
      message === "cancelled" ? "Cancelled." : `Error · ${message}`,
      message === "cancelled" ? "" : "err",
    );
    // Keep the question on screen and offer a retry; drop it from the turn
    // list so the exchange count stays honest.
    setTurns(turnsList().slice(0, -1));
    renderTurnError(message, question, userEl);
  } finally {
    expireApprovals();
    inFlight = false;
    askBtn.textContent = "Ask";
    promptEl.disabled = false;
    promptEl.focus();
    if (followPending) {
      followPending = false;
      void followActiveTab();
    }
  }
}

// -- Event wiring -----------------------------------------------------------

askBtn.addEventListener("click", () => {
  if (inFlight) {
    ws?.sendCancel();
    setStatus("Cancelling…", "running");
    return;
  }
  ask().catch(console.error);
});

// Enter sends, Shift+Enter inserts a newline (sysbar pattern).
promptEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!inFlight) ask().catch(console.error);
  }
});
// Surface the "collect first?" suggestion as the question is typed.
promptEl.addEventListener("input", () => {
  autosizePrompt();
  evaluateCollectSuggest();
});

/** Grow the field with its content; the CSS max-height caps it and scrolls. */
function autosizePrompt(): void {
  promptEl.style.height = "auto";
  promptEl.style.height = `${promptEl.scrollHeight}px`;
}

// -- Header menu and tabs ---------------------------------------------------

menuDeleteBtn.addEventListener("click", async (e) => {
  e.stopPropagation();
  closeMenu();
  if (!workspace) return;
  const domain = workspace.domain;
  const ok = await askConfirm(
    `Delete all snapshots and the conversation for ${domain}? This can't be undone.`,
    "Delete all",
  );
  if (!ok) return;
  if (inFlight) {
    setStatus("A question is still running. Press Stop first.", "err");
    return;
  }
  ws?.disconnect();
  ws = null;
  await deleteWorkspace(domain);
  workspace = null;
  await switchTo(domain);
  setStatus(`Deleted all snapshots for ${domain}.`, "");
});

function closeMenu(): void {
  menuEl.hidden = true;
  menuBtn.setAttribute("aria-expanded", "false");
}

menuBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  const open = menuEl.hidden;
  menuEl.hidden = !open;
  menuBtn.setAttribute("aria-expanded", String(open));
});
document.addEventListener("click", (e) => {
  if (!menuEl.hidden && !menuEl.contains(e.target as Node)) closeMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !menuEl.hidden) {
    closeMenu();
    menuBtn.focus();
  }
});
menuSettingsBtn.addEventListener("click", () => {
  closeMenu();
  chrome.runtime.openOptionsPage();
});

let conversationScrollTop = 0;
let snapshotScrollTop = 0;

/** Both panes stay in the DOM so the draft survives a tab switch. Hiding a pane
 *  can reset its scroll offset, so remember and restore it. */
function showTab(tab: "conversation" | "snapshot"): void {
  const snap = tab === "snapshot";
  if (snap === !paneSnapshotEl.hidden) return;
  if (snap) conversationScrollTop = paneConversationEl.scrollTop;
  else snapshotScrollTop = paneSnapshotEl.scrollTop;

  paneConversationEl.hidden = snap;
  paneSnapshotEl.hidden = !snap;
  composerEl.hidden = snap;
  tabConversationBtn.setAttribute("aria-selected", String(!snap));
  tabSnapshotBtn.setAttribute("aria-selected", String(snap));
  if (snap) paneSnapshotEl.scrollTop = snapshotScrollTop;
  else paneConversationEl.scrollTop = conversationScrollTop;
}

tabConversationBtn.addEventListener("click", () => showTab("conversation"));
tabSnapshotBtn.addEventListener("click", () => showTab("snapshot"));

/** Clear the conversation after a confirmation (skipped when there is nothing to lose). */
async function confirmClear(): Promise<void> {
  closeMenu();
  if (turnsList().length > 0) {
    const ok = await askConfirm(
      "Start a new chat? The current conversation is cleared. Snapshots stay.",
      "New chat",
    );
    if (!ok) return;
  }
  clearConversation();
}

clearBtn.addEventListener("click", () => void confirmClear());
newChatBtn.addEventListener("click", () => void confirmClear());

copySnapshotBtn.addEventListener("click", async () => {
  const current = activeSnap();
  if (!current) return;
  try {
    await navigator.clipboard.writeText(JSON.stringify(current, null, 2));
    const orig = copySnapshotBtn.textContent;
    copySnapshotBtn.textContent = "Copied!";
    setTimeout(() => {
      copySnapshotBtn.textContent = orig;
    }, 1200);
  } catch (e) {
    console.warn("[askpage-sidepanel] clipboard write failed", e);
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "snapshot" && (msg as MsgSnapshot).snapshot) {
    void onCaptured((msg as MsgSnapshot).snapshot);
  } else if (msg?.type === "collect-progress") {
    handleCollectProgress(msg as CollectProgress);
  } else if (msg?.type === "collect-done") {
    handleCollectDone(msg as CollectDone);
  }
  return false;
});

/** Drain any snapshot the background buffered while we were still loading, so
 *  Ask whole page works in one click. */
async function drainPendingSnapshot(): Promise<void> {
  try {
    const { pendingSnapshot } = await chrome.storage.session.get("pendingSnapshot");
    if (pendingSnapshot) {
      await chrome.storage.session.remove("pendingSnapshot");
      await onCaptured(pendingSnapshot as PageSnapshot);
    }
  } catch (e) {
    console.warn("[askpage-sidepanel] drain pending snapshot failed", e);
  }
}

function sameUrl(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    x.hash = "";
    y.hash = "";
    return x.href === y.href;
  } catch {
    return a === b;
  }
}

/** Follow a tab: switch to its domain's workspace and say if the page is not in the tray. */
async function followTab(tab: { id?: number; url?: string } | undefined): Promise<void> {
  trackedTabId = tab?.id ?? null;
  const domain = tab?.url ? domainKey(tab.url) : null;
  if (inFlight) {
    followPending = true;
    setStatus("i Waiting for the running question…", "running");
    return;
  }
  if (!domain || !tab?.url) {
    await persist();
    workspace = null;
    ws?.disconnect();
    ws = null;
    chatEl.replaceChildren();
    showEmpty(false);
    return;
  }
  await switchTo(domain);
  if (!workspace || workspace.snapshots.length === 0) {
    showEmpty();
    return;
  }
  const url = tab.url;
  staleEl.hidden = workspace.snapshots.some((x) => sameUrl(x.url, url));
}

async function followActiveTab(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await followTab(tab);
}

chrome.tabs.onActivated.addListener(() => {
  void followActiveTab();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url === undefined && changeInfo.status !== "complete") return;
  chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
    if (tab?.id === tabId) void followTab(tab);
  });
});

drainPendingSnapshot().then(followActiveTab).catch(console.error);

console.log("[askpage-sidepanel] loaded");
