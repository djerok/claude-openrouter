#!/usr/bin/env node
/**
 * setup.js — point Claude Code at OpenRouter models.
 *
 * Works for the CLI and the VSCode extension at once, because both read the
 * `env` block in ~/.claude/settings.json.
 *
 *     default / background : WANTED.a
 *     opus slot            : WANTED.b, for /model opus
 *
 * There is no proxy, no daemon and no background service. OpenRouter serves the
 * Anthropic Messages API natively at https://openrouter.ai/api/v1/messages, so
 * Claude Code talks to it directly. Earlier versions of this script routed
 * through Claude Code Router; that added a native SQLite dependency, a port, a
 * process to keep alive and an autostart entry, every one of which was a way
 * for the install to fail. None of it was necessary.
 *
 * Usage:
 *   node setup.js --key sk-or-v1-...   # install
 *   OPENROUTER_API_KEY=sk-or-v1-... node setup.js
 *   node setup.js --status             # what is configured
 *   node setup.js --doctor             # diagnose, change nothing
 *   node setup.js --off                # back to your Anthropic account
 *   node setup.js --on                 # back to OpenRouter
 *   node setup.js --uninstall          # restore the newest backup
 *   node setup.js --no-verify          # skip the live test request
 *   node setup.js --no-language-hint   # do not add the English-replies note to CLAUDE.md
 *   node setup.js --reliable           # use the pricier of the two models as the default
 *   node setup.js --efficient          # token-saving setup: reply compression + plain
 *                                      # language rules (same as --extras)
 *   node setup.js --extras             # also install caveman + a plain-language CLAUDE.md
 *                                      # (off by default: they change how the model is
 *                                      #  instructed, and a small model can go silent)
 *   node setup.js --no-launch          # do not start Claude Code when finished
 *   node setup.js --no-autoupdate      # do not check GitHub for updates at session start, and
 *                                      # leave Claude Code's own update setting as it is
 *   node setup.js --no-guard           # do not retry a reply that printed a tool call as text
 *   node setup.js --version            # installed version vs GitHub
 *   node setup.js --trim               # see/disable MCP servers (they cost tokens every request)
 *   node setup.js --untrim             # put the MCP servers back
 *   node setup.js --usage              # token and spend totals
 *   node setup.js --usagelog           # log per-turn tokens to a file (off by default)
 *   node setup.js --quiet              # no output except warnings (used by the updater)
 *
 * Requires Node >= 18 (global fetch). No npm dependencies.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

// Checked against the live catalogue at install time. If a slug is retired, the
// fuzzy terms find the closest surviving model rather than writing a config
// that fails on the first prompt.
//
// a is the default, b is /model opus. That is the owner's choice, not a price
// ranking. The default is Muse Ember (1.0), paid. OpenRouter has no paid Ember
// 1.1 yet -- meta/muse-ember-1.1 returns "No endpoints found" (2026-12-10) --
// and the free 1.1 endpoint is rate-limited per account, so a room of people
// on one key hit 429s. Paid 1.0 is not capped that way.
const WANTED = {
  a: {
    label: 'Muse Ember',
    slug: 'meta/muse-ember',
    fuzzy: ['muse', 'ember'],
  },
  b: {
    label: 'DeepSeek V4.1 Flash',
    slug: 'deepseek/deepseek-v4.1-flash-1017',
    fuzzy: ['deepseek', 'v4.1', 'flash'],
  },
};

const API_ROOT = 'https://openrouter.ai/api';
const MODELS_URL = `${API_ROOT}/v1/models`;
const MESSAGES_URL = `${API_ROOT}/v1/messages`;

const HOME = os.homedir();
const CLAUDE_DIR = path.join(HOME, '.claude');
const CLAUDE_SETTINGS = path.join(CLAUDE_DIR, 'settings.json');
const CLAUDE_MD = path.join(CLAUDE_DIR, 'CLAUDE.md');
const STATUSLINE = path.join(CLAUDE_DIR, 'statusline-openrouter.js');
const AUTOUPDATE = path.join(CLAUDE_DIR, 'hooks', 'openrouter-autoupdate.js');
const REPO = 'djerok/claude-openrouter';
const RAW_BASE = `https://raw.githubusercontent.com/${REPO}/main`;
const STATE_FILE = path.join(CLAUDE_DIR, 'openrouter-setup-state.json');
// Older installs wrote this name; still read it so --on keeps working.
const LEGACY_STATE_FILE = path.join(CLAUDE_DIR, 'ccr-openrouter-state.json');
const GUARD_HOOK = path.join(CLAUDE_DIR, 'hooks', 'openrouter-guard.js');

// Choices an unattended update must replay, or it quietly resets them to defaults.
const SAVED_OPTIONS = ['--reliable', '--extras', '--efficient', '--usagelog', '--no-guard', '--no-language-hint'];

const IS_WIN = process.platform === 'win32';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const hasFlag = (f) => argv.includes(f);
const flagValue = (f) => {
  const i = argv.indexOf(f);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
};

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m',
};

let step = 0;
// --quiet exists for the auto-update hook, which reinstalls in the background
// and must not scribble over a live terminal. Warnings still print.
const QUIET = argv.includes('--quiet');
const out = (m) => { if (!QUIET) console.log(m); };
const say = (m) => out(`${C.cyan}[${++step}]${C.reset} ${m}`);
const ok = (m) => out(`    ${C.green}ok${C.reset}   ${m}`);
const warn = (m) => console.log(`    ${C.yellow}warn${C.reset} ${m}`);
const info = (m) => out(`    ${C.dim}${m}${C.reset}`);

function die(msg, hint) {
  console.error(`\n${C.red}fatal:${C.reset} ${msg}`);
  if (hint) console.error(`${C.dim}${hint}${C.reset}`);
  process.exit(1);
}

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
    return raw.trim() ? JSON.parse(raw) : fallback;
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    die(`${file} is not valid JSON: ${err.message}`, 'Fix or delete it, then re-run.');
  }
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
}

/**
 * This script's own state file, which must never stop an install.
 *
 * readJson() dies on invalid JSON, which is right for settings.json. The state
 * file is different: the updater rewrites it unattended, and one torn write left
 * a file every later reinstall refused to read -- so the updater could no longer
 * repair anything, including itself. Unreadable state is treated as no state.
 */
function readState() {
  for (const f of [STATE_FILE, LEGACY_STATE_FILE]) {
    try {
      const st = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));
      if (st && typeof st === 'object') return st;
    } catch {}
  }
  return {};
}

/** Write the state file whole or not at all, so a reader never sees half of it. */
function writeState(obj) {
  fs.mkdirSync(CLAUDE_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    writeJson(STATE_FILE, obj);
  }
}

/**
 * Write a file this script generates, refusing to write it if it is not valid
 * JavaScript.
 *
 * These files are built from template literals inside this one, so an escaping
 * mistake here produces a syntactically broken hook that fails on every single
 * turn — which is exactly what happened: a newline escape collapsed into a real
 * line break inside a string, and the Stop hook errored for everyone who
 * installed it. The generator cannot be trusted to be correct by inspection, so
 * it is checked before it reaches disk.
 */
function writeGenerated(file, source, label) {
  // Drop a leading shebang, which is valid in a script but not in a Function body.
  const lines = source.split(String.fromCharCode(10));
  if (lines[0].startsWith('#!')) lines.shift();
  const body = lines.join(String.fromCharCode(10));
  try {
    // eslint-disable-next-line no-new-func
    new Function(body);
  } catch (err) {
    die(
      `generated ${label} is not valid JavaScript: ${err.message}`,
      `This is a bug in the installer, not in your setup. Please report it at https://github.com/${REPO}/issues`
    );
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source, { mode: 0o755 });
}

/**
 * A command line that runs `script` with this Node and that BOTH shells Claude
 * Code may use will accept.
 *
 * On Windows, Claude Code runs hooks and the statusline through Git Bash when it
 * is installed and through PowerShell when it is not. The obvious form,
 * "C:\...\node.exe" "C:\...\hook.js", is fine in bash and a parse error in
 * PowerShell ("Unexpected token"), which reads a quoted first word as a string
 * rather than a command -- so on a laptop without Git Bash every hook and the
 * statusline failed, including the auto-updater that would have fixed them.
 *
 * So the executable is never quoted: its path as written when it has no spaces,
 * its 8.3 short name when it does, and plain `node` from PATH as the last
 * resort. The script path is double-quoted, which both shells accept. Forward
 * slashes throughout, because Git Bash eats unquoted backslashes as escapes.
 */
function nodeCommand(script) {
  const fwd = (p) => p.split(path.sep).join('/');
  let exe = stableNode(process.execPath);
  if (/\s/.test(exe)) exe = shortPath(exe) || 'node';
  return `${fwd(exe)} "${fwd(script)}"`;
}

/**
 * A path to this Node that survives the Node install being upgraded.
 *
 * On macOS process.execPath is the resolved real file, and under Homebrew that
 * is a versioned folder -- /opt/homebrew/Cellar/node/24.9.0/bin/node -- which
 * `brew upgrade` deletes. Every hook and the statusline then failed with "No such
 * file", including the auto-updater that would have repaired them. Homebrew's
 * opt/ link always points at whichever version is installed now.
 */
function stableNode(exe, isWin = IS_WIN) {
  if (isWin) return exe;
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(exe);
  if (!m) return exe;
  for (const candidate of [`${m[1]}/opt/${m[2]}/bin/node`, `${m[1]}/bin/node`]) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return exe;
}

/**
 * Windows' 8.3 name for a path, or null. cmd's %~s is the one built-in way to ask.
 *
 * The command line goes to cmd verbatim, wrapped for /s. Passed as an ordinary
 * argument, Node escapes its quotes as \" -- the convention C programs use and
 * cmd does not -- and cmd answered with garbage like C:\"C:\Program Files\",
 * which was then rejected, so every lookup quietly came back null.
 */
function shortPath(p) {
  if (!IS_WIN) return null;
  try {
    const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${p}") do @echo %~sI"`], {
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    const out = (r.stdout || '').trim().split(/\r?\n/).pop() || '';
    return out && !/\s/.test(out) && fs.existsSync(out) ? out : null;
  } catch {
    return null;
  }
}

/**
 * Register one of this script's hooks, replacing any earlier copy of it.
 *
 * An earlier version only added a hook when none mentioning it was there, so a
 * reinstall could never correct one -- which is how the PowerShell-broken form
 * stayed broken after the fix existed. Other hooks are left exactly as found.
 */
function setHook(settings, event, marker, hook) {
  settings.hooks = settings.hooks || {};
  const others = (settings.hooks[event] || []).filter((e) => !JSON.stringify(e).includes(marker));
  settings.hooks[event] = [...others, { hooks: [hook] }];
}

/** Unregister one of this script's hooks and delete its file. True if anything changed. */
function removeHook(settings, event, marker, file) {
  let touched = false;
  if (settings.hooks && settings.hooks[event]) {
    const before = settings.hooks[event].length;
    settings.hooks[event] = settings.hooks[event].filter((e) => !JSON.stringify(e).includes(marker));
    if (settings.hooks[event].length !== before) touched = true;
    if (!settings.hooks[event].length) delete settings.hooks[event];
  }
  try {
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      touched = true;
    }
  } catch {}
  return touched;
}

function backup(file) {
  if (!fs.existsSync(file)) return null;
  const dest = `${file}.bak.${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(file, dest);
  return dest;
}

/** The ANTHROPIC_BASE_URL a settings backup routes to, or '' -- never fatal. */
function backupBaseUrl(name) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, name), 'utf8').replace(/^﻿/, ''));
    return String(((cfg && cfg.env) || {}).ANTHROPIC_BASE_URL || '');
  } catch {
    return '';
  }
}

/**
 * Keep the newest few routed backups of settings.json and delete older ones.
 *
 * Every install writes a backup, and so does every unattended update, so a
 * laptop that has taken twenty updates holds twenty copies of its own routed
 * settings. Backups that are NOT routed are never deleted: --uninstall restores
 * the newest of those, and the oldest is the person's original file.
 */
function pruneRoutedBackups(keep = 10) {
  let names;
  try {
    names = fs.readdirSync(CLAUDE_DIR).filter((f) => f.startsWith('settings.json.bak.')).sort();
  } catch {
    return;
  }
  const routed = names.filter((f) => /openrouter/.test(backupBaseUrl(f)));
  for (const f of routed.slice(0, Math.max(0, routed.length - keep))) {
    try { fs.unlinkSync(path.join(CLAUDE_DIR, f)); } catch {}
  }
}

