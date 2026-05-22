// NOTE: STORAGE_KEY schema accepts optional GitHub sync fields as of v3.2.0.
// The new fields (githubPAT, githubRepo, githubWorkflow, claudeOrgId) are all
// optional, so existing v3 records continue to load and save without migration.
// Keep this Account interface in sync with the duplicate definition in
// entrypoints/content.ts (planned consolidation: entrypoints/lib/types.ts — v1.1).
const STORAGE_KEY = 'claude_accounts_v3';
const SETTINGS_KEY = 'claude_switcher_settings';
const COLORS = ['#c96442','#e57373','#f06292','#ba68c8','#9575cd','#7986cb','#64b5f6','#4fc3f7','#4db6ac','#81c784'];

interface Account {
  id: string;
  name: string;
  email: string;
  type: 'work' | 'personal';
  color: string;
  sessionKey: string;
  createdAt: string;
  // GitHub Sync fields (optional, added in v3.2.0)
  githubPAT?: string;
  githubRepo?: string;        // e.g. "seerinteractive/agents-infra"
  githubWorkflow?: string;    // e.g. "skill-sync.yml" (defaults to this if unset)
  claudeOrgId?: string | null; // one-time write field; nulled after first sync
}

interface Settings {
  showOnSite: boolean;
  keyboardShortcut: boolean;
  autoSave: boolean;
  confirmSwitch: boolean;
}

const DEFAULT_SETTINGS: Settings = {
  showOnSite: true,
  keyboardShortcut: true,
  autoSave: true,
  confirmSwitch: false
};

let accounts: Account[] = [];
let settings: Settings = { ...DEFAULT_SETTINGS };
let editingIndex: number | null = null;

async function loadAccounts(): Promise<Account[]> {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  return result[STORAGE_KEY] || [];
}

async function saveAccounts(accs: Account[]): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEY]: accs });
  accounts = accs;
}

async function loadSettings(): Promise<Settings> {
  const result = await chrome.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...result[SETTINGS_KEY] };
}

async function saveSettings(s: Settings): Promise<void> {
  await chrome.storage.local.set({ [SETTINGS_KEY]: s });
  settings = s;
}

async function getCurrentSessionKey(): Promise<string | null> {
  try {
    const cookie = await chrome.cookies.get({
      url: 'https://claude.ai',
      name: 'sessionKey'
    });
    return cookie?.value || null;
  } catch {
    return null;
  }
}

function getInitials(name: string): string {
  if (!name) return '?';
  return name.split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2);
}

// Escape user-provided strings before injecting into HTML attribute values.
function escapeAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Escape user-provided strings before injecting into HTML body content.
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function switchToAccount(sessionKey: string, accountName: string): Promise<void> {
  if (settings.confirmSwitch) {
    if (!confirm(`Switch to ${accountName}?`)) return;
  }
  
  await chrome.cookies.remove({ url: 'https://claude.ai', name: 'sessionKey' });
  await chrome.cookies.set({
    url: 'https://claude.ai',
    name: 'sessionKey',
    value: sessionKey,
    domain: '.claude.ai',
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'lax'
  });
  
  // Find Claude tab and reload it, or open new tab
  const tabs = await chrome.tabs.query({ url: 'https://claude.ai/*' });
  if (tabs.length > 0) {
    await chrome.tabs.reload(tabs[0].id!);
    await chrome.tabs.update(tabs[0].id!, { active: true });
  } else {
    await chrome.tabs.create({ url: 'https://claude.ai' });
  }
  window.close();
}

function renderCurrentAccount(currentKey: string | null): void {
  const container = document.getElementById('current-account')!;
  const currentAccount = currentKey ? accounts.find(a => a.sessionKey === currentKey) : null;
  const currentIdx = currentAccount ? accounts.indexOf(currentAccount) : -1;
  
  if (currentAccount) {
    container.innerHTML = `
      <div class="avatar" style="background:${currentAccount.color}">${getInitials(currentAccount.name)}</div>
      <div class="account-info">
        <div class="account-name">${currentAccount.name}</div>
        <div class="account-email">${currentAccount.email || 'No email'}</div>
      </div>
      <button class="current-edit-btn" data-idx="${currentIdx}" title="Edit">✎</button>
    `;
    container.querySelector('.current-edit-btn')?.addEventListener('click', () => {
      openEditModal(currentIdx);
    });
  } else if (currentKey) {
    container.innerHTML = `
      <div class="avatar" style="background:#c96442">?</div>
      <div class="account-info">
        <div class="account-name">Unknown Account</div>
        <div class="account-email">Visit claude.ai to sync</div>
      </div>
    `;
  } else {
    container.innerHTML = `
      <div class="avatar" style="background:#888">?</div>
      <div class="account-info">
        <div class="account-name">Not logged in</div>
        <div class="account-email">Visit claude.ai to add accounts</div>
      </div>
    `;
  }
}

