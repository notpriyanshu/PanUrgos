// Flows: an n8n-style canvas for chaining local and cloud models, with plain and private link nodes on every wire.
U.flows = (() => {
  const { $, $$, el, esc, bus, toast, confirm, ask } = U;
  let meta = null, profiles = [], flow = null, selected = null, run = null, claude = null;
  const lastOutput = new Map();     // nodeId -> [{text, files}]
  const lastReport = new Map();     // linkId -> report from the last review
  const nodeState = new Map();      // nodeId -> {status, info}
  const view = { x: 40, y: 40, k: 1 };
  const GROUP_COLOR = { Inputs: '#22d3ee', Models: '#8b5cf6', Logic: '#fbbf24', Outputs: '#34d399' };
  const ICON = {
    'input.prompt': 'M4 5h16v2H4zm0 6h16v2H4zm0 6h10v2H4z',
    'input.files': 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm4 18H6V4h7v5h5z',
    'model.local': 'M4 6h16v10H4zM2 18h20v2H2zm6-9h2v4H8zm6 0h2v4h-2z',
    'model.cloud': 'M19 18H7a5 5 0 1 1 .9-9.92A6 6 0 0 1 19.5 10 4 4 0 0 1 19 18z',
    'claude.code': 'M8 6 2 12l6 6 1.4-1.4L4.8 12l4.6-4.6zm8 0-1.4 1.4 4.6 4.6-4.6 4.6L16 18l6-6z',
    'logic.split': 'M14 4h6v6l-2.3-2.3-4.3 4.3H8v-2h4.6l3.7-3.7zM4 18h4.6l3.7-3.7L14 16h6v-6',
    'logic.merge': 'M4 4h2v4.6l6 6V20h-2v-4.6l-6-6zm16 0h-2v4.6l-4 4 1.4 1.4 4.6-4.6z',
    'output.files': 'M5 20h14v-2H5zm7-16-5 5h3v6h4v-6h3z',
    'output.view': 'M12 5c-7 0-10 7-10 7s3 7 10 7 10-7 10-7-3-7-10-7zm0 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8z'
  };
  const LOCK = '<svg viewBox="0 0 24 24" width="11" height="11"><path fill="currentColor" d="M7 10V7a5 5 0 0 1 10 0v3h1a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zm2 0h6V7a3 3 0 0 0-6 0z"/></svg>';
  const uid = () => Math.random().toString(36).slice(2, 12);
  const node = (id) => flow?.nodes.find((n) => n.id === id);

  // ---------------------------------------------------------------- loading
  async function init() {
    meta = await panurgos.flows.meta();
    profiles = await panurgos.flows.profiles();
    renderPalette();
    await refreshList();
    panurgos.flows.claude().then((c) => { claude = c; renderClaudeStatus(); });
    panurgos.flows.onEvent(onEvent);
  }
  async function refreshList() {
    const list = await panurgos.flows.list();
    const box = $('#fl-list'); box.innerHTML = '';
    if (!list.length) box.append(el('div', { class: 'muted small pad-s' }, 'No flows yet. Start from a template below.'));
    for (const f of list) {
      box.append(el('div', { class: `fl-item ${flow?.id === f.id ? 'active' : ''}`, onclick: () => open(f.id),
        oncontextmenu: (e) => { e.preventDefault(); U.showMenu(e.clientX, e.clientY, [['Rename…', () => rename(f.id)], ['Duplicate', () => duplicate(f.id)], '-', ['Delete', () => remove(f.id)]]); } },
        el('span', { class: 'fl-item-name' }, f.name), el('span', { class: 'muted small' }, `${f.nodes} nodes`)));
    }
  }
  async function open(id) {
    flow = await panurgos.flows.load(id);
    selected = null; lastOutput.clear(); nodeState.clear(); lastReport.clear();
    view.x = 40; view.y = 40; view.k = 1;
    showSurface(); render(); renderInspector(); refreshList();
  }
  async function fromTemplate(name) {
    flow = await panurgos.flows.template(name);
    selected = null; lastOutput.clear(); nodeState.clear();
    showSurface(); fitView(); render(); renderInspector(); refreshList();
    if (name === 'private-tool-builder') toast('Template added. Edit the “Private task + context” node, then press Run.', 'ok', 5000);
  }
  async function rename(id) {
    const f = await panurgos.flows.load(id);
    const name = await ask('Rename flow', f.name); if (!name) return;
    f.name = name; await panurgos.flows.save(f);
    if (flow?.id === id) { flow.name = name; $('#fl-name').value = name; }
    refreshList();
  }
  async function duplicate(id) {
    const f = await panurgos.flows.load(id);
    const map = {}; f.nodes.forEach((n) => (map[n.id] = uid()));
    const copy = { name: `${f.name} copy`, nodes: f.nodes.map((n) => ({ ...n, id: map[n.id] })), links: f.links.map((l) => ({ ...l, id: uid(), from: map[l.from], to: map[l.to] })) };
    const saved = await panurgos.flows.save(copy); open(saved.id);
  }
  async function remove(id) {
    if (!(await confirm('Delete this flow?', 'The flow is removed from this computer. Files it wrote stay where they are.', 'Delete', true))) return;
    await panurgos.flows.delete(id);
    if (flow?.id === id) { flow = null; showSurface(); }
    refreshList();
  }
  const save = U.debounce(async () => { if (flow) { const s = await panurgos.flows.save(flow); flow.updatedAt = s.updatedAt; $('#fl-saved').textContent = 'Saved'; } }, 500);
  const changed = () => { $('#fl-saved').textContent = 'Saving…'; save(); };

  // ---------------------------------------------------------------- surface + palette
  let aiWasOpen = null;
  function showSurface() {
    const on = $('.act.active')?.dataset.view === 'flows';
    $('#flows-surface').classList.toggle('hidden', !on);
    // Give the canvas room: tuck the agent panel away while Flows is open, and bring it back after.
    if (on && aiWasOpen === null) { aiWasOpen = !$('#ai').classList.contains('collapsed'); if (aiWasOpen) U.toggle('ai', false); }
    if (!on && aiWasOpen !== null) { if (aiWasOpen) U.toggle('ai', true); aiWasOpen = null; }
    $('#fl-empty').classList.toggle('hidden', !!flow);
    $('#fl-main').classList.toggle('hidden', !flow);
    if (flow) $('#fl-name').value = flow.name;
  }
  function renderPalette() {
    const box = $('#fl-palette'); box.innerHTML = '';
    const groups = {};
    for (const [type, t] of Object.entries(meta.types)) (groups[t.group] ||= []).push([type, t]);
    for (const [g, items] of Object.entries(groups)) {
      box.append(el('div', { class: 'fl-pal-group' }, g));
      for (const [type, t] of items) {
        box.append(el('button', { class: 'fl-pal-item', title: t.desc, onclick: () => addNode(type) },
          el('span', { class: 'fl-ico', style: `color:${GROUP_COLOR[t.group]}`, html: `<svg viewBox="0 0 24 24"><path d="${ICON[type]}"/></svg>` }),
          el('span', {}, t.label)));
      }
    }
  }
  function renderClaudeStatus() {
    $('#fl-claude').innerHTML = claude?.installed
      ? `<span class="dot ok"></span> Claude Code ${esc(claude.version)} found`
      : '<span class="dot bad"></span> Claude Code not found. Install it to use Claude Code steps.';
  }
  function addNode(type) {
    if (!flow) return toast('Open or create a flow first.');
    const r = $('#fl-canvas').getBoundingClientRect();
    const t = meta.types[type];
    const n = { id: uid(), type, title: t.label, x: Math.round((r.width / 2 - view.x) / view.k - 110), y: Math.round((r.height / 2 - view.y) / view.k - 40), config: defaults(type) };
    flow.nodes.push(n); selected = { kind: 'node', id: n.id };
    render(); renderInspector(); changed();
  }
  function defaults(type) {
    const s = U.state.settings;
    const firstLocal = Object.entries(meta.providers).find(([, p]) => p.local)?.[0] || 'panurgos';
    const firstCloud = Object.entries(meta.providers).find(([, p]) => !p.local)?.[0] || 'anthropic';
    if (type === 'model.local') return { providerId: meta.providers[s?.activeProvider]?.local ? s.activeProvider : firstLocal, instructions: '', extractFiles: true };
    if (type === 'model.cloud') return { providerId: meta.providers[s?.activeProvider]?.local === false ? s.activeProvider : firstCloud, instructions: '', extractFiles: true };
    if (type === 'claude.code') return { instructions: 'Implement the task in the current folder and summarise the files you wrote.', timeoutMin: 15, allowBash: false };
    if (type === 'output.files') return { folder: '', review: true };
    if (type === 'input.prompt') return { text: '' };
    if (type === 'input.files') return { paths: [] };
    return {};
  }

  // ---------------------------------------------------------------- canvas
  function applyView() { $('#fl-world').style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`; $('#fl-zoom').textContent = `${Math.round(view.k * 100)}%`; }
  function fitView() {
    if (!flow?.nodes.length) return;
    const r = $('#fl-canvas').getBoundingClientRect();
    const xs = flow.nodes.map((n) => n.x), ys = flow.nodes.map((n) => n.y);
    const w = Math.max(...xs) - Math.min(...xs) + 240, h = Math.max(...ys) - Math.min(...ys) + 160;
    view.k = Math.max(.6, Math.min(1, Math.min((r.width - 60) / w, (r.height - 60) / h)));   // stay readable; pan for the rest
    view.x = 30 - Math.min(...xs) * view.k; view.y = (r.height - h * view.k) / 2 - Math.min(...ys) * view.k + 20;
    applyView();
  }
  function portPos(n, side) { const elN = $(`.fl-node[data-id="${n.id}"]`); const h = elN ? elN.offsetHeight : 80; return { x: n.x + (side === 'out' ? 220 : 0), y: n.y + h / 2 }; }
  const curve = (a, b) => { const dx = Math.max(60, Math.abs(b.x - a.x) / 2); return `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`; };

  function render() {
    if (!flow) return;
    const world = $('#fl-world');
    world.querySelectorAll('.fl-node, .fl-link').forEach((x) => x.remove());
    for (const n of flow.nodes) world.append(renderNode(n));
    renderWires();
    applyView();
  }
  function nodeSummary(n) {
    const c = n.config || {};
    if (n.type.startsWith('model.')) return `${meta.providers[c.providerId]?.label || 'Choose a provider'}${c.model ? ' · ' + c.model : ''}`;
    if (n.type === 'claude.code') return claude?.installed ? `Isolated folder · ${c.allowBash ? 'can run commands' : 'files only'}` : 'Claude Code not installed';
    if (n.type === 'input.prompt') return (c.text || 'Empty prompt').slice(0, 70);
    if (n.type === 'input.files') return c.paths?.length ? `${c.paths.length} path(s)` : 'No files chosen';
    if (n.type === 'output.files') return `→ ${c.folder || 'workspace root'}${c.review === false ? '' : ' · review first'}`;
    return meta.types[n.type].desc;
  }
  function renderNode(n) {
    const t = meta.types[n.type], st = nodeState.get(n.id);
    const d = el('div', { class: `fl-node ${selected?.kind === 'node' && selected.id === n.id ? 'sel' : ''} ${st ? 'st-' + st.status : ''}`, 'data-id': n.id, style: `left:${n.x}px;top:${n.y}px;--gc:${GROUP_COLOR[t.group]}` },
      el('div', { class: 'fl-port in', title: 'Input' }),
      el('div', { class: 'fl-node-head' },
        el('span', { class: 'fl-ico', html: `<svg viewBox="0 0 24 24"><path d="${ICON[n.type]}"/></svg>` }),
        el('span', { class: 'fl-node-title' }, n.title),
        t.local ? el('span', { class: 'fl-badge local', title: 'Runs on this machine' }, 'LOCAL') : el('span', { class: 'fl-badge cloud', title: 'Sends data off this machine' }, 'CLOUD')),
      el('div', { class: 'fl-node-body' }, nodeSummary(n)),
      st ? el('div', { class: 'fl-node-status' }, el('span', { class: 'dot' }), st.info || { running: 'Running…', done: 'Done', error: 'Failed', skipped: 'Skipped', waiting: 'Waiting for you' }[st.status] || '') : null,
      el('div', { class: 'fl-port out', title: 'Drag to connect' }));
    if (n.type === 'model.cloud' && meta.providers[n.config?.providerId]?.local) d.querySelector('.fl-badge').outerHTML = '<span class="fl-badge local">LOCAL</span>';
    d.addEventListener('mousedown', (e) => startNodeDrag(e, n));
    d.querySelector('.fl-port.out').addEventListener('mousedown', (e) => startConnect(e, n));
    return d;
  }
  function renderWires() {
    const svg = $('#fl-wires'); svg.innerHTML = '';
    $('#fl-world').querySelectorAll('.fl-link').forEach((x) => x.remove());
    for (const l of flow.links) {
      const a = node(l.from), b = node(l.to); if (!a || !b) continue;
      const p1 = portPos(a, 'out'), p2 = portPos(b, 'in');
      const isSel = selected?.kind === 'link' && selected.id === l.id;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', curve(p1, p2));
      path.setAttribute('class', `fl-wire ${l.mode} ${isSel ? 'sel' : ''}`);
      svg.append(path);
      const mid = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
      const prof = profiles.find((p) => p.id === l.private?.profileId);
      const pill = el('button', { class: `fl-link ${l.mode} ${isSel ? 'sel' : ''}`, style: `left:${mid.x}px;top:${mid.y}px`, title: l.mode === 'private' ? 'Private link: you choose what crosses' : 'Plain link: passes everything',
        onmousedown: (e) => e.stopPropagation(), onclick: (e) => { e.stopPropagation(); select({ kind: 'link', id: l.id }); } },
        l.mode === 'private' ? el('span', { class: 'fl-lock', html: LOCK }) : null,
        l.mode === 'private' ? (prof?.name.replace(/ \(default\)$/, '') || 'Private') : 'Plain');
      $('#fl-world').append(pill);
    }
  }
  function select(s) { selected = s; render(); renderInspector(); }

  function startNodeDrag(e, n) {
    if (e.button !== 0 || e.target.closest('.fl-port')) return;
    e.stopPropagation();
    const sx = e.clientX, sy = e.clientY, ox = n.x, oy = n.y; let moved = false;
    const move = (ev) => {
      const dx = (ev.clientX - sx) / view.k, dy = (ev.clientY - sy) / view.k;
      if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
      n.x = Math.round((ox + dx) / 10) * 10; n.y = Math.round((oy + dy) / 10) * 10;
      const d = $(`.fl-node[data-id="${n.id}"]`); d.style.left = n.x + 'px'; d.style.top = n.y + 'px';
      renderWires();
    };
    const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); if (moved) changed(); else select({ kind: 'node', id: n.id }); };
    addEventListener('mousemove', move); addEventListener('mouseup', up);
  }
  function toWorld(ev) { const r = $('#fl-canvas').getBoundingClientRect(); return { x: (ev.clientX - r.left - view.x) / view.k, y: (ev.clientY - r.top - view.y) / view.k }; }
  function startConnect(e, from) {
    e.stopPropagation(); e.preventDefault();
    const start = portPos(from, 'out');
    const temp = document.createElementNS('http://www.w3.org/2000/svg', 'path'); temp.setAttribute('class', 'fl-wire temp'); $('#fl-wires').append(temp);
    const move = (ev) => temp.setAttribute('d', curve(start, toWorld(ev)));
    const up = (ev) => {
      removeEventListener('mousemove', move); removeEventListener('mouseup', up); temp.remove();
      const target = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.fl-node');
      const to = target && node(target.dataset.id);
      if (!to || to.id === from.id) return;
      if (to.type.startsWith('input.')) return toast('Inputs don’t take connections.');
      if (flow.links.some((l) => l.from === from.id && l.to === to.id)) return;
      const intoCloud = !meta.types[to.type].local && !(to.type === 'model.cloud' && meta.providers[to.config?.providerId]?.local);
      const l = { id: uid(), from: from.id, to: to.id, mode: intoCloud ? 'private' : 'plain', private: { profileId: 'strict', review: true, items: {}, localProviderId: '' } };
      flow.links.push(l); select({ kind: 'link', id: l.id }); changed();
      if (intoCloud) toast('This link leads to the cloud, so it starts as a private link.', '', 4000);
    };
    addEventListener('mousemove', move); addEventListener('mouseup', up);
  }
  function wireCanvas() {
    const c = $('#fl-canvas');
    c.addEventListener('mousedown', (e) => {
      if (e.button !== 0 && e.button !== 1) return;
      if (e.target.closest('.fl-node, .fl-link')) return;
      const sx = e.clientX, sy = e.clientY, ox = view.x, oy = view.y; let moved = false;
      const move = (ev) => { view.x = ox + ev.clientX - sx; view.y = oy + ev.clientY - sy; if (Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) > 3) moved = true; applyView(); };
      const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); if (!moved) select(null); };
      addEventListener('mousemove', move); addEventListener('mouseup', up);
    });
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = c.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
      const k = Math.max(.3, Math.min(1.8, view.k * (e.deltaY < 0 ? 1.1 : 1 / 1.1)));
      view.x = mx - (mx - view.x) * (k / view.k); view.y = my - (my - view.y) * (k / view.k); view.k = k; applyView();
    }, { passive: false });
    document.addEventListener('keydown', (e) => {
      if ($('#flows-surface').classList.contains('hidden') || !selected || /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) return;
      if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelected(); }
    });
  }
  async function deleteSelected() {
    if (!selected || run) return;
    if (selected.kind === 'node') { flow.nodes = flow.nodes.filter((n) => n.id !== selected.id); flow.links = flow.links.filter((l) => l.from !== selected.id && l.to !== selected.id); }
    else flow.links = flow.links.filter((l) => l.id !== selected.id);
    selected = null; render(); renderInspector(); changed();
  }

  // ---------------------------------------------------------------- inspector
  const field = (label, control, hint) => el('label', { class: 'fl-field' }, el('span', { class: 'fl-label' }, label), control, hint ? el('span', { class: 'fl-hint' }, hint) : null);
  const input = (value, onchange, attrs = {}) => { const i = el('input', { class: 'input', value: value ?? '', spellcheck: 'false', ...attrs }); i.oninput = () => onchange(attrs.type === 'number' ? Number(i.value) : i.value); return i; };
  const area = (value, onchange, rows = 6, ph = '') => { const t = el('textarea', { class: 'input fl-area', rows, spellcheck: 'false', placeholder: ph }); t.value = value ?? ''; t.oninput = () => onchange(t.value); return t; };
  const check = (checked, label, onchange) => { const i = el('input', { type: 'checkbox' }); i.checked = !!checked; i.onchange = () => onchange(i.checked); return el('label', { class: 'fl-check' }, i, el('span', {}, label)); };
  const select2 = (value, options, onchange) => { const s = el('select', { class: 'input' }, options.map(([v, l]) => el('option', { value: v, selected: v === value }, l))); s.onchange = () => onchange(s.value); return s; };

  function renderInspector() {
    const box = $('#fl-inspector'); box.innerHTML = '';
    if (!flow) return;
    if (!selected) {
      box.append(el('div', { class: 'fl-insp-empty' },
        el('h4', {}, 'How Flows work'),
        el('p', {}, 'Add steps from the sidebar, drag from a step’s right edge to another step to connect them, and press Run.'),
        el('p', {}, el('b', {}, 'Plain links '), 'pass everything through. ', el('b', {}, 'Private links '), '(lock icon) let you choose what crosses, scan it for the kinds of data you keep private, and pause to show you exactly what will be sent.'),
        el('p', { class: 'muted' }, 'Links into a cloud step start as private. Placeholders like [ORG_1] are put back automatically when results return to a local step.')));
      return;
    }
    if (selected.kind === 'node') return renderNodeInspector(box, node(selected.id));
    return renderLinkInspector(box, flow.links.find((l) => l.id === selected.id));
  }

  function renderNodeInspector(box, n) {
    if (!n) return;
    const t = meta.types[n.type], c = n.config;
    const set = (k) => (v) => { c[k] = v; changed(); updateNodeBody(n); };
    box.append(el('div', { class: 'fl-insp-head' }, el('span', { class: 'fl-ico', style: `color:${GROUP_COLOR[t.group]}`, html: `<svg viewBox="0 0 24 24"><path d="${ICON[n.type]}"/></svg>` }), el('b', {}, t.label)),
      el('p', { class: 'fl-hint' }, t.desc),
      field('Name', input(n.title, (v) => { n.title = v || t.label; changed(); const h = $(`.fl-node[data-id="${n.id}"] .fl-node-title`); if (h) h.textContent = n.title; })));
    const providers = (local) => Object.entries(meta.providers).filter(([, p]) => local === undefined || p.local === local).map(([id, p]) => [id, `${p.label}${p.local ? '' : '  ☁'}`]);
    switch (n.type) {
      case 'input.prompt':
        box.append(field('Text', area(c.text, set('text'), 12, 'The task, rules and any private context. It stays on this machine unless a private link lets it out.')));
        break;
      case 'input.files':
        box.append(field('Files or folders', area((c.paths || []).join('\n'), (v) => set('paths')(v.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)), 6, 'One path per line, relative to the open folder, e.g.\nsrc/billing\ndata/rules.md'),
          'Folders are read recursively (text files up to 512 KB, 200 files).'));
        break;
      case 'model.local':
      case 'model.cloud':
        box.append(field('Provider', select2(c.providerId, providers(n.type === 'model.local' ? true : undefined), (v) => { set('providerId')(v); render(); renderInspector(); }),
          n.type === 'model.local' ? 'Only providers on this machine are listed.' : 'Keys come from Settings › Models & API Keys. ☁ sends data off this machine.'),
        field('Model', input(c.model, set('model'), { placeholder: 'Default for this provider' })),
        field('Instructions', area(c.instructions, set('instructions'), 8, 'What this step should do with its input.')),
        field('Extra system prompt', area(c.system, set('system'), 3, 'Optional')),
        check(c.extractFiles !== false, 'Turn ```file:path blocks in the answer into files', set('extractFiles')));
        break;
      case 'claude.code':
        box.append(el('div', { class: `fl-note ${claude?.installed ? '' : 'warn'}`, html: claude?.installed
          ? `Runs <code>claude -p</code> (Claude Code ${esc(claude.version)}) in a fresh temporary folder holding only the files that reach this step. Claude Code’s telemetry and other non-essential traffic are turned off for these runs.`
          : 'Claude Code isn’t installed. Install it (npm install -g @anthropic-ai/claude-code) and sign in once in a terminal.' }),
        field('Instructions', area(c.instructions, set('instructions'), 7)),
        field('Model', input(c.model, set('model'), { placeholder: 'Claude Code default' })),
        field('Time limit (minutes)', input(c.timeoutMin ?? 15, set('timeoutMin'), { type: 'number', min: 1, max: 120 })),
        check(c.allowBash, 'Allow it to run commands (tests, installs) inside the temp folder', set('allowBash')));
        break;
      case 'logic.split':
        box.append(el('p', { class: 'fl-hint' }, 'Reads a JSON array, ## sections or a bulleted list from the input and starts one branch per item. Steps after it run once per item.'),
          check(c.includeFiles, 'Give every branch the input files too', set('includeFiles')));
        break;
      case 'logic.merge':
        box.append(field('Separator', input(c.separator, set('separator'), { placeholder: '---' })));
        break;
      case 'output.files':
        box.append(field('Folder in the workspace', input(c.folder, set('folder'), { placeholder: 'e.g. private-tool (empty = workspace root)' })),
          check(c.review !== false, 'Show me the files before writing', set('review')));
        break;
    }
    const out = lastOutput.get(n.id), st = nodeState.get(n.id);
    if (st || out) {
      box.append(el('div', { class: 'fl-insp-sep' }, 'Last run'));
      if (st?.error) box.append(el('div', { class: 'fl-note bad' }, st.error));
      if (st?.log?.length) box.append(el('div', { class: 'fl-log' }, st.log.slice(-8).map((l) => el('div', {}, l))));
      if (st?.stream) box.append(el('pre', { class: 'fl-out', id: 'fl-stream' }, st.stream.slice(-6000)));
      for (const [i, r] of (out || []).entries()) {
        box.append(el('div', { class: 'fl-out-head' }, out.length > 1 ? `Result ${i + 1}` : 'Result'));
        if (r.text) box.append(el('pre', { class: 'fl-out' }, r.text));
        for (const f of r.files) box.append(el('details', { class: 'fl-file' }, el('summary', {}, `${f.path} · ${f.size.toLocaleString()} chars`), el('pre', { class: 'fl-out' }, f.preview)));
      }
    }
    box.append(el('div', { class: 'fl-insp-foot' }, el('button', { class: 'btn danger', onclick: deleteSelected, disabled: !!run }, 'Delete step')));
  }
  function updateNodeBody(n) { const b = $(`.fl-node[data-id="${n.id}"] .fl-node-body`); if (b) b.textContent = nodeSummary(n); }

  function renderLinkInspector(box, l) {
    if (!l) return;
    const a = node(l.from), b = node(l.to);
    const toCloud = !meta.types[b.type].local && !(b.type === 'model.cloud' && meta.providers[b.config?.providerId]?.local);
    box.append(el('div', { class: 'fl-insp-head' }, el('b', {}, 'Link'), el('span', { class: 'muted' }, `${a.title} → ${b.title}`)));
    const seg = el('div', { class: 'fl-seg' },
      el('button', { class: l.mode === 'plain' ? 'on' : '', onclick: () => { l.mode = 'plain'; changed(); render(); renderInspector(); } }, 'Plain'),
      el('button', { class: l.mode === 'private' ? 'on' : '', onclick: () => { l.mode = 'private'; l.private ||= { profileId: 'strict', review: true, items: {} }; changed(); render(); renderInspector(); }, html: `${LOCK} Private` }));
    box.append(seg);
    if (l.mode === 'plain') {
      box.append(el('p', { class: 'fl-hint' }, 'Passes the task, every file and every value through unchanged.'),
        toCloud ? el('div', { class: 'fl-note warn' }, 'This link leads off your machine. Everything will be sent as-is.') : el('p', { class: 'fl-hint' }, 'Private placeholders such as [ORG_1] are put back automatically, because this link leads to a local step.'),
        el('div', { class: 'fl-insp-foot' }, el('button', { class: 'btn danger', onclick: deleteSelected, disabled: !!run }, 'Delete link')));
      return;
    }
    const p = l.private;
    const prof = profiles.find((x) => x.id === p.profileId) || profiles[0];
    const localProviders = Object.entries(meta.providers).filter(([, x]) => x.local).map(([id, x]) => [id, x.label]);
    box.append(
      field('What data to keep private', el('div', { class: 'fl-row' }, select2(p.profileId, profiles.map((x) => [x.id, x.name]), (v) => { p.profileId = v; changed(); render(); renderInspector(); }),
        el('button', { class: 'btn', onclick: () => editProfiles(p.profileId) }, 'Edit…'))),
      el('div', { class: 'fl-rules' }, meta.categories.map((c) => el('div', { class: `fl-rule a-${prof.rules[c.id]}`, title: c.hint }, el('span', {}, c.label), el('b', {}, ACTION_LABEL[prof.rules[c.id]] || prof.rules[c.id])))),
      check(p.review !== false, 'Pause and show me exactly what will be sent', (v) => { p.review = v; changed(); }),
      field('Local model for finding names and rewriting', select2(p.localProviderId || '', [['', 'Automatic (a local provider)'], ...localProviders], (v) => { p.localProviderId = v; changed(); }),
        'Name detection and the purpose rewrite always run on this machine.'));
    // Items: known from the last review report or remembered decisions.
    const rep = lastReport.get(l.id);
    const keys = new Map(Object.entries(p.items || {}).map(([k, d]) => [k, { key: k, label: k.replace(/^(file|var):/, ''), decision: d }]));
    for (const r of rep || []) keys.set(r.key, { key: r.key, label: r.label, decision: p.items?.[r.key] || r.decision });
    if (!keys.has('text')) keys.set('text', { key: 'text', label: 'Task text', decision: p.items?.text || 'redact' });
    box.append(el('div', { class: 'fl-insp-sep' }, 'What crosses this link'),
      el('p', { class: 'fl-hint' }, 'New files and values are held back until you choose. The review step lists everything the previous step produced.'),
      ...[...keys.values()].map((it) => el('div', { class: 'fl-item-row' }, el('span', { class: 'fl-item-label', title: it.key }, it.key === 'text' ? 'Task text' : it.label),
        select2(it.decision, ITEM_CHOICES, (v) => { p.items = { ...p.items, [it.key]: v }; changed(); }))),
      el('div', { class: 'fl-insp-foot' }, el('button', { class: 'btn danger', onclick: deleteSelected, disabled: !!run }, 'Delete link')));
  }
  const ITEM_CHOICES = [['redact', 'Send redacted'], ['send', 'Send (secrets still removed)'], ['withhold', 'Withhold']];
  const ACTION_LABEL = { placeholder: 'Placeholder', remove: 'Remove', block: 'Block', rewrite: 'Rewrite locally', allow: 'Allow' };

  // ---------------------------------------------------------------- privacy profiles editor
  async function editProfiles(focusId) {
    let cur = JSON.parse(JSON.stringify(profiles.find((p) => p.id === focusId) || profiles[0]));
    const dlg = $('#fl-dialog');
    const draw = () => {
      dlg.innerHTML = '';
      const isBuiltin = cur.builtin;
      const actionsFor = (cat) => (cat === 'purpose' ? ['allow', 'rewrite'] : meta.actions.filter((a) => a !== 'rewrite'));
      const box = el('div', { class: 'fl-dlg-box wide' },
        el('div', { class: 'fl-dlg-head' }, el('b', {}, 'Privacy profiles'), el('button', { class: 'icon-btn', onclick: close, html: '✕' })),
        el('div', { class: 'fl-prof' },
          el('div', { class: 'fl-prof-list' }, profiles.map((p) => el('button', { class: p.id === cur.id ? 'on' : '', onclick: () => { cur = JSON.parse(JSON.stringify(p)); draw(); } }, p.name, p.builtin ? el('span', { class: 'muted small' }, ' built-in') : null)),
            el('button', { class: 'btn', onclick: () => { cur = { ...JSON.parse(JSON.stringify(cur)), id: '', name: `${cur.name.replace(/ \(default\)$/, '')} (custom)`, builtin: false }; draw(); } }, '+ New from this')),
          el('div', { class: 'fl-prof-edit' },
            isBuiltin ? el('div', { class: 'fl-note' }, 'Built-in profiles can’t be changed. Use “New from this” to make your own.') : null,
            field('Name', input(cur.name, (v) => (cur.name = v), { disabled: isBuiltin })),
            el('table', { class: 'fl-rule-table' }, el('tbody', {}, meta.categories.map((c) => el('tr', {},
              el('td', {}, el('b', {}, c.label), el('div', { class: 'muted small' }, c.hint)),
              el('td', {}, select2(cur.rules[c.id], actionsFor(c.id).map((a) => [a, ACTION_LABEL[a]]), (v) => (cur.rules[c.id] = v))))))),
            field('People to always catch', area((cur.terms?.people || []).join('\n'), (v) => (cur.terms.people = v.split(/\r?\n/)), 3, 'One name per line')),
            field('Organisations to always catch', area((cur.terms?.orgs || []).join('\n'), (v) => (cur.terms.orgs = v.split(/\r?\n/)), 3, 'Your company, clients, suppliers')),
            field('Your own terms', area((cur.terms?.custom || []).join('\n'), (v) => (cur.terms.custom = v.split(/\r?\n/)), 3, 'Project names, product codes, internal jargon')),
            check(cur.detectWithLocalModel !== false, 'Also ask a local model to find names, organisations and places', (v) => (cur.detectWithLocalModel = v)))),
        el('div', { class: 'fl-dlg-foot' },
          !isBuiltin && cur.id ? el('button', { class: 'btn danger', onclick: async () => { profiles = await panurgos.flows.deleteProfile(cur.id); cur = JSON.parse(JSON.stringify(profiles[0])); draw(); render(); renderInspector(); } }, 'Delete profile') : el('span'),
          el('div', { class: 'spacer' }),
          el('button', { class: 'btn', onclick: close }, 'Close'),
          isBuiltin ? null : el('button', { class: 'btn primary', onclick: async () => {
            profiles = await panurgos.flows.saveProfile(cur);
            const saved = profiles.find((p) => p.name === cur.name && !p.builtin);
            if (saved) cur = JSON.parse(JSON.stringify(saved));
            toast('Profile saved.', 'ok'); draw(); render(); renderInspector();
          } }, 'Save profile')));
      if (isBuiltin) box.querySelectorAll('.fl-prof-edit select, .fl-prof-edit textarea, .fl-prof-edit input').forEach((x) => (x.disabled = true));
      dlg.append(box); dlg.classList.remove('hidden');
    };
    const close = () => dlg.classList.add('hidden');
    draw();
  }

  // ---------------------------------------------------------------- running
  async function start() {
    if (!flow || run) return;
    if (flow.nodes.some((n) => n.type === 'claude.code') && !claude?.installed) return toast('This flow uses Claude Code, which isn’t installed.', 'bad');
    nodeState.clear(); lastOutput.clear();
    const r = await panurgos.flows.start(flow);
    run = { id: r.runId };
    flow = r.flow;
    setRunning(true); render(); renderInspector();
  }
  function stop() { if (run) panurgos.flows.cancel(run.id); }
  function setRunning(on) {
    $('#fl-run').classList.toggle('hidden', on); $('#fl-stop').classList.toggle('hidden', !on);
    $('#fl-status').textContent = on ? 'Running…' : '';
    $('#fl-status').className = `fl-status ${on ? 'running' : ''}`;
  }
  function onEvent(e) {
    if (!flow || e.flowId && e.flowId !== flow.id && e.type !== 'review' && e.type !== 'writeReview') return;
    if (run && e.runId !== run.id) return;
    const st = (id) => { if (!nodeState.has(id)) nodeState.set(id, { status: 'running', log: [], stream: '' }); return nodeState.get(id); };
    switch (e.type) {
      case 'node': {
        const s = st(e.nodeId); s.status = e.status; s.info = e.info || '';
        if (e.status === 'done') { s.stream = ''; if (e.output) lastOutput.set(e.nodeId, e.output); }
        if (e.status === 'running' && !e.info) s.stream = '';
        refreshNode(e.nodeId);
        if (selected?.kind === 'node' && selected.id === e.nodeId) renderInspector();
        break;
      }
      case 'token': { const s = st(e.nodeId); s.stream += e.text; const p = $('#fl-stream'); if (p && selected?.id === e.nodeId) { p.textContent = s.stream.slice(-6000); p.scrollTop = p.scrollHeight; } else if (selected?.id === e.nodeId) renderInspector(); break; }
      case 'log': if (e.nodeId) { st(e.nodeId).log.push(e.text); if (selected?.id === e.nodeId) renderInspector(); } else toast(e.text, '', 5000); break;
      case 'link': flashLink(e); break;
      case 'linkItems': { const l = flow.links.find((x) => x.id === e.linkId); if (l) l.private.items = e.items; break; }
      case 'review': review(e); break;
      case 'writeReview': writeReview(e); break;
      case 'fsChanged': U.explorer?.refresh?.(); break;
      case 'done': finish('Finished', 'ok'); toast(`“${flow.name}” finished.`, 'ok'); break;
      case 'cancelled': finish('Stopped', ''); break;
      case 'error': {
        if (e.nodeId) { const s = st(e.nodeId); s.status = 'error'; s.error = e.error; s.info = 'Failed'; refreshNode(e.nodeId); }
        finish('Failed', 'bad'); toast(e.error, 'bad', 9000);
        if (e.nodeId) select({ kind: 'node', id: e.nodeId }); else if (e.linkId) select({ kind: 'link', id: e.linkId });
        break;
      }
    }
  }
  function finish(text, cls) {
    run = null; setRunning(false);
    $('#fl-status').textContent = text; $('#fl-status').className = `fl-status ${cls}`;
    $('#fl-dialog').classList.add('hidden');
    renderInspector();
  }
  function refreshNode(id) { const n = node(id); const old = $(`.fl-node[data-id="${id}"]`); if (n && old) { old.replaceWith(renderNode(n)); renderWires(); } }
  function flashLink(e) {
    const pill = [...$$('.fl-link')][flow.links.findIndex((l) => l.id === e.linkId)];
    if (!pill) return;
    pill.classList.add('flash'); setTimeout(() => pill.classList.remove('flash'), 900);
    if (e.mode === 'private') pill.title = `Last run: sent ${e.sentItems} item(s), withheld ${e.withheld}, ${e.findings} private value(s) replaced`;
  }

  function highlight(text) {
    return esc(text).replace(/\[(PERSON|ORG|AMOUNT|ID|SECRET|HOST|DATE|TERM|VALUE)_\d+\]|\[REMOVED\]/g, (m) => `<mark>${m}</mark>`);
  }
  function review(e) {
    lastReport.set(e.linkId, e.report);
    const dlg = $('#fl-dialog'); dlg.innerHTML = '';
    const decisions = {};
    const box = el('div', { class: 'fl-dlg-box wide' },
      el('div', { class: 'fl-dlg-head' }, el('span', { class: 'fl-lock big', html: LOCK }), el('b', {}, 'Review before sending'), el('span', { class: 'muted' }, `${e.from} → ${e.to}`)),
      el('p', { class: 'fl-hint' }, `Profile: ${e.profile}. This is exactly what will cross this link (${(e.bytes / 1024).toFixed(1)} KB). Highlighted parts are placeholders that are put back when results come home.`),
      el('div', { class: 'fl-review' }, e.report.map((r) => {
        const sel = select2(r.decision, ITEM_CHOICES, (v) => { decisions[r.key] = v; row.classList.toggle('withheld', v === 'withhold'); note.classList.remove('hidden'); });
        const note = el('div', { class: 'fl-hint hidden' }, 'Changed: the preview updates when you send, and your choice is remembered on this link.');
        const counts = {};
        for (const f of r.findings) counts[f.cat] = (counts[f.cat] || 0) + 1;
        const row = el('div', { class: `fl-rev-item ${r.decision === 'withhold' ? 'withheld' : ''}` },
          el('div', { class: 'fl-rev-top' }, el('b', {}, r.kind === 'text' ? 'Task text' : r.label), el('span', { class: 'muted small' }, r.kind), el('div', { class: 'spacer' }), sel),
          Object.keys(counts).length ? el('div', { class: 'fl-chips' }, Object.entries(counts).map(([c, n]) => el('span', { class: 'fl-chip' }, `${meta.categories.find((x) => x.id === c)?.label || c} ×${n}`))) : null,
          r.note ? el('div', { class: `fl-hint ${/failed/.test(r.note) ? 'warn-text' : ''}` }, r.note) : null,
          note,
          r.decision === 'withhold' ? el('div', { class: 'muted small' }, 'Held back. Nothing from this item will be sent.') : el('pre', { class: 'fl-out sendable', html: highlight(r.sent) }));
        return row;
      })),
      el('div', { class: 'fl-dlg-foot' },
        el('button', { class: 'btn', onclick: () => answer(false) }, 'Stop the run'),
        el('div', { class: 'spacer' }),
        el('button', { class: 'btn primary', onclick: () => answer(true) }, 'Send')));
    const answer = (approved) => { dlg.classList.add('hidden'); panurgos.flows.answer(e.runId, e.waitId, { approved, items: Object.keys(decisions).length ? decisions : undefined }); };
    dlg.append(box); dlg.classList.remove('hidden');
    const s = nodeState.get(flow.links.find((l) => l.id === e.linkId)?.to); if (s) { s.info = 'Waiting for you'; }
  }
  function writeReview(e) {
    const dlg = $('#fl-dialog'); dlg.innerHTML = '';
    const answer = (approved) => { dlg.classList.add('hidden'); panurgos.flows.answer(e.runId, e.waitId, { approved }); };
    dlg.append(el('div', { class: 'fl-dlg-box wide' },
      el('div', { class: 'fl-dlg-head' }, el('b', {}, `Write ${e.files.length} file(s) to your workspace?`)),
      el('div', { class: 'fl-review' }, e.files.map((f) => el('details', { class: 'fl-file' }, el('summary', {}, `${f.path} · ${f.size.toLocaleString()} chars`, f.exists ? el('span', { class: 'fl-chip warn' }, 'replaces existing file') : el('span', { class: 'fl-chip' }, 'new')), el('pre', { class: 'fl-out' }, f.preview)))),
      el('div', { class: 'fl-dlg-foot' }, el('button', { class: 'btn', onclick: () => answer(false) }, 'Don’t write'), el('div', { class: 'spacer' }), el('button', { class: 'btn primary', onclick: () => answer(true) }, 'Write files'))));
    dlg.classList.remove('hidden');
  }

  // ---------------------------------------------------------------- wiring
  function wire() {
    $('#fl-new').onclick = () => fromTemplate('blank');
    $('#fl-tpl-private').onclick = () => fromTemplate('private-tool-builder');
    $('#fl-empty-private').onclick = () => fromTemplate('private-tool-builder');
    $('#fl-empty-blank').onclick = () => fromTemplate('blank');
    $('#fl-profiles').onclick = () => editProfiles();
    $('#fl-run').onclick = start;
    $('#fl-stop').onclick = stop;
    $('#fl-fit').onclick = fitView;
    const relist = U.debounce(refreshList, 600);
    $('#fl-name').oninput = (e) => { if (flow) { flow.name = e.target.value || 'Untitled flow'; changed(); relist(); } };
    $('#fl-dialog').addEventListener('mousedown', (e) => { if (e.target.id === 'fl-dialog' && !run) $('#fl-dialog').classList.add('hidden'); });
    wireCanvas();
    bus.on('view', (v) => { if (v === 'flows' && !meta) init().then(showSurface); else showSurface(); if (v === 'flows' && flow) setTimeout(render, 0); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire); else wire();

  return { open, start, stop, fromTemplate, get flow() { return flow; } };
})();
