// PanUrgos Flows: run Claude Code (the `claude` CLI) headlessly on an isolated folder.
// Only the files a flow passes in are written to a fresh temp folder; Claude Code works there; changed and new
// files come back; the folder is deleted. Non-essential traffic (telemetry, error reporting, update checks) is off.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const isWin = process.platform === 'win32';
const QUIET_ENV = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  DISABLE_AUTOUPDATER: '1',
  DISABLE_BUG_COMMAND: '1'
};

function exec(args, { cwd, input, env, timeoutMs = 15000, signal } = {}) {
  return new Promise((resolve) => {
    // `claude` is a .cmd shim on Windows, so it needs a shell there; arguments are fixed flags only (the prompt goes via stdin).
    const child = spawn('claude', args, { cwd, env: { ...process.env, ...QUIET_ENV, ...env }, shell: isWin, windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; if (out.length > 4e6) out = out.slice(-4e6); });
    child.stderr.on('data', (d) => { err += d; if (err.length > 2e5) err = err.slice(-2e5); });
    const kill = () => { try { isWin ? spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }) : child.kill('SIGTERM'); } catch {} };
    const t = setTimeout(() => { err += `\n[timed out after ${Math.round(timeoutMs / 1000)}s]`; kill(); }, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    child.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: err + e.message }); });
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
    if (input != null) { child.stdin.write(input); }
    child.stdin.end();
  });
}

async function detect() {
  const r = await exec(['--version'], { timeoutMs: 15000 });
  const version = (r.out.match(/\d+\.\d+\.\d+/) || [])[0];
  return r.code === 0 && version ? { installed: true, version } : { installed: false, error: (r.err || r.out).trim().slice(0, 300) };
}

const safeRel = (p) => {
  const n = path.normalize(String(p || '')).replace(/^([/\\])+/, '').replace(/^[A-Za-z]:/, '');
  if (!n || n.split(/[/\\]/).includes('..')) return null;
  return n;
};

function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.name === '.git' || d.name === 'node_modules' || d.name === '.claude') continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) walk(full);
      else if (d.isFile()) {
        const st = fs.statSync(full);
        if (st.size <= 2 * 1024 * 1024) out.push(path.relative(root, full).split(path.sep).join('/'));
      }
    }
  };
  walk(root);
  return out;
}

/**
 * @param {{prompt:string, files?:{path:string,content:string}[], allowBash?:boolean, model?:string, timeoutMin?:number,
 *          signal?:AbortSignal, ledger?:object, purpose?:string}} o
 * @returns {Promise<{text:string, files:{path:string,content:string}[], costUsd?:number}>}
 */
async function run(o) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panurgos-flow-'));
  const before = new Map();
  try {
    for (const f of o.files || []) {
      const rel = safeRel(f.path);
      if (!rel) continue;
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), f.content ?? '', 'utf8');
      before.set(rel.split(path.sep).join('/'), f.content ?? '');
    }
    const tools = ['Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'LS'];
    if (o.allowBash) tools.push('Bash');
    const args = ['-p', '--output-format', 'json', '--permission-mode', 'acceptEdits', '--allowedTools', tools.join(','), '--add-dir', dir];
    if (o.model) args.push('--model', String(o.model).replace(/[^\w.:-]/g, ''));

    const bytesOut = Buffer.byteLength(o.prompt) + [...before.values()].reduce((n, c) => n + Buffer.byteLength(c), 0);
    const entry = o.ledger && { id: Math.random().toString(36).slice(2), ts: Date.now(), method: 'CLI', url: 'claude -p (Claude Code)',
      host: 'api.anthropic.com', local: false, purpose: o.purpose || 'flow · Claude Code', bytesOut, status: 'pending' };
    if (entry) o.ledger.add(entry);
    const started = Date.now();
    const r = await exec(args, { cwd: dir, input: o.prompt, timeoutMs: Math.max(1, o.timeoutMin || 15) * 60000, signal: o.signal });
    let j = null;
    try { j = JSON.parse(r.out.trim().split(/\r?\n/).filter(Boolean).pop()); } catch {}
    const ok = r.code === 0 && j && !j.is_error;
    if (entry) o.ledger.update(entry.id, { status: ok ? 200 : 'error', ms: Date.now() - started, error: ok ? undefined : (j?.result || r.err).slice(0, 200) });
    if (o.signal?.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
    if (!ok) {
      const why = (j?.result || r.err || r.out || `exit ${r.code}`).trim();
      if (/authenticat|log ?in|oauth|api key|credential/i.test(why))
        throw new Error('Claude Code isn’t signed in on this computer (its session expired). Open a terminal, run "claude", sign in with /login, then run the flow again.');
      if (/not recognized|ENOENT|command not found/i.test(why)) throw new Error('Claude Code isn’t installed. Install it with: npm install -g @anthropic-ai/claude-code');
      throw new Error(`Claude Code failed: ${why.slice(0, 600)}`);
    }

    const files = [];
    for (const rel of listFiles(dir)) {
      const content = fs.readFileSync(path.join(dir, rel), 'utf8');
      if (before.get(rel) !== content) files.push({ path: rel, content });
    }
    return { text: String(j.result || ''), files, costUsd: j.total_cost_usd };
  } finally {
    cleanup(dir);
  }
}

// Windows can keep the folder locked for a moment after Claude Code exits (child processes winding down).
// Retry, and never let cleanup hide the real result; try once more later if it's still busy.
function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); }
  catch { setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 500 }); } catch {} }, 5000).unref?.(); }
}

module.exports = { detect, run };
