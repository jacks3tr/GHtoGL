'use strict';

// The action the generated workflow runs. Change this if you host a fork.
const ACTION_REF = 'jacks3tr/GHtoGL@v1';

const API = 'https://api.github.com';
const STORE_KEY = 'ghtogl.connection';
const DEFAULT_REPO = 'mirror-control';
const DEFAULT_CONFIG = 'ghtogl.json';
const DEFAULT_GITLAB = 'https://gitlab.com';
const WORKFLOW_FILE = 'mirror-gitlab.yml';
const WORKFLOW_PATH = '.github/workflows/' + WORKFLOW_FILE;
const PAGE_SIZE = 8;
const GITHUB_TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new?name=GHtoGL' +
  '&description=Mirrors+my+repositories+to+GitLab&contents=write&workflows=write&secrets=write&actions=write&administration=write';
const GITHUB_TOKENS_URL = 'https://github.com/settings/personal-access-tokens';
const GITLAB_TOKEN_PATH = '/-/user_settings/personal_access_tokens';
const TARGET_RE = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const NAMESPACE_RE = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;
const PATH_RE = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;
const URL_RE = /^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9_.\/-]*)?$/;
const MODES = [
  ['follow', 'Follow personal preferences'],
  ['always', 'Always sync'],
  ['never', 'Never sync'],
];
const DEMO_REPOS = [
  ['octo/desktop-app', 0, 0, 0], ['octo/seed-data', 1, 0, 0], ['octo/diagnostic-queries', 1, 0, 0],
  ['octo/simulator', 0, 0, 0], ['octo/trading-center', 1, 0, 0], ['octo/lux', 0, 0, 0],
  ['octo/website', 0, 0, 0], ['octo/fishing-bot', 0, 0, 0], ['octo/dotfiles', 0, 0, 0],
  ['octo/linux', 0, 1, 0], ['octo/old-blog', 0, 0, 1], ['octo/notes', 1, 0, 0],
  ['octo/mirror-control', 1, 0, 0],
].map(([full_name, priv, fork, archived]) => ({ full_name, private: !!priv, fork: !!fork, archived: !!archived }));

const hasDotSegment = s => s.split('/').some(p => p === '.' || p === '..');
const isValidRepo = s => REPO_RE.test(s) && !hasDotSegment(s);
const isValidTarget = s => TARGET_RE.test(s) && !hasDotSegment(s);
const isValidNamespace = s => NAMESPACE_RE.test(s) && !hasDotSegment(s);
const isValidPath = s => PATH_RE.test(s) && !hasDotSegment(s);

function safeGitlabUrl(raw) {
  const u = (raw.trim() || DEFAULT_GITLAB).replace(/\/+$/, '');
  return URL_RE.test(u) ? u : DEFAULT_GITLAB;
}