function renderAccountsList(currentKey: string | null): void {
  const list = document.getElementById('accounts-list')!;
  const label = document.getElementById('list-label')!;
  
  const otherAccounts = accounts.filter(a => a.sessionKey !== currentKey);
  
  if (otherAccounts.length === 0) {
    label.style.display = 'none';
    list.innerHTML = '<div class="empty-state">Log into Claude accounts to add them here</div>';
    return;
  }
  
  label.style.display = 'block';
  list.innerHTML = otherAccounts.map(a => {
    const idx = accounts.indexOf(a);
    return `
      <div class="account-item" data-idx="${idx}">
        <div class="avatar" style="background:${a.color}">${getInitials(a.name)}</div>
        <div class="item-info">
          <div class="item-name">${a.name}</div>
          <div class="item-email">${a.email || ''}</div>
        </div>
        <span class="item-badge ${a.type}">${a.type}</span>
        <div class="item-actions">
          <button class="item-btn edit" data-idx="${idx}" title="Edit">✎</button>
          <button class="item-btn delete" data-idx="${idx}" title="Remove">×</button>
        </div>
      </div>
    `;
  }).join('');
  
  // Click to switch
  list.querySelectorAll('.account-item').forEach(el => {
    el.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      if (target.classList.contains('item-btn')) return;
      const idx = parseInt((el as HTMLElement).dataset.idx!);
      switchToAccount(accounts[idx].sessionKey, accounts[idx].name);
    });
  });
  
  // Edit button
  list.querySelectorAll('.item-btn.edit').forEach(el => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = parseInt((el as HTMLElement).dataset.idx!);
      openEditModal(idx);
    });
  });
  
  // Delete button
  list.querySelectorAll('.item-btn.delete').forEach(el => {
    el.addEventListener('click', async (e) => {
      e.stopPropagation();
      const idx = parseInt((el as HTMLElement).dataset.idx!);
      if (confirm(`Remove "${accounts[idx].name}"?`)) {
        accounts.splice(idx, 1);
        await saveAccounts(accounts);
        const currentKey = await getCurrentSessionKey();
        renderAccountsList(currentKey);
      }
    });
  });
}

function openEditModal(idx: number): void {
  editingIndex = idx;
  const acc = accounts[idx];
  const modal = document.getElementById('edit-modal')!;
  const body = document.getElementById('edit-body')!;
  
  body.innerHTML = `
    <div class="field">
      <label>Name</label>
      <input type="text" id="edit-name" value="${escapeAttr(acc.name)}">
    </div>
    <div class="field">
      <label>Email</label>
      <input type="email" id="edit-email" value="${escapeAttr(acc.email || '')}">
    </div>
    <div class="field">
      <label>Type</label>
      <select id="edit-type">
        <option value="work" ${acc.type === 'work' ? 'selected' : ''}>Work</option>
        <option value="personal" ${acc.type === 'personal' ? 'selected' : ''}>Personal</option>
      </select>
    </div>
    <div class="field">
      <label>Color</label>
      <div class="colors">
        ${COLORS.map(c => `<div class="color-opt ${c === acc.color ? 'selected' : ''}" data-color="${c}" style="background:${c}"></div>`).join('')}
      </div>
    </div>
    <details style="margin-top:14px;border-top:1px solid #3f3f3c;padding-top:12px;">
      <summary style="font-size:11px;color:#888;cursor:pointer;user-select:none;">
        GitHub Sync (optional)
      </summary>
      <div style="margin-top:10px;padding:10px;background:#1a1a18;border-radius:6px;">
        <div class="field">
          <label>GitHub PAT</label>
          <input type="password" id="edit-gh-pat"
                 placeholder="github_pat_..."
                 value="${escapeAttr(acc.githubPAT || '')}">
          <div style="font-size:10px;color:#666;margin-top:3px;">
            Fine-grained PAT scoped to the repo below.
            Needs <b>Actions: Read and write</b> + <b>Secrets: Read and write</b>.
          </div>
        </div>
        <div class="field">
          <label>Target Repo</label>
          <input type="text" id="edit-gh-repo"
                 placeholder="owner/name"
                 value="${escapeAttr(acc.githubRepo || 'seerinteractive/agents-infra')}">
        </div>
        <div class="field">
          <label>Workflow File</label>
          <input type="text" id="edit-gh-workflow"
                 placeholder="skill-sync.yml"
                 value="${escapeAttr(acc.githubWorkflow || 'skill-sync.yml')}">
        </div>
        <div class="field">
          <label>Claude Org ID (one-time)</label>
          <input type="text" id="edit-gh-org-id"
                 placeholder="optional UUID"
                 value="${escapeAttr(acc.claudeOrgId || '')}">
          <div style="font-size:10px;color:#666;margin-top:3px;">
            Written to CLAUDE_ORG_ID secret on next sync, then cleared from local storage.
          </div>
        </div>
      </div>
    </details>
  `;
  
  body.querySelectorAll('.color-opt').forEach(el => {
    el.addEventListener('click', () => {
      body.querySelectorAll('.color-opt').forEach(e => e.classList.remove('selected'));
      el.classList.add('selected');
    });
  });
  
  modal.classList.add('open');
}

