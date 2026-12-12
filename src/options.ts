/**
 * Options page — auto-collect tuning.
 *
 * Loads the collect-tuning fields from chrome.storage (via loadSettings) and
 * saves edits back. The side panel reads these at collect time, so the
 * lazy-list scroll loop is configured here instead of inline in the panel.
 */

import {
  loadEffortLevels,
  loadProfiles,
  loadSettings,
  saveSettings,
  testConnection,
} from "./lib/api";
import type { EffortLevels, ProfileList } from "./lib/types";
import { DEFAULT_SETTINGS } from "./lib/types";

const maxItemsEl = document.getElementById("collect-max-items") as HTMLInputElement;
const maxScrollsEl = document.getElementById("collect-max-scrolls") as HTMLInputElement;
const idleEl = document.getElementById("collect-idle") as HTMLInputElement;
const timeoutEl = document.getElementById("collect-timeout") as HTMLInputElement;
const waitEl = document.getElementById("collect-wait") as HTMLInputElement;
const snapshotTextEl = document.getElementById("snapshot-text-chars") as HTMLInputElement;
const contextCharsEl = document.getElementById("context-chars") as HTMLInputElement;
const maxLinksEl = document.getElementById("snapshot-max-links") as HTMLInputElement;
const maxImagesEl = document.getElementById("snapshot-max-images") as HTMLInputElement;
const maxScriptsEl = document.getElementById("snapshot-max-scripts") as HTMLInputElement;
const saveBtn = document.getElementById("save") as HTMLButtonElement;
const resetBtn = document.getElementById("reset") as HTMLButtonElement;
const statusEl = document.getElementById("status") as HTMLSpanElement;

const baseInput = document.getElementById("base") as HTMLInputElement;
const apikeyInput = document.getElementById("apikey") as HTMLInputElement;
const providerSelect = document.getElementById("provider") as HTMLSelectElement;
const effortSelect = document.getElementById("effort") as HTMLSelectElement;
const effortHint = document.getElementById("effort-hint") as HTMLParagraphElement;
const refreshBtn = document.getElementById("refresh") as HTMLButtonElement;
const connSaveBtn = document.getElementById("conn-save") as HTMLButtonElement;
const connTestBtn = document.getElementById("conn-test") as HTMLButtonElement;
const connStatusEl = document.getElementById("conn-status") as HTMLSpanElement;

let profiles: ProfileList | null = null;

function setStatus(text: string, kind: "ok" | "err" | "" = ""): void {
  statusEl.textContent = text;
  statusEl.className = kind;
}

function setConnStatus(text: string, kind: "ok" | "err" | "" = ""): void {
  connStatusEl.textContent = text;
  connStatusEl.className = kind;
}

function makeOption(value: string, label: string): HTMLOptionElement {
  const opt = document.createElement("option");
  opt.value = value;
  opt.textContent = label;
  return opt;
}

function renderProviders(selected: string): void {
  const list = [...(profiles?.providers ?? [])];
  if (selected && !list.includes(selected)) {
    list.unshift(selected);
  }
  providerSelect.replaceChildren(...list.map((p) => makeOption(p, p)));
  providerSelect.value = selected;
}

function renderEffort(levels: EffortLevels | null, selected: string): void {
  if (!levels?.levels.length) {
    // Older AgentForge (no /api/effort-levels) or unreachable: keep the stored
    // value selectable so Save doesn't silently drop it.
    effortSelect.replaceChildren(makeOption("", "Server default"));
    if (selected) effortSelect.append(makeOption(selected, selected));
    effortSelect.value = selected;
    effortHint.textContent = "Effort levels unavailable (needs a newer AgentForge).";
    return;
  }
  const names = levels.levels.map((l) => l.name);
  const opts = [makeOption("", `Server default (${levels.default})`)];
  const extra = selected && !names.includes(selected) ? [selected] : [];
  for (const n of [...names, ...extra]) opts.push(makeOption(n, n));
  effortSelect.replaceChildren(...opts);
  effortSelect.value = selected;
  effortHint.textContent = "Applies to every question sent from AskPage.";
}

async function refreshEffort(): Promise<void> {
  const s = await loadSettings();
  let levels: EffortLevels | null = null;
  try {
    levels = await loadEffortLevels();
  } catch {
    /* handled by renderEffort */
  }
  renderEffort(levels, s.effort);
}

