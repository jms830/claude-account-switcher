---
status: DRAFT
version: 0.3.0
created: 2026-05-21
revised: 2026-05-21
owner: jms830
target: WXT Chrome MV3 extension (post wxt-rewrite merge)
---

# Implementation Plan: Button-Driven GitHub Deploy from Claude Account Switcher (WXT Extension)

## Revision Notes (v0.2.0 → v0.3.0)

The repo was rewritten as a WXT-based Chrome MV3 extension (PR #1, merged to `main` 2026-05-21) while v0.2.0 of this plan was still targeting the legacy Tampermonkey userscript. This revision retargets every technical phase to the new architecture.

**What survives unchanged:**

- Goal (button-driven sync of `sessionKey` → GitHub Actions secret → workflow_dispatch)
- Out-of-scope list (no passive ops, no daemons)
- Decision #2 (still target `skill-sync.yml`, not `release.yml`)
- Decision #5 (fine-grained PAT, **Actions: Read and write** + **Secrets: Read and write**)
- Decision #6 (button-driven only, user directive)
- Edge case + error-mapping tables (Phase 5)

**What flipped:**

- **Library install path:** `npm install tweetnacl tweetnacl-sealedbox-js` (WXT bundles them) instead of `@require` from CDN. MV3 forbids remote code execution.
- **Storage API:** `chrome.storage.local` instead of `GM_setValue`/`GM_getValue`. Existing schema is already `claude_accounts_v3`.
- **Permissions:** Edit `wxt.config.ts` to add `host_permissions: ['https://api.github.com/*']`. No need for `permissions: ['cookies', 'storage', 'tabs']` — already declared.
- **Network calls:** Use native `fetch()` from the background service worker (not `GM_xmlhttpRequest`). MV3 host_permissions bypass page CSP.
- **UI surface:** The "Sync to GitHub" button lives in `entrypoints/popup/index.html` + wired in `entrypoints/popup/main.ts` — NOT injected into claude.ai page DOM via the content script. Per-account PAT/repo config also lives in the popup's edit modal.
- **Cookie access:** Already abstracted behind `GET_SESSION_COOKIE` message to background script (`entrypoints/background.ts:65-71`). Reuse this exact path.
- **Type safety:** TypeScript now. New fields must be added to the `Account` interface (`entrypoints/popup/main.ts:5-13` and `entrypoints/content.ts:37-45` — both must stay in sync).

**What was added by the WXT rewrite that we can leverage:**

- A real service worker (`entrypoints/background.ts`) — the ideal home for HTTPS calls to `api.github.com` (no CSP, no DOM lifetime issues, runs even when popup is closed).
- Existing `chrome.runtime.sendMessage` plumbing — extend with new message types.
- Existing settings UI infrastructure in the popup — reuse for PAT/repo entry.

## Goal

Add a manually-invoked **"Sync to GitHub"** action to the WXT extension popup that, on explicit user click:

1. Reads the active `sessionKey` cookie via the background script's existing `GET_SESSION_COOKIE` channel.
2. Encrypts it with the public key of the configured target repository (default `seerinteractive/agents-infra`).
3. Updates the `CLAUDE_SESSION_KEY` GitHub Actions secret on that repository.
4. Triggers a `workflow_dispatch` run of `.github/workflows/skill-sync.yml` against `master`.
5. Surfaces a link to the running workflow inside the popup.

**Success criteria:** Clicking the button completes the full secret-rotation + workflow-trigger cycle in under 10 seconds, with zero CLI interaction, zero passive background polling, and zero remote-loaded unsigned code (all bundled by WXT at build time).

## Scope

**In scope:**

- New "Sync to GitHub" row in `entrypoints/popup/index.html` and handler in `popup/main.ts`.
- New "GitHub Sync" section in the existing edit-account modal for PAT/repo/workflow/orgID entry.
- New message types in `background.ts`: `GET_REPO_PUBLIC_KEY`, `UPDATE_REPO_SECRET`, `DISPATCH_WORKFLOW`, `GET_LATEST_RUN_URL`, `GITHUB_DEPLOY` (the orchestrator).
- `npm install` of `tweetnacl` + `tweetnacl-sealedbox-js`.
- `wxt.config.ts` update to add `https://api.github.com/*` to `host_permissions`.
- Per-account scoping — existing CAS account records gain four new optional fields.

**Out of scope:**

- Passive/automatic detection of session changes (user requirement).
- Polling release feeds or commits.
- Local helper daemons.
- Modifying `skill-sync.yml` itself (it already supports `workflow_dispatch`).
- Multi-org dashboards (v1.1+).
- Touching the content script (`entrypoints/content.ts`) — the deploy flow lives entirely in popup + background; content script keeps doing its existing in-page sidebar UI for switching.

## Context & Decisions

| # | Decision | Rationale | Source |
|---|---|---|---|
| 1 | Extend the WXT extension (popup + background), not the legacy `claude-account-switcher.user.js` | WXT codebase is now canonical. The `.user.js` file still in the repo root is being retired. | ref:repo-inspection — `package.json` shows WXT scripts, `wxt.config.ts` defines manifest, README/AGENTS.md describes WXT workflow, `entrypoints/` directory replaces the monolithic userscript |
| 2 | Trigger `skill-sync.yml` (not `release.yml`) | `skill-sync.yml` is the workflow that uploads skills to Claude.ai using `CLAUDE_SESSION_KEY` + `CLAUDE_ORG_ID`. `release.yml` only packages zips. | ref:repo-inspection — `~/github/agents-infra/.github/workflows/skill-sync.yml:71-80` uploads via `sync-skills-to-claude.ts` |
| 3 | Use GitHub REST API + Libsodium sealed-box for secret update | The documented and only supported way to programmatically update repository secrets. | ref:github-docs — `PUT /repos/{owner}/{repo}/actions/secrets/{secret_name}` requires libsodium-encrypted `encrypted_value` |
| 4 | Store PAT in `chrome.storage.local` as part of the per-account record | Matches existing CAS pattern (`STORAGE_KEY = 'claude_accounts_v3'`). User already trusts the extension with session keys. | ref:repo-inspection — `entrypoints/popup/main.ts:1, 33-41` |
| 5 | Use fine-grained PAT scoped to the single target repo with **Actions: Read and write** and **Secrets: Read and write** permissions | Minimum-privilege, per-repo blast radius, independently revocable. | ref:github-docs — fine-grained PAT UI at `https://github.com/settings/personal-access-tokens/new` exposes exactly these permission labels |
| 6 | No automatic key rotation, no telemetry, no background fetches | Explicit user directive: "I don't want passive operation/script overhead, I want to be the one who pushes the buttons." | ref:user-directive — turn 8 of design conversation |
| 7 | Use `tweetnacl` + `tweetnacl-sealedbox-js` for sealed-box encryption | Pure-JS, no native deps, both are MV3-safe (no `eval`, no `Function()`). Combined ~13 KB minified. | ref:github-docs — GitHub's REST API docs `actions/secrets` example uses this exact pair |
| 8 | Bundle encryption libraries via `npm install` and WXT's build step (not `@require` from CDN) | MV3 forbids remote-hosted code execution. WXT bundles imported modules into the service worker and popup JS at build time. | ref:chrome-docs — Manifest V3 disallows `<script src=remote>` and remote `eval`; WXT documentation confirms standard `npm` imports work in all entrypoints |
| 9 | Treat `CLAUDE_ORG_ID` as one-time setup, not a rotating secret | Org ID is a stable UUID. Surface it in account settings for first-time setup; the deploy flow writes it once and then nulls the local field. | ref:repo-inspection — `~/github/agents-infra/.github/workflows/skill-sync.yml:74-75` uses both; only `CLAUDE_SESSION_KEY` is described as expiring (`docs/claude-ai-api.md:526-531`) |
| 10 | Put all `fetch()` calls inside the background service worker, not the popup | The popup DOM dies the moment the user clicks away. The service worker survives long enough to complete the deploy regardless. The popup just sends one `GITHUB_DEPLOY` message and renders status updates pushed back via `chrome.runtime.sendMessage`. | ref:repo-inspection — `entrypoints/background.ts:3-19` already uses this pattern for `GET_SESSION_COOKIE` |
| 11 | Use long-lived `chrome.runtime.Port` for status streaming during deploy | Single request/response (`sendMessage`) cannot push intermediate "Encrypting…", "Triggering workflow…" updates to the popup. A `Port` connection between popup and background allows multiple status messages from background to popup mid-deploy. | ref:chrome-docs — `chrome.runtime.connect` returns a `Port` with `postMessage()` and `onMessage` for bidirectional messaging |

## Phases

### Phase 1: Foundation — Manifest, Dependencies, Schema

- [ ] **1.1** Edit `wxt.config.ts` to add `https://api.github.com/*` to `host_permissions`. The existing `permissions` array (`['cookies', 'storage', 'tabs']`) needs no changes — `storage` covers `chrome.storage.local`, `cookies` covers cookie reads, `tabs` covers opening workflow run URLs.
- [ ] **1.2** Install encryption libraries: from repo root, `npm install tweetnacl tweetnacl-sealedbox-js`. Bump `package.json` `version` from `3.1.0` to `3.2.0`. Confirm `npm run build` still succeeds after the install (no peer dependency surprises).
- [ ] **1.3** Extend the `Account` TypeScript interface in **both** `entrypoints/popup/main.ts:5-13` and `entrypoints/content.ts:37-45` (the two definitions must stay structurally identical because `chrome.storage.local` is the shared persistence layer). Add four optional fields:

  ```typescript
  interface Account {
    // ...existing fields...
    githubPAT?: string;
    githubRepo?: string;        // e.g. "seerinteractive/agents-infra"
    githubWorkflow?: string;    // e.g. "skill-sync.yml"
    claudeOrgId?: string | null; // one-time write field; nulled after first sync
  }
  ```

  Since these fields are all optional and undefined-by-default, no storage migration is needed — the existing `claude_accounts_v3` key continues to work. Update the in-code comment on `STORAGE_KEY` constants to note "schema accepts optional GitHub sync fields as of v3.2.0".
- [ ] **1.4** Add a "GitHub Sync" collapsible section to the existing edit modal in `entrypoints/popup/index.html` (around the `<div class="modal-body" id="edit-body">` at line 437 — the body content is currently rendered by `openEditModal()` in `main.ts:199-237`). Extend `openEditModal()` to include four new inputs after the color picker:
  - **GitHub PAT** (`<input type="password">`, masked)
  - **Target Repo** (`<input type="text">`, default `seerinteractive/agents-infra`, validated against `^[\w.-]+/[\w.-]+$`)
  - **Workflow File** (`<input type="text">`, default `skill-sync.yml`)
  - **Claude Org ID** (`<input type="text">`, optional, validated as UUID format)
  - Update `saveEdit()` in `main.ts:244-265` to read and persist these new fields.

### Phase 2: Encryption Module

- [ ] **2.1** Create new file `entrypoints/lib/encryption.ts` (new directory because WXT auto-discovers entrypoints only at `entrypoints/*` — utility modules live nested). Export one function:

  ```typescript
  import nacl from 'tweetnacl';
  import sealedbox from 'tweetnacl-sealedbox-js';
  
  export function encryptSecret(publicKeyBase64: string, plaintext: string): string {
    const messageBytes = new TextEncoder().encode(plaintext);
    const keyBytes = Uint8Array.from(atob(publicKeyBase64), c => c.charCodeAt(0));
    const encryptedBytes = sealedbox.seal(messageBytes, keyBytes);
    return btoa(String.fromCharCode(...encryptedBytes));
  }
  ```
- [ ] **2.2** Inline verification block (as a comment, not a runtime test): document a canonical example using a test public key + plaintext, the expected output length range (~96 bytes overhead + plaintext length), and a link to GitHub's reference encryption example.
- [ ] **2.3** No race-condition guard needed (unlike the userscript `@require` case). WXT bundles `tweetnacl` and `tweetnacl-sealedbox-js` directly into `background.js` and `popup.js`, so the import is synchronous and resolved at build time. Document this in a code comment.

### Phase 3: Background Service Worker — GitHub API Bridge

All implementation lives in `entrypoints/background.ts`. Each function called only from message handlers; no direct exports.

- [ ] **3.1** Add four new private async functions inside `background.ts`:
  - `getRepoPublicKey(repo, pat)` → `GET /repos/{repo}/actions/secrets/public-key`. Return `{ key, key_id }`. Map 401 → `pat_invalid`, 403 → `pat_insufficient_scope`, 404 → `repo_not_found_or_no_access`.
  - `updateSecret(repo, pat, secretName, encryptedValue, keyId)` → `PUT /repos/{repo}/actions/secrets/{secretName}`. Body: `{ encrypted_value, key_id }`. Treat 201 and 204 as success.
  - `dispatchWorkflow(repo, pat, workflowFile, ref, inputs)` → `POST /repos/{repo}/actions/workflows/{workflowFile}/dispatches`. Body: `{ ref, inputs }`. 204 is the success code.
  - `getLatestRunUrl(repo, pat, workflowFile)` → `GET /repos/{repo}/actions/workflows/{workflowFile}/runs?per_page=1`. Returns `data.workflow_runs[0]?.html_url ?? null`. Retry once after 1.5s if null (eventual consistency).
- [ ] **3.2** Common HTTP wrapper: `githubFetch(method, path, pat, body?)` that sets headers (`Authorization: token ${pat}`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `Content-Type: application/json` when body present), parses JSON safely, and surfaces `{ ok, status, data, rateLimit }` where `rateLimit = { remaining: number, reset: epoch }` from response headers.
- [ ] **3.3** **Input serialization footgun:** `skill-sync.yml` declares boolean inputs (`dry_run`, `force_all`) but the dispatch API requires `inputs` values as **strings** ("true"/"false"), even when YAML types them as `boolean`. Add a `serializeInputs(obj)` helper that string-coerces boolean values. For v1, the popup passes `inputs: {}`; the helper is still installed so future shift-click `dry_run` support is one line away.

### Phase 4: Background Orchestrator + Port Status Stream

- [ ] **4.1** Add a port-listener in `background.ts`:

  ```typescript
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'github-deploy') return;
    port.onMessage.addListener(async (msg) => {
      if (msg.type === 'START') {
        await runDeploy(port, msg.account);
      }
    });
  });
  ```
- [ ] **4.2** Implement `runDeploy(port, account)` orchestrator. Sequence (each step calls `port.postMessage({ type: 'STATUS', text: '…' })` before starting):
  1. `"Reading active session…"` → call existing `getSessionCookie()` helper (`background.ts:65-71`).
  2. `"Fetching repo public key…"` → `getRepoPublicKey(account.githubRepo, account.githubPAT)`.
  3. `"Encrypting session key…"` → `encryptSecret(key, sessionKey)`.
  4. `"Updating CLAUDE_SESSION_KEY…"` → `updateSecret(...)`.
  5. If `account.claudeOrgId` is non-null: `"Updating CLAUDE_ORG_ID (one-time)…"` → encrypt + update. After success, null the local field in `chrome.storage.local` so we don't re-PUT next time.
  6. `"Triggering workflow…"` → `dispatchWorkflow(account.githubRepo, account.githubPAT, account.githubWorkflow ?? 'skill-sync.yml', 'master', {})`.
  7. `"Locating workflow run…"` → `getLatestRunUrl(...)` with one retry.
  8. Final: `port.postMessage({ type: 'DONE', runUrl })` or `port.postMessage({ type: 'ERROR', step, status, message, hint })` on any failure.
- [ ] **4.3** Error handling: each step is wrapped in try/catch. On error, post `{ type: 'ERROR', step: 'updating-secret', status: 403, message: '…', hint: 'PAT missing Secrets: Read and write permission for this repo.' }`. Use the error map from Phase 5.8 for hints.
- [ ] **4.4** **Partial-failure rollback story:** if `updateSecret` succeeds but `dispatchWorkflow` fails, the run-deploy emits:
  - `{ type: 'PARTIAL', secret_updated: true, workflow_dispatched: false, ... }`
  - The popup surfaces both outcomes: "✓ Secret rotated — ✗ Workflow dispatch failed: 422 …"
  - Next button click is idempotent: re-rotating the same secret value is a no-op for GitHub Actions, and dispatch is retried fresh.
  - No "undo secret" is offered — the prior value is unrecoverable post-PUT, but acceptable because GitHub Actions only reads current value.

### Phase 5: Popup UI — The Button & Status Strip

- [ ] **5.1** Add a "Sync to GitHub" row to `entrypoints/popup/index.html` in `#main-panel`, after `#actions` (line 361). Match existing `.action-btn` styling. Show only when active account has a `githubPAT` configured (CSS-hidden via class until data is loaded).
- [ ] **5.2** Beneath the button, a small caption showing the wired target: `{repo} · {workflow}` (e.g., `seerinteractive/agents-infra · skill-sync.yml`). Helps prevent wrong-account deploys.
- [ ] **5.3** Add status strip DOM (initially hidden) next to/below the button. Single line that replaces text as steps progress.
- [ ] **5.4** Wire the click handler in `popup/main.ts`:

  ```typescript
  document.getElementById('sync-github-btn')!.addEventListener('click', async () => {
    const currentKey = await getCurrentSessionKey();
    const currentAccount = accounts.find(a => a.sessionKey === currentKey);
    if (!currentAccount?.githubPAT) {
      // edge case — should already be hidden but fail-safe
      return;
    }
    const port = chrome.runtime.connect({ name: 'github-deploy' });
    port.onMessage.addListener((msg) => {
      if (msg.type === 'STATUS') updateStatusStrip(msg.text);
      else if (msg.type === 'DONE') showSuccessToast(msg.runUrl);
      else if (msg.type === 'ERROR') showErrorToast(msg);
      else if (msg.type === 'PARTIAL') showPartialToast(msg);
    });
    port.postMessage({ type: 'START', account: currentAccount });
  });
  ```
- [ ] **5.5** Success toast: "✓ Deploy triggered — [View run ↗]" where the link calls `chrome.tabs.create({ url: msg.runUrl })`.
- [ ] **5.6** Error toast: HTTP status + message + one-line remediation hint (from Phase 5.8 map).
- [ ] **5.7** Re-render the popup's account list after successful deploy if the `claudeOrgId` field was nulled (the modal would show a stale "one-time setup pending" indicator otherwise).

### Phase 6: Edge Cases & Error Map

- [ ] **6.1** Missing `sessionKey` cookie (user logged out of Claude): block deploy, surface "No active Claude session — please log in to Claude.ai first."
- [ ] **6.2** PAT not configured on active account: button is hidden via CSS gating in Phase 5.1.
- [ ] **6.3** GitHub rate limits: parse `X-RateLimit-Remaining` and `X-RateLimit-Reset` headers in the `githubFetch` wrapper. Surface remaining quota when below 10% (warn) or at zero (block + show reset time).
- [ ] **6.4** PAT expiration (401 on any call): clear `account.githubPAT` field in storage, surface "PAT expired or revoked — please re-enter."
- [ ] **6.5** Workflow file not found (404 on dispatch): surface "Workflow `{workflowFile}` not found on branch `{ref}` — verify file exists."
- [ ] **6.6** Repo input sanitization: enforce `^[\w.-]+/[\w.-]+$` in `saveEdit()` before persistence. Reject empty/whitespace.
- [ ] **6.7** Service worker may be evicted mid-deploy if the deploy takes too long (MV3 service workers can be terminated after 30s of inactivity). Mitigations: (a) the `Port` connection keeps the worker alive while open; (b) if the user closes the popup mid-deploy, the port closes and the worker may suspend before the workflow dispatch finishes. **Solution:** make the orchestrator robust to port disconnection — finish the deploy regardless, log final state to `chrome.storage.local.set({ lastDeployResult: {...} })`. On next popup open, check `lastDeployResult` and show a "Last deploy: ✓ at {timestamp}" line.
- [ ] **6.8** Error map for toast remediation hints:

  | Status | Step | Hint |
  |---|---|---|
  | 401 | any | "PAT invalid or expired — re-enter in account settings." |
  | 403 | get-public-key | "PAT missing **Secrets: Read and write** permission for this repo." |
  | 403 | dispatch-workflow | "PAT missing **Actions: Read and write** permission for this repo." |
  | 404 | get-public-key | "Repo not found, or PAT does not have access to it." |
  | 404 | dispatch-workflow | "Workflow file not found on `{ref}`." |
  | 422 | dispatch-workflow | "Workflow input validation failed — see GitHub Actions logs." |
  | 429 | any | "GitHub rate-limited — try again in {minutes} min." |

### Phase 7: Verification & Documentation

- [ ] **7.1** End-to-end manual test against a personal fork of `seerinteractive/agents-infra`:
  1. Run `npm run build`; load `.output/chrome-mv3` into `chrome://extensions` in dev mode.
  2. Generate a fine-grained PAT scoped to the fork (Actions: R/W, Secrets: R/W).
  3. Open extension popup, edit an account, paste PAT + repo + (optionally) `CLAUDE_ORG_ID`. Save.
  4. Click "Sync to GitHub".
  5. Verify secret rotated: `gh api -H "Accept: application/vnd.github+json" /repos/{user}/agents-infra/actions/secrets/CLAUDE_SESSION_KEY` (returns `updated_at`; compare before/after).
  6. Verify workflow run appeared: open `gh run list --workflow=skill-sync.yml --limit 1`; click the toast link in the popup; confirm the URL matches.
  7. Verify `CLAUDE_ORG_ID` field got nulled in storage after first sync: open `chrome.storage.local` via DevTools in the extension service worker.
- [ ] **7.2** Update `README.md` of `claude-account-switcher`:
  - New "GitHub Sync" section: setup, security notes (fine-grained PAT, two permissions, single repo).
  - Troubleshooting subsection mirroring Phase 6.8 error map.
  - Note that the legacy `claude-account-switcher.user.js` does NOT support this feature.
- [ ] **7.3** Update `docs/claude-ai-api.md` in `agents-infra` with a "Browser-Triggered Sync (WXT Extension)" subsection.
- [ ] **7.4** Bump `package.json` version `3.1.0 → 3.2.0`. Build with `npm run zip` to produce a distributable; tag the release.
- [ ] **7.5** Decide what to do with the legacy `claude-account-switcher.user.js` (still 32 KB in repo root). Options: (a) delete it now; (b) leave it for one release as a fallback for users who haven't migrated; (c) mark its `@version` as deprecated and surface a notice. **Default:** option (b), with a comment block at the top stating "Deprecated — use the WXT extension. See README." Resolve in Phase 7.5 task itself.

## Notes

- The WXT codebase already uses `chrome.runtime.sendMessage` between content and background (`content.ts:73`, `background.ts:7`). We add `chrome.runtime.connect` (Port) only for the deploy flow, where we need server-push status updates.
- `wxt.config.ts` permissions are explicit and minimal — adding only `https://api.github.com/*` to `host_permissions` keeps the extension's privilege footprint clean for any future Chrome Web Store review.
- The two `Account` interface definitions (`popup/main.ts` and `content.ts`) currently must be hand-synced. Worth a follow-up refactor to share via `entrypoints/lib/types.ts` — but that's a chore, not a blocker for this feature.
- `skill-sync.yml` is gated on `vars.SKILL_SYNC_ENABLED == 'true'` (line 28 of that workflow). Document in the README that this repository variable must be set once before the button-driven flow can succeed; otherwise dispatch returns 204 but no upload runs.
- The service worker eviction risk (Phase 6.7) is real but rare — the four sequential API calls plus encryption complete in <3s typically. Persisted `lastDeployResult` is the safety net.

## Open Questions

None blocking. Deferred to v1.1:

1. Should the deploy button accept `dry_run: true` as a shift-click modifier? (`serializeInputs()` already supports it; UI wiring is the only missing piece.)
2. Should we add a small "view recent runs" link in the popup that opens `https://github.com/{repo}/actions/workflows/{workflowFile}` directly?
3. Should `Account` interface be unified into `entrypoints/lib/types.ts` as part of this PR or deferred to a follow-up cleanup?
