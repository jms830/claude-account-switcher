import { encryptSecret } from '@/utils/encryption';

// =============================================================================
// Account schema (must match entrypoints/popup/main.ts + entrypoints/content.ts)
// =============================================================================
// Planned consolidation in v1.1: entrypoints/lib/types.ts.
interface Account {
  id: string;
  name: string;
  email: string;
  type: 'work' | 'personal';
  color: string;
  sessionKey: string;
  createdAt: string;
  githubPAT?: string;
  githubRepo?: string;
  githubWorkflow?: string;
  claudeOrgId?: string | null;
}

const STORAGE_KEY = 'claude_accounts_v3';
const LAST_DEPLOY_KEY = 'cas_last_deploy_result';
const DEFAULT_WORKFLOW = 'skill-sync.yml';
const DEFAULT_BRANCH = 'master';
const SECRET_SESSION_KEY = 'CLAUDE_SESSION_KEY';
const SECRET_ORG_ID = 'CLAUDE_ORG_ID';

// =============================================================================
// Background entrypoint — message router + port listener
// =============================================================================

export default defineBackground(() => {
  console.log('[CAS] Background script loaded');

  // Existing one-shot message handlers (cookie read/write).
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'SET_SESSION_COOKIE') {
      setSessionCookie(message.sessionKey)
        .then(() => sendResponse({ success: true }))
        .catch((error) => sendResponse({ success: false, error: error.message }));
      return true;
    }

    if (message.type === 'GET_SESSION_COOKIE') {
      getSessionCookie()
        .then((sessionKey) => sendResponse({ success: true, sessionKey }))
        .catch((error) => sendResponse({ success: false, error: error.message }));
      return true;
    }
  });

  // Long-lived port listener for the GitHub deploy flow.
  // Single sendMessage cannot push intermediate status updates, so the popup
  // opens a Port and the orchestrator pushes STATUS messages step-by-step.
  // The deploy continues even if the popup closes mid-flight (Phase 6.7).
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'github-deploy') return;

    let portIsOpen = true;
    port.onDisconnect.addListener(() => {
      portIsOpen = false;
      console.log('[CAS] Deploy port disconnected — orchestrator continues');
    });

    port.onMessage.addListener(async (msg) => {
      if (msg.type !== 'START') return;
      const account: Account = msg.account;
      const safePost = (payload: object) => {
        // Wrapped so post-disconnect calls don't throw.
        if (!portIsOpen) return;
        try {
          port.postMessage(payload);
        } catch (e) {
          portIsOpen = false;
        }
      };
      await runDeploy(account, safePost);
    });
  });
});

// =============================================================================
// Cookie helpers (existing — unchanged behavior)
// =============================================================================

async function setSessionCookie(sessionKey: string): Promise<void> {
  console.log('[CAS] Setting session cookie...');

  const existingCookie = await chrome.cookies.get({
    url: 'https://claude.ai',
    name: 'sessionKey',
  });

  await chrome.cookies.remove({
    url: 'https://claude.ai',
    name: 'sessionKey',
  });

  try {
    await chrome.cookies.remove({
      url: 'https://api.claude.ai',
      name: 'sessionKey',
    });
  } catch (e) {
    // Ignore if doesn't exist
  }

  const oneYearFromNow = Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60;

  await chrome.cookies.set({
    url: 'https://claude.ai',
    name: 'sessionKey',
    value: sessionKey,
    domain: '.claude.ai',
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'lax',
    expirationDate: existingCookie?.expirationDate || oneYearFromNow,
  });

  console.log('[CAS] Session cookie set successfully');
}

async function getSessionCookie(): Promise<string | null> {
  const cookie = await chrome.cookies.get({
    url: 'https://claude.ai',
    name: 'sessionKey',
  });
  return cookie?.value || null;
}

// =============================================================================
// GitHub REST API bridge
// =============================================================================

interface GithubFetchResult {
  ok: boolean;
  status: number;
  data: any;
  rateLimit: { remaining: number; reset: number } | null;
}