async function refreshProviders(): Promise<void> {
  setConnStatus("Loading providers...");
  try {
    profiles = await loadProfiles();
    const s = await loadSettings();
    renderProviders(s.provider);
    await refreshEffort();
    setConnStatus(`Loaded ${profiles.providers.length} providers.`, "ok");
  } catch (e) {
    setConnStatus(`Couldn't load providers: ${e}`, "err");
  }
}

function fill(values: {
  collect_max_items: number;
  collect_max_scrolls: number;
  collect_idle: number;
  collect_timeout_s: number;
  collect_wait_ms: number;
  snapshot_text_chars: number;
  context_chars: number;
  snapshot_max_links: number;
  snapshot_max_images: number;
  snapshot_max_scripts: number;
}): void {
  maxItemsEl.value = String(values.collect_max_items);
  maxScrollsEl.value = String(values.collect_max_scrolls);
  idleEl.value = String(values.collect_idle);
  timeoutEl.value = String(values.collect_timeout_s);
  waitEl.value = String(values.collect_wait_ms);
  snapshotTextEl.value = String(values.snapshot_text_chars);
  contextCharsEl.value = String(values.context_chars);
  maxLinksEl.value = String(values.snapshot_max_links);
  maxImagesEl.value = String(values.snapshot_max_images);
  maxScriptsEl.value = String(values.snapshot_max_scripts);
}

/** Read a field with a floor and a fallback default. */
function readInt(el: HTMLInputElement, min: number, fallback: number): number {
  const n = parseInt(el.value, 10);
  return Number.isFinite(n) ? Math.max(min, n) : fallback;
}

async function init(): Promise<void> {
  const s = await loadSettings();
  fill(s);
  baseInput.value = s.agentforge_base_url;
  apikeyInput.value = s.agentforge_token;
  renderProviders(s.provider);
  await refreshProviders();
}

refreshBtn.addEventListener("click", () => {
  refreshProviders().catch(console.error);
});

connSaveBtn.addEventListener("click", async () => {
  await saveSettings({
    agentforge_base_url: baseInput.value.trim(),
    agentforge_token: apikeyInput.value.trim(),
    provider: providerSelect.value,
    effort: effortSelect.value,
  });
  setConnStatus("Saved.", "ok");
});

connTestBtn.addEventListener("click", async () => {
  setConnStatus("Testing...");
  const r = await testConnection();
  setConnStatus(r.ok ? `OK - ${r.detail}` : `Failed - ${r.detail}`, r.ok ? "ok" : "err");
});

saveBtn.addEventListener("click", async () => {
  try {
    await saveSettings({
      collect_max_items: readInt(maxItemsEl, 1, DEFAULT_SETTINGS.collect_max_items),
      collect_max_scrolls: readInt(maxScrollsEl, 1, DEFAULT_SETTINGS.collect_max_scrolls),
      collect_idle: readInt(idleEl, 1, DEFAULT_SETTINGS.collect_idle),
      collect_timeout_s: readInt(timeoutEl, 1, DEFAULT_SETTINGS.collect_timeout_s),
      collect_wait_ms: readInt(waitEl, 200, DEFAULT_SETTINGS.collect_wait_ms),
      snapshot_text_chars: readInt(snapshotTextEl, 0, DEFAULT_SETTINGS.snapshot_text_chars),
      context_chars: readInt(contextCharsEl, 0, DEFAULT_SETTINGS.context_chars),
      snapshot_max_links: readInt(maxLinksEl, 0, DEFAULT_SETTINGS.snapshot_max_links),
      snapshot_max_images: readInt(maxImagesEl, 0, DEFAULT_SETTINGS.snapshot_max_images),
      snapshot_max_scripts: readInt(maxScriptsEl, 0, DEFAULT_SETTINGS.snapshot_max_scripts),
    });
    // Reflect the clamped values back into the fields.
    fill(await loadSettings());
    setStatus("Saved.", "ok");
  } catch (e) {
    setStatus(`Save failed: ${e instanceof Error ? e.message : String(e)}`, "err");
  }
});

resetBtn.addEventListener("click", async () => {
  fill(DEFAULT_SETTINGS);
  setStatus("Defaults restored — click Save to apply.", "");
});

init().catch((e) => setStatus(`Load failed: ${String(e)}`, "err"));
