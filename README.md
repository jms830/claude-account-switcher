# Claude Account Switcher

A Chrome MV3 extension that adds Gmail-style **instant** account switching to Claude.ai. Switch between your work and personal accounts with a single click — no re-login required.

Optionally pushes your active session key to a GitHub repository's Actions secrets and triggers a workflow run, so CI pipelines that upload skills to your Claude.ai org can re-authenticate without a manual `gh secret set`.

## Features

- **Instant switching** — switch accounts immediately without logging out
- Gmail-style account picker in the extension popup
- Work/Personal account labels with colored badges
- Customizable avatar colors
- Stores session keys in `chrome.storage.local` (read via `chrome.cookies` API — works with HttpOnly cookies)
- Clean dark UI matching Claude's design
- **GitHub Sync (v3.2.0+)** — one-click push of the active session key to a GitHub Actions secret + workflow dispatch trigger

## Installation

### Option A — Chrome / Edge / Brave (recommended)

1. Clone this repo: `git clone https://github.com/jms830/claude-account-switcher.git`
2. Install dependencies: `npm install`
3. Build: `npm run build` (output: `.output/chrome-mv3/`)
4. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `.output/chrome-mv3/`.
5. Pin the extension to your toolbar.

For ongoing development with hot reload: `npm run dev`.

### Option B — Tampermonkey (deprecated)

The original userscript (`claude-account-switcher.user.js`) is still in the repo as a fallback for Tampermonkey users but does NOT support GitHub Sync. It will be removed in v4.0.0. Migrate to the extension when convenient.

## Usage

### Saving Your First Account

