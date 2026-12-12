/** Persistence for workspaces: one `workspaces` record in chrome.storage.local. */

import { newWorkspace, type Workspace } from "./workspace";

const KEY = "workspaces";

type Store = Record<string, Workspace>;

async function readAll(): Promise<Store> {
  const data = await chrome.storage.local.get({ [KEY]: {} });
  return (data[KEY] ?? {}) as Store;
}

/** The stored workspace for a domain, or an empty one. */
export async function loadWorkspace(domain: string): Promise<Workspace> {
  const all = await readAll();
  return all[domain] ?? newWorkspace(domain, Date.now());
}

/** Never throws; quota and other storage errors come back as `{ ok: false }`. */
export async function saveWorkspace(
  ws: Workspace,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const all = await readAll();
    all[ws.domain] = { ...ws, updatedAt: Date.now() };
    await chrome.storage.local.set({ [KEY]: all });
    return { ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const quota = /quota/i.test(msg);
    return {
      ok: false,
      error: quota
        ? "Storage is full. Remove some snapshots and try again."
        : `Could not save snapshots: ${msg}`,
    };
  }
}

/** Drop a domain's snapshots and conversation. */
export async function deleteWorkspace(domain: string): Promise<void> {
  const all = await readAll();
  delete all[domain];
  await chrome.storage.local.set({ [KEY]: all });
}

/** Domains that have a stored workspace (for a later management page). */
export async function listWorkspaceDomains(): Promise<string[]> {
  return Object.keys(await readAll()).sort();
}