function closeEditModal(): void {
  editingIndex = null;
  document.getElementById('edit-modal')!.classList.remove('open');
}

async function saveEdit(): Promise<void> {
  if (editingIndex === null) return;

  const name = (document.getElementById('edit-name') as HTMLInputElement).value.trim();
  const email = (document.getElementById('edit-email') as HTMLInputElement).value.trim();
  const type = (document.getElementById('edit-type') as HTMLSelectElement).value as 'work' | 'personal';
  const colorEl = document.querySelector('.color-opt.selected') as HTMLElement;
  const color = colorEl?.dataset.color || accounts[editingIndex].color;

  if (!name) {
    alert('Name is required');
    return;
  }

  // GitHub Sync fields (all optional)
  const ghPat = (document.getElementById('edit-gh-pat') as HTMLInputElement | null)?.value.trim() || '';
  const ghRepo = (document.getElementById('edit-gh-repo') as HTMLInputElement | null)?.value.trim() || '';
  const ghWorkflow = (document.getElementById('edit-gh-workflow') as HTMLInputElement | null)?.value.trim() || '';
  const ghOrgId = (document.getElementById('edit-gh-org-id') as HTMLInputElement | null)?.value.trim() || '';

  // Validate repo format if provided.
  if (ghRepo && !/^[\w.-]+\/[\w.-]+$/.test(ghRepo)) {
    alert('Target Repo must be in the form "owner/name".');
    return;
  }
  // Validate UUID format if provided.
  if (ghOrgId && !/^[0-9a-f-]{8,}$/i.test(ghOrgId)) {
    alert('Claude Org ID must look like a UUID (hex + dashes).');
    return;
  }

  accounts[editingIndex] = {
    ...accounts[editingIndex],
    name, email, type, color,
    githubPAT: ghPat || undefined,
    githubRepo: ghRepo || undefined,
    githubWorkflow: ghWorkflow || undefined,
    claudeOrgId: ghOrgId || undefined,
  };
  await saveAccounts(accounts);

  closeEditModal();
  const currentKey = await getCurrentSessionKey();
  renderCurrentAccount(currentKey);
  renderAccountsList(currentKey);
  await updateGithubSyncSection(currentKey);
}

function showSettings(): void {
  document.getElementById('main-panel')!.style.display = 'none';
  document.getElementById('settings-panel')!.classList.add('open');
  
  // Update all toggles to reflect current settings
  document.getElementById('toggle-show-on-site')!.classList.toggle('on', settings.showOnSite);
  document.getElementById('toggle-keyboard-shortcut')!.classList.toggle('on', settings.keyboardShortcut);
  document.getElementById('toggle-auto-save')!.classList.toggle('on', settings.autoSave);
  document.getElementById('toggle-confirm-switch')!.classList.toggle('on', settings.confirmSwitch);
}

