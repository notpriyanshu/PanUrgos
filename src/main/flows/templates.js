// Starter flows. Each call returns fresh ids so a template can be added more than once.
const crypto = require('crypto');
const id = () => crypto.randomBytes(5).toString('hex');

function privateToolBuilder() {
  const n = { task: id(), plan: id(), split: id(), build: id(), merge: id(), integrate: id(), write: id() };
  return {
    name: 'Private tool builder',
    nodes: [
      { id: n.task, type: 'input.prompt', x: 40, y: 340, title: 'Private task + context', config: {
        text: 'Describe the private tool you need, then paste the business rules and context it must follow.\n\n' +
          'Example: Build a tool for Northwind Traders Pvt Ltd that matches supplier invoices (INV-xxxxx) to purchase orders, ' +
          'flags any mismatch over ₹10,000 for Asha Rao in Finance, and writes a daily CSV summary. Our PO numbers look like PO-2026-0412.' } },
      { id: n.plan, type: 'model.local', x: 300, y: 200, title: 'Plan (local)', config: {
        providerId: 'panurgos', extractFiles: false,
        instructions: 'You are planning a private internal tool from the task and context below. First write the rules the tool must follow. ' +
          'Then break the work into independent code modules. End your answer with a JSON array, one object per module: ' +
          '{"module": "...", "spec": "...", "files": ["..."]}. Each spec must be a self-contained, generic programming task with exact inputs, outputs ' +
          'and data formats. Specs must not mention the business, people, customers or why the tool exists.' } },
      { id: n.split, type: 'logic.split', x: 560, y: 200, title: 'One task per module', config: {} },
      { id: n.build, type: 'claude.code', x: 820, y: 200, title: 'Build module (Claude Code)', config: {
        instructions: 'Implement this module in the current folder. Write clean, well-structured code with basic tests. ' +
          'Finish with a short summary of the files you wrote.', timeoutMin: 15, allowBash: false } },
      { id: n.merge, type: 'logic.merge', x: 1080, y: 200, title: 'Collect modules', config: {} },
      { id: n.integrate, type: 'model.local', x: 1340, y: 200, title: 'Integrate (local)', config: {
        providerId: 'panurgos', extractFiles: true,
        instructions: 'You receive generic code modules and the original private task with its business rules. Integrate the modules into the finished private tool: ' +
          'wire them together, apply the business rules and names from the context, and add a README. Output every final file as a ```file:path block.' } },
      { id: n.write, type: 'output.files', x: 1600, y: 200, title: 'Write tool files', config: { folder: 'private-tool', review: true } }
    ],
    links: [
      { from: n.task, to: n.plan, mode: 'plain' },
      { from: n.plan, to: n.split, mode: 'plain' },
      { from: n.split, to: n.build, mode: 'private', private: { profileId: 'strict', review: true, items: { text: 'redact' } } },
      { from: n.build, to: n.merge, mode: 'plain' },
      { from: n.merge, to: n.integrate, mode: 'plain' },
      { from: n.task, to: n.integrate, mode: 'plain' },
      { from: n.integrate, to: n.write, mode: 'plain' }
    ].map((l) => ({ id: id(), ...l }))
  };
}

function blank() {
  const a = id(), b = id(), c = id();
  return {
    name: 'New flow',
    nodes: [
      { id: a, type: 'input.prompt', x: 60, y: 200, title: 'Prompt', config: { text: '' } },
      { id: b, type: 'model.local', x: 380, y: 200, title: 'Local model', config: { providerId: 'panurgos', instructions: '' } },
      { id: c, type: 'output.view', x: 700, y: 200, title: 'Show result', config: {} }
    ],
    links: [{ id: id(), from: a, to: b, mode: 'plain' }, { id: id(), from: b, to: c, mode: 'plain' }]
  };
}

const TEMPLATES = { 'private-tool-builder': privateToolBuilder, blank };
module.exports = { TEMPLATES };