function run(cmd, args, opts = {}) {
  // Windows needs a shell to run .cmd/.ps1 shims. Node deprecated passing an
  // args array together with shell:true (DEP0190) because it concatenates them
  // unescaped, so when a shell is required the command line is built and quoted
  // here and the args array is left empty.
  const needsShell = IS_WIN && !/\.exe$/i.test(cmd);
  let file = cmd;
  let list = args;
  if (needsShell) {
    const quote = (a) => (/[\s&|<>^"]/.test(a) ? `"${String(a).replace(/"/g, '\\"')}"` : a);
    file = [quote(cmd), ...args.map(quote)].join(' ');
    list = [];
  }
  const res = spawnSync(file, list, { encoding: 'utf8', shell: needsShell, ...opts });
  return {
    code: res.status === null ? 1 : res.status,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  };
}

// ---------------------------------------------------------------------------
// Prerequisites
// ---------------------------------------------------------------------------

function checkNode() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 18) {
    die(
      `Node ${process.versions.node} is too old (need >= 18 for global fetch).`,
      'Install Node 18+ from https://nodejs.org, or use install.ps1 / install.sh which do it for you.'
    );
  }
  ok(`node ${process.versions.node}`);
}

/** Returns { version, path } for Claude Code, or null. */
function probeClaude() {
  const res = run('claude', ['--version']);
  if (res.code === 0 && res.stdout) {
    // Resolve the real file so the path printed at the end is something the
    // user can actually click, copy or hand to a bug report.
    const which = IS_WIN ? run('where', ['claude']) : run('which', ['claude']);
    const found = which.code === 0 ? which.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
    // npm puts three files in its bin folder -- claude, claude.cmd, claude.ps1 --
    // and `where` lists the extensionless one first. That one is a shell script
    // Windows cannot run, so starting it at the end of the install failed with
    // "'C:Users...' is not recognized". Take the first one Windows can start.
    const resolved = (IS_WIN ? found.find((l) => /\.(exe|cmd|bat)$/i.test(l)) : found[0]) || 'claude';
    return { version: res.stdout.split('\n')[0], path: resolved };
  }
  const prefix = run('npm', ['prefix', '-g']).stdout;
  if (prefix) {
    const cands = IS_WIN
      ? [path.join(prefix, 'claude.cmd'), path.join(prefix, 'claude')]
      : [path.join(prefix, 'bin', 'claude'), path.join(prefix, 'claude')];
    for (const c of cands) {
      if (!fs.existsSync(c)) continue;
      const r = run(c, ['--version']);
      if (r.code === 0 && r.stdout) return { version: r.stdout.split('\n')[0], path: c };
    }
  }
  return null;
}

function ensureClaudeCode() {
  const v = probeClaude();
  if (v) {
    ok(`Claude Code present (${v.version})`);
    return v;
  }

  info('Claude Code not found — installing @anthropic-ai/claude-code globally');
  const res = run('npm', ['install', '-g', '@anthropic-ai/claude-code'], { stdio: 'inherit' });
  if (res.code !== 0) {
    die(
      `npm install -g @anthropic-ai/claude-code failed (exit ${res.code}).`,
      IS_WIN
        ? 'If this is a permissions error, reopen the terminal as Administrator, or:\n  npm config set prefix "%LOCALAPPDATA%\\npm"'
        : 'Try sudo, or:\n  npm config set prefix "$HOME/.npm-global"'
    );
  }
  const after = probeClaude();
  if (!after) {
    die(
      'Claude Code installed but is not runnable.',
      `Add your npm global bin directory to PATH and open a new terminal:\n  ${run('npm', ['prefix', '-g']).stdout}`
    );
  }
  ok(`Claude Code installed (${after.version})`);
  return after;
}

// ---------------------------------------------------------------------------
// Key and models
// ---------------------------------------------------------------------------

function resolveKey() {
  // No baked-in default: a key inside a script is a key in someone's git history.
  const prev = readJson(CLAUDE_SETTINGS, {});
  const reused =
    prev.env && typeof prev.env.ANTHROPIC_AUTH_TOKEN === 'string' &&
    prev.env.ANTHROPIC_AUTH_TOKEN.startsWith('sk-or-')
      ? prev.env.ANTHROPIC_AUTH_TOKEN
      : null;

  const key = flagValue('--key') || process.env.OPENROUTER_API_KEY || reused;
  if (!key) {
    die('No OpenRouter API key.', [
      'Get one at https://openrouter.ai/keys (and put a few dollars of credit on it), then:',
      '  node setup.js --key sk-or-v1-...',
      '  OPENROUTER_API_KEY=sk-or-v1-... node setup.js',
    ].join('\n'));
  }
  if (!/^sk-or-v1-[0-9a-f]{16,}$/i.test(key)) {
    die('That does not look like an OpenRouter key (expected sk-or-v1-...).');
  }
  if (!flagValue('--key') && !process.env.OPENROUTER_API_KEY) {
    info('reusing the OpenRouter key already in your settings');
  }
  return key;
}

/**
 * Confirm the key actually works before writing it anywhere.
 *
 * The catalogue endpoint is public, so it answers 200 for a dead key and the
 * install would finish "successfully" with a configuration that cannot make a
 * single request. /v1/key requires auth, so it is the honest check.
 */
async function checkKey(key) {
  let res;
  try {
    res = await fetch(`${API_ROOT}/v1/key`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    warn(`could not reach OpenRouter to check the key: ${err.message}`);
    return;
  }

  if (res.ok) {
    const d = (await res.json()).data || {};
    const spent = Number(d.usage || 0);
    const left = d.limit_remaining;
    ok(
      `key accepted${left != null ? ` — $${Number(left).toFixed(2)} of credit left` : ''}` +
        `${spent ? ` (spent $${spent.toFixed(2)})` : ''}`
    );
    if (left != null && Number(left) <= 0) {
      warn('that key has no credit left, so every request will fail until you top it up');
    }
    return;
  }

  let detail = '';
  try {
    detail = ((await res.json()).error || {}).message || '';
  } catch {}

  if (res.status === 401) {
    die(
      `OpenRouter rejected the key (401${detail ? ': ' + detail : ''}).`,
      /user not found/i.test(detail)
        ? [
            'That key no longer exists, or its account is disabled or closed.',
            'Create a new one at https://openrouter.ai/keys and re-run with --key.',
            'This is not a problem with your setup: the same key fails against curl too.',
          ].join(String.fromCharCode(10))
        : 'The key is invalid, revoked, or out of credit. Check https://openrouter.ai/keys'
    );
  }
  warn(`could not verify the key (HTTP ${res.status}) — continuing`);
}

async function fetchCatalogue(key) {
  let res;
  try {
    res = await fetch(MODELS_URL, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(30000),
    });
  } catch (err) {
    die(`Could not reach openrouter.ai: ${err.message}`,
      'Check your network. Behind a proxy, set HTTPS_PROXY before running.');
  }
  if (res.status === 401) {
    // OpenRouter answers a deleted key, or one whose account no longer resolves,
    // with "User not found" rather than anything about the key — which reads
    // like a bug in whatever is calling it. Name it plainly.
    let detail = '';
    try {
      detail = ((await res.json()).error || {}).message || '';
    } catch {}
    die(
      `OpenRouter rejected the key (401${detail ? ': ' + detail : ''}).`,
      /user not found/i.test(detail)
        ? [
            'That key no longer exists, or its account is disabled or closed.',
            'Create a new one at https://openrouter.ai/keys and re-run with --key.',
            'This is not a problem with your setup: the same key fails against curl too.',
          ].join(String.fromCharCode(10))
        : 'The key is invalid, revoked, or out of credit. Check https://openrouter.ai/keys'
    );
  }
  if (!res.ok) die(`OpenRouter /models returned HTTP ${res.status}.`);
  const body = await res.json();
  if (!Array.isArray(body.data) || !body.data.length) die('OpenRouter returned an empty model list.');
  return body.data;
}

/** Blended $/M, weighted 1:3 input:output — roughly a coding session's shape. */
function blendedPrice(m) {
  const p = m.pricing || {};
  return ((Number(p.prompt) || 0) * 3 + (Number(p.completion) || 0)) * 1e6 / 4;
}

/** Does this model accept image input at all? */
function takesImages(m) {
  const a = m.architecture || {};
  const inputs = a.input_modalities || a.modality || [];
  return Array.isArray(inputs) ? inputs.includes('image') : /image/.test(String(inputs));
}

function priceLabel(m) {
  const p = m.pricing || {};
  return `$${((Number(p.prompt) || 0) * 1e6).toFixed(2)}/M in, $${((Number(p.completion) || 0) * 1e6).toFixed(2)}/M out`;
}

function pickModel(catalogue, want) {
  const exact = catalogue.find((m) => m.id === want.slug);
  if (exact) return { ...exact, matchedBy: 'exact' };

  const candidates = catalogue
    .filter((m) => !m.id.startsWith('~') && !m.id.endsWith(':batch'))
    // A paid slug never falls back to a rate-limited :free variant.
    .filter((m) => want.slug.endsWith(':free') || !m.id.endsWith(':free'))
    .filter((m) => want.fuzzy.every((t) => m.id.toLowerCase().includes(t)));
  if (!candidates.length) {
    die(`OpenRouter no longer lists "${want.slug}" and nothing matches [${want.fuzzy.join(', ')}].`,
      'Edit the WANTED table at the top of this script with a current slug from https://openrouter.ai/models');
  }
  candidates.sort((a, b) => (b.context_length || 0) - (a.context_length || 0));
  return { ...candidates[0], matchedBy: 'fuzzy' };
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * Several model variables are set rather than one. Claude Code has used
 * different names across versions for the small/background model, and an
 * unrecognised variable is ignored, so setting all of them is how this keeps
 * working across upgrades instead of silently falling back to a Claude model
 * the key cannot buy.
 */
function routingEnv(key, main, opus, contextTokens, sha) {
  return {
    // Not read by Claude Code. The statusline compares it, as this session
    // loaded it, with what is on disk now, to say when a restart is needed.
    CLAUDE_OPENROUTER_VERSION: sha ? String(sha).slice(0, 7) : '',
    ANTHROPIC_BASE_URL: API_ROOT,
    ANTHROPIC_AUTH_TOKEN: key,
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_MODEL: main,
    ANTHROPIC_DEFAULT_MODEL: main,
    ANTHROPIC_SMALL_FAST_MODEL: main,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: main,
    ANTHROPIC_DEFAULT_SONNET_MODEL: main,
    ANTHROPIC_DEFAULT_OPUS_MODEL: opus,
    CLAUDE_CODE_SUBAGENT_MODEL: main,
    API_TIMEOUT_MS: '600000',
    // The privacy half of what CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC used to
    // do here, without the half that broke things. That one variable also turns
    // off Claude Code's own auto-updates -- its docs say so, and so does its
    // code -- so every machine stayed on the Claude Code it was installed with,
    // and never received the fixes for stalled streams and empty replies.
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_FEEDBACK_COMMAND: '1',
    DISABLE_BUG_COMMAND: '1',
    // Abort and retry a stream that has gone completely silent. Unset, a dead
    // connection to a gateway like OpenRouter shows a spinner for five minutes
    // before anything happens, which reads as a frozen program. A live response
    // never pauses that long: the longest gap measured between bytes was 0.6 s
    // on MiMo and 7.8 s on Luna. The watchdog itself was off for every provider
    // but Anthropic's before Claude Code 2.1.196, hence the explicit 1.
    CLAUDE_ENABLE_STREAM_WATCHDOG: '1',
    CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS: '120000',
    // Claude Code only knows the context window of models in its own catalogue.
    // An OpenRouter slug is not in it, so without this it assumes 200k and
    // auto-compacts a 1.3M-token model at a sixth of its real window. The number
    // comes from the same catalogue response the models were chosen from.
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(contextTokens || 200000),
    // Extended thinking off. This is a correctness fix, not a preference.
    //
    // With it on, a turn that calls a tool comes back with a thinking block and
    // no text block at all: the work happens, nothing is printed. OpenRouter
    // returns thinking blocks with an empty signature, and once Claude Code
    // echoes one back on the following request the model stops producing text.
    // Reproduced on a clean machine — "run a shell command and tell me the
    // count" printed nothing, and printed the answer with this set to 0.
    //
    // It is also much cheaper. These models reason server-side regardless, and
    // in a measured request 57 of 63 output tokens were thinking.
    MAX_THINKING_TOKENS: '0',
  };
}

const ROUTING_KEYS = Object.keys(routingEnv('', '', '', 0));

// Written by earlier versions and no longer wanted. Removed on every install,
// and by --off and --uninstall, so no machine keeps one.
const LEGACY_ENV_KEYS = ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'];

// Anything that stops Claude Code updating itself. An install removes these
// unless it was run with --no-autoupdate.
const UPDATE_BLOCKERS = ['DISABLE_AUTOUPDATER', 'DISABLE_UPDATES', ...LEGACY_ENV_KEYS];

function writeClaudeSettings(key, main, opus, contextTokens, sha, mutate) {
  const prev = readJson(CLAUDE_SETTINGS, {});
  const bak = backup(CLAUDE_SETTINGS);

  const env = { ...(prev.env || {}) };
  // Remove anything a previous proxy-based install left pointing at localhost.
  if (typeof env.ANTHROPIC_BASE_URL === 'string' && /127\.0\.0\.1|localhost/.test(env.ANTHROPIC_BASE_URL)) {
    info('replacing a stale local proxy URL from an older install');
  }
  // Object.assign below only adds and overwrites, so a variable an earlier
  // version wrote stays forever unless it is deleted here.
  const blockers = hasFlag('--no-autoupdate') ? LEGACY_ENV_KEYS : UPDATE_BLOCKERS;
  const unblocked = blockers.filter((k) => k in env);
  for (const k of unblocked) delete env[k];
  if (unblocked.length) {
    const still = UPDATE_BLOCKERS.some((k) => k in env);
    info(`${still ? '' : 'Claude Code updates itself again: '}removed ${unblocked.join(', ')}`);
  }
  Object.assign(env, routingEnv(key, main, opus, contextTokens, sha));

  const next = { ...prev, env };
  next.statusLine = { type: 'command', command: nodeCommand(STATUSLINE), padding: 0 };
  if (typeof mutate === 'function') mutate(next);

  if (next.model) {
    next.__parkedModel = next.model;
    delete next.model;
    info(`parked settings.model = "${next.__parkedModel}" (restored by --off)`);
  }

  writeJson(CLAUDE_SETTINGS, next);
  if (bak) info(`previous settings backed up to ${path.basename(bak)}`);
  pruneRoutedBackups();
}

// ---------------------------------------------------------------------------
// Statusline
// ---------------------------------------------------------------------------

const STATUSLINE_SOURCE = String.raw`#!/usr/bin/env node
/**
 * statusline-openrouter.js — generated by setup.js. Re-run the installer to change it.
 *
 * Reads the documented status line payload on stdin and prints one line:
 *
 *   * muse-ember (default) | v59f677b cc 2.1.280 | ctx 12% | cache 91% | proj | main
 *
 * Every field here is one Claude Code documents for status lines
 * (context_window.used_percentage, prompt_cache.hit_ratio, cost.total_cost_usd,
 * effort.level), rather than anything this project invents. The two numbers
 * worth watching are context usage, which decides when compaction kicks in, and
 * cache hit rate, which decides whether resending the conversation every turn is
 * cheap or expensive.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m', red: '\x1b[31m',
  green: '\x1b[32m', yellow: '\x1b[33m', blue: '\x1b[34m',
  magenta: '\x1b[35m', cyan: '\x1b[36m',
};

const USD = String.fromCharCode(36);

function main() {
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch {}

  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8'));
  } catch {}
  const env = settings.env || {};
  const routed = typeof env.ANTHROPIC_BASE_URL === 'string' && env.ANTHROPIC_BASE_URL.includes('openrouter');

  const reported = (input.model && (input.model.id || input.model.display_name)) || '';
  const configured = env.ANTHROPIC_MODEL || '';
  const looksClaude = /^claude[-.]/i.test(reported);
  const model = routed ? (looksClaude ? configured : reported || configured) : reported || 'anthropic';
  const short = String(model).split('/').pop() || '?';
  const opus = env.ANTHROPIC_DEFAULT_OPUS_MODEL || '';
  const tier = routed && opus && model === opus ? 'opus' : routed ? 'default' : 'anthropic';

  const parts = [];

  // caveman, when installed, writes a flag file. Show its state rather than let
  // two status lines fight over the same row. Only a mode name is ever shown:
  // whatever else that file holds is not printed to the screen.
  try {
    const level = fs.readFileSync(path.join(os.homedir(), '.claude', '.caveman-active'), 'utf8').trim();
    if (/^[a-z-]{1,16}$/i.test(level)) {
      const tag = level.toUpperCase() === 'FULL' ? '' : ':' + level.toUpperCase();
      parts.push(C.yellow + '[CAVEMAN' + tag + ']' + C.reset);
    }
  } catch {}

  parts.push(
    (routed ? C.green : C.yellow) + '*' + C.reset + ' ' +
    C.bold + short + C.reset + C.dim + ' (' + tier + ')' + C.reset
  );

  // Versions, always, and right after the model: they are what a screenshot of
  // a problem needs to show, and a narrow terminal cuts the end of the line.
  //
  // The setup's commit comes from its state file, which is what is on disk.
  // CLAUDE_OPENROUTER_VERSION comes from settings.json as this session loaded it,
  // so when an update has installed since, the two differ and the line says to
  // restart -- rather than showing the new version while the old one runs.
  let st = {};
  try {
    st = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'openrouter-setup-state.json'), 'utf8')) || {};
  } catch {}
  const installed = st.sha ? String(st.sha).slice(0, 7) : '';
  const running = /^[0-9a-f]{7}$/.test(process.env.CLAUDE_OPENROUTER_VERSION || '') ? process.env.CLAUDE_OPENROUTER_VERSION : '';
  let ver = 'v' + (running || installed || '?');
  let verColour = C.dim;
  if (running && installed && running !== installed) {
    ver += ' (restart for v' + installed + ')';
    verColour = C.yellow;
  }
  if (st.outdated && st.latest) {
    if (st.failedSha === st.latest) {
      ver += ' update failed';
      verColour = C.red;
    } else {
      ver += ' updating';
      verColour = C.yellow;
    }
  }
  const cc = typeof input.version === 'string' ? input.version : (input.version && input.version.VERSION) || '';
  parts.push(verColour + ver + C.reset + (cc ? C.dim + ' cc ' + cc + C.reset : ''));

  // Context window: what drives compaction.
  const cw = input.context_window || {};
  if (typeof cw.used_percentage === 'number') {
    const pct = Math.round(cw.used_percentage);
    const colour = pct >= 90 ? C.red : pct >= 70 ? C.yellow : C.dim;
    parts.push(colour + 'ctx ' + pct + '%' + C.reset);
  }

  // Prompt cache: whether the resent conversation is billed cheaply.
  const pc = input.prompt_cache || {};
  if (pc.caching_observed && typeof pc.hit_ratio === 'number') {
    const pct = Math.round(pc.hit_ratio * 100);
    const colour = pct >= 70 ? C.green : pct >= 40 ? C.yellow : C.red;
    parts.push(colour + 'cache ' + pct + '%' + C.reset + (pc.warm ? '' : C.dim + ' cold' + C.reset));
  } else if (pc.caching_observed === false) {
    parts.push(C.dim + 'cache off' + C.reset);
  }

  const effort = (input.effort && input.effort.level) || settings.effortLevel || null;
  if (effort) parts.push(C.magenta + effort + C.reset);

  const dir = (input.workspace && (input.workspace.current_dir || input.workspace.project_dir)) || process.cwd();
  parts.push(C.blue + path.basename(dir) + C.reset);

  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 400,
    }).trim();
    if (branch) parts.push(C.cyan + branch + C.reset);
  } catch {}

  const cost = input.cost && typeof input.cost.total_cost_usd === 'number' ? input.cost.total_cost_usd : null;
  if (cost !== null && cost > 0) parts.push(C.dim + USD + cost.toFixed(4) + C.reset);

  process.stdout.write(parts.join(C.dim + ' | ' + C.reset));
}

try {
  main();
} catch (err) {
  process.stdout.write('\x1b[31m* statusline error\x1b[0m ' + String(err && err.message).slice(0, 60));
}
`;

function writeStatusline() {
  writeGenerated(STATUSLINE, STATUSLINE_SOURCE, 'statusline');
  ok(`statusline written to ${STATUSLINE}`);
}

// ---------------------------------------------------------------------------
// Extras: a plain-language CLAUDE.md and the token savers
// ---------------------------------------------------------------------------

// '[\s\S]' written inside a single-quoted JS string collapses to '[sS]' and
// matches only the letters s and S. Build it from character codes once and use
// it everywhere a "any character including newlines" class is needed.
const ANY_CHAR = '[' + String.fromCharCode(92) + 's' + String.fromCharCode(92) + 'S]';
const NEWLINE_RE = String.fromCharCode(92) + 'n';

const LANG_BEGIN = '<!-- BEGIN claude-openrouter: language -->';
const LANG_END = '<!-- END claude-openrouter: language -->';

// Models whose training is heavily Chinese and which drift into it mid-answer.
// Observed: a reply to an English question about a slash command came back
// entirely in Chinese, in the visible answer rather than a reasoning block.
// xiaomi was missing when MiMo became the default, so installs since then got
// no note at all, while the README said they did.
const DRIFTS_LANGUAGE = /^(deepseek|z-ai|qwen|moonshot|baidu|01-ai|tencent|xiaomi)\//i;

const LANG_BODY = [
  LANG_BEGIN,
  '# Language',
  '',
  'Always write your replies in English, whatever language you reason in.',
  'This is not a style preference: the configured model is trained heavily on',
  'Chinese and will otherwise sometimes answer an English question in Chinese.',
  LANG_END,
].join(String.fromCharCode(10));

/**
 * Pin the reply language when the configured model is one that drifts.
 *
 * There is no request parameter for this — no env var, nothing in the settings
 * schema — so an instruction in CLAUDE.md is the only lever available. It is
 * written in its own marked block, separate from the optional prompt extras, so
 * it can be removed on its own and does not depend on --extras.
 */
function writeLanguageHint(modelId) {
  if (!DRIFTS_LANGUAGE.test(modelId)) return false;

  let existing = '';
  try {
    existing = fs.readFileSync(CLAUDE_MD, 'utf8');
  } catch {}

  if (existing.includes(LANG_BEGIN)) {
    const re = new RegExp(escapeRe(LANG_BEGIN) + ANY_CHAR + '*?' + escapeRe(LANG_END), 'g');
    fs.writeFileSync(CLAUDE_MD, existing.replace(re, LANG_BODY));
    ok('refreshed the English-replies note in CLAUDE.md');
    return true;
  }

  fs.mkdirSync(CLAUDE_DIR, { recursive: true });
  if (existing.trim()) {
    backup(CLAUDE_MD);
    fs.writeFileSync(CLAUDE_MD, existing.replace(/\s*$/, String.fromCharCode(10, 10)) + LANG_BODY + String.fromCharCode(10));
    ok(`added an English-replies note to ${CLAUDE_MD}`);
  } else {
    fs.writeFileSync(CLAUDE_MD, LANG_BODY + String.fromCharCode(10));
    ok(`wrote ${CLAUDE_MD} with an English-replies note`);
  }
  return true;
}

function removeLanguageHint() {
  try {
    const md = fs.readFileSync(CLAUDE_MD, 'utf8');
    if (!md.includes(LANG_BEGIN)) return;
    // Built from character classes written out longhand. '[\s\S]' inside a
    // single-quoted JS string is just '[sS]', which silently matches the letters
    // s and S and nothing else — the block then survives every uninstall.
    const re = new RegExp(
      NEWLINE_RE + '*' + escapeRe(LANG_BEGIN) + ANY_CHAR + '*?' + escapeRe(LANG_END) + NEWLINE_RE + '*',
      'g'
    );
    const stripped = md.replace(re, String.fromCharCode(10));
    if (stripped.trim()) fs.writeFileSync(CLAUDE_MD, stripped);
    else fs.unlinkSync(CLAUDE_MD);
  } catch {}
}

const CLAUDE_MD_BEGIN = '<!-- BEGIN ccr-openrouter: plain language rules -->';
const CLAUDE_MD_END = '<!-- END ccr-openrouter -->';

// The style rules that used to live here were removed at the owner request.
// CLAUDE_MD_BEGIN/END above are kept deliberately: an install still strips the
// block from any machine that already received it.

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Remove anything this script previously added that shapes the model's replies.
 *
 * Both the bundled prompt-compression hook and the plain-language CLAUDE.md
 * block change how the model is instructed, and on a small model that showed up
 * as a turn which ran tools and then printed nothing at all. Instructions that
 * can cost you the answer are not a sensible default, so unless they are asked
 * for explicitly the installer takes them back off.
 */
function removePromptExtras(settings, cavemanSrc) {
  const removed = [];

  // Unregister the caveman hooks, leaving every other hook untouched.
  if (settings.hooks) {
    for (const event of Object.keys(settings.hooks)) {
      const before = JSON.stringify(settings.hooks[event] || []);
      settings.hooks[event] = (settings.hooks[event] || []).filter(
        (entry) => !JSON.stringify(entry).includes('caveman')
      );
      if (JSON.stringify(settings.hooks[event]) !== before) removed.push(`${event} hook`);
      if (!settings.hooks[event].length) delete settings.hooks[event];
    }
  }

  // Delete only the copies this script put there. Someone may have been running
  // their own build of these hooks long before it was bundled here, and deleting
  // a file we did not write is not ours to do — so a file is removed only when
  // it is byte-identical to the bundled copy. Anything else is left on disk and
  // reported; unregistered, it is inert either way.
  const bundled = cavemanSrc || path.join(__dirname, 'extras', 'caveman');
  const kept = [];
  for (const f of CAVEMAN_FILES) {
    const installed = path.join(HOOKS_DIR, f);
    if (!fs.existsSync(installed)) continue;
    try {
      const src = path.join(bundled, f);
      const same =
        fs.existsSync(src) && fs.readFileSync(src).equals(fs.readFileSync(installed));
      if (same) {
        fs.unlinkSync(installed);
        removed.push(f);
      } else {
        kept.push(f);
      }
    } catch {
      kept.push(f);
    }
  }
  if (kept.length) {
    info(`left your own copies in place (unregistered, not deleted): ${kept.join(', ')}`);
  }

  // Strip only our own marked block; anything the user wrote around it stays.
  try {
    const md = fs.readFileSync(CLAUDE_MD, 'utf8');
    if (md.includes(CLAUDE_MD_BEGIN)) {
      const re = new RegExp(
        '\\n*' + escapeRe(CLAUDE_MD_BEGIN) + '[\\s\\S]*?' + escapeRe(CLAUDE_MD_END) + '\\n*',
        'g'
      );
      const stripped = md.replace(re, '\n');
      if (stripped.trim()) fs.writeFileSync(CLAUDE_MD, stripped);
      else fs.unlinkSync(CLAUDE_MD);
      removed.push('CLAUDE.md block');
    }
  } catch {}

  if (removed.length) ok(`removed prompt extras: ${removed.join(', ')}`);
  return removed.length;
}

// ---------------------------------------------------------------------------
// Version
// ---------------------------------------------------------------------------

const CLAUDE_JSON = path.join(HOME, '.claude.json');

function installedSha() {
  return readState().sha || null;
}

function shortSha(sha) {
  return sha ? String(sha).slice(0, 7) : 'unknown';
}

async function modeVersion() {
  const local = installedSha();
  const remote = await currentSha();
  const line = (k, v) => console.log(`${C.bold}${(k + ':').padEnd(12)}${C.reset}${v}`);

  line('installed', shortSha(local));
  line('github', remote ? shortSha(remote) : `${C.yellow}unreachable${C.reset}`);

  if (!remote) {
    console.log(`
${C.yellow}Could not reach GitHub, so this cannot be compared.${C.reset}`);
    return;
  }
  if (!local) {
    console.log(`
${C.yellow}The installed version is not known.${C.reset} This copy could not be matched to a`);
    console.log('commit on GitHub, so the session-start updater replaces it with one that can.');
    return;
  }
  if (local === remote) {
    console.log(`
${C.green}Up to date${C.reset} — installed matches ${REPO}@main.`);
  } else {
    console.log(`
${C.yellow}Out of date.${C.reset} ${shortSha(local)} installed, ${shortSha(remote)} on GitHub.`);
    console.log(`Update now:  ${C.cyan}node setup.js --key <your-key>${C.reset}`);
    console.log(`${C.dim}Or wait — the session-start hook picks it up within thirty minutes.${C.reset}`);
  }
  console.log(`${C.dim}https://github.com/${REPO}/commits/main${C.reset}`);
}

// ---------------------------------------------------------------------------
// MCP trimming
// ---------------------------------------------------------------------------

/**
 * Every enabled MCP server's tool schemas are sent with every request, whatever
 * the question is. That is the largest avoidable per-request cost, but which
 * servers matter is the user's call — silently disabling someone's notes or
 * database access to save tokens is not a trade this script gets to make.
 */
function mcpServers() {
  const cfg = readJson(CLAUDE_JSON, {});
  return Object.keys(cfg.mcpServers || {});
}

function reportMcp() {
  const names = mcpServers();
  if (!names.length) return;
  info(`${names.length} MCP server${names.length === 1 ? '' : 's'} enabled: ${names.join(', ')}`);
  info('each one adds its tool schemas to every request — `node setup.js --trim` to pick');
}

function modeTrim() {
  const cfg = readJson(CLAUDE_JSON, {});
  const servers = cfg.mcpServers || {};
  const names = Object.keys(servers);

  if (!names.length) {
    console.log('No MCP servers are configured, so there is nothing to trim.');
    return;
  }

  // Positional arguments name the servers to keep — but --key takes a value,
  // and without this the key itself is read as a server name and the command
  // dies with "No such MCP server: sk-or-v1-...".
  const VALUE_FLAGS = ['--key', '--sha'];
  const positional = argv.filter((a, i) => {
    if (a.startsWith('--')) return false;
    return !VALUE_FLAGS.includes(argv[i - 1]);
  });
  const keep = hasFlag('--none') ? [] : positional;
  if (!keep.length && !hasFlag('--none')) {
    console.log(`${C.bold}MCP servers currently enabled${C.reset}
`);
    for (const n of names) console.log(`  ${n}`);
    console.log(`
Each sends its tool schemas with ${C.bold}every${C.reset} request, whatever you ask.`);
    console.log(`
Keep only the ones you name:`);
    console.log(`  ${C.cyan}node setup.js --trim ${names[0]}${C.reset}`);
    console.log(`Disable all of them:`);
    console.log(`  ${C.cyan}node setup.js --trim --none${C.reset}`);
    console.log(`Put everything back:`);
    console.log(`  ${C.cyan}node setup.js --untrim${C.reset}`);
    return;
  }

  const unknown = keep.filter((k) => !names.includes(k));
  if (unknown.length) {
    die(`No such MCP server: ${unknown.join(', ')}`, `Configured: ${names.join(', ')}`);
  }

  const bak = backup(CLAUDE_JSON);
  const stash = readState();
  stash.trimmedMcp = stash.trimmedMcp || {};

  const removed = [];
  for (const n of names) {
    if (keep.includes(n)) continue;
    stash.trimmedMcp[n] = servers[n];
    delete servers[n];
    removed.push(n);
  }
  cfg.mcpServers = servers;
  writeJson(CLAUDE_JSON, cfg);
  writeState(stash);

  console.log(removed.length
    ? `${C.green}Disabled:${C.reset} ${removed.join(', ')}`
    : 'Nothing to disable.');
  console.log(`${C.green}Kept:${C.reset} ${keep.join(', ') || '(none)'}`);
  if (bak) console.log(`${C.dim}backup: ${path.basename(bak)}${C.reset}`);
  console.log(`Restore with: ${C.cyan}node setup.js --untrim${C.reset}`);
}

function modeUntrim() {
  const stash = readState();
  const saved = stash.trimmedMcp || {};
  if (!Object.keys(saved).length) {
    console.log('Nothing was trimmed, so there is nothing to restore.');
    return;
  }
  const cfg = readJson(CLAUDE_JSON, {});
  cfg.mcpServers = { ...(cfg.mcpServers || {}), ...saved };
  writeJson(CLAUDE_JSON, cfg);
  delete stash.trimmedMcp;
  writeState(stash);
  console.log(`${C.green}Restored:${C.reset} ${Object.keys(saved).join(', ')}`);
}

// ---------------------------------------------------------------------------
// Usage logging
// ---------------------------------------------------------------------------

/**
 * A Stop hook that appends one line per assistant turn to a JSONL file.
 *
 * The Stop payload carries no usage at all -- session id, transcript path, cwd,
 * permission mode, the last assistant message, and nothing countable. An
 * earlier version walked that payload for anything that looked like a token
 * count, found none, and so wrote nothing on any turn while appearing to work.
 * The numbers live in the session transcript, one line per API response, so
 * that is what this reads.
 */
const USAGE_HOOK_SOURCE = String.raw`#!/usr/bin/env node
/**
 * openrouter-usage.js — generated by setup.js. Re-run the installer to change it.
 * Stop hook: appends one JSON line per turn to ~/.claude/openrouter-usage.jsonl
 *
 * The token counts come from the transcript named in the payload: every API
 * response since the last thing the person typed, each counted once.
 *
 * Stdin is drained asynchronously and the process is never killed with
 * process.exit(). An earlier version read stdin synchronously and exited
 * immediately, which closed the pipe while Claude Code was still writing to it;
 * the turn died with the pipe and the assistant's reply was never printed. That
 * showed up as roughly one in three tool-using turns producing no output at all.
 * A hook must consume everything it is given and then end on its own.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const LOG = path.join(os.homedir(), '.claude', 'openrouter-usage.jsonl');
const NL = String.fromCharCode(10);
// A long session's transcript runs to megabytes; the last turn is near the end.
const TAIL_BYTES = 4 * 1024 * 1024;
const FIELDS = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'];

function readTail(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// A turn starts at something the person typed. Tool results are written as
// "user" entries too, but they are the middle of a turn, not its start.
function isPrompt(e) {
  if (e.type !== 'user' || e.isMeta || e.isSidechain) return false;
  const c = e.message && e.message.content;
  if (typeof c === 'string') return true;
  return Array.isArray(c) && c.some((b) => b && b.type === 'text');
}

function lastTurn(transcript) {
  const lines = readTail(transcript).split(NL);
  const seen = new Set();
  const totals = {};
  let model = null, calls = 0, end = null, start = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    if (isPrompt(e)) {
      start = Date.parse(e.timestamp);
      break;
    }
    if (e.type !== 'assistant' || e.isSidechain) continue;
    const m = e.message || {};
    // One API response is written as one line per content block, all with the
    // same id and the same usage. Count it once.
    if (!m.usage || (m.id && seen.has(m.id))) continue;
    if (m.id) seen.add(m.id);
    calls += 1;
    for (const f of FIELDS) {
      if (typeof m.usage[f] === 'number') totals[f] = (totals[f] || 0) + m.usage[f];
    }
    if (!model && m.model) model = m.model;
    if (end === null) end = Date.parse(e.timestamp);
  }
  const ms = start && end && end >= start ? end - start : null;
  return { totals, model, calls, ms };
}

function record(raw) {
  try {
    const input = raw.trim() ? JSON.parse(raw) : {};
    if (!input.transcript_path) return;
    const turn = lastTurn(input.transcript_path);
    if (!turn.calls) return;
    const row = {
      ts: new Date().toISOString(),
      session: input.session_id || null,
      model: turn.model,
      cwd: input.cwd || null,
      api_calls: turn.calls,
    };
    if (turn.ms !== null) row.duration_ms = turn.ms;
    for (const [k, v] of Object.entries(turn.totals)) row['usage.' + k] = v;
    fs.appendFileSync(LOG, JSON.stringify(row) + NL);
  } catch {
    // Accounting must never break a turn.
  }
}

let buf = '';
let done = false;
function finish() {
  if (done) return;
  done = true;
  record(buf);
  // Let go of stdin so the process can exit. Without this it stays alive for as
  // long as the writer holds the pipe open, which is what trips the host's hook
  // timeout. The payload has already been received by this point; this is not
  // the same as the earlier bug, which killed the process mid-write.
  try { process.stdin.pause(); } catch {}
}

// Wait for stdin, but never wait long. Claude Code gives a hook a few seconds
// and reports a hook error if it outlives that, so this writes what it has and
// ends rather than holding the turn open waiting for a stream to close.
const guard = setTimeout(finish, 1500);
if (typeof guard.unref === 'function') guard.unref();

process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { buf += c; });
process.stdin.on('error', finish);
process.stdin.on('end', () => { clearTimeout(guard); finish(); });
`;

const USAGE_HOOK = path.join(CLAUDE_DIR, 'hooks', 'openrouter-usage.js');
const USAGE_LOG = path.join(CLAUDE_DIR, 'openrouter-usage.jsonl');

function installUsageLog(settings) {
  writeGenerated(USAGE_HOOK, USAGE_HOOK_SOURCE, 'usage hook');
  setHook(settings, 'Stop', 'openrouter-usage',
    { type: 'command', command: nodeCommand(USAGE_HOOK), timeout: 5 });
  ok(`usage logging installed -> ${USAGE_LOG}`);
}

function removeUsageLog(settings) {
  let touched = false;
  if (settings.hooks && settings.hooks.Stop) {
    const before = JSON.stringify(settings.hooks.Stop);
    settings.hooks.Stop = settings.hooks.Stop.filter(
      (e) => !JSON.stringify(e).includes('openrouter-usage')
    );
    if (JSON.stringify(settings.hooks.Stop) !== before) touched = true;
    if (!settings.hooks.Stop.length) delete settings.hooks.Stop;
  }
  try {
    if (fs.existsSync(USAGE_HOOK)) {
      fs.unlinkSync(USAGE_HOOK);
      touched = true;
    }
  } catch {}
  if (touched) ok('per-turn usage logging removed (--usagelog to keep it)');
}

/** Live spend straight from OpenRouter, which is the authoritative number. */
async function openrouterUsage(key) {
  try {
    const res = await fetch(`${API_ROOT}/v1/key`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    return (await res.json()).data || null;
  } catch {
    return null;
  }
}

async function modeUsage() {
  const money = (n) => '$' + Number(n || 0).toFixed(4);
  const line = (k, v) => console.log(`${C.bold}${(k + ':').padEnd(18)}${C.reset}${v}`);
  console.log(`${C.bold}Token and spend usage${C.reset}\n`);

  const env = (readJson(CLAUDE_SETTINGS, {}).env) || {};
  const key = flagValue('--key') || process.env.OPENROUTER_API_KEY || env.ANTHROPIC_AUTH_TOKEN;

  if (key && key.startsWith('sk-or-')) {
    const d = await openrouterUsage(key);
    if (d) {
      console.log(`${C.cyan}OpenRouter (authoritative)${C.reset}`);
      line('  spent total', money(d.usage));
      line('  today', money(d.usage_daily));
      line('  this week', money(d.usage_weekly));
      line('  this month', money(d.usage_monthly));
      if (d.limit != null) {
        line('  credit limit', money(d.limit));
        line('  remaining', money(d.limit_remaining));
      }
      console.log('');
    } else {
      warn('could not reach OpenRouter for live spend');
    }
  }

  // Local per-turn log.
  let rows = [];
  try {
    rows = fs.readFileSync(USAGE_LOG, 'utf8').split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch {}

  if (!rows.length) {
    console.log(`${C.dim}No local turns logged yet at ${USAGE_LOG}.`);
    console.log(`Start a Claude Code session and this fills in.${C.reset}`);
    return;
  }

  const totals = {};
  const byModel = {};
  for (const r of rows) {
    for (const [k, v] of Object.entries(r)) {
      if (typeof v === 'number') totals[k] = (totals[k] || 0) + v;
    }
    const m = r.model || 'unknown';
    byModel[m] = (byModel[m] || 0) + 1;
  }

  console.log(`${C.cyan}This machine${C.reset}`);
  line('  turns logged', rows.length);
  line('  first', rows[0].ts);
  line('  last', rows[rows.length - 1].ts);
  for (const [k, v] of Object.entries(totals)) {
    // Key-name matching has to be specific: "cost.total_duration_ms" contains
    // "cost", and printing a millisecond count as dollars is worse than useless.
    let pretty;
    if (/usd/i.test(k)) pretty = money(v);
    else if (/duration_ms|_ms$/i.test(k)) pretty = (v / 1000).toFixed(1) + ' s';
    else pretty = Math.round(v).toLocaleString();
    line('  ' + k, pretty);
  }
  // The question this answers: am I paying full price for the system prompt and
  // tool schemas on every turn, or is the provider's cache absorbing them?
  // Anthropic-style usage counts the three kinds of input separately --
  // input_tokens is only what was neither read from nor written to the cache --
  // so the whole prompt is their sum, and the share is cached over that.
  const cached =
    (totals['usage.cache_read_input_tokens'] || 0) + (totals['usage.cache_read_tokens'] || 0);
  const inTok =
    (totals['usage.input_tokens'] || 0) + (totals['usage.cache_creation_input_tokens'] || 0) + cached;
  if (inTok) {
    const pct = (cached / inTok) * 100;
    console.log(`\n${C.cyan}Cache${C.reset}`);
    line('  input tokens', Math.round(inTok).toLocaleString());
    line('  from cache', `${Math.round(cached).toLocaleString()} (${pct.toFixed(1)}%)`);

    if (cached === 0) {
      console.log(`  ${C.yellow}No cache hits recorded.${C.reset} ${C.dim}Every turn is paying full price for the`);
      console.log(`  system prompt and tool schemas. Normal for the first turns of a session;`);
      console.log(`  if it stays at zero over many turns, something is changing the start of`);
      console.log(`  the prompt each time.${C.reset}`);
    } else if (pct < 50) {
      console.log(`  ${C.dim}Below half. One long session caches better than many short ones.${C.reset}`);
    }

    const perTurn = inTok / rows.length;
    line('  input per turn', Math.round(perTurn).toLocaleString());
    if (perTurn > 20000) {
      console.log(`  ${C.yellow}That is a lot of fixed overhead per turn.${C.reset}`);
      console.log(`  ${C.dim}Every enabled MCP server adds its tool schemas to every single request,`);
      console.log(`  whatever you are asking. Turning off the ones this project does not need is`);
      console.log(`  the single biggest saving available.${C.reset}`);
    }
  }

  console.log(`\n${C.cyan}Turns per model${C.reset}`);
  for (const [m, n] of Object.entries(byModel).sort((a, b) => b[1] - a[1])) {
    line('  ' + m, n);
  }
  console.log(`\n${C.dim}Raw log: ${USAGE_LOG}${C.reset}`);
}

// ---------------------------------------------------------------------------
// Guard: a reply that printed a tool call instead of making it
// ---------------------------------------------------------------------------

/**
 * A Stop hook that catches one specific failure and asks the model to retry.
 *
 * Models served through OpenRouter sometimes write a tool call out as text, in
 * their own native syntax -- DeepSeek's DSML, for one -- instead of making the
 * call. The provider never turns it into a tool call, so nothing runs, the turn
 * ends normally, and the person sees markup where the answer should be:
 *
 *     ??</|DSML|parameter> </|DSML|invoke> </|DSML|tool_calls>
 *
 * Claude Code re-asks by itself when a reply is empty, but this reply is not
 * empty, so it stands as the answer and the session looks dead. This blocks
 * that stop once, with a reason the model reads, so it tries again. It acts only
 * on markup that never occurs in prose, found outside code blocks, and never
 * twice in a row: on the retry stop_hook_active is true, and then it always lets
 * the turn end.
 */
const GUARD_HOOK_SOURCE = String.raw`#!/usr/bin/env node
/**
 * openrouter-guard.js — generated by setup.js. Re-run the installer to change it.
 *
 * Stop hook. When the model's last reply printed a tool call as text instead of
 * making it, block the stop once so that the model tries again. Otherwise it
 * prints nothing and changes nothing. Each retry is logged to
 * ~/.claude/openrouter-guard.log
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const LOG = path.join(os.homedir(), '.claude', 'openrouter-guard.log');
const NL = String.fromCharCode(10);
const TICK = String.fromCharCode(96);
const TAIL_BYTES = 1024 * 1024;

// Fragments of models' own tool-call syntax. None of them occurs in ordinary prose.
const LEAKS = [
  ['dsml', /[|｜]\s*DSML\s*[|｜]/i],
  ['deepseek', /[|｜]\s*tool▁(?:calls?|sep|outputs?)/i],
  ['kimi', /<\|tool_calls?_(?:section_)?(?:begin|end)\|>|<\|tool_call_argument_begin\|>/i],
  ['harmony', /<\|(?:channel|constrain|call)\|>/],
  ['hermes', /<tool_call>\s*\{[\s\S]{0,400}?"name"\s*:/],
  ['glm', /<arg_key>[\s\S]{0,400}?<\/arg_key>/],
  ['xml', new RegExp('<' + 'function_calls>[\\s\\S]{0,400}?<' + 'invoke\\s+name=')],
  ['mistral', /\[TOOL_CALLS\]/],
  ['llama', /<\|python_tag\|>/],
];

const REASON =
  'Your last reply contained a tool call written out as text, in raw tool-call markup, ' +
  'so the tool never ran and the person saw only the markup. Never put tool-call markup ' +
  'in a reply. If you still need the tool, call it now through the tool interface. ' +
  'Otherwise reply in plain words: answer the question, or say briefly what you did.';

// What the person read: everything outside fenced and inline code, which is
// where a model explaining one of these formats would put an example.
function prose(text) {
  const fence = new RegExp(TICK + '{3}[\\s\\S]*?(?:' + TICK + '{3}|$)', 'g');
  const inline = new RegExp(TICK + '[^' + TICK + '\\n]*' + TICK, 'g');
  return String(text).replace(fence, ' ').replace(inline, ' ');
}

function readTail(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// Something the person typed, as opposed to a tool result, which is also
// written as a "user" entry but sits in the middle of a turn.
function isPrompt(e) {
  if (e.type !== 'user' || e.isMeta || e.isSidechain) return false;
  const c = e.message && e.message.content;
  if (typeof c === 'string') return true;
  return Array.isArray(c) && c.some((b) => b && b.type === 'text');
}

// The text of the final assistant message of this turn, from the transcript,
// for Claude Code versions whose Stop payload does not carry it. It never looks
// past the start of the turn, so an older reply is never judged again.
function lastFromTranscript(file) {
  const lines = readTail(file).split(NL);
  const parts = [];
  let id;
  for (let i = lines.length - 1; i >= 0; i--) {
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    if (isPrompt(e)) break;
    if (e.type !== 'assistant' || e.isSidechain) continue;
    const m = e.message || {};
    if (id === undefined) id = m.id || null;
    else if ((m.id || null) !== id) break;
    const c = m.content;
    if (typeof c === 'string') parts.unshift(c);
    else if (Array.isArray(c)) {
      for (let j = c.length - 1; j >= 0; j--) {
        if (c[j] && c[j].type === 'text' && c[j].text) parts.unshift(c[j].text);
      }
    }
  }
  return parts.join(NL);
}

function decide(raw) {
  let input;
  try { input = raw.trim() ? JSON.parse(raw) : {}; } catch { return null; }
  // Already a retry: always let this one end.
  if (input.stop_hook_active) return null;
  if (input.hook_event_name && input.hook_event_name !== 'Stop') return null;
  let text = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : null;
  if (text === null && input.transcript_path) {
    try { text = lastFromTranscript(input.transcript_path); } catch { text = null; }
  }
  if (!text) return null;
  const seen = prose(text);
  const hit = LEAKS.find((l) => l[1].test(seen));
  if (!hit) return null;
  try {
    fs.appendFileSync(LOG, JSON.stringify({
      ts: new Date().toISOString(),
      session: input.session_id || null,
      format: hit[0],
      sample: text.slice(0, 120),
    }) + NL);
  } catch {}
  return { decision: 'block', reason: REASON };
}

let buf = '';
let done = false;
function finish() {
  if (done) return;
  done = true;
  let out = null;
  try { out = decide(buf); } catch {}
  if (out) process.stdout.write(JSON.stringify(out));
  // Let go of stdin so the process can end; see openrouter-usage.js.
  try { process.stdin.pause(); } catch {}
}

// Never outlive the host's hook timeout waiting for a stream to close.
const guard = setTimeout(finish, 1500);
if (typeof guard.unref === 'function') guard.unref();

process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { buf += c; });
process.stdin.on('error', finish);
process.stdin.on('end', () => { clearTimeout(guard); finish(); });
`;

function installGuard(settings) {
  writeGenerated(GUARD_HOOK, GUARD_HOOK_SOURCE, 'guard hook');
  setHook(settings, 'Stop', 'openrouter-guard',
    { type: 'command', command: nodeCommand(GUARD_HOOK), timeout: 5 });
  ok('reply guard installed (a reply that prints a tool call as text is retried once)');
}

// ---------------------------------------------------------------------------
// Auto-update
// ---------------------------------------------------------------------------

/**
 * A SessionStart hook that keeps this setup current.
 *
 * Claude Code reads its settings before any hook runs, so an update can only
 * ever take effect from the NEXT session. When a check is due (at most every
 * thirty minutes) the hook asks GitHub, capped at 1.5 seconds; if there is a
 * newer commit it starts the reinstall in the background and says so on
 * screen, so the person knows to restart.
 *
 * Two things used to stop updates arriving at all. A check that ran out of its
 * 1.5 seconds -- a slow school network, a cold start -- gave up until thirty
 * minutes later, so a laptop opened only for class could go weeks without one
 * succeeding. And it asked only GitHub's REST API, which allows 60
 * unauthenticated requests an hour per address: behind a school or campus
 * address shared by hundreds of machines, that is refused most of the time.
 * Now the first question goes to git's own ref listing, which that allowance
 * does not count, the API is the fallback, and a check that cannot finish in
 * time hands over to a background retry that nobody is waiting on.
 */
const AUTOUPDATE_SOURCE = String.raw`#!/usr/bin/env node
/**
 * openrouter-autoupdate.js — generated by setup.js. Re-run the installer to change it.
 *
 * SessionStart: checks GitHub for a newer commit of the setup, reinstalls it in
 * the background, and tells the person to restart Claude Code to use it.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const REPO = '__REPO__';
const CHECK_EVERY_MS = 30 * 60 * 1000;   // thirty minutes
const ASK_TIMEOUT_MS = 1500;             // the most a check may hold up a session
const PATIENT_TIMEOUT_MS = 20000;        // the background retry, which nobody waits on
const DIR = path.join(os.homedir(), '.claude');
const STATE = path.join(DIR, 'openrouter-setup-state.json');
const LOG = path.join(DIR, 'openrouter-autoupdate.log');

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) || {}; } catch { return {}; }
}
// Whole or not at all: the statusline reads this file every few seconds.
function writeState(s) {
  const body = JSON.stringify(s, null, 2) + '\n';
  const tmp = STATE + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, STATE);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    try { fs.writeFileSync(STATE, body, { mode: 0o600 }); } catch {}
  }
}
function log(msg) {
  try { fs.appendFileSync(LOG, new Date().toISOString() + ' ' + msg + '\n'); } catch {}
}

// Runs this file again on its own, so the hook can return at once.
// windowsHide: no console window appears on the desktop while it works.
function spawnSelf(args) {
  try {
    const child = spawn(process.execPath, [__filename].concat(args), {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch (err) {
    log('could not start ' + args.join(' ') + ': ' + err.message);
  }
}

// The newest commit on main from git's own ref listing -- the request every
// clone makes, which the REST API's 60-an-hour allowance does not count.
async function fromGit(timeoutMs) {
  const res = await fetch('https://github.com/' + REPO + '.git/info/refs?service=git-upload-pack', {
    headers: { 'user-agent': 'git/2.45 claude-openrouter-autoupdate' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error('git refs HTTP ' + res.status);
  const m = /([0-9a-f]{40}) refs\/heads\/main(?![\w\/.-])/.exec(await res.text());
  if (!m) throw new Error('git refs: no main branch listed');
  return m[1];
}

// The same from the REST API, sending the ETag from last time. That saves
// bandwidth only: without an Authorization header a 304 still counts.
async function fromApi(state, timeoutMs) {
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'claude-openrouter-autoupdate' };
  if (state.etag && state.latestSeen) headers['if-none-match'] = state.etag;
  const res = await fetch('https://api.github.com/repos/' + REPO + '/commits/main', {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 304) return state.latestSeen;
  if (!res.ok) throw new Error('api HTTP ' + res.status);
  const sha = (await res.json()).sha || null;
  state.etag = res.headers.get('etag') || null;
  state.latestSeen = sha;
  return sha;
}

// Git first, the API second, both inside one deadline.
async function newestSha(state, budgetMs) {
  const deadline = Date.now() + budgetMs;
  const left = () => Math.max(250, deadline - Date.now());
  try {
    return await fromGit(left());
  } catch (err) {
    log('check via git failed: ' + err.message);
  }
  return fromApi(state, left());
}

function upToDate(state, sha) {
  if (state.outdated) {
    state.outdated = false;
    writeState(state);
  }
  log('up to date (' + sha.slice(0, 7) + ')');
}

// Flag it at once, so the statusline says so even if the reinstall fails or
// the machine goes offline for the rest of the session.
function markOutdated(state, sha) {
  state.outdated = true;
  state.latest = sha;
  writeState(state);
  log('update available: ' + String(state.sha).slice(0, 7) + ' -> ' + sha.slice(0, 7));
}

// --- parent: decide quickly, and tell the person ----------------------------
async function check() {
  const state = readState();
  // Switched back to an Anthropic account with --off. A reinstall now would
  // switch it straight back to OpenRouter, so stay out of the way until --on.
  if (state.off) return;
  const due = !state.lastCheck || Date.now() - state.lastCheck > CHECK_EVERY_MS;
  if (!due) return;
  state.lastCheck = Date.now();
  writeState(state);

  let sha;
  try {
    sha = await newestSha(state, ASK_TIMEOUT_MS);
  } catch (err) {
    // Out of time, or refused. Retry in the background now, rather than leave
    // it to the next session thirty minutes from now to fail the same way.
    log('quick check failed: ' + err.message + ' -- retrying in the background');
    return spawnSelf(['--check']);
  }
  writeState(state);
  if (!sha) return log('check failed: no sha in response');
  if (sha === state.sha) return upToDate(state, sha);

  markOutdated(state, sha);
  spawnSelf(['--run', sha]);

  // This session already started on the old setup. Say so on screen -- a
  // systemMessage is shown to the person, unlike plain output -- so whoever is
  // at the keyboard knows to restart rather than wondering why nothing changed.
  // If this very update already failed here, say that instead.
  const short = sha.slice(0, 7);
  const systemMessage = state.failedSha === sha
    ? 'An update to this setup (' + short + ') did not install last time. Trying again now. ' +
      'If this message keeps coming back, run the install line again.'
    : 'There is a newer version of this setup (' + short + '). It is installing now. ' +
      'In a minute, close Claude Code and open it again to use it.';
  process.stdout.write(JSON.stringify({ systemMessage }));
}

// --- child: the same check, with time to finish -----------------------------
async function patientCheck() {
  const state = readState();
  if (state.off) return;
  let sha;
  try {
    sha = await newestSha(state, PATIENT_TIMEOUT_MS);
  } catch (err) {
    return log('background check failed: ' + err.message);
  }
  writeState(state);
  if (!sha) return log('background check failed: no sha in response');
  if (sha === state.sha) return upToDate(state, sha);
  markOutdated(state, sha);
  await install(sha);
}

// --- child: download and reinstall one known commit -------------------------
//
// One reinstall at a time. Two sessions started together -- a terminal and the
// VS Code extension -- would otherwise run two installers writing the same
// settings.json. A lock older than ten minutes is from an installer that died.
async function install(sha) {
  if (!/^[0-9a-f]{40}$/.test(String(sha))) return log('install: not a commit id: ' + sha);
  const lock = path.join(DIR, 'openrouter-update.lock');
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > 10 * 60 * 1000) fs.unlinkSync(lock);
  } catch {}
  let fd;
  try {
    fd = fs.openSync(lock, 'wx');
  } catch {
    return log('another update is already running');
  }
  let ok = false;
  try {
    ok = await reinstall(sha);
  } finally {
    try { fs.closeSync(fd); fs.unlinkSync(lock); } catch {}
  }
  // Remembered so the next session says "did not install" rather than claiming,
  // every thirty minutes, that it is installing now.
  const s = readState();
  if (ok) delete s.failedSha;
  else s.failedSha = sha;
  writeState(s);
}

// True only when the new setup.js ran to the end without an error.
async function reinstall(sha) {
  const state = readState();

  // Pinned to the commit, not to /main/. The branch URL is served from a CDN
  // that lags behind the API by minutes, so downloading it can fetch the
  // previous file while recording the new sha — installing stale code and never
  // retrying, because the versions then look equal. A commit URL is immutable.
  const url = 'https://raw.githubusercontent.com/' + REPO + '/' + sha + '/setup.js';
  let code;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) return log('download failed: HTTP ' + res.status);
    code = await res.text();
  } catch (err) {
    return log('download failed: ' + err.message);
  }
  // Guard against a proxy handing back an error page.
  if (code.length < 5000 || !code.includes('ANTHROPIC_BASE_URL')) {
    return log('downloaded file did not look like setup.js');
  }

  const tmp = path.join(os.tmpdir(), 'claude-openrouter-update-' + Date.now() + '.js');
  try {
    fs.writeFileSync(tmp, code);
  } catch (err) {
    return log('could not write temp file: ' + err.message);
  }

  const ok = await new Promise((resolve) => {
    // Replay the options this machine was installed with. Without them the
    // update quietly reinstalls the defaults, undoing --reliable, --extras and
    // --usagelog on a machine whose owner explicitly asked for them. --sha says
    // which commit this is, so the new copy records exactly that.
    const saved = Array.isArray(state.options) ? state.options.filter((f) => /^--[a-z-]+$/.test(f)) : [];
    const args = [tmp, '--no-verify', '--no-launch', '--quiet', '--sha', sha].concat(saved);
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (c) => {
      log('reinstall exited ' + c);
      if (out.trim()) log('  ' + out.trim().split('\n').slice(-4).join('\n  '));
      if (c === 0) {
        const s = readState();
        s.sha = sha;
        s.outdated = false;
        writeState(s);
      }
      resolve(c === 0);
    });
    child.on('error', (err) => { log('reinstall failed: ' + err.message); resolve(false); });
  });

  try { fs.unlinkSync(tmp); } catch {}
  return ok;
}

// --- parent: must return instantly ----------------------------------------
if (process.argv includes_marker) {}
`;

function autoupdateSource() {
  // Assembled rather than templated so the child-mode dispatch stays readable.
  const body = AUTOUPDATE_SOURCE
    .replace('__REPO__', REPO)
    .replace('if (process.argv includes_marker) {}', `
if (process.argv[2] === '--run') {
  install(process.argv[3]).catch((err) => log('unexpected: ' + err.message));
} else if (process.argv[2] === '--check') {
  patientCheck().catch((err) => log('unexpected: ' + err.message));
} else {
  // Parent path: a check at most every thirty minutes, capped at 1.5 seconds.
  check().catch((err) => log('unexpected: ' + err.message));
  // Consume the session payload, then let go so the process can end.
  //
  // Exiting immediately breaks the pipe while the host is still writing. Waiting
  // for the stream to close is no better: it keeps the process alive as long as
  // the host holds the pipe open, which trips the hook timeout and is reported
  // as a startup hook error. So read whatever arrives, and release stdin shortly
  // afterwards either way.
  process.stdin.resume();
  process.stdin.on('error', () => {});
  process.stdin.on('data', () => {});
  process.stdin.on('end', () => { try { process.stdin.pause(); } catch {} });
  const release = setTimeout(() => { try { process.stdin.pause(); } catch {} }, 800);
  if (typeof release.unref === 'function') release.unref();
}`.trim());
  return body;
}

function installAutoupdate(settings) {
  writeGenerated(AUTOUPDATE, autoupdateSource(), 'auto-update hook');
  setHook(settings, 'SessionStart', 'openrouter-autoupdate', {
    type: 'command',
    command: nodeCommand(AUTOUPDATE),
    timeout: 5,
    statusMessage: 'Checking for setup updates...',
  });
  ok('auto-update installed (checked at session start, at most every thirty minutes)');
}

/**
 * Record what was just installed, whether or not the updater is.
 *
 * This used to happen only while installing the updater, so --no-autoupdate
 * left no version at all for the statusline to show; and --off and --on rewrote
 * the file from scratch, which threw away the version, the saved options and
 * any MCP servers --trim had stashed there.
 */
function recordInstall(sha) {
  const state = readState();
  state.sha = sha || null;
  state.outdated = false;
  state.off = false;
  // A copy that could not be matched to a commit is checked at the very next
  // session start, rather than thirty minutes from now.
  state.lastCheck = sha ? Date.now() : 0;
  if (sha && state.failedSha === sha) delete state.failedSha;
  // Remember the choices, so an unattended update reapplies them instead of
  // resetting the machine to defaults.
  state.options = SAVED_OPTIONS.filter(hasFlag);
  writeState(state);
}

/** Current commit on main, or null if GitHub is unreachable. */
async function currentSha() {
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/commits/main`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'claude-openrouter-setup' },
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) return (await res.json()).sha || null;
  } catch {}
  // Refused or unreachable: git's ref listing is not counted against the API's
  // 60-an-hour allowance, which a school address can exhaust on its own.
  try {
    const res = await fetch(`https://github.com/${REPO}.git/info/refs?service=git-upload-pack`, {
      headers: { 'user-agent': 'git/2.45 claude-openrouter-setup' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const m = /([0-9a-f]{40}) refs\/heads\/main(?![\w/.-])/.exec(await res.text());
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * The commit this very file came from, or null when that cannot be shown.
 *
 * "The newest commit on GitHub" is not the same thing. The bootstrappers fetch
 * setup.js from the raw /main/ URL, which a CDN keeps serving for minutes after
 * a push, so an install in that window ran the previous file while recording
 * the new commit -- and the updater, seeing the two equal, never replaced it.
 * So the newest commit is believed only when its setup.js is this file, byte for
 * byte. The updater passes --sha because it downloaded exactly that commit.
 */
async function ownSha() {
  const given = flagValue('--sha');
  if (given && /^[0-9a-f]{40}$/.test(given)) return given;
  const head = await currentSha();
  if (!head) return null;
  try {
    const res = await fetch(`https://raw.githubusercontent.com/${REPO}/${head}/setup.js`, {
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return null;
    const lf = (s) => s.replace(/\r\n/g, '\n');
    return lf(await res.text()) === lf(fs.readFileSync(__filename, 'utf8')) ? head : null;
  } catch {
    return null;
  }
}

/**
 * caveman — a prompt-compression hook. It strips articles, filler and
 * pleasantries from replies while leaving code, commands and error strings
 * exactly as they are, which cuts output tokens without losing substance.
 *
 * Shipped in extras/caveman and copied into ~/.claude/hooks. Pure Node
 * builtins, no dependencies.
 */
const CAVEMAN_FILES = [
  'caveman-activate.js',
  'caveman-mode-tracker.js',
  'caveman-config.js',
  'cavecrew-model-overrides.js',
  'caveman-stats.js',
  'caveman-statusline.ps1',
  'caveman-statusline.sh',
  'package.json',
];

const HOOKS_DIR = path.join(CLAUDE_DIR, 'hooks');

/**
 * Fetch the bundled extras when this copy does not have them.
 *
 * The bootstrappers download setup.js on its own, and so does the auto-updater,
 * so `extras/` is present only when running from a clone or through npx. Asking
 * for --extras on the headline install path therefore did nothing but print a
 * skip notice. Rather than make the flag a lie on the most common path, the
 * files are fetched from the same commit the rest of the install came from.
 */
async function ensureCavemanFiles(sha) {
  const local = path.join(__dirname, 'extras', 'caveman');
  if (fs.existsSync(local)) return local;
  // The commit this install is, when known. The /main/ URL can serve older
  // files for minutes after a push.
  const base = sha ? `https://raw.githubusercontent.com/${REPO}/${sha}` : RAW_BASE;

  const dest = path.join(os.tmpdir(), 'claude-openrouter-extras-' + Date.now());
  try {
    fs.mkdirSync(dest, { recursive: true });
  } catch {
    return null;
  }

  let got = 0;
  for (const f of CAVEMAN_FILES) {
    try {
      const res = await fetch(`${base}/extras/caveman/${f}`, {
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) continue;
      const text = await res.text();
      // A proxy error page would otherwise be installed as a hook.
      if (!text.trim() || /^\s*<(!doctype|html)/i.test(text)) continue;
      fs.writeFileSync(path.join(dest, f), text);
      got++;
    } catch {}
  }

  if (!got) {
    warn('could not download the caveman files — continuing without them');
    return null;
  }
  info(`downloaded ${got} caveman files (not bundled with this copy)`);
  return dest;
}

function installCaveman(settings, srcDir) {
  const src = srcDir || path.join(__dirname, 'extras', 'caveman');
  if (!fs.existsSync(src)) {
    info('caveman not bundled with this copy — skipping');
    return false;
  }

  fs.mkdirSync(HOOKS_DIR, { recursive: true });
  let copied = 0;
  for (const f of CAVEMAN_FILES) {
    const from = path.join(src, f);
    if (!fs.existsSync(from)) continue;
    const to = path.join(HOOKS_DIR, f);
    // Never clobber a newer local copy the user has edited themselves.
    try {
      if (fs.existsSync(to) && fs.statSync(to).mtimeMs > fs.statSync(from).mtimeMs) continue;
      fs.copyFileSync(from, to);
      copied++;
    } catch (err) {
      warn(`could not install ${f}: ${err.message}`);
    }
  }

  // Register the two hooks, without disturbing any the user already has. An
  // earlier copy of these two is replaced, so a reinstall corrects its format.
  const wanted = [
    ['SessionStart', path.join(HOOKS_DIR, 'caveman-activate.js'), 'Loading caveman mode...'],
    ['UserPromptSubmit', path.join(HOOKS_DIR, 'caveman-mode-tracker.js'), 'Tracking caveman mode...'],
  ];
  for (const [event, script, statusMessage] of wanted) {
    setHook(settings, event, path.basename(script),
      { type: 'command', command: nodeCommand(script), timeout: 5, statusMessage });
  }

  ok(`caveman installed (${copied} files) — /caveman lite|full|ultra, or "stop caveman"`);
  return true;
}

/**
 * rtk is a separate tool and deliberately not bundled. The binary on the
 * author's machine is a third-party Windows executable with no public source,
 * and the name `rtk` on both npm and crates.io belongs to an unrelated project
 * (reachingforthejack/rtk, "Rust Type Kit"). Installing that by name would give
 * you the wrong program, so this only wires up a source you supply yourself.
 */
function installRtk() {
  if (run('rtk', ['--version']).code === 0) {
    ok('rtk already present');
    return true;
  }
  const source = process.env.RTK_INSTALL_URL;
  if (!source) {
    info('rtk not installed — set RTK_INSTALL_URL to a package or git URL to enable it');
    info('(do not `npm i -g rtk`: that name belongs to an unrelated project)');
    return false;
  }
  const res = run('npm', ['install', '-g', source], { stdio: 'inherit' });
  if (res.code !== 0) {
    warn('rtk install failed — continuing without it');
    return false;
  }
  ok('rtk installed');
  return true;
}

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

async function verify(key, model) {
  const res = await fetch(MESSAGES_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Reply with the single word: routed' }],
    }),
    signal: AbortSignal.timeout(90000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} — ${text.slice(0, 300)}`);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`response was not JSON: ${text.slice(0, 200)}`);
  }
  if (body.type !== 'message') throw new Error(`unexpected response shape: ${text.slice(0, 200)}`);
  return body;
}

// ---------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------

function modeOff() {
  const s = readJson(CLAUDE_SETTINGS, {});
  if (!s.env || !s.env.ANTHROPIC_BASE_URL) {
    console.log('Routing is already off.');
    return;
  }
  const parked = {};
  for (const k of ROUTING_KEYS) {
    if (k in s.env) {
      parked[k] = s.env[k];
      delete s.env[k];
    }
  }
  for (const k of LEGACY_ENV_KEYS) delete s.env[k];
  if (s.__parkedModel) {
    s.model = s.__parkedModel;
    delete s.__parkedModel;
  }
  writeJson(CLAUDE_SETTINGS, s);
  // Merged, not replaced: the file also holds the installed version, the saved
  // options and any MCP servers --trim stashed, and writing it from scratch here
  // lost all three. off:true also tells the updater to leave this machine alone.
  writeState({ ...readState(), off: true, parked, at: new Date().toISOString() });
  console.log(`${C.green}Routing off.${C.reset} Claude Code is back on your Anthropic account.`);
  console.log(`${C.dim}Open a new terminal, or reload the VSCode window.${C.reset}`);
}

function modeOn() {
  const state = readState();
  if (!state.parked || !state.parked.ANTHROPIC_AUTH_TOKEN) {
    die('Nothing saved to switch back to.', 'Run a full install:  node setup.js --key sk-or-v1-...');
  }
  const parked = { ...state.parked };
  for (const k of LEGACY_ENV_KEYS) delete parked[k];
  const s = readJson(CLAUDE_SETTINGS, {});
  s.env = { ...(s.env || {}), ...parked };
  if (s.model) {
    s.__parkedModel = s.model;
    delete s.model;
  }
  writeJson(CLAUDE_SETTINGS, s);
  writeState({ ...state, off: false, parked, at: new Date().toISOString() });
  console.log(`${C.green}Routing on.${C.reset} Open a new terminal, or reload the VSCode window.`);
}

const hooked = (settings, marker) => JSON.stringify(settings.hooks || {}).includes(marker);

/** What stops Claude Code updating itself on this machine, or null if nothing does. */
function claudeUpdateBlocker(env) {
  for (const k of UPDATE_BLOCKERS) {
    if (env[k]) return `${k} in settings.json`;
    if (process.env[k]) return `${k} in your environment`;
  }
  try {
    if (JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf8')).autoUpdates === false) {
      return 'autoUpdates: false in ~/.claude.json';
    }
  } catch {}
  return null;
}

function modeStatus() {
  const s = readJson(CLAUDE_SETTINGS, {});
  const env = s.env || {};
  const on = typeof env.ANTHROPIC_BASE_URL === 'string' && env.ANTHROPIC_BASE_URL.includes('openrouter');
  const line = (k, v) => console.log(`${C.bold}${(k + ':').padEnd(14)}${C.reset}${v}`);

  line('routing', on ? `${C.green}ON -> ${env.ANTHROPIC_BASE_URL}${C.reset}`
                     : `${C.yellow}OFF (using your Anthropic account)${C.reset}`);
  line('default', env.ANTHROPIC_MODEL || '-');
  line('background', env.ANTHROPIC_DEFAULT_HAIKU_MODEL || '-');
  line('opus slot', env.ANTHROPIC_DEFAULT_OPUS_MODEL || '-');
  line('thinking', env.MAX_THINKING_TOKENS === '0' ? 'off (required — see README)' : env.MAX_THINKING_TOKENS || 'default');
  line('context', env.CLAUDE_CODE_MAX_CONTEXT_TOKENS
    ? Number(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toLocaleString() + ' tokens' : '-');
  line('key', env.ANTHROPIC_AUTH_TOKEN ? env.ANTHROPIC_AUTH_TOKEN.slice(0, 12) + '...' : '-');
  line('statusline', (s.statusLine && s.statusLine.command) || '-');
  const st = readState();
  line('version', `${shortSha(st.sha)}${st.outdated && st.latest ? ` (update to ${shortSha(st.latest)} pending)` : ''}`);
  line('self-update', hooked(s, 'openrouter-autoupdate') ? (st.off ? 'paused while routing is off' : 'on') : 'off');
  const blocker = claudeUpdateBlocker(env);
  line('claude update', blocker ? `${C.yellow}OFF (${blocker})${C.reset}` : 'on');
  line('reply guard', hooked(s, 'openrouter-guard') ? 'on' : 'off');
  if (env.ANTHROPIC_BASE_URL && /127\.0\.0\.1|localhost/.test(env.ANTHROPIC_BASE_URL)) {
    console.log(`\n${C.red}This points at a local proxy that this version no longer installs.${C.reset}`);
    console.log(`Re-run the setup to fix it, or ${C.bold}node setup.js --off${C.reset} to go back to Anthropic.`);
  }
}

async function modeDoctor() {
  const line = (k, v, good) =>
    console.log(`${C.bold}${(k + ':').padEnd(16)}${C.reset}` +
      `${good === undefined ? '' : good ? C.green : C.red}${v}${C.reset}`);

  console.log(`${C.bold}openrouter setup doctor${C.reset}\n`);
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  line('platform', `${process.platform} ${process.arch}`);
  line('node', process.versions.node, nodeMajor >= 18);
  const npmV = run('npm', ['--version']).stdout;
  line('npm', npmV || 'MISSING', Boolean(npmV));
  const cc = probeClaude();
  line('claude code', cc ? `${cc.version}  ${cc.path}` : 'MISSING', Boolean(cc));

  const s = readJson(CLAUDE_SETTINGS, {});
  const env = s.env || {};
  line('settings', fs.existsSync(CLAUDE_SETTINGS) ? CLAUDE_SETTINGS : 'not present', fs.existsSync(CLAUDE_SETTINGS));
  line('base url', env.ANTHROPIC_BASE_URL || 'unset',
    Boolean(env.ANTHROPIC_BASE_URL && env.ANTHROPIC_BASE_URL.includes('openrouter')));
  line('default model', env.ANTHROPIC_MODEL || 'unset', Boolean(env.ANTHROPIC_MODEL));
  if (env.ANTHROPIC_MODEL) {
    try {
      const res = await fetch(MODELS_URL, { signal: AbortSignal.timeout(20000) });
      if (res.ok) {
        const all = (await res.json()).data || [];
        const m = all.find((x) => x.id === env.ANTHROPIC_MODEL);
        if (m) {
          const img = takesImages(m);
          line('images', img ? 'supported' : 'NOT supported by this model', img);
        }
      }
    } catch {}
  }
  line('statusline', fs.existsSync(STATUSLINE) ? STATUSLINE : 'not present', fs.existsSync(STATUSLINE));
  line('CLAUDE.md', fs.existsSync(CLAUDE_MD) ? CLAUDE_MD : 'not present', fs.existsSync(CLAUDE_MD));
  const st = readState();
  line('setup version', st.sha ? shortSha(st.sha) : 'unknown (replaced at the next session start)', Boolean(st.sha));
  const selfUpdate = hooked(s, 'openrouter-autoupdate') && fs.existsSync(AUTOUPDATE);
  line('self-update', selfUpdate ? (st.off ? 'paused while routing is off' : 'on') : 'OFF', selfUpdate);
  if (st.failedSha) line('last update', `FAILED for ${shortSha(st.failedSha)} — see ~/.claude/openrouter-autoupdate.log`, false);
  const blocker = claudeUpdateBlocker(env);
  line('claude update', blocker ? `OFF (${blocker})` : 'on', !blocker);
  const guard = hooked(s, 'openrouter-guard') && fs.existsSync(GUARD_HOOK);
  line('reply guard', guard ? 'on' : 'off');

  let net = false;
  try {
    net = (await fetch(MODELS_URL, { signal: AbortSignal.timeout(15000) })).ok;
  } catch {}
  line('openrouter', net ? 'reachable' : 'UNREACHABLE', net);

  if (env.ANTHROPIC_AUTH_TOKEN) {
    let auth = 'unknown';
    let good = false;
    try {
      const r = await fetch(`${API_ROOT}/v1/key`, {
        headers: { Authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}` },
        signal: AbortSignal.timeout(15000),
      });
      auth = r.ok ? 'accepted' : `REJECTED (HTTP ${r.status})`;
      good = r.ok;
    } catch (e) {
      auth = `could not check: ${e.message}`;
    }
    line('key', auth, good);
  }

  for (const v of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']) {
    if (process.env[v]) line(v.toLowerCase(), process.env[v]);
  }
  console.log(`\n${C.dim}Safe to paste into an issue — it prints no keys.${C.reset}`);
}

function modeUninstall() {
  const baks = (() => {
    try {
      return fs.readdirSync(CLAUDE_DIR)
        .filter((f) => f.startsWith('settings.json.bak.'))
        .sort();
    } catch {
      return [];
    }
  })();

  // Every install writes a backup, so after installing twice the newest backup
  // is itself a routed configuration and restoring it leaves the machine
  // exactly where it started. Restore the newest backup that is NOT routed.
  const clean = baks
    .slice()
    .reverse()
    .find((f) => {
      // A backup that cannot be parsed is skipped, not fatal: one bad file in
      // that folder used to stop the uninstall altogether.
      try {
        JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, f), 'utf8').replace(/^﻿/, ''));
      } catch {
        return false;
      }
      return !/openrouter|127\.0\.0\.1|localhost/.test(backupBaseUrl(f));
    });

  if (clean) {
    fs.copyFileSync(path.join(CLAUDE_DIR, clean), CLAUDE_SETTINGS);
    console.log(`restored ${CLAUDE_SETTINGS} from ${clean}`);
  } else {
    warn(baks.length
      ? 'every backup is itself routed — removing the routing keys instead'
      : 'no settings backup found — removing the routing keys instead');
    const s = readJson(CLAUDE_SETTINGS, {});
    if (s.env) for (const k of [...ROUTING_KEYS, ...LEGACY_ENV_KEYS]) delete s.env[k];
    if (s.__parkedModel) {
      s.model = s.__parkedModel;
      delete s.__parkedModel;
    }
    // The files go below, so their registrations must go too: a hook or
    // statusline left pointing at a deleted file errors on every session.
    for (const [event, marker] of [
      ['SessionStart', 'openrouter-autoupdate'],
      ['Stop', 'openrouter-usage'],
      ['Stop', 'openrouter-guard'],
    ]) {
      removeHook(s, event, marker, '');
    }
    if (s.hooks && !Object.keys(s.hooks).length) delete s.hooks;
    if (s.statusLine && JSON.stringify(s.statusLine).includes('statusline-openrouter')) delete s.statusLine;
    writeJson(CLAUDE_SETTINGS, s);
  }

  removeLanguageHint();

  for (const f of [STATUSLINE, USAGE_HOOK, AUTOUPDATE, GUARD_HOOK]) {
    try {
      fs.unlinkSync(f);
      console.log(`removed ${f}`);
    } catch {}
  }
  console.log(`kept your usage log at ${USAGE_LOG}`);

  try {
    const md = fs.readFileSync(CLAUDE_MD, 'utf8');
    if (md.includes(CLAUDE_MD_BEGIN)) {
      const re = new RegExp('\\n*' + escapeRe(CLAUDE_MD_BEGIN) + '[\\s\\S]*?' + escapeRe(CLAUDE_MD_END) + '\\n*', 'g');
      const stripped = md.replace(re, '\n');
      if (stripped.trim()) fs.writeFileSync(CLAUDE_MD, stripped);
      else fs.unlinkSync(CLAUDE_MD);
      console.log(`cleaned ${CLAUDE_MD}`);
    }
  } catch {}

  console.log(`${C.green}Uninstalled.${C.reset} Open a new terminal, or reload the VSCode window.`);
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

async function install() {
  out(`${C.bold}Claude Code -> OpenRouter${C.reset}\n`);

  say('Checking prerequisites');
  checkNode();
  // The unattended updater runs from a hook inside a live Claude Code, so Claude
  // Code is plainly installed -- and it may be replacing itself at that moment
  // with its own updater. A probe that caught it mid-update used to fall through
  // to `npm install -g` in the background, racing that update for the same files.
  const claudeBin = QUIET ? null : ensureClaudeCode();

  const key = resolveKey();

  say('Checking the key');
  await checkKey(key);

  say('Resolving models against the live OpenRouter catalogue');
  const catalogue = await fetchCatalogue(key);
  const first = pickModel(catalogue, WANTED.a);
  const second = pickModel(catalogue, WANTED.b);

  // Cheap vs expensive still comes from live prices, so a reprice cannot invert
  // the labels. Price does not pick the default, though: WANTED.a does.
  const [cheap, dear] = [first, second].sort((x, y) => blendedPrice(x) - blendedPrice(y));

  // --reliable still means "the pricier model as the default", and --cheap is
  // accepted and does nothing, so anyone who scripted either is not broken.
  const main = hasFlag('--reliable') ? dear : first;
  const secondary = main === first ? second : first;
  ok(`default -> ${main.id}  ${C.dim}${priceLabel(main)}${C.reset}`);
  ok(`other   -> ${secondary.id}  ${C.dim}${priceLabel(secondary)}${C.reset}`);
  // Pasting a screenshot at a text-only model fails with a 400 that says
  // nothing about the model, so say it here instead of letting it be
  // discovered later.
  if (!takesImages(main)) {
    const alt = takesImages(secondary) ? secondary.id : null;
    warn(`${main.id} cannot accept images — pasting a screenshot returns`);
    warn('  API Error 400: "Could not process image"');
    if (alt) info(`for a turn with an image, switch first: /model opus  ->  ${alt}`);
    info(alt ? 'or install with --reliable to make that the default' : 'pick an image-capable model in the WANTED table');
  }

  for (const m of [first, second]) {
    if (m.matchedBy === 'fuzzy') warn(`${m.id} was a fuzzy match — the exact slug is gone`);
  }

  say('Writing the statusline');
  writeStatusline();

  say('Pointing Claude Code at OpenRouter (covers the CLI and the VSCode extension)');
  // Opt-in, not opt-out. These change how the model is instructed, and a
  // machine that answers nothing is worse than one that answers verbosely.
  // --efficient is the token-saving variant: reply compression plus the
  // plain-language rules, which together cut output tokens noticeably. It is a
  // separate choice from routing because it changes how the model is instructed.
  const extras = hasFlag('--extras') || hasFlag('--efficient');
  // The smaller of the two windows: one setting covers both models, and
  // over-stating it would let a session grow past what the other can accept.
  const contextTokens = Math.min(
    cheap.context_length || 200000,
    dear.context_length || 200000
  );
  const sha = await ownSha();
  if (!sha) info('this copy could not be matched to a commit on GitHub; the updater replaces it at the next session start');
  const cavemanSrc = extras ? await ensureCavemanFiles(sha) : null;
  writeClaudeSettings(key, main.id, secondary.id, contextTokens, sha, (settings) => {
    if (extras) installCaveman(settings, cavemanSrc);
    else removePromptExtras(settings);
    // Opt-in. It is only accounting, and it has already cost two user-visible
    // problems — a broken pipe that ate replies, and hook timeouts. Nothing
    // that merely reports on the work should be able to disturb the work.
    if (hasFlag('--usagelog')) installUsageLog(settings);
    else removeUsageLog(settings);
    // On by default, unlike the usage log: it is not accounting, it is the
    // difference between a session that recovers and one that looks dead.
    if (!hasFlag('--no-guard')) installGuard(settings);
    else if (removeHook(settings, 'Stop', 'openrouter-guard', GUARD_HOOK)) ok('reply guard removed (--no-guard)');
    // A machine reinstalled with --no-autoupdate used to keep the updater it
    // already had, so the flag did nothing on exactly the machines it was for.
    if (!hasFlag('--no-autoupdate')) installAutoupdate(settings);
    else if (removeHook(settings, 'SessionStart', 'openrouter-autoupdate', AUTOUPDATE)) ok('auto-update removed (--no-autoupdate)');
  });
  recordInstall(sha);
  ok(`${CLAUDE_SETTINGS} -> env.ANTHROPIC_BASE_URL = ${API_ROOT}`);
  info(`default ${main.id} | opus slot ${secondary.id}`);
  info(`context window ${contextTokens.toLocaleString()} tokens`);

  // Either slot can drift: /model opus puts the second model in charge of the
  // whole session, so it gets the note too.
  if (!hasFlag('--no-language-hint')) {
    writeLanguageHint(DRIFTS_LANGUAGE.test(main.id) ? main.id : secondary.id);
  }

  reportMcp();
  if (hasFlag('--efficient')) {
    const servers = mcpServers();
    if (servers.length) {
      info(`biggest remaining saving: node setup.js --trim <servers to keep>`);
    }
  }

  if (extras) {
    say('Token savers');
    installRtk();
  }

  if (!hasFlag('--no-verify')) {
    say('Verifying with one real request');
    try {
      const body = await verify(key, main.id);
      const said = (body.content || []).map((b) => b.text || '').join('').trim();
      ok(`${body.model} replied${said ? `: ${JSON.stringify(said.slice(0, 40))}` : ' (thinking-only, still a success)'}`);
      if (body.usage) info(`billed ${body.usage.input_tokens} in / ${body.usage.output_tokens} out`);
    } catch (err) {
      warn(`verification failed: ${err.message}`);
      warn('Settings are written. Fix the error above and run --doctor.');
    }
  }

  const target = claudeBin ? claudeBin.path : 'claude';

  out(`\n${C.green}${C.bold}Done.${C.reset}\n`);
  out(`  ${C.bold}version:${C.reset}            ${shortSha(installedSha())}  ${C.dim}(github.com/${REPO})${C.reset}`);
  out(`  ${C.bold}claude:${C.reset}             ${target}${claudeBin ? `  ${C.dim}(${claudeBin.version})${C.reset}` : ''}`);
  out(`  ${C.bold}settings:${C.reset}           ${CLAUDE_SETTINGS}`);
  out(`  everyday model     : ${main.id}`);
  out(`  the other one      : ${C.cyan}/model opus${C.reset} -> ${secondary.id}`);
  out(`  back to Anthropic  : node setup.js --off`);
  out(`  ${C.bold}VSCode:${C.reset}             reload the window (Ctrl+Shift+P -> "Developer: Reload Window")`);
  out(`\n  ${C.dim}No proxy, no background service, nothing to keep running.${C.reset}`);

  // Auto-launch. The point of this script is that one pasted line ends with a
  // working Claude Code, so finishing at a shell prompt with homework ("now
  // open a new terminal") is a worse ending than simply starting it.
  if (hasFlag('--no-launch') || QUIET) {
    out(`\n  ${C.dim}Start it with:${C.reset} ${C.cyan}claude${C.reset}`);
    return;
  }
  // On macOS and Linux, Claude Code also needs a terminal on stdin: given a pipe
  // -- `curl ... | sh` from an older install.sh -- it stops with "Raw mode is not
  // supported". Better to say how to start it than to end the install on that.
  if (!process.stdout.isTTY || (!IS_WIN && !process.stdin.isTTY)) {
    out(`\n  ${C.dim}Not an interactive terminal, so not launching. Run:${C.reset} ${C.cyan}claude${C.reset}`);
    return;
  }

  out(`\n  ${C.cyan}Starting Claude Code...${C.reset}\n`);
  // A .cmd needs cmd.exe, and cmd.exe splits an unquoted path at its first
  // space -- so for anyone whose Windows user name has one, this was
  // "'C:\Users\Jane' is not recognized" instead of Claude Code.
  const viaShell = IS_WIN && !/\.exe$/i.test(target);
  const res = spawnSync(viaShell ? `"${target}"` : target, [], {
    stdio: 'inherit',
    // The settings file is written already and a fresh process reads it, but
    // passing the same variables here means this very first session is routed
    // even if something is odd about how settings are picked up.
    env: { ...process.env, ...routingEnv(key, main.id, secondary.id, contextTokens, sha) },
    shell: viaShell,
  });
  if (res.error) {
    warn(`could not start Claude Code automatically: ${res.error.message}`);
    out(`  Start it yourself with: ${C.cyan}claude${C.reset}`);
  }
}

// ---------------------------------------------------------------------------

(async () => {
  if (hasFlag('--help') || hasFlag('-h')) {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^\/\*\*|^ \* ?|^ \*/gm, ''));
    return;
  }
  if (hasFlag('--version') || hasFlag('-v')) return modeVersion();
  if (hasFlag('--trim')) return modeTrim();
  if (hasFlag('--untrim')) return modeUntrim();
  if (hasFlag('--usage')) return modeUsage();
  if (hasFlag('--doctor')) return modeDoctor();
  if (hasFlag('--status')) return modeStatus();
  if (hasFlag('--off')) return modeOff();
  if (hasFlag('--on')) return modeOn();
  if (hasFlag('--uninstall')) return modeUninstall();
  await install();
})().catch((err) => die(err.stack || err.message));