1. Log into Claude with your first account at [claude.ai](https://claude.ai).
2. Open the extension popup. The "Current Session" row shows the active account; click the **✎** to name it.
3. Fill in:
   - **Name**: a friendly label (e.g., "Work Account")
   - **Email**: your Google email
   - **Type**: Work or Personal
   - **Color**: pick one to distinguish accounts

### Adding Another Account

1. Click "Open Claude.ai" from the popup header (or just navigate manually) and log in with the second account.
2. Re-open the popup — the new account auto-appears as "Current Session."
3. Edit it to add a name/email.

### Switching Between Accounts

1. Open the popup.
2. Click the account you want.
3. The active Claude.ai tab reloads and you're signed in as that account.

### Removing or Editing

- Click ✎ on any account row to edit.
- Click × to remove an account from local storage. Doing so does not log the account out of Claude.

## GitHub Sync (v3.2.0+)

### What it does

After you click **Sync to GitHub** in the popup, the extension:

1. Reads your active `sessionKey` cookie via `chrome.cookies`.
2. Fetches the configured GitHub repo's public encryption key.
3. Sealed-box encrypts the session key with libsodium (`tweetnacl-sealedbox-js`).
4. PUTs it to the repo's `CLAUDE_SESSION_KEY` Actions secret.
5. (Optionally on first-time setup) writes `CLAUDE_ORG_ID` once.
6. Triggers a `workflow_dispatch` run of your configured workflow (default `skill-sync.yml`) against `master`.
7. Surfaces a clickable link to the run in the popup.

The whole sequence is button-driven — there's no polling, no background sync, no telemetry. Nothing happens until you click.

### Setup

1. **Generate a fine-grained GitHub PAT** at <https://github.com/settings/personal-access-tokens/new>:
   - **Repository access** → "Only select repositories" → pick the one repo you want to deploy to.
   - **Repository permissions**:
     - **Actions: Read and write**
     - **Secrets: Read and write**
   - All other permissions can stay at "No access."
   - Save the token starting with `github_pat_...` (it's shown only once).

2. **Configure the extension**:
   - Open the popup, click ✎ on the account you want to wire up.
   - Expand the **GitHub Sync (optional)** section.
   - Paste:
     - **GitHub PAT** (the `github_pat_...` token)
     - **Target Repo** (e.g., `seerinteractive/agents-infra`)
     - **Workflow File** (defaults to `skill-sync.yml`)
     - **Claude Org ID** (only on first setup of a new repo — the UUID is written once, then cleared from local storage)
   - Save.

3. **One-time repo prep** (if not already done):
   - Set the GitHub Actions repository variable `SKILL_SYNC_ENABLED` = `true`. Without this, dispatch succeeds but the workflow body is gated and skips the upload.

4. **Use it**: From now on, when you want a fresh deploy, just open the popup and click **Sync to GitHub**. The status strip walks through each step.

### Security notes

- The PAT is stored in `chrome.storage.local` alongside your session keys. Treat the local extension state with the same care as those keys.
- The PAT has access to **only the one repo you scoped it to**, with only the two permissions listed above. Revoke or rotate it at any time from <https://github.com/settings/personal-access-tokens>.
- All API calls run inside the extension's service worker. No data goes through any third-party server.

### Troubleshooting

| What you see | What it means | Fix |
|---|---|---|
| `401` | PAT invalid or expired | Re-enter the PAT in account settings. |
| `403` on `get-public-key` / `update-secret` | PAT missing "Secrets: Read and write" | Edit PAT permissions, save, retry. |
| `403` on `dispatch-workflow` | PAT missing "Actions: Read and write" | Edit PAT permissions, save, retry. |
| `404` on `get-public-key` | Repo not found or PAT doesn't have access | Check the repo string is `owner/name`; check PAT's "Repository access" includes this repo. |
| `404` on `dispatch-workflow` | Workflow file doesn't exist on `master` | Verify the workflow filename and branch. |
| `422` on `dispatch-workflow` | Workflow inputs rejected | Check the workflow's `inputs` schema. (For v1 the extension passes `{}` — should be safe.) |
| `429` / rate-limited | You hit GitHub's API quota | Wait for the reset time shown in the status strip. |
| "No active Claude session" | Cookie missing | Log into Claude.ai first. |
| Partial: secret rotated but dispatch failed | Idempotent — retry is safe | Click Sync to GitHub again. |

### Verify the deploy worked

```bash
# Check the secret's updated_at timestamp
gh api -H "Accept: application/vnd.github+json" \
  /repos/OWNER/REPO/actions/secrets/CLAUDE_SESSION_KEY

# See the most recent workflow run
gh run list --workflow=skill-sync.yml --limit 1 --repo OWNER/REPO
```

## How It Works

Claude uses a `sessionKey` cookie for authentication. The extension:

1. **Captures** your session key from `chrome.cookies` when you visit Claude.ai.
2. **Stores** session keys (and optionally GitHub Sync config) in `chrome.storage.local`.
3. **Swaps** the session cookie when you switch accounts (background service worker uses `chrome.cookies.set`).
4. **Reloads** the active Claude tab to apply the new session.

Both accounts remain valid — you're not logging out, just switching which session is active in the browser.

## Privacy & Security

- All data stays **local** in `chrome.storage.local`.
- **No data is sent** to any external servers except (a) Claude.ai itself and (b) `api.github.com` when you explicitly click Sync to GitHub.
- Session keys and PATs are visible to anyone with access to your Chrome profile — same as any browser-stored credential.
- The extension declares minimum permissions: `cookies`, `storage`, `tabs`, and host access for `https://claude.ai/*` and `https://api.github.com/*`.

## Development

```bash
# Install
npm install

# Dev mode with hot reload (load .output/chrome-mv3 in chrome://extensions first)
npm run dev

# Production build
npm run build

# Zip for distribution
npm run zip
```

Stack: [WXT](https://wxt.dev/) (Vite-based MV3 extension framework), TypeScript, [tweetnacl](https://github.com/dchest/tweetnacl-js) + [tweetnacl-sealedbox-js](https://github.com/whs/tweetnacl-sealedbox-js) for GitHub secret encryption.

## License

MIT
