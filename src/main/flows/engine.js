// PanUrgos Flows: a small n8n-style workflow engine that runs in the main process.
//
// Data moving between nodes is a list of bundles: { text, files: [{ path, content }], vars: {} }.
// A node with one incoming link that carries several bundles runs once per bundle (fan-out); otherwise its
// inputs are merged into one bundle. Every wire is a link:
//   plain   - passes everything through (and restores private placeholders when it leads back to a local step)
//   private - the user picks, per item, send / send redacted / withhold; redacted items are scanned with a privacy
//             profile; it can pause for review showing exactly what will cross before anything leaves.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const privacy = require('./privacy');
const claudecode = require('./claudecode');

const NODE_TYPES = {
  'input.prompt': { label: 'Prompt', group: 'Inputs', local: true, desc: 'Text you write: a task, rules, private context.' },
  'input.files': { label: 'Workspace files', group: 'Inputs', local: true, desc: 'Files or a folder from the open workspace.' },
  'model.local': { label: 'Local model', group: 'Models', local: true, desc: 'A model on this machine (llama.cpp, Unsloth, Ollama, LM Studio…).' },
  'model.cloud': { label: 'Cloud model', group: 'Models', local: false, desc: 'Claude, OpenAI, OpenRouter or any provider with your API key.' },
  'claude.code': { label: 'Claude Code', group: 'Models', local: false, desc: 'Runs the Claude Code CLI on an isolated folder with only the files you pass in.' },
  'logic.split': { label: 'Split into tasks', group: 'Logic', local: true, desc: 'Turns a list (JSON, bullets or sections) into one branch per task.' },
  'logic.merge': { label: 'Merge', group: 'Logic', local: true, desc: 'Joins branches back into one result.' },
  'output.files': { label: 'Write files', group: 'Outputs', local: true, desc: 'Saves files into the workspace after you review them.' },
  'output.view': { label: 'Show result', group: 'Outputs', local: true, desc: 'Shows the result in the run panel.' }
};
const PER_ITEM = new Set(['model.local', 'model.cloud', 'claude.code', 'logic.split', 'output.files', 'output.view']);

const PIPELINE_SYSTEM = 'You are one step in an automated pipeline. Do exactly the task given, without preamble. ' +
  'When you produce files, output each one as a fenced block whose info string is file:<relative/path>, for example:\n' +
  '```file:src/report.py\n<full file content>\n```\nKeep any placeholders such as [ORG_1] or [PERSON_2] exactly as written.';

const uid = () => crypto.randomBytes(6).toString('hex');
const cut = (s, n = 4000) => (typeof s === 'string' && s.length > n ? s.slice(0, n) + `\n…[${s.length - n} more characters]` : s);
const emptyBundle = () => ({ text: '', files: [], vars: {} });

function mergeBundles(list, separator = '\n\n---\n\n') {
  const out = emptyBundle();
  out.text = list.map((b) => b.text).filter((t) => t && t.trim()).join(separator);
  const files = new Map();
  for (const b of list) for (const f of b.files || []) files.set(f.path, f);
  out.files = [...files.values()];
  for (const b of list) Object.assign(out.vars, b.vars || {});
  return out;
}

function extractFiles(text) {
  const files = [];
  const re = /```file:([^\n`]+)\n([\s\S]*?)```/g;
  for (let m; (m = re.exec(text));) files.push({ path: m[1].trim(), content: m[2].replace(/\n$/, '') });
  return files;
}

function composePrompt(instructions, b) {
  const parts = [];
  if (instructions?.trim()) parts.push(instructions.trim());
  if (b.text?.trim()) parts.push(b.text.trim());
  for (const f of b.files || []) parts.push(`### FILE: ${f.path}\n\`\`\`\n${f.content}\n\`\`\``);
  for (const [k, v] of Object.entries(b.vars || {})) parts.push(`${k}: ${v}`);
  return parts.join('\n\n');
}

function splitTasks(text) {
  const t = String(text || '').trim();
  const arr = t.match(/\[[\s\S]*\]/);
  if (arr) {
    try {
      const j = JSON.parse(arr[0]);
      if (Array.isArray(j) && j.length) return j.map((x) => (typeof x === 'string' ? x
        : [x.title || x.name || x.module, x.task || x.description || x.spec, x.files ? `Files: ${[].concat(x.files).join(', ')}` : '']
          .filter(Boolean).join('\n') || JSON.stringify(x)));
    } catch {}
  }
  const sections = t.split(/\n(?=#{2,3}\s)/).filter((s) => /^#{2,3}\s/.test(s.trim()));
  if (sections.length > 1) return sections.map((s) => s.trim());
  const bullets = t.split(/\r?\n/).filter((l) => /^\s*(?:[-*•]|\d+[.)])\s+\S/.test(l)).map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim());
  if (bullets.length) return bullets;
  return t ? [t] : [];
}