function parseWorkflowMeta(yaml) {
  const ns = (yaml.match(/^\s*gitlab-namespace:\s*['"]?([^\s'"#]+)/m) || [])[1] || '';
  const url = (yaml.match(/^\s*gitlab-url:\s*['"]?([^\s'"#]+)/m) || [])[1] || '';
  const cfg = (yaml.match(/^\s*config-file:\s*['"]?([^\s'"#]+)/m) || [])[1] || '';
  const cleanUrl = url.replace(/\/+$/, '');
  const cleanCfg = cfg.replace(/^\/+/, '');
  return {
    namespace: isValidNamespace(ns) ? ns : '',
    gitlabUrl: URL_RE.test(cleanUrl) ? cleanUrl : '',
    configPath: isValidPath(cleanCfg) ? cleanCfg : '',
  };
}

const app = document.getElementById('app');
const demoParam = new URLSearchParams(location.search).get('demo');
const state = {
  view: 'setup',     // setup | loading | settings
  demo: demoParam !== null,
  form: { ghToken: '', glToken: '', remember: false, repo: '', path: DEFAULT_CONFIG, namespace: '', gitlabUrl: DEFAULT_GITLAB },
  conn: null,        // { token, repo, path }
  login: '',
  branch: 'main',
  repos: [],
  config: null,      // working copy of the settings file
  saved: '',         // serialized copy of what is in the repository
  sha: null,
  query: '',
  page: 0,
  busy: false,
  progress: [],      // setup steps: { label, status, why }
  error: '',
  notice: '',
  run: null,         // latest workflow run, or null
  runKnown: false,
  syncing: false,
};

class UserError extends Error {}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ------------------------------------------------------------ DOM helper --

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

const link = (href, text, cls, id) => h('a', { id, href, target: '_blank', rel: 'noopener noreferrer', class: cls }, text);

// ------------------------------------------------------------- GitHub API --

async function gh(path, options = {}) {
  let res;
  try {
    res = await fetch(API + path, {
      method: options.method || 'GET',
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + state.conn.token,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw new UserError('Could not reach api.github.com. Check your internet connection and try again.');
  }
  if (res.status === 404 && options.allowMissing) return null;
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    const err = new Error((data && data.message) || ('HTTP ' + res.status));
    err.status = res.status;
    throw err;
  }
  return data;
}

function encodeBase64(text) {
  let bin = '';
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
}

function decodeBase64(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}

const repoPath = () => '/repos/' + state.conn.repo;
const contentsPath = file => repoPath() + '/contents/' + file.split('/').map(encodeURIComponent).join('/');

async function putFile(file, text, message) {
  const existing = await gh(contentsPath(file), { allowMissing: true });
  if (existing && decodeBase64(existing.content) === text) return existing.sha;
  const res = await gh(contentsPath(file), {
    method: 'PUT',
    body: { message, content: encodeBase64(text), ...(existing ? { sha: existing.sha } : {}) },
  });
  return res.content.sha;
}

// ----------------------------------------------------------------- config --

function normalize(raw) {
  const cfg = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  cfg.default_sync = cfg.default_sync !== false;
  cfg.include_forks = cfg.include_forks === true;
  cfg.include_archived = cfg.include_archived !== false;
  const repos = {};
  if (cfg.repos && typeof cfg.repos === 'object' && !Array.isArray(cfg.repos)) {
    for (const [name, entry] of Object.entries(cfg.repos)) {
      if (entry && typeof entry === 'object') repos[name] = { ...entry };
    }
  }
  cfg.repos = repos;
  return cfg;
}

function serialize(cfg) {
  const out = { ...cfg, repos: {} };
  for (const name of Object.keys(cfg.repos).sort((a, b) => a.localeCompare(b))) {
    out.repos[name] = cfg.repos[name];
  }
  return JSON.stringify(out, null, 2) + '\n';
}

// Nothing syncs until the user chooses to, so a new file starts with the default off
// and the control repository set to Never sync (visible and changeable in the list).
const freshConfig = (owner, controlRepo) => ({
  owner,
  default_sync: false,
  include_forks: false,
  include_archived: true,
  repos: controlRepo ? { [controlRepo]: { sync: false } } : {},
});

const isDirty = () => state.config && serialize(state.config) !== state.saved;

function modeOf(name) {
  const entry = state.config.repos[name];
  if (!entry) return 'follow';
  return entry.sync === false ? 'never' : 'always';
}

function setMode(name, mode) {
  const repos = state.config.repos;
  if (mode === 'follow') delete repos[name];
  else if (mode === 'never') repos[name] = { sync: false };
  else repos[name] = { ...(repos[name] || {}), sync: true };
}

function setTarget(name, target) {
  const entry = { sync: true };
  if (target) entry.target = target;
  state.config.repos[name] = entry;
}

// Whether a repository ends up syncing, and why.
function effective(repo) {
  const mode = modeOf(repo.full_name);
  if (mode === 'always') return [true, 'Always sync'];
  if (mode === 'never') return [false, 'Never sync'];
  const cfg = state.config;
  if (repo.missing) return [false, 'Follow personal preferences (not found on GitHub)'];
  if (repo.fork && !cfg.include_forks) return [false, 'Follow personal preferences (forks are off)'];
  if (repo.archived && !cfg.include_archived) return [false, 'Follow personal preferences (archived are off)'];
  return [cfg.default_sync, 'Follow personal preferences (' + (cfg.default_sync ? 'on' : 'off') + ')'];
}

function invalidTargets() {
  return Object.entries(state.config.repos)
    .filter(([, e]) => e.target != null && e.target !== '' && !isValidTarget(e.target))
    .map(([name]) => name);
}

// Repositories from GitHub plus any configured ones GitHub did not list.
function allRows() {
  const known = new Set(state.repos.map(r => r.full_name.toLowerCase()));
  const extra = Object.keys(state.config.repos)
    .filter(name => !known.has(name.toLowerCase()))
    .map(full_name => ({ full_name, missing: true }));
  return state.repos.concat(extra);
}

// ------------------------------------------------------------------ setup --

function workflowYaml(namespace, gitlabUrl, configPath) {
  return [
    '# Created by the GHtoGL settings page.',
    'name: Mirror to GitLab',
    '',
    'on:',
    '  schedule:',
    "    - cron: '17 */6 * * *' # every 6 hours",
    '  workflow_dispatch:',
    '    inputs:',
    '      dry-run:',
    '        description: Show what would change without pushing',
    '        type: boolean',
    '        default: false',
    '',
    'concurrency:',
    '  group: mirror-gitlab',
    '  cancel-in-progress: false',
    '',
    'jobs:',
    '  mirror:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 30',
    '    permissions:',
    '      contents: read',
    '    steps:',
    '      - uses: actions/checkout@v7',
    '',
    '      - uses: ' + ACTION_REF,
    '        with:',
    '          gitlab-token: ${{ secrets.GITLAB_TOKEN }}',
    "          gitlab-namespace: '" + namespace + "'",
    "          gitlab-url: '" + gitlabUrl + "'",
    '          github-token: ${{ secrets.GH_MIRROR_TOKEN }}',
    "          config-file: '" + configPath + "'",
    '          manage-gitlab: true',
    '          dry-run: ${{ inputs.dry-run || false }}',
    '',
  ].join('\n');
}

// Runs one visible setup step. `permission` names the GitHub token permission
// the step depends on, used to explain a refusal.
async function step(label, fn, permission) {
  const item = { label, status: 'running', why: null };
  state.progress.push(item);
  render();
  try {
    const result = await fn();
    item.status = 'done';
    render();
    return result;
  } catch (err) {
    item.status = 'failed';
    if (err instanceof UserError) item.why = err.message;
    else if (err.status === 401) item.why = 'GitHub rejected the token. Check that you copied all of it.';
    else if (permission && (err.status === 403 || err.status === 404)) {
      item.why = ['GitHub refused. Your GitHub token is missing the "' + permission + '" permission. ',
        link(GITHUB_TOKENS_URL, 'Open your tokens'), ', click the GHtoGL token, add that permission, then press Set up again.'];
    } else item.why = err.message;
    render();
    const handled = new Error('step failed');
    handled.handled = true;
    throw handled;
  }
}

async function checkGitlab(token, url, namespace) {
  const call = async path => {
    try { return await fetch(url + '/api/v4' + path, { cache: 'no-store', headers: { 'PRIVATE-TOKEN': token } }); }
    catch { return null; }
  };
  const res = await call('/user');
  if (!res) {
    if (namespace) return namespace;
    throw new UserError('Could not reach ' + url + ' from this page to look up your GitLab username. Open "Advanced" below and type your GitLab namespace.');
  }
  if (res.status === 401) throw new UserError('GitLab rejected the token. Check that you copied all of it.');
  if (res.status === 403) throw new UserError('The GitLab token needs the "api" scope. Create a new Legacy token with "api" ticked.');
  if (!res.ok) throw new UserError('GitLab answered with HTTP ' + res.status + '.');
  const user = await res.json();
  const self = await call('/personal_access_tokens/self');
  if (self && self.ok) {
    const scopes = (await self.json()).scopes || [];
    if (scopes.length && !scopes.includes('api')) {
      throw new UserError('The GitLab token needs the "api" scope, but it only has: ' + scopes.join(', ') + '. Create a new Legacy token with "api" ticked.');
    }
  }
  return namespace || user.username;
}

async function isSetUp() {
  if (!(await gh(contentsPath(WORKFLOW_PATH), { allowMissing: true }))) return false;
  try {
    const names = (await gh(repoPath() + '/actions/secrets?per_page=100')).secrets.map(s => s.name);
    return names.includes('GITLAB_TOKEN') && names.includes('GH_MIRROR_TOKEN');
  } catch {
    return true; // cannot list secrets with this token; assume an earlier setup finished
  }
}

async function start(auto) {
  if (state.busy) return;
  const f = state.form;
  state.error = '';
  state.notice = '';
  state.progress = [];

  const ghToken = f.ghToken.trim();
  const glToken = f.glToken.trim();
  const gitlabUrl = (f.gitlabUrl.trim() || DEFAULT_GITLAB).replace(/\/+$/, '');
  const configPath = f.path.trim().replace(/^\/+/, '') || DEFAULT_CONFIG;
  const fail = message => { state.error = message; state.view = 'setup'; render(); };
  if (!state.demo) {
    if (!ghToken) return fail('Paste your GitHub token in step 1.');
    if (f.repo.trim() && !isValidRepo(f.repo.trim())) return fail('Settings repository must look like owner/name.');
    if (!isValidPath(configPath)) return fail('Settings file must be a simple path such as ghtogl.json.');
    if (f.namespace.trim() && !isValidNamespace(f.namespace.trim())) return fail('GitLab namespace must look like name or group/subgroup.');
    if (!URL_RE.test(gitlabUrl)) return fail('GitLab address must start with https://');
  }

  state.busy = true;
  state.view = auto ? 'loading' : 'setup';
  render();
  let notice = '';
  try {
    if (state.demo) {
      state.conn = { token: '', repo: 'octo/' + DEFAULT_REPO, path: DEFAULT_CONFIG };
      state.login = 'octo';
      if (!auto) {
        for (const label of ['Check GitHub token', 'Check GitLab token', 'Create settings repository',
          'Save both tokens as repository secrets', 'Install the mirror workflow', 'Create the settings file']) {
          await step(label, () => sleep(350));
        }
        notice = 'Setup complete (sample data, nothing was created).';
      }
    } else {
      state.conn = { token: ghToken, repo: f.repo.trim(), path: configPath };
      const user = await step('Check GitHub token', () => gh('/user'));
      state.login = user.login;
      if (!state.conn.repo) state.conn.repo = user.login + '/' + DEFAULT_REPO;
      const [owner, name] = state.conn.repo.split('/');
      let repo = await gh(repoPath(), { allowMissing: true });

      if (!glToken) {
        if (!repo || !(await isSetUp())) {
          throw new UserError('This account is not set up yet. Paste your GitLab token in step 2 as well, then press Set up.');
        }
      } else {
        const existingWorkflow = repo ? await gh(contentsPath(WORKFLOW_PATH), { allowMissing: true }) : null;
        const meta = existingWorkflow
          ? parseWorkflowMeta(decodeBase64(existingWorkflow.content))
          : { namespace: '', gitlabUrl: '', configPath: '' };
        const explicitUrl = gitlabUrl !== DEFAULT_GITLAB;
        const explicitNs = !!f.namespace.trim();
        const explicitPath = configPath !== DEFAULT_CONFIG;
        const effectiveUrl = explicitUrl ? gitlabUrl : (meta.gitlabUrl || gitlabUrl);
        const effectiveNs = explicitNs ? f.namespace.trim() : (!explicitUrl ? meta.namespace : '');
        const effectivePath = explicitPath ? configPath : (meta.configPath || configPath);
        state.conn.path = effectivePath;
        f.path = effectivePath;

        const namespace = await step('Check GitLab token', () => checkGitlab(glToken, effectiveUrl, effectiveNs));
        if (!isValidNamespace(namespace)) throw new UserError('Unexpected GitLab namespace "' + namespace + '".');

        if (!repo) {
          repo = await step('Create settings repository ' + state.conn.repo, async () => {
            if (owner.toLowerCase() !== user.login.toLowerCase()) {
              throw new UserError('Repository ' + state.conn.repo + ' does not exist. Create it on GitHub first, then press Set up again.');
            }
            try {
              return await gh('/user/repos', {
                method: 'POST',
                body: { name, private: true, auto_init: true, description: 'GHtoGL settings: mirrors my repositories to GitLab' },
              });
            } catch (err) {
              if (err.status !== 403 && err.status !== 404) throw err;
              throw new UserError('GitHub did not let this token create a repository. Create a private repository named "' + name + '" at https://github.com/new, then press Set up again.');
            }
          });
        }

        await step('Save both tokens as repository secrets', async () => {
          const key = await gh(repoPath() + '/actions/secrets/public-key');
          for (const [secret, value] of [['GITLAB_TOKEN', glToken], ['GH_MIRROR_TOKEN', ghToken]]) {
            await gh(repoPath() + '/actions/secrets/' + secret, {
              method: 'PUT',
              body: { encrypted_value: sealSecret(value, key.key), key_id: key.key_id },
            });
          }
        }, 'Secrets: Read and write');

        const writeWorkflow = !existingWorkflow || explicitUrl || explicitNs
          || (explicitPath && effectivePath !== (meta.configPath || DEFAULT_CONFIG));
        if (writeWorkflow) {
          await step('Install the mirror workflow', () =>
            putFile(WORKFLOW_PATH, workflowYaml(namespace, effectiveUrl, effectivePath), 'Set up GHtoGL mirror workflow'),
          'Workflows: Read and write');
        }

        await step('Create the settings file', async () => {
          if (!(await gh(contentsPath(effectivePath), { allowMissing: true }))) {
            await putFile(effectivePath, serialize(normalize(freshConfig(user.login, state.conn.repo))), 'Create GHtoGL settings');
          }
        }, 'Contents: Read and write');

        if (writeWorkflow) {
          notice = 'Setup complete. Mirrors go to gitlab.com/' + namespace + '. Nothing syncs yet: choose repositories below, press Save, then Sync now.';
          if (effectiveUrl !== DEFAULT_GITLAB) notice = notice.replace('gitlab.com/', effectiveUrl.replace(/^https:\/\//, '') + '/');
        } else {
          notice = 'Tokens updated.';
        }
      }
      state.branch = (repo && repo.default_branch) || 'main';
    }

    await loadSettings();
    persist();
    f.glToken = '';
    state.notice = notice || state.notice;
    state.view = 'settings';
  } catch (err) {
    if (!err.handled) state.error = err instanceof UserError || !err.status ? err.message : 'GitHub said: ' + err.message;
    if (err.status === 401) state.error = 'GitHub rejected the token. Check that you copied all of it.';
    state.view = 'setup';
  }
  state.busy = false;
  render();
  if (state.view === 'settings') refreshRun();
}

async function loadSettings() {
  let raw;
  let hasFile = true;
  if (state.demo) {
    state.repos = DEMO_REPOS;
    state.sha = null;
    raw = {
      ...freshConfig('octo', 'octo/' + DEFAULT_REPO),
      repos: { 'octo/mirror-control': { sync: false }, 'octo/simulator': { sync: true }, 'octo/notes': { sync: false } },
    };
  } else {
    const file = await gh(contentsPath(state.conn.path), { allowMissing: true });
    state.sha = file ? file.sha : null;
    if (file) {
      try { raw = JSON.parse(decodeBase64(file.content)); }
      catch { throw new UserError(state.conn.path + ' in ' + state.conn.repo + ' is not valid JSON.'); }
    } else {
      hasFile = false;
      raw = freshConfig(state.login, state.conn.repo);
      state.saved = '';
      state.notice = state.conn.path + ' does not exist yet. Saving will create it.';
    }
    const owner = String(raw.owner || state.login).toLowerCase();
    const repos = [];
    for (let page = 1; ; page++) {
      const batch = await gh('/user/repos?affiliation=owner,organization_member&sort=full_name&per_page=100&page=' + page);
      repos.push(...batch.filter(r => r.owner.login.toLowerCase() === owner));
      if (batch.length < 100) break;
    }
    state.repos = repos.map(r => ({ full_name: r.full_name, private: r.private, fork: r.fork, archived: r.archived }));
  }
  const cfg = normalize(raw);
  const canonical = new Map(state.repos.map(r => [r.full_name.toLowerCase(), r.full_name]));
  for (const name of Object.keys(cfg.repos)) {
    const real = canonical.get(name.toLowerCase());
    if (real && real !== name) { cfg.repos[real] = cfg.repos[name]; delete cfg.repos[name]; }
  }
  if (hasFile) state.saved = serialize(cfg);
  if (!cfg.owner) cfg.owner = state.login;
  state.config = cfg;
  state.query = '';
  state.page = 0;
}

// ---------------------------------------------------------------- actions --

function loadSaved() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch { return {}; }
}

function persist() {
  if (state.demo) return;
  try {
    if (state.form.remember) localStorage.setItem(STORE_KEY, JSON.stringify(state.conn));
    else localStorage.removeItem(STORE_KEY);
  } catch { /* storage unavailable */ }
}

async function save() {
  if (state.busy || invalidTargets().length) return;
  state.busy = true;
  state.error = '';
  state.notice = '';
  render();
  const text = serialize(state.config);
  try {
    if (!state.demo) {
      const res = await gh(contentsPath(state.conn.path), {
        method: 'PUT',
        body: { message: 'Update GHtoGL sync settings', content: encodeBase64(text), ...(state.sha ? { sha: state.sha } : {}) },
      });
      state.sha = res.content.sha;
    }
    state.saved = text;
    state.notice = 'Saved. Your choices apply from the next sync, which runs every 6 hours. Press Sync now to run one immediately.';
  } catch (err) {
    state.error = err.status === 409 || err.status === 422
      ? 'The settings changed on GitHub since this page loaded. Reload the page, then try again.'
      : 'Saving failed: ' + err.message;
  }
  state.busy = false;
  render();
}

function discard() {
  state.config = normalize(state.saved ? JSON.parse(state.saved) : freshConfig(state.config.owner, state.conn && state.conn.repo));
  state.error = '';
  render();
}

function signOut() {
  if (isDirty() && !confirm('Discard unsaved changes?')) return;
  try { localStorage.removeItem(STORE_KEY); } catch { /* ignore */ }
  state.form.ghToken = '';
  state.form.glToken = '';
  state.form.remember = false;
  state.conn = null;
  state.config = null;
  state.error = '';
  state.notice = '';
  state.progress = [];
  state.view = 'setup';
  render();
}

function updateTokens() {
  if (isDirty() && !confirm('Discard unsaved changes?')) return;
  state.progress = [];
  state.error = '';
  state.view = 'setup';
  render();
}

// -------------------------------------------------------------- sync runs --

async function refreshRun() {
  if (state.demo) { state.runKnown = true; renderSyncBar(); return; }
  try {
    const data = await gh(repoPath() + '/actions/workflows/' + WORKFLOW_FILE + '/runs?per_page=1');
    state.run = data.workflow_runs[0] || null;
    state.runKnown = true;
  } catch {
    state.runKnown = false;
  }
  renderSyncBar();
}

async function syncNow() {
  if (state.syncing) return;
  state.syncing = true;
  state.error = '';
  renderSyncBar();
  const since = Date.now() - 15000;
  try {
    if (state.demo) {
      state.run = { status: 'in_progress' };
      renderSyncBar();
      await sleep(2500);
      if (state.view === 'settings') {
        state.run = { status: 'completed', conclusion: 'success', created_at: new Date().toISOString() };
      }
    } else {
      await gh(repoPath() + '/actions/workflows/' + WORKFLOW_FILE + '/dispatches', { method: 'POST', body: { ref: state.branch } });
      state.run = { status: 'queued' };
      renderSyncBar();
      for (let i = 0; i < 100 && state.view === 'settings' && state.conn; i++) {
        await sleep(6000);
        if (state.view !== 'settings' || !state.conn) break;
        const data = await gh(repoPath() + '/actions/workflows/' + WORKFLOW_FILE + '/runs?per_page=1');
        const run = data.workflow_runs[0];
        if (run && Date.parse(run.created_at) >= since) {
          state.run = run;
          renderSyncBar();
          if (run.status === 'completed') break;
        }
      }
    }
  } catch (err) {
    state.error = err.status === 403 || err.status === 404
      ? 'Could not start a sync. Your GitHub token is missing the "Actions: Read and write" permission.'
      : 'Could not start a sync: ' + err.message;
    state.syncing = false;
    render();
    return;
  }
  state.syncing = false;
  renderSyncBar();
}

function timeAgo(iso) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 90) return 'just now';
  if (s < 5400) return Math.round(s / 60) + ' minutes ago';
  if (s < 129600) return Math.round(s / 3600) + ' hours ago';
  return Math.round(s / 86400) + ' days ago';
}

// ------------------------------------------------------------------ views --

function field(key, type, placeholder, label, onChange) {
  return h('input', {
    type, placeholder, value: state.form[key], autocomplete: 'off', spellcheck: false, 'aria-label': label,
    disabled: state.busy,
    oninput: e => { state.form[key] = e.target.value; if (onChange) onChange(e.target.value); },
    onkeydown: e => { if (e.key === 'Enter') start(false); },
  });
}

function setupView() {
  const f = state.form;
  const gitlabUrl = safeGitlabUrl(f.gitlabUrl);
  const marks = { running: '…', done: '✓', failed: '✕' };

  return [
    h('div', { class: 'head' },
      h('div', {},
        h('h1', {}, 'Set up GHtoGL'),
        h('p', { class: 'muted' }, 'Back up your GitHub repositories to GitLab automatically. Two tokens, one button.')),
      state.config && h('button', { onclick: () => { state.view = 'settings'; state.error = ''; render(); refreshRun(); } }, 'Back to settings')),

    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('span', { class: 'num' }, '1'), h('h2', {}, 'GitHub token')),
      h('ol', { class: 'howto' },
        h('li', {}, link(GITHUB_TOKEN_URL, 'Open the GitHub token page', 'button'), ' The permissions are already filled in.'),
        h('li', {}, 'Under ', h('strong', {}, 'Repository access'), ', choose ', h('strong', {}, 'All repositories'), '.'),
        h('li', {}, 'Scroll down, click ', h('strong', {}, 'Generate token'), ', and copy the token.'),
        h('li', {}, 'Paste it here:')),
      h('label', { class: 'field' }, field('ghToken', 'password', 'github_pat_...', 'GitHub token'))),

    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('span', { class: 'num' }, '2'), h('h2', {}, 'GitLab token')),
      h('ol', { class: 'howto' },
        h('li', {}, link(gitlabUrl + GITLAB_TOKEN_PATH, 'Open the GitLab token page', 'button', 'gitlab-token-link')),
        h('li', {}, 'Click ', h('strong', {}, 'Generate token'), ' and choose ', h('strong', {}, 'Legacy token'), '.'),
        h('li', {}, 'Tick ', h('strong', {}, 'api'), ', create the token, and copy it.'),
        h('li', {}, 'Paste it here:')),
      h('label', { class: 'field' }, field('glToken', 'password', 'glpat-...', 'GitLab token')),
      h('p', { class: 'muted small', style: 'margin-top:8px' },
        'Already set up and just signing in on a new device? Leave this one empty.')),

    h('label', { style: 'display:flex;gap:8px;align-items:center;margin-top:20px' },
      h('input', { type: 'checkbox', checked: f.remember, onchange: e => { f.remember = e.target.checked; } }),
      h('span', {}, 'Keep me signed in on this device')),

    h('div', { style: 'display:flex;gap:16px;align-items:center;margin-top:16px;flex-wrap:wrap' },
      h('button', { class: 'primary big', disabled: state.busy, onclick: () => start(false) }, state.busy ? 'Setting up...' : 'Set up'),
      !state.demo && h('a', { href: '?demo' }, 'See it with sample data first')),

    state.error && h('div', { class: 'notice error', role: 'alert' }, state.error),
    state.progress.length > 0 && h('ul', { class: 'steps', 'aria-live': 'polite' },
      state.progress.map(p => h('li', { class: p.status },
        h('span', { class: 'mark' }, marks[p.status]),
        h('span', {}, p.label, p.why && h('div', { class: 'why small' }, p.why))))),

    h('p', { class: 'muted small', style: 'margin-top:24px' },
      'What Set up does: creates a private repository named ', h('code', {}, DEFAULT_REPO),
      ' on your GitHub account, stores both tokens in it as encrypted secrets, and adds a workflow that copies your chosen repositories to GitLab every 6 hours. ',
      'This page has no server: your tokens go only to GitHub and GitLab.'),

    h('details', {},
      h('summary', {}, 'Advanced'),
      h('label', { class: 'field' }, h('span', {}, 'Settings repository'), field('repo', 'text', 'you/' + DEFAULT_REPO + ' (default)', 'Settings repository')),
      h('label', { class: 'field' }, h('span', {}, 'Settings file'), field('path', 'text', DEFAULT_CONFIG, 'Settings file')),
      h('label', { class: 'field' }, h('span', {}, 'GitLab namespace'), field('namespace', 'text', 'your GitLab username (default)', 'GitLab namespace')),
      h('label', { class: 'field' }, h('span', {}, 'GitLab address'), field('gitlabUrl', 'text', DEFAULT_GITLAB, 'GitLab address', val => {
        const el = document.getElementById('gitlab-token-link');
        if (el) el.href = safeGitlabUrl(val) + GITLAB_TOKEN_PATH;
      })),
      h('p', { class: 'muted small', style: 'margin-top:8px' },
        'For a self-hosted GitLab, enter its address and your namespace; this page can only look the namespace up on gitlab.com.')),
  ];
}

function prefRow(title, text, key) {
  const input = h('input', {
    type: 'checkbox', checked: state.config[key], 'aria-label': title,
    onchange: e => { state.config[key] = e.target.checked; renderRepoList(); renderSyncBar(); renderSaveBar(); },
  });
  return h('div', { class: 'row pref' },
    h('div', { class: 'info' }, h('div', { class: 'name' }, title), h('div', { class: 'muted small' }, text)),
    h('label', { class: 'switch' }, input, h('span', {})));
}

function repoRow(repo) {
  const name = repo.full_name;
  const mode = modeOf(name);
  const [on, label] = effective(repo);
  const entry = state.config.repos[name] || {};
  const select = h('select', {
    'aria-label': 'Sync setting for ' + name,
    onchange: e => { setMode(name, e.target.value); renderRepoList(); renderSyncBar(); renderSaveBar(); },
  }, MODES.map(([value, text]) => h('option', { value, selected: value === mode }, text)));

  let target = null;
  if (mode === 'always') {
    const bad = entry.target && !isValidTarget(entry.target);
    target = h('input', {
      type: 'text', class: 'target' + (bad ? ' invalid' : ''), value: entry.target || '', spellcheck: false,
      placeholder: 'GitLab project (optional)',
      'aria-label': 'GitLab project for ' + name,
      oninput: e => {
        setTarget(name, e.target.value.trim());
        e.target.classList.toggle('invalid', !!e.target.value.trim() && !isValidTarget(e.target.value.trim()));
        renderSyncBar();
        renderSaveBar();
      },
    });
  }

  return h('div', { class: 'row' },
    h('div', { class: 'info' },
      h('div', { class: 'name' }, name,
        repo.private && h('span', { class: 'badge' }, 'private'),
        repo.fork && h('span', { class: 'badge' }, 'fork'),
        repo.archived && h('span', { class: 'badge' }, 'archived'),
        repo.missing && h('span', { class: 'badge' }, 'not found')),
      h('div', { class: 'small' }, h('span', { class: 'muted' }, 'Sync to GitLab: '),
        h('span', { class: on ? 'state-on' : 'state-off' }, label)),
      target),
    select);
}

function renderRepoList() {
  const slot = document.getElementById('repos-slot');
  if (!slot || !state.config) return;
  const all = allRows();
  const q = state.query.trim().toLowerCase();
  const rows = all.filter(r => !q || r.full_name.toLowerCase().includes(q));
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  state.page = Math.min(state.page, pages - 1);
  const shown = rows.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE);
  const syncing = all.filter(r => effective(r)[0]).length;

  const count = document.getElementById('repo-count');
  if (count) count.textContent = syncing + ' of ' + all.length + ' syncing';

  slot.replaceChildren(
    ...(shown.length
      ? shown.map(repoRow)
      : [h('div', { class: 'empty muted' }, q ? 'No repositories match "' + state.query + '".' : 'No repositories found for ' + state.config.owner + '.')]),
    h('div', { class: 'pager' },
      pages > 1 && h('span', { class: 'muted small' }, 'Page ' + (state.page + 1) + ' of ' + pages),
      h('button', { disabled: state.page === 0, onclick: () => { state.page--; renderRepoList(); } }, 'Previous'),
      h('button', { disabled: state.page >= pages - 1, onclick: () => { state.page++; renderRepoList(); } }, 'Next')),
  );
}

function settingsView() {
  const search = h('input', {
    type: 'search', id: 'search', placeholder: 'Search repositories', value: state.query,
    'aria-label': 'Search repositories',
    oninput: e => {
      state.query = e.target.value;
      state.page = 0;
      renderRepoList();
    },
  });

  return [
    h('div', { class: 'head' },
      h('div', {},
        h('h1', {}, 'Sync settings'),
        h('p', { class: 'muted' }, 'Choose which GitHub repositories are mirrored to GitLab')),
      h('div', { class: 'actions' },
        !state.demo && h('button', { onclick: updateTokens }, 'Update tokens'),
        state.demo ? h('a', { class: 'button', href: location.pathname }, 'Exit sample') : h('button', { onclick: signOut }, 'Sign out'))),
    h('p', { class: 'muted small', style: 'margin-top:10px' },
      state.demo ? 'Sample data. Nothing here is real or saved.' : 'Signed in as ' + state.login + '. Settings are stored in ',
      !state.demo && h('code', {}, state.conn.repo + '/' + state.conn.path)),
    state.error && h('div', { class: 'notice error', role: 'alert' }, state.error),
    state.notice && h('div', { class: 'notice', role: 'status' }, state.notice),
    h('div', { id: 'syncbar-slot' }),

    h('div', { class: 'section' },
      h('div', { class: 'section-head' },
        h('h2', {}, 'Repositories'),
        h('span', { id: 'repo-count', class: 'muted small' })),
      search,
      h('div', { id: 'repos-slot' })),

    h('div', { class: 'section' },
      h('div', { class: 'section-head' }, h('h2', {}, 'Personal preferences')),
      prefRow('Automatic sync',
        'Applies to repositories set to "Follow personal preferences". A repository\'s own setting takes priority.',
        'default_sync'),
      prefRow('Include forks', 'Let forks follow your personal preference. When off, a fork syncs only if set to "Always sync".', 'include_forks'),
      prefRow('Include archived repositories', 'Let archived repositories follow your personal preference.', 'include_archived')),

    h('div', { id: 'savebar-slot' }),
  ];
}

function renderSyncBar() {
  const slot = document.getElementById('syncbar-slot');
  if (!slot) return;
  slot.replaceChildren();
  if (!state.runKnown) return;
  const run = state.run;
  let text;
  let cls = 'muted';
  if (!run) text = 'No sync has run yet.';
  else if (run.status !== 'completed') text = 'Sync is running. This can take a few minutes...';
  else if (run.conclusion === 'success') { text = 'Last sync succeeded ' + timeAgo(run.created_at) + '.'; cls = 'state-on'; }
  else { text = 'Last sync failed ' + timeAgo(run.created_at) + '.'; cls = 'state-bad'; }
  const dirty = isDirty();
  const safeRunUrl = run && typeof run.html_url === 'string' && run.html_url.startsWith('https://') ? run.html_url : null;
  slot.append(h('div', { class: 'syncbar', role: 'status' },
    h('span', {}, h('span', { class: cls }, text), ' ',
      safeRunUrl && link(safeRunUrl, 'View details'),
      dirty && h('span', { class: 'muted' }, ' Save your changes before syncing.')),
    h('button', { disabled: state.syncing || dirty, onclick: syncNow }, state.syncing ? 'Syncing...' : 'Sync now')));
}

function renderSaveBar() {
  const slot = document.getElementById('savebar-slot');
  if (!slot) return;
  slot.replaceChildren();
  if (!isDirty()) return;
  const bad = invalidTargets();
  slot.append(h('div', { class: 'savebar', role: 'region', 'aria-label': 'Unsaved changes' },
    h('span', { class: bad.length ? 'state-bad' : 'muted' },
      bad.length ? 'GitLab project must look like namespace/project: ' + bad.join(', ') : 'You have unsaved changes'),
    h('div', { class: 'actions' },
      h('button', { disabled: state.busy, onclick: discard }, 'Discard'),
      h('button', { class: 'primary', disabled: state.busy || bad.length > 0, onclick: save },
        state.busy ? 'Saving...' : 'Save'))));
}

function render() {
  let view;
  if (state.view === 'loading') view = [h('h1', {}, 'GHtoGL'), h('p', { class: 'muted', role: 'status' }, 'Loading your repositories...')];
  else if (state.view === 'settings') view = settingsView();
  else view = setupView();
  app.replaceChildren(...view.flat().filter(Boolean));
  renderRepoList();
  renderSyncBar();
  renderSaveBar();
}

window.addEventListener('beforeunload', e => { if (isDirty()) e.preventDefault(); });

// -------------------------------------------------------------------- boot --

if (state.demo) {
  if (demoParam === 'setup') render();
  else start(true);
} else {
  const saved = loadSaved();
  if (saved.token) {
    Object.assign(state.form, { ghToken: saved.token, repo: saved.repo || '', path: saved.path || DEFAULT_CONFIG, remember: true });
    start(true);
  } else {
    render();
  }
}