function hideSettings(): void {
  document.getElementById('main-panel')!.style.display = 'block';
  document.getElementById('settings-panel')!.classList.remove('open');
}

// =============================================================================
// GitHub Sync section (Phase 5)
// =============================================================================

const LAST_DEPLOY_KEY = 'cas_last_deploy_result';
const DEFAULT_WORKFLOW = 'skill-sync.yml';

interface LastDeployResult {
  type: 'DONE' | 'ERROR' | 'PARTIAL';
  runUrl?: string | null;
  repo?: string;
  workflow?: string;
  timestamp?: number;
  step?: string;
  status?: number;
  message?: string;
  hint?: string;
}

/**
 * Show or hide the GitHub Sync section based on the active account's config,
 * update the target caption, and render the last-deploy status if any.
 */
async function updateGithubSyncSection(currentKey: string | null): Promise<void> {
  const section = document.getElementById('github-sync-section')!;
  const targetEl = document.getElementById('github-sync-target')!;
  const lastEl = document.getElementById('github-sync-last')!;

  const currentAccount = currentKey ? accounts.find(a => a.sessionKey === currentKey) : null;
  if (!currentAccount?.githubPAT || !currentAccount?.githubRepo) {
    section.classList.remove('visible');
    return;
  }

  section.classList.add('visible');
  const workflow = currentAccount.githubWorkflow || DEFAULT_WORKFLOW;
  targetEl.textContent = `${currentAccount.githubRepo} · ${workflow}`;

  // Render last-deploy summary if present.
  try {
    const stored = await chrome.storage.local.get(LAST_DEPLOY_KEY);
    const last: LastDeployResult | undefined = stored[LAST_DEPLOY_KEY];
    if (last && last.timestamp) {
      const when = new Date(last.timestamp).toLocaleString();
      const icon = last.type === 'DONE' ? '✓' : last.type === 'PARTIAL' ? '⚠' : '✗';
      lastEl.textContent = `Last deploy ${icon} at ${when}`;
    } else {
      lastEl.textContent = '';
    }
  } catch {
    lastEl.textContent = '';
  }
}

function setSyncStatus(text: string, cls: 'active' | 'success' | 'error' | 'partial' = 'active', linkUrl?: string): void {
  const el = document.getElementById('github-sync-status')!;
  el.classList.remove('success', 'error', 'partial');
  el.classList.add('active');
  if (cls !== 'active') el.classList.add(cls);
  if (linkUrl) {
    // Render as a click target that opens in a new tab via chrome.tabs.
    el.innerHTML = `${escapeHtml(text)} <a id="github-sync-status-link">View run ↗</a>`;
    el.querySelector('#github-sync-status-link')?.addEventListener('click', () => {
      chrome.tabs.create({ url: linkUrl });
    });
  } else {
    el.textContent = text;
  }
}

function clearSyncStatus(delayMs = 8000): void {
  const el = document.getElementById('github-sync-status')!;
  setTimeout(() => {
    el.classList.remove('active', 'success', 'error', 'partial');
    el.textContent = '';
  }, delayMs);
}

async function startGithubDeploy(): Promise<void> {
  const currentKey = await getCurrentSessionKey();
  const currentAccount = currentKey ? accounts.find(a => a.sessionKey === currentKey) : null;
  if (!currentAccount?.githubPAT) {
    setSyncStatus('No PAT configured — open account settings first.', 'error');
    clearSyncStatus();
    return;
  }

  // Disable the button while the deploy is in flight.
  const btn = document.getElementById('sync-github-btn') as HTMLButtonElement;
  btn.disabled = true;
  setSyncStatus('Connecting…', 'active');

  const port = chrome.runtime.connect({ name: 'github-deploy' });

  const reEnable = () => {
    btn.disabled = false;
  };

  port.onMessage.addListener((msg: any) => {
    if (msg.type === 'STATUS') {
      setSyncStatus(msg.text, 'active');
    } else if (msg.type === 'DONE') {
      const text = '✓ Deploy triggered';
      setSyncStatus(text, 'success', msg.runUrl || undefined);
      reEnable();
      updateGithubSyncSection(currentKey);
      clearSyncStatus();
    } else if (msg.type === 'PARTIAL') {
      const text = `✓ Secret rotated, ✗ dispatch failed (${msg.status}): ${msg.hint || msg.message}`;
      setSyncStatus(text, 'partial');
      reEnable();
      updateGithubSyncSection(currentKey);
      // Leave the partial message visible longer — user needs to act on it.
      clearSyncStatus(15000);
    } else if (msg.type === 'ERROR') {
      const text = `✗ ${msg.status || ''} ${msg.step || ''} — ${msg.hint || msg.message}`.trim();
      setSyncStatus(text, 'error');
      reEnable();
      updateGithubSyncSection(currentKey);
      clearSyncStatus(15000);
    }
  });

  port.onDisconnect.addListener(() => {
    // Background SW may have detached. Re-enable the button so the user can
    // click again if needed. The deploy continues in the background; final
    // state will be visible via the persisted lastDeployResult on next open.
    reEnable();
  });

  port.postMessage({ type: 'START', account: currentAccount });
}