class FlowEngine {
  constructor({ dir, gateway, ledger, store, getWorkspace, emit }) {
    this.dir = dir;
    this.gateway = gateway;
    this.ledger = ledger;
    this.store = store;
    this.getWorkspace = getWorkspace;
    this.emit = emit;                       // (event) => send to renderer
    this.runs = new Map();                  // runId -> { ctrl, waits: Map }
    fs.mkdirSync(dir, { recursive: true });
  }

  // ------------------------------------------------------------------ storage
  file(id) { if (!/^[\w-]{1,64}$/.test(id)) throw new Error('Bad flow id'); return path.join(this.dir, `${id}.json`); }
  list() {
    return fs.readdirSync(this.dir).filter((f) => f.endsWith('.json') && f !== 'profiles.json').map((f) => {
      try { const j = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8')); return { id: j.id, name: j.name, updatedAt: j.updatedAt, nodes: j.nodes?.length || 0 }; }
      catch { return null; }
    }).filter(Boolean).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }
  load(id) { return JSON.parse(fs.readFileSync(this.file(id), 'utf8')); }
  save(flow) {
    const f = this.validate(flow);
    f.updatedAt = Date.now();
    fs.writeFileSync(this.file(f.id), JSON.stringify(f, null, 2));
    return f;
  }
  remove(id) { fs.rmSync(this.file(id), { force: true }); return true; }

  validate(flow) {
    const f = { id: String(flow?.id || uid()), name: String(flow?.name || 'Untitled flow').slice(0, 120), nodes: [], links: [] };
    const ids = new Set();
    for (const n of flow?.nodes || []) {
      if (!NODE_TYPES[n.type]) continue;
      const id = String(n.id || uid()); ids.add(id);
      f.nodes.push({ id, type: n.type, x: Number(n.x) || 0, y: Number(n.y) || 0, title: String(n.title || NODE_TYPES[n.type].label).slice(0, 80), config: n.config && typeof n.config === 'object' ? n.config : {} });
    }
    for (const l of flow?.links || []) {
      if (!ids.has(l.from) || !ids.has(l.to) || l.from === l.to) continue;
      f.links.push({ id: String(l.id || uid()), from: l.from, to: l.to, mode: l.mode === 'private' ? 'private' : 'plain',
        private: { profileId: l.private?.profileId || 'strict', items: l.private?.items && typeof l.private.items === 'object' ? l.private.items : {},
          review: l.private?.review !== false, localProviderId: l.private?.localProviderId || '' } });
    }
    return f;
  }

  // ------------------------------------------------------------------ privacy profiles
  profilesFile() { return path.join(this.dir, 'profiles.json'); }
  profiles() {
    let custom = [];
    try { custom = JSON.parse(fs.readFileSync(this.profilesFile(), 'utf8')); } catch {}
    return [...privacy.BUILTIN_PROFILES, ...custom.map(privacy.normaliseProfile)];
  }
  saveProfile(p) {
    const list = this.profiles().filter((x) => !x.builtin);
    const n = privacy.normaliseProfile(p);
    if (privacy.BUILTIN_PROFILES.some((b) => b.id === n.id)) n.id = `p_${uid()}`;
    const i = list.findIndex((x) => x.id === n.id);
    if (i >= 0) list[i] = n; else list.push(n);
    fs.writeFileSync(this.profilesFile(), JSON.stringify(list, null, 2));
    return this.profiles();
  }
  deleteProfile(id) {
    const list = this.profiles().filter((x) => !x.builtin && x.id !== id);
    fs.writeFileSync(this.profilesFile(), JSON.stringify(list, null, 2));
    return this.profiles();
  }
  profile(id) { return this.profiles().find((p) => p.id === id) || privacy.BUILTIN_PROFILES[0]; }

  // ------------------------------------------------------------------ running
  cancel(runId) { this.runs.get(runId)?.ctrl.abort(); return true; }
  answer(runId, waitId, response) {
    const r = this.runs.get(runId);
    const w = r?.waits.get(waitId);
    if (w) { r.waits.delete(waitId); w(response); }
    return !!w;
  }
  wait(runId, waitId, event) {
    return new Promise((resolve, reject) => {
      const r = this.runs.get(runId);
      r.waits.set(waitId, resolve);
      r.ctrl.signal.addEventListener('abort', () => reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' })), { once: true });
      this.emit({ runId, ...event, waitId });
    });
  }

  /** Save and start a run in the background; returns its id at once so the UI can follow, review and cancel it. */
  start(flowInput) {
    const flow = this.save(flowInput);
    const runId = uid();
    this.run(flow, runId);
    return { runId, flow };
  }

  async run(flowInput, runId = uid()) {
    const flow = this.validate(flowInput);
    const ctrl = new AbortController();
    this.runs.set(runId, { ctrl, waits: new Map() });
    const vault = new privacy.Vault();
    const outputs = new Map();
    const ev = (e) => this.emit({ runId, flowId: flow.id, ...e });
    ev({ type: 'start', name: flow.name });
    const order = this.topo(flow);
    try {
      for (const node of order) {
        if (ctrl.signal.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
        const incoming = flow.links.filter((l) => l.to === node.id);
        if (!incoming.length && !node.type.startsWith('input.')) { ev({ type: 'node', nodeId: node.id, status: 'skipped', info: 'No input connected' }); outputs.set(node.id, []); continue; }
        ev({ type: 'node', nodeId: node.id, status: 'running' });
        const meta = NODE_TYPES[node.type];
        const nodeIsLocal = meta.local || (node.type === 'model.cloud' && await this.gateway.isLocal(node.config.providerId));

        // Gather inputs through each incoming link.
        const groups = [];
        for (const link of incoming) {
          const src = outputs.get(link.from) || [];
          groups.push(await this.transfer({ runId, flow, link, bundles: src, toLocal: nodeIsLocal, vault, ev, signal: ctrl.signal }));
        }
        let inputs;
        if (node.type === 'logic.merge') inputs = [mergeBundles(groups.flat(), node.config.separator || undefined)];
        else if (groups.length === 1 && groups[0].length > 1 && PER_ITEM.has(node.type)) inputs = groups[0];
        else inputs = incoming.length ? [mergeBundles(groups.flat())] : [emptyBundle()];

        const results = [];
        for (const [i, b] of inputs.entries()) {
          if (ctrl.signal.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
          if (inputs.length > 1) ev({ type: 'node', nodeId: node.id, status: 'running', info: `Item ${i + 1} of ${inputs.length}` });
          const out = await this.exec({ runId, flow, node, bundle: b, ev, signal: ctrl.signal, index: i, total: inputs.length });
          results.push(...[].concat(out));
        }
        outputs.set(node.id, results);
        ev({ type: 'node', nodeId: node.id, status: 'done', info: results.length > 1 ? `${results.length} results` : '',
          output: results.slice(0, 20).map((r) => ({ text: cut(r.text, 6000), files: r.files.map((f) => ({ path: f.path, size: f.content.length, preview: cut(f.content, 1500) })) })) });
      }
      ev({ type: 'done' });
      return { runId };
    } catch (e) {
      if (e.name === 'AbortError') ev({ type: 'cancelled' });
      else ev({ type: 'error', error: e.message, nodeId: e.nodeId, linkId: e.linkId });
      return { runId, error: e.message };
    } finally {
      this.runs.delete(runId);
    }
  }

  topo(flow) {
    const indeg = new Map(flow.nodes.map((n) => [n.id, 0]));
    for (const l of flow.links) indeg.set(l.to, indeg.get(l.to) + 1);
    const queue = flow.nodes.filter((n) => indeg.get(n.id) === 0).sort((a, b) => a.y - b.y || a.x - b.x);
    const order = [];
    while (queue.length) {
      const n = queue.shift(); order.push(n);
      for (const l of flow.links.filter((x) => x.from === n.id)) {
        indeg.set(l.to, indeg.get(l.to) - 1);
        if (indeg.get(l.to) === 0) queue.push(flow.nodes.find((x) => x.id === l.to));
      }
    }
    if (order.length !== flow.nodes.length) throw new Error('This flow has a loop. Remove a connection so data only flows one way.');
    return order;
  }

  /** Move bundles across a link. Plain: restore placeholders when heading to a local step. Private: choose, scan, review. */
  async transfer({ runId, flow, link, bundles, toLocal, vault, ev, signal }) {
    if (link.mode !== 'private') {
      const out = toLocal ? bundles.map((b) => ({ text: vault.restore(b.text), files: b.files.map((f) => ({ path: vault.restore(f.path), content: vault.restore(f.content) })), vars: b.vars })) : bundles;
      ev({ type: 'link', linkId: link.id, mode: 'plain', count: out.length });
      return out;
    }
    const cfg = link.private;
    let decisions = { ...cfg.items };
    const profile = this.profile(cfg.profileId);
    const fromNode = flow.nodes.find((n) => n.id === link.from), toNode = flow.nodes.find((n) => n.id === link.to);

    const build = async (dec) => {
      const result = [], report = [];
      for (const b of bundles) {
        const out = emptyBundle(); out.vars = {};
        const items = [{ key: 'text', label: 'Task text', kind: 'text', content: b.text },
          ...b.files.map((f) => ({ key: `file:${f.path}`, label: f.path, kind: 'file', content: f.content, path: f.path })),
          ...Object.entries(b.vars || {}).map(([k, v]) => ({ key: `var:${k}`, label: k, kind: 'var', content: String(v) }))];
        for (const it of items) {
          if (!it.content) continue;
          const d = dec[it.key] || (it.kind === 'text' ? 'redact' : 'withhold');   // new files/vars are held back until chosen
          let sent = '', findings = [], note = '';
          if (d === 'send') sent = privacy.scrubSecrets(it.content, vault);
          else if (d === 'redact') {
            const entities = await this.entities(it.content, profile, cfg, signal, ev, link.id);
            const r = privacy.applyRules(it.content, profile, vault, entities);
            if (r.blocked.length) throw Object.assign(new Error(`Blocked by "${profile.name}": ${fromNode.title} → ${toNode.title} contains ${[...new Set(r.blocked.map((x) => privacy.CATEGORIES.find((c) => c.id === x.cat)?.label))].join(', ')}. Change the item or the rule to continue.`), { linkId: link.id });
            sent = r.text; findings = r.findings;
            if (it.kind === 'text' && profile.rules.purpose === 'rewrite' && sent.trim()) {
              const rw = await this.rewritePurpose(sent, cfg, signal, ev, link.id);
              sent = rw.text; note = rw.note;
            }
          }
          report.push({ key: it.key, label: it.label, kind: it.kind, decision: d, original: cut(it.content, 3000), sent: d === 'withhold' ? '' : cut(sent, 3000), findings: findings.slice(0, 80), note });
          if (d === 'withhold') continue;
          if (it.kind === 'text') out.text = sent;
          else if (it.kind === 'file') out.files.push({ path: d === 'redact' ? privacy.applyRules(it.path, profile, vault, {}).text : it.path, content: sent });
          else out.vars[it.label] = sent;
        }
        result.push(out);
      }
      return { result, report };
    };

    let { result, report } = await build(decisions);
    if (cfg.review) {
      const answer = await this.wait(runId, `review_${link.id}_${uid()}`, { type: 'review', linkId: link.id, from: fromNode.title, to: toNode.title, profile: profile.name, report, bytes: Buffer.byteLength(JSON.stringify(result)) });
      if (!answer?.approved) throw Object.assign(new Error(`You stopped the run at ${fromNode.title} → ${toNode.title}. Nothing was sent.`), { linkId: link.id });
      if (answer.items && JSON.stringify(answer.items) !== JSON.stringify(decisions)) {
        decisions = { ...decisions, ...answer.items };
        ({ result } = await build(decisions));
        // Remember the choices on the link for next time.
        const saved = this.load(flow.id);
        const l = saved.links.find((x) => x.id === link.id);
        if (l) { l.private = { ...l.private, items: decisions }; this.save(saved); link.private.items = decisions; }
        ev({ type: 'linkItems', linkId: link.id, items: decisions });
      }
    }
    ev({ type: 'link', linkId: link.id, mode: 'private', count: result.length, sentItems: report.filter((r) => r.decision !== 'withhold').length, withheld: report.filter((r) => r.decision === 'withhold').length, findings: report.reduce((n, r) => n + r.findings.length, 0) });
    return result;
  }

  async localProvider(cfg) {
    const s = this.store.getSettings();
    for (const id of [cfg.localProviderId, s.activeProvider, 'panurgos'].filter(Boolean)) if (await this.gateway.isLocal(id)) return id;
    throw new Error('Private links need a local model for name detection and rewriting. Pick one in the link settings.');
  }

  async entities(text, profile, cfg, signal, ev, linkId) {
    const wants = ['people', 'orgs', 'dates'].some((c) => profile.rules[c] && profile.rules[c] !== 'allow');
    if (!profile.detectWithLocalModel || !wants || !text.trim()) return {};
    try {
      const providerId = await this.localProvider(cfg);
      const out = await this.gateway.run({
        providerId, signal, purpose: 'flow · private link · find names (local)',
        system: 'You extract named entities. Reply with JSON only.',
        messages: [{ role: 'user', content: 'List every person name, organisation name and place name in the text below. ' +
          'Reply with JSON only, exactly: {"people":[],"orgs":[],"places":[]}. Use the exact spelling from the text. Do not include generic words.\n\nTEXT:\n' + text.slice(0, 12000) }]
      });
      const j = JSON.parse((out.match(/\{[\s\S]*\}/) || ['{}'])[0]);
      const arr = (a) => (Array.isArray(a) ? a.map(String).filter((x) => x.length >= 2 && x.length <= 80) : []);
      return { people: arr(j.people), orgs: arr(j.orgs), places: arr(j.places) };
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      ev({ type: 'log', linkId, text: `Local name detection skipped (${e.message}). Pattern rules and your term lists still applied.` });
      return {};
    }
  }

  async rewritePurpose(text, cfg, signal, ev, linkId) {
    const providerId = await this.localProvider(cfg);
    ev({ type: 'log', linkId, text: 'Rewriting the task as a neutral, generic job with your local model…' });
    const out = await this.gateway.run({
      providerId, signal, purpose: 'flow · private link · rewrite purpose (local)',
      system: 'You rewrite tasks so they reveal nothing about the business behind them.',
      messages: [{ role: 'user', content: 'Rewrite the task below as a neutral, generic software task. Remove what the business is, who it is for, why it is needed and any domain-specific context. ' +
        'Keep every technical requirement: inputs, outputs, data formats, function names, constraints and acceptance criteria. Keep placeholders such as [ORG_1] exactly. Reply with only the rewritten task.\n\nTASK:\n' + text }]
    });
    const result = out.replace(/^```\w*\n?|```$/g, '').trim();
    // Small models sometimes echo the instruction or return almost nothing. Never send that: fall back to the redacted text.
    const words = (s) => new Set(s.toLowerCase().match(/[a-z]{4,}/g) || []);
    const overlap = [...words(result)].filter((w) => words(text).has(w)).length;
    const broken = result.length < Math.min(40, text.length * 0.3) || /rewrite (the|this) task|neutral, generic software task/i.test(result) || overlap < 2;
    if (broken) {
      ev({ type: 'log', linkId, text: 'The local model’s rewrite didn’t look right, so the redacted text is used instead.' });
      return { text, note: 'Purpose rewrite failed on the local model, so this is the redacted text without the rewrite.' };
    }
    return { text: result, note: 'Purpose rewritten by your local model.' };
  }

  // ------------------------------------------------------------------ node executors
  async exec({ runId, flow, node, bundle, ev, signal, index, total }) {
    const c = node.config || {};
    const label = `flow · ${flow.name} · ${node.title}`;
    try {
      switch (node.type) {
        case 'input.prompt':
          return { text: String(c.text || ''), files: [], vars: {} };
        case 'input.files':
          return { text: '', files: this.readFiles(c), vars: {} };
        case 'model.local':
        case 'model.cloud': {
          if (!c.providerId) throw new Error('Choose a provider for this model step.');
          const local = await this.gateway.isLocal(c.providerId);
          if (node.type === 'model.local' && !local) throw new Error('This is a Local model step, but the chosen provider is not on this machine.');
          let buf = '', last = 0;
          const text = await this.gateway.run({
            providerId: c.providerId, model: c.model || undefined, signal, purpose: label,
            system: [PIPELINE_SYSTEM, c.system].filter(Boolean).join('\n\n'),
            messages: [{ role: 'user', content: composePrompt(c.instructions, bundle) }],
            onToken: (t) => { buf += t; if (Date.now() - last > 120) { ev({ type: 'token', nodeId: node.id, text: buf }); buf = ''; last = Date.now(); } },
            onInfo: (m) => ev({ type: 'log', nodeId: node.id, text: m })
          });
          if (buf) ev({ type: 'token', nodeId: node.id, text: buf });
          return { text, files: c.extractFiles === false ? [] : extractFiles(text), vars: {} };
        }
        case 'claude.code': {
          if (this.store.getSettings().privacy.localOnly) throw new Error('Local-only mode is on, so Claude Code can’t be used. Turn it off in Settings › Privacy to send work to Claude.');
          ev({ type: 'log', nodeId: node.id, text: `Claude Code is working on ${bundle.files.length} file(s)${total > 1 ? ` (task ${index + 1} of ${total})` : ''}…` });
          const r = await claudecode.run({ prompt: composePrompt(c.instructions, { ...bundle, files: [] }) + (bundle.files.length ? `\n\nThe files are in the current folder: ${bundle.files.map((f) => f.path).join(', ')}.` : ''),
            files: bundle.files, allowBash: !!c.allowBash, model: c.model, timeoutMin: Number(c.timeoutMin) || 15, signal, ledger: this.ledger, purpose: `${label} (Claude Code)` });
          if (r.costUsd != null) ev({ type: 'log', nodeId: node.id, text: `Claude Code finished: ${r.files.length} file(s), about $${r.costUsd.toFixed(3)}.` });
          return { text: r.text, files: r.files, vars: {} };
        }
        case 'logic.split': {
          const tasks = splitTasks(bundle.text);
          if (!tasks.length) throw new Error('Nothing to split: the input has no list of tasks.');
          ev({ type: 'log', nodeId: node.id, text: `Split into ${tasks.length} task(s).` });
          return tasks.map((t) => ({ text: t, files: c.includeFiles ? bundle.files : [], vars: {} }));
        }
        case 'logic.merge':
          return bundle;
        case 'output.view':
          return bundle;
        case 'output.files': {
          const root = this.getWorkspace();
          if (!root) throw new Error('Open a folder first: Write files saves into the workspace.');
          if (!bundle.files.length) { ev({ type: 'log', nodeId: node.id, text: 'No files to write.' }); return bundle; }
          const base = path.resolve(root, String(c.folder || '').replace(/^[/\\]+/, ''));
          const target = (p) => { const t = path.resolve(base, p); if (t !== base && !t.startsWith(base + path.sep)) throw new Error(`Refusing to write outside the folder: ${p}`); return t; };
          const plan = bundle.files.map((f) => ({ path: path.relative(root, target(f.path)).split(path.sep).join('/'), size: f.content.length, exists: fs.existsSync(target(f.path)), preview: cut(f.content, 2500) }));
          if (c.review !== false) {
            const a = await this.wait(runId, `write_${node.id}_${uid()}`, { type: 'writeReview', nodeId: node.id, files: plan });
            if (!a?.approved) throw new Error('You chose not to write the files.');
          }
          for (const f of bundle.files) { const t = target(f.path); fs.mkdirSync(path.dirname(t), { recursive: true }); fs.writeFileSync(t, f.content, 'utf8'); }
          ev({ type: 'log', nodeId: node.id, text: `Wrote ${bundle.files.length} file(s).` });
          ev({ type: 'fsChanged' });
          return bundle;
        }
        default:
          throw new Error(`Unknown node type ${node.type}`);
      }
    } catch (e) {
      if (e.name !== 'AbortError' && !e.nodeId && !e.linkId) e.nodeId = node.id;
      throw e;
    }
  }

  readFiles(c) {
    const root = this.getWorkspace();
    if (!root) throw new Error('Open a folder first: Workspace files reads from the workspace.');
    const guard = (rel) => { const p = path.resolve(root, rel); if (p !== path.resolve(root) && !p.startsWith(path.resolve(root) + path.sep)) throw new Error(`Outside the workspace: ${rel}`); return p; };
    const out = [];
    const add = (full) => {
      const st = fs.statSync(full);
      if (st.size > 512 * 1024) return;
      const buf = fs.readFileSync(full);
      if (buf.includes(0)) return;               // skip binaries
      out.push({ path: path.relative(root, full).split(path.sep).join('/'), content: buf.toString('utf8') });
    };
    for (const rel of [].concat(c.paths || []).filter(Boolean)) {
      const p = guard(rel);
      if (!fs.existsSync(p)) throw new Error(`File not found: ${rel}`);
      if (fs.statSync(p).isDirectory()) {
        const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (out.length >= 200) return; if (['.git', 'node_modules', '.venv', 'dist', 'build'].includes(e.name)) continue; const f = path.join(d, e.name); e.isDirectory() ? walk(f) : add(f); } };
        walk(p);
      } else add(p);
    }
    return out;
  }
}

module.exports = { FlowEngine, NODE_TYPES, splitTasks, extractFiles, mergeBundles };
