// Engine test for PanUrgos Flows with stand-in models and a stand-in Claude Code. Run: node test/flows.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

// Stand-in Claude Code: echoes the prompt it received into one file per task.
const sent = [];
require.cache[require.resolve('../src/main/flows/claudecode')] = {
  exports: { detect: async () => ({ installed: true, version: 'test' }),
    run: async ({ prompt, files }) => { sent.push(prompt); return { text: 'built', files: [{ path: `mod_${sent.length}.py`, content: `# generated for: ${prompt.split('\n')[0]}` }], costUsd: 0 }; } }
};
const { FlowEngine } = require('../src/main/flows/engine');
const { TEMPLATES } = require('../src/main/flows/templates');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flows-test-'));
const workspace = path.join(tmp, 'ws'); fs.mkdirSync(workspace);
const ledger = { items: [], add(e) { this.items.push(e); }, update() {} };
const store = { getSettings: () => ({ activeProvider: 'panurgos', privacy: { localOnly: false } }) };
const prompts = [];
const gateway = {
  isLocal: async (id) => id !== 'anthropic',
  run: async ({ purpose, messages }) => {
    const text = messages[0].content; prompts.push({ purpose, text });
    if (/find names/.test(purpose)) return '{"people":["Asha Rao"],"orgs":["Northwind Traders Pvt Ltd"],"places":[]}';
    if (/rewrite purpose/.test(purpose)) return text.replace(/^.*\n?/, 'Generic task: ') ;
    if (/Plan \(local\)/.test(purpose)) return 'Rules: match invoices.\n[{"module":"parser","spec":"Parse invoices like INV-20931 for Northwind Traders Pvt Ltd sent by Asha Rao"},{"module":"report","spec":"Write a CSV summary of mismatches over ₹10,000"}]';
    if (/Integrate \(local\)/.test(purpose)) return 'Done.\n```file:README.md\nTool for ' + (text.includes('Northwind Traders Pvt Ltd') ? 'Northwind Traders Pvt Ltd' : 'UNKNOWN') + '\n```';
    return 'ok';
  }
};
const events = [];
const engine = new FlowEngine({ dir: path.join(tmp, 'flows'), gateway, ledger, store, getWorkspace: () => workspace,
  emit: (e) => {
    events.push(e);
    if (e.type === 'review') setTimeout(() => engine.answer(e.runId, e.waitId, { approved: true }), 5);
    if (e.type === 'writeReview') setTimeout(() => engine.answer(e.runId, e.waitId, { approved: true }), 5);
  } });

(async () => {
  const flow = engine.save(TEMPLATES['private-tool-builder']());
  const { runId } = engine.start(flow);
  await new Promise((r) => { const t = setInterval(() => { if (events.some((e) => e.runId === runId && ['done', 'error', 'cancelled'].includes(e.type))) { clearInterval(t); r(); } }, 20); });
  const end = events.find((e) => ['done', 'error', 'cancelled'].includes(e.type));
  assert.strictEqual(end.type, 'done', 'run should finish: ' + (end.error || ''));

  // Fan-out: one Claude Code call per module.
  assert.strictEqual(sent.length, 2, 'Claude Code runs once per module');
  // Nothing private reached Claude Code.
  for (const s of sent) {
    assert(!/Northwind|Asha|INV-20931|₹10,000/.test(s), 'private values must not reach Claude Code:\n' + s);
  }
  assert(sent.some((s) => /\[ORG_1\]|\[PERSON_1\]|\[ID_1\]|\[AMOUNT_1\]/.test(s)), 'placeholders are used instead');
  // The review showed what would be sent.
  const review = events.find((e) => e.type === 'review');
  assert(review && review.report.length && review.report[0].findings.length, 'review lists findings');
  // Back on the local side, the integrate step saw the real names (from the private context link) and files were written.
  const readme = fs.readFileSync(path.join(workspace, 'private-tool', 'README.md'), 'utf8');
  assert(/Northwind Traders Pvt Ltd/.test(readme), 'local integrate step works with real names');
  // Module files from Claude Code passed through merge into integrate (local) with placeholders restored.
  const integratePrompt = prompts.find((p) => /Integrate/.test(p.purpose)).text;
  assert(/mod_1\.py/.test(integratePrompt) && /mod_2\.py/.test(integratePrompt), 'integrate receives both modules');
  assert(!/\[ORG_1\]/.test(integratePrompt), 'placeholders are restored before the local integrate step');

  console.log('PASS  fan-out per module (2 Claude Code calls)');
  console.log('PASS  no private values reached Claude Code; placeholders sent instead');
  console.log('PASS  review event listed findings before sending');
  console.log('PASS  placeholders restored for the local integrate step');
  console.log('PASS  files written after review');
  console.log('\nsample of what Claude Code received:\n' + sent[0].slice(0, 400));
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