async function init(): Promise<void> {
  accounts = await loadAccounts();
  settings = await loadSettings();
  const currentKey = await getCurrentSessionKey();
  
  renderCurrentAccount(currentKey);
  renderAccountsList(currentKey);
  await updateGithubSyncSection(currentKey);
  
  // Open Claude.ai button
  document.getElementById('open-claude-btn')!.addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://claude.ai' });
  });
  
  // Settings button
  document.getElementById('settings-btn')!.addEventListener('click', showSettings);
  document.getElementById('back-btn')!.addEventListener('click', hideSettings);
  
  // Settings toggles
  document.getElementById('toggle-show-on-site')!.addEventListener('click', async (e) => {
    const toggle = e.currentTarget as HTMLElement;
    settings.showOnSite = !settings.showOnSite;
    toggle.classList.toggle('on', settings.showOnSite);
    await saveSettings(settings);
  });
  
  document.getElementById('toggle-keyboard-shortcut')!.addEventListener('click', async (e) => {
    const toggle = e.currentTarget as HTMLElement;
    settings.keyboardShortcut = !settings.keyboardShortcut;
    toggle.classList.toggle('on', settings.keyboardShortcut);
    await saveSettings(settings);
  });
  
  document.getElementById('toggle-auto-save')!.addEventListener('click', async (e) => {
    const toggle = e.currentTarget as HTMLElement;
    settings.autoSave = !settings.autoSave;
    toggle.classList.toggle('on', settings.autoSave);
    await saveSettings(settings);
  });
  
  document.getElementById('toggle-confirm-switch')!.addEventListener('click', async (e) => {
    const toggle = e.currentTarget as HTMLElement;
    settings.confirmSwitch = !settings.confirmSwitch;
    toggle.classList.toggle('on', settings.confirmSwitch);
    await saveSettings(settings);
  });
  
  // Export button
  document.getElementById('export-btn')!.addEventListener('click', () => {
    const includeKeys = (document.getElementById('export-include-keys') as HTMLInputElement).checked;
    const exportData = accounts.map(a => {
      const data: any = {
        name: a.name,
        email: a.email,
        type: a.type,
        color: a.color,
        createdAt: a.createdAt
      };
      if (includeKeys) {
        data.sessionKey = a.sessionKey;
      }
      return data;
    });
    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = includeKeys ? 'claude-accounts-with-keys.json' : 'claude-accounts.json';
    a.click();
    URL.revokeObjectURL(url);
  });
  
  // Clear button
  document.getElementById('clear-btn')!.addEventListener('click', async () => {
    if (confirm('Remove ALL saved accounts? This cannot be undone.')) {
      accounts = [];
      await saveAccounts(accounts);
      const currentKey = await getCurrentSessionKey();
      renderCurrentAccount(currentKey);
      renderAccountsList(currentKey);
      hideSettings();
    }
  });
  
  // Edit modal
  document.getElementById('edit-close')!.addEventListener('click', closeEditModal);
  document.getElementById('edit-cancel')!.addEventListener('click', closeEditModal);
  document.getElementById('edit-save')!.addEventListener('click', saveEdit);

  // GitHub Sync button
  document.getElementById('sync-github-btn')!.addEventListener('click', startGithubDeploy);
  
  // Add manually button - open Claude.ai for now
  document.getElementById('add-btn')!.addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://claude.ai' });
    window.close();
  });
}

init();