/**
 * Common HTTP wrapper for GitHub REST API calls.
 * Returns a structured result instead of throwing on non-2xx.
 */
async function githubFetch(
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  pat: string,
  body?: object,
): Promise<GithubFetchResult> {
  const headers: Record<string, string> = {
    Authorization: `token ${pat}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  // Some endpoints (204 No Content) have empty bodies.
  let data: any = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  const rlRemaining = response.headers.get('x-ratelimit-remaining');
  const rlReset = response.headers.get('x-ratelimit-reset');
  const rateLimit =
    rlRemaining !== null && rlReset !== null
      ? { remaining: parseInt(rlRemaining, 10), reset: parseInt(rlReset, 10) }
      : null;

  return {
    ok: response.ok,
    status: response.status,
    data,
    rateLimit,
  };
}

/**
 * Fetch the repo's libsodium public key for sealed-box encryption.
 * GET /repos/{owner}/{repo}/actions/secrets/public-key
 */
async function getRepoPublicKey(
  repo: string,
  pat: string,
): Promise<{ key: string; key_id: string }> {
  const res = await githubFetch('GET', `/repos/${repo}/actions/secrets/public-key`, pat);
  if (!res.ok) {
    throw makeApiError(res, 'get-public-key');
  }
  return { key: res.data.key, key_id: res.data.key_id };
}

/**
 * Update a repository secret with sealed-box-encrypted ciphertext.
 * PUT /repos/{owner}/{repo}/actions/secrets/{secret_name}
 * Treats both 201 (created) and 204 (updated) as success.
 */
async function updateSecret(
  repo: string,
  pat: string,
  secretName: string,
  encryptedValue: string,
  keyId: string,
): Promise<void> {
  const res = await githubFetch(
    'PUT',
    `/repos/${repo}/actions/secrets/${encodeURIComponent(secretName)}`,
    pat,
    {
      encrypted_value: encryptedValue,
      key_id: keyId,
    },
  );
  if (!res.ok) {
    throw makeApiError(res, 'update-secret');
  }
}

/**
 * Trigger a workflow_dispatch run.
 * POST /repos/{owner}/{repo}/actions/workflows/{workflow_file}/dispatches
 *
 * IMPORTANT (Phase 3.3 footgun): The workflow_dispatch API requires `inputs`
 * values to be STRINGS, even when the workflow YAML types them as `boolean`.
 * `serializeInputs()` string-coerces booleans for safety. For v1 we pass `{}`
 * but the helper is in place so a future shift-click `dry_run` is one line away.
 *
 * @see https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event
 */
async function dispatchWorkflow(
  repo: string,
  pat: string,
  workflowFile: string,
  ref: string,
  inputs: Record<string, unknown>,
): Promise<void> {
  const res = await githubFetch(
    'POST',
    `/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`,
    pat,
    {
      ref,
      inputs: serializeInputs(inputs),
    },
  );
  if (!res.ok) {
    throw makeApiError(res, 'dispatch-workflow');
  }
}

/**
 * Get the most-recent workflow run URL for the given workflow file.
 * Used to deep-link the success toast to the run we just triggered.
 *
 * GitHub Actions runs are eventually consistent — the newly-dispatched run
 * may not appear immediately. We retry once after a 1.5s sleep.
 *
 * GET /repos/{owner}/{repo}/actions/workflows/{workflow_file}/runs?per_page=1
 */
async function getLatestRunUrl(
  repo: string,
  pat: string,
  workflowFile: string,
): Promise<string | null> {
  const attempt = async (): Promise<string | null> => {
    const res = await githubFetch(
      'GET',
      `/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?per_page=1`,
      pat,
    );
    if (!res.ok) return null;
    return res.data?.workflow_runs?.[0]?.html_url ?? null;
  };

  const first = await attempt();
  if (first) return first;
  await sleep(1500);
  return attempt();
}

/**
 * String-coerce all boolean inputs.
 * `workflow_dispatch` API rejects raw booleans even when YAML types them as such.
 */
function serializeInputs(inputs: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(inputs)) {
    if (typeof v === 'boolean') {
      out[k] = v ? 'true' : 'false';
    } else if (v !== null && v !== undefined) {
      out[k] = String(v);
    }
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Convert a non-ok GithubFetchResult into a typed error with remediation hint.
 */
interface DeployError {
  step: string;
  status: number;
  message: string;
  hint: string;
}

function makeApiError(res: GithubFetchResult, step: string): Error & { deployError: DeployError } {
  const apiMessage =
    (res.data && typeof res.data === 'object' && res.data.message) ||
    (typeof res.data === 'string' ? res.data : 'Unknown error');
  const hint = errorHint(res.status, step, res.rateLimit);
  const deployError: DeployError = {
    step,
    status: res.status,
    message: apiMessage,
    hint,
  };
  const err = new Error(`[${step}] ${res.status}: ${apiMessage}`) as Error & {
    deployError: DeployError;
  };
  err.deployError = deployError;
  return err;
}

/**
 * Map (status, step) → user-facing remediation hint.
 * Mirrors the error table in IMPLEMENTATION-PLAN.md Phase 6.8.
 */
function errorHint(
  status: number,
  step: string,
  rateLimit: GithubFetchResult['rateLimit'],
): string {
  if (status === 401) return 'PAT invalid or expired — re-enter in account settings.';
  if (status === 403) {
    if (step === 'get-public-key' || step === 'update-secret') {
      return 'PAT missing "Secrets: Read and write" permission for this repo.';
    }
    if (step === 'dispatch-workflow') {
      return 'PAT missing "Actions: Read and write" permission for this repo.';
    }
    return 'PAT missing required permission for this repo.';
  }
  if (status === 404) {
    if (step === 'dispatch-workflow') {
      return `Workflow file not found on the target branch — verify it exists and is named correctly.`;
    }
    return 'Repo not found, or PAT does not have access to it.';
  }
  if (status === 422 && step === 'dispatch-workflow') {
    return 'Workflow input validation failed — see GitHub Actions logs.';
  }
  if (status === 429 || (rateLimit && rateLimit.remaining === 0)) {
    if (rateLimit) {
      const minutes = Math.max(1, Math.ceil((rateLimit.reset * 1000 - Date.now()) / 60000));
      return `GitHub rate-limited — try again in ${minutes} min.`;
    }
    return 'GitHub rate-limited — try again later.';
  }
  return `Unexpected ${status} response from GitHub.`;
}

// =============================================================================
// Deploy orchestrator
// =============================================================================

type StatusPoster = (payload: object) => void;

async function runDeploy(account: Account, post: StatusPoster): Promise<void> {
  // ---- Validation -----------------------------------------------------------
  if (!account.githubPAT) {
    post({
      type: 'ERROR',
      step: 'validation',
      status: 0,
      message: 'No PAT configured for this account.',
      hint: 'Open account settings and paste a fine-grained GitHub PAT.',
    });
    return;
  }
  const repo = account.githubRepo?.trim();
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    post({
      type: 'ERROR',
      step: 'validation',
      status: 0,
      message: `Invalid repo "${repo ?? ''}".`,
      hint: 'Repo must be in the form "owner/name".',
    });
    return;
  }
  const workflow = account.githubWorkflow?.trim() || DEFAULT_WORKFLOW;
  const pat = account.githubPAT;

  let secretUpdated = false;

  try {
    // ---- 1. Read live session cookie ----------------------------------------
    post({ type: 'STATUS', text: 'Reading active Claude session…' });
    const sessionKey = await getSessionCookie();
    if (!sessionKey) {
      throw {
        deployError: {
          step: 'read-cookie',
          status: 0,
          message: 'No active Claude sessionKey cookie found.',
          hint: 'Log into Claude.ai first, then try again.',
        },
      };
    }

    // ---- 2. Fetch repo public key -------------------------------------------
    post({ type: 'STATUS', text: 'Fetching repo public key…' });
    const { key: publicKey, key_id } = await getRepoPublicKey(repo, pat);

    // ---- 3. Encrypt -------------------------------------------------------
    post({ type: 'STATUS', text: 'Encrypting session key…' });
    const encryptedSessionKey = encryptSecret(publicKey, sessionKey);

    // ---- 4. PUT CLAUDE_SESSION_KEY ----------------------------------------
    post({ type: 'STATUS', text: `Updating ${SECRET_SESSION_KEY}…` });
    await updateSecret(repo, pat, SECRET_SESSION_KEY, encryptedSessionKey, key_id);
    secretUpdated = true;

    // ---- 5. One-time CLAUDE_ORG_ID write ----------------------------------
    if (account.claudeOrgId) {
      post({ type: 'STATUS', text: `Updating ${SECRET_ORG_ID} (one-time)…` });
      const encryptedOrgId = encryptSecret(publicKey, account.claudeOrgId);
      await updateSecret(repo, pat, SECRET_ORG_ID, encryptedOrgId, key_id);

      // After success, null the local field so we don't re-PUT on next sync.
      // Explicit storage write (Phase 4.2 step 5 — Plan Review Minor #1).
      await nullClaudeOrgId(account.id);
    }

    // ---- 6. Dispatch workflow ---------------------------------------------
    post({ type: 'STATUS', text: 'Triggering workflow…' });
    await dispatchWorkflow(repo, pat, workflow, DEFAULT_BRANCH, {});

    // ---- 7. Locate the run we just triggered ------------------------------
    post({ type: 'STATUS', text: 'Locating workflow run…' });
    const runUrl = await getLatestRunUrl(repo, pat, workflow);

    // ---- 8. Done ----------------------------------------------------------
    const result = {
      type: 'DONE',
      runUrl,
      repo,
      workflow,
      timestamp: Date.now(),
    };
    post(result);
    await persistLastDeployResult(result);
  } catch (rawError: any) {
    const deployError: DeployError = rawError?.deployError ?? {
      step: 'unknown',
      status: 0,
      message: rawError?.message ?? String(rawError),
      hint: 'Unexpected error — check the service worker console for details.',
    };

    if (secretUpdated && deployError.step === 'dispatch-workflow') {
      // Partial failure: secret rotated but dispatch failed (Phase 4.4).
      // Idempotent: next click safely re-rotates the same secret and retries dispatch.
      const partial = {
        type: 'PARTIAL',
        secret_updated: true,
        workflow_dispatched: false,
        ...deployError,
        repo,
        workflow,
        timestamp: Date.now(),
      };
      post(partial);
      await persistLastDeployResult(partial);
    } else {
      const errored = {
        type: 'ERROR',
        ...deployError,
        repo,
        workflow,
        timestamp: Date.now(),
      };
      post(errored);
      await persistLastDeployResult(errored);
    }
  }
}

/**
 * Persist the most recent deploy outcome so the popup can render a
 * "Last deploy" line even if the user closes it mid-flight and reopens later.
 */
async function persistLastDeployResult(result: object): Promise<void> {
  try {
    await chrome.storage.local.set({ [LAST_DEPLOY_KEY]: result });
  } catch (e) {
    console.error('[CAS] Failed to persist last deploy result:', e);
  }
}

/**
 * Null the `claudeOrgId` field on the named account after a successful
 * one-time CLAUDE_ORG_ID secret write.
 */
async function nullClaudeOrgId(accountId: string): Promise<void> {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  const accounts: Account[] = result[STORAGE_KEY] || [];
  const idx = accounts.findIndex((a) => a.id === accountId);
  if (idx === -1) return;
  accounts[idx] = { ...accounts[idx], claudeOrgId: null };
  await chrome.storage.local.set({ [STORAGE_KEY]: accounts });
}
