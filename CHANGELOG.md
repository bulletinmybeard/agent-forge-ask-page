# Changelog

All notable changes to AskPage are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
versioning follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2026-12-12

### Added

- **Per-domain workspaces**: every domain keeps its own tray of snapshots and its own AI prompt conversation, saved in `chrome.storage.local` (survives closing the panel) and the panel follows the active tab's domain
- Snapshot **tray** with include checkboxes, remove buttons and a size meter against the context limit; scans and picks add to the tray, re-scanning the same page or element updates its entry; up to 20 snapshots per domain
- Questions send every included snapshot as a labelled block (`[Snapshot #N: url | title | scope]`), only new or changed ones; unchecked or removed snapshots the agent already saw get an "Ignore snapshot #N" note
- **Delete all snapshots for this domain** in the menu
- Confirmation prompt before removing a snapshot, starting a new chat (when there is a conversation) and deleting all snapshots
- **Dismiss** button on the "collect all items first?" suggestion; it stays hidden for that question only and re-checks the next one
- **Pick element** / **Whole page** buttons in the empty state, so you can start a scan from the panel; **New chat** is disabled while there is nothing to clear
- `npm test` (Node's built-in runner) for the workspace logic
- **Limits** section on the options page: page text per snapshot (default 24000 chars), links (200), images (100) and scripts (100) per snapshot, and context kept per message (default 200000 chars, sent as `history_char_limit`); `0` means no limit
- **Re-scan** button in the scope bar (whole page or the picked element by its selector)
- Effort dropdown on the options page (levels from `GET /api/effort-levels`), sent as `overrides.effort` with every query. Blank keeps the server default
- **Conversation** and **Snapshot** tabs in the side panel. The raw snapshot stays collapsed on **Snapshot**, with the selector shown for element scope
- Element label (`aria-label`, `title`, or a heading inside) and full CSS selector in the element snapshot (`label`, `selector`)
- Scope chip: **Pick element** shows `tag / label` while an element is the scope, **Whole page** switches back
- **New chat** button and a header menu (**Clear conversation**, **Settings**)
- Inline **Allow** / **Deny** card for tool actions in **Confirm each** mode (replaces the browser confirm popup)
- **Retry** button under errors and cancelled runs
- "Downloaded" / "Saved" lines after `download_file` / `write_file` succeed (from `agent.tool_exec`), a failure line otherwise

### Changed

- **Redesign the side panel:** dark-only Tinker Lab styling (`sidepanel.css`, bundled Inter and JetBrains Mono), fixed header and bottom composer, scrollable panes
- **Show answers at full width** with **Copy**, model and time (seconds from 1 s, tokens only when reported) below
- Replace the **Auto-allow** checkbox with an **Actions** select, **Screenshot** is a toggle chip, prompt field grows up to 160px
- **Move auto-collect** into a collapsible row under the scope bar (element scope only)
- **Keep the question** in the chat on errors instead of removing it
- **Wide tables and code blocks** scroll inside their own region
- **Resend the page snapshot** on the next question after a re-scan or collect (it replaces the earlier one for the agent)
- **Capture the screenshot before connecting**, show a message when the capture or upload fails, time out the connection after 15 s, and block New chat / Clear while a question runs
- **Raise the fixed limits:** context per message 48000 to 200000 chars, element text 8000 to 24000 chars (now the same setting as page text)
- **Navigating or reloading** no longer discards the conversation; a page that is not in the tray shows an "Add element / Add whole page" banner

### Removed

- `confirm_on_nav` setting and the "Page changed" discard prompt (nothing is discarded on navigation any more)

## [0.2.0] - 2026-06-18

### Added

- **Scope bar** in the side panel with "Pick element" and "Whole page" re-scan buttons
- **URL-aware side panel** that detects page navigation and reloads, shows a "Page changed" banner
- **Conversation protection** toggle (default ON) that prompts before discarding an active conversation on page change
- Conversation preservation on manual re-scan (scope bar buttons keep chat history)

### Changed

- Move connection settings (Base URL, API key, Provider, Save, Test connection) from popup to options page
- Simplify popup to two action buttons ("Pick element", "Ask whole page") and a "Settings..." link
- Rename buttons: "Toggle inspect" to "Pick element", "Scan page" to "Ask whole page"
- Add `history_char_limit` query override for larger DOM snapshots
- Update agent framing and follow-up prefix

## [0.1.0] - 2026-06-06

Initial public release.

### Added

- Chrome MV3 extension with side panel conversation UI
- Element-scope and page-scope snapshot capture
- AgentForge WebSocket agent conversation (`/ws/chat`)
- Auto-collect: scroll-and-gather items by CSS selector for lazy-loaded lists
- Provider/model picker from `/api/providers`
- Viewport screenshot attachment (vision-capable models)
- Tool confirmation and sudo secret prompt gates
- Options page with auto-collect tuning knobs
- Keyboard shortcut for inspect mode (`toggle-inspect` command)
- Biome lint/format, TypeScript strict mode, CI workflow
