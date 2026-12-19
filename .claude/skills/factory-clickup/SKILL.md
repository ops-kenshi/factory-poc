---
name: factory-clickup
description: How the software-factory repo talks to ClickUp — the @factory/clickup client, tracked (undoable) writes, and the existing commands for changing cards (sf cmd card status, just unwatch). Use with the clickup-api skill before writing or changing factory code or scripts that read or change ClickUp.
---

# ClickUp in software-factory

The API itself: the `clickup-api` skill. This is how factory uses it.

- **Client:** `connect(await readToken("cards-keychain" | "factory-keychain"))` from `@factory/clickup` gives
  `{ request, api, hierarchy }`. `request<T>(path, init)` is the raw call (base `…/api/v2`, auth header, waits and
  retries on 429, 30 s timeout); `api` has the calls the fork makes (`packages/clickup/vendor/task-click-up/src/clickup/api.ts`);
  `hierarchy` browses workspaces, spaces and folders and merges a folder's statuses. Add new calls to the fork's
  `api.ts` (small, upstreamable) or use `request` in factory's own code.
- **Token:** in the macOS keychain; the project's source is `tokenSource` in `~/.config/factory/config.json`. It
  never goes in the db, logs or Claude's environment. Sandboxed sessions can't reach the keychain or ClickUp: queue
  the command for the user.
- **Writes from the daemon** go through `tracked(api, db, who)` (`packages/daemon/src/footprints.ts`), which records
  each as a footprint so `snapshot restore` can undo it. Don't call `api.setStatus` / `addComment` directly there.
- **Existing tools:**
  - `sf cmd card status <list-id> <status> [--yes]`: every card of one of the project's lists to a status, after a
    snapshot (undoable).
  - `just unwatch <list-id> [--keep <ids>] [--yes]`: everyone but the token's owner off a list's watchers (not undoable).
  - `bun packages/clickup/src/cli.ts browse|statuses|sync|comments`: read-only checks.
