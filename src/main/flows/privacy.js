// PanUrgos Flows: privacy rules for private links.
//
// A private link decides, per item, what crosses it (send / send redacted / withhold), and scans what it sends
// for kinds of data the user wants kept private. Each kind has an action:
//   placeholder - swap each value for a stable token like [PERSON_1]; restored when results come back to a local step
//   remove      - delete the value
//   block       - stop the run if the value is present
//   rewrite     - (purpose only) have a local model restate the task as a neutral, generic job
//   allow       - leave it alone
// Pattern rules catch structured data (emails, amounts, IDs, keys, IPs, paths, dates). Names, organisations and places
// are found from the user's own term lists and, optionally, by asking a LOCAL model to list them.

const CATEGORIES = [
  { id: 'people', label: 'People', hint: 'names, emails, phone numbers, addresses', token: 'PERSON' },
  { id: 'orgs', label: 'Organisations', hint: 'your company, clients, suppliers', token: 'ORG' },
  { id: 'money', label: 'Money', hint: 'amounts, prices, salaries, balances', token: 'AMOUNT' },
  { id: 'ids', label: 'Identifiers', hint: 'customer, invoice, order, employee and tax IDs', token: 'ID' },
  { id: 'secrets', label: 'Secrets', hint: 'API keys, passwords, tokens, private keys', token: 'SECRET' },
  { id: 'infra', label: 'Infrastructure', hint: 'internal hosts, IP addresses, file paths, connection strings', token: 'HOST' },
  { id: 'dates', label: 'Dates and places', hint: 'specific dates, locations', token: 'DATE' },
  { id: 'purpose', label: 'Purpose', hint: 'what the work is really for (rewritten by your local model)', token: '' },
  { id: 'custom', label: 'Your own terms', hint: 'project names, product codes, internal jargon', token: 'TERM' }
];
const ACTIONS = ['placeholder', 'remove', 'block', 'rewrite', 'allow'];

const P = {
  email: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  // Candidate phone numbers; detect() keeps only those with 8-15 digits and a + or separator (or 10+ digits).
  phone: /(?<![\w.+])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?)?\d{2,5}(?:[\s.-]\d{2,5}){0,3}(?!\w|\.\d)/g,
  money: /(?:[$€£¥₹]|\b(?:USD|EUR|GBP|INR|JPY|AUD|CAD|CHF|Rs\.?)\s?)\s?\d[\d,]*(?:\.\d+)?(?:\s?(?:k|m|bn|million|billion|lakh|crore))?\b|\b\d[\d,]*(?:\.\d+)?\s?(?:USD|EUR|GBP|INR|dollars|euros|rupees)\b/gi,
  ids: [
    /\b(?:INV|PO|ORD|CUST|EMP|ACC|TKT|SKU|REF|ID)[-_#]?\d{3,}\b/gi,
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g,                       // IBAN-like
    /\b[A-Z]{5}\d{4}[A-Z]\b/g,                                  // Indian PAN
    /\b\d{2}[A-Z]{5}\d{4}[A-Z]\d[Z][A-Z\d]\b/g,                 // Indian GSTIN
    /\b\d{9,18}\b/g                                             // long account-style numbers
  ],
  secrets: [
    /sk-[A-Za-z0-9_\-]{16,}/g, /ghp_[A-Za-z0-9]{30,}/g, /github_pat_[A-Za-z0-9_]{30,}/g, /AKIA[0-9A-Z]{16}/g,
    /xox[abprs]-[A-Za-z0-9-]{10,}/g, /AIza[0-9A-Za-z\-_]{35}/g, /re_[A-Za-z0-9_]{20,}/g, /GOCSPX-[A-Za-z0-9_-]{20,}/g,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    /(?<=(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*['"]?)[^\s'"]{6,}/gi
  ],
  infra: [
    /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|mssql|sqlserver):\/\/[^\s'"]+/gi,
    /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?::\d{2,5})?\b/g,
    /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:internal|local|lan|corp|intranet|private|home\.arpa)\b/gi,
    /\b[A-Za-z]:\\(?:[^\\\s:*?"<>|]+\\)*[^\\\s:*?"<>|]*/g,
    /(?<![\w.])\/(?:home|Users|var|srv|opt|mnt|data|etc)\/[^\s'"]+/g
  ],
  dates: [
    /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?\b/g,
    /\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/g,
    /\b\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?,?\s+\d{4}\b/gi,
    /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\b/gi
  ],
  orgSuffix: /\b(?:[A-Z][A-Za-z0-9&'.-]*\s+){1,4}(?:Inc|Ltd|LLC|LLP|GmbH|S\.A\.|SAS|BV|AG|Pvt\.?\s+Ltd|Private\s+Limited|Limited|Corp(?:oration)?|Co\.)\b\.?/g
};

const BUILTIN_PROFILES = [
  {
    id: 'strict', name: 'Strict (default)', builtin: true,
    rules: { people: 'placeholder', orgs: 'placeholder', money: 'placeholder', ids: 'placeholder', secrets: 'remove', infra: 'placeholder', dates: 'placeholder', purpose: 'rewrite', custom: 'placeholder' },
    terms: { people: [], orgs: [], custom: [] }, detectWithLocalModel: true
  },
  {
    id: 'balanced', name: 'Balanced', builtin: true,
    rules: { people: 'placeholder', orgs: 'placeholder', money: 'allow', ids: 'placeholder', secrets: 'remove', infra: 'placeholder', dates: 'allow', purpose: 'allow', custom: 'placeholder' },
    terms: { people: [], orgs: [], custom: [] }, detectWithLocalModel: true
  },
  {
    id: 'code', name: 'Code only (secrets out)', builtin: true,
    rules: { people: 'allow', orgs: 'allow', money: 'allow', ids: 'allow', secrets: 'block', infra: 'placeholder', dates: 'allow', purpose: 'allow', custom: 'placeholder' },
    terms: { people: [], orgs: [], custom: [] }, detectWithLocalModel: false
  }
];

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Placeholder vault for one run: the same value always gets the same token, so results can be restored. */
class Vault {
  constructor() { this.byValue = new Map(); this.byToken = new Map(); this.counters = {}; }
  token(cat, value) {
    const key = `${cat}\u0000${value}`;
    if (this.byValue.has(key)) return this.byValue.get(key);
    const base = CATEGORIES.find((c) => c.id === cat)?.token || 'VALUE';
    this.counters[base] = (this.counters[base] || 0) + 1;
    const t = `[${base}_${this.counters[base]}]`;
    this.byValue.set(key, t); this.byToken.set(t, value);
    return t;
  }
  restore(text) {
    if (!this.byToken.size || typeof text !== 'string') return text;
    return text.replace(/\[(?:PERSON|ORG|AMOUNT|ID|SECRET|HOST|DATE|TERM|VALUE)_\d+\]/g, (t) => (this.byToken.has(t) ? this.byToken.get(t) : t));
  }
  toJSON() { return Object.fromEntries(this.byToken); }
}

/** Find sensitive values in text. Returns [{ cat, value, start, end }], non-overlapping, earliest-longest first. */
function detect(text, profile, entities = {}) {
  const found = [];
  const add = (cat, re, keep) => {
    re.lastIndex = 0;
    for (let m; (m = re.exec(text));) {
      if (!m[0]) { re.lastIndex++; continue; }
      let value = m[0];
      if (cat === 'infra') value = value.replace(/[.,;:)\]]+$/, '');   // a path at the end of a sentence
      if (!value || (keep && !keep(value))) continue;
      found.push({ cat, value, start: m.index, end: m.index + value.length });
    }
  };
  const isPhone = (v) => {
    const digits = v.replace(/\D/g, '').length;
    return digits >= 8 && digits <= 15 && (/^\+/.test(v) || /[\s.-]/.test(v.trim()) || digits >= 10) && !/^\d{4}[-.]\d{2}[-.]\d{2}$/.test(v);
  };
  const want = (cat) => (profile.rules?.[cat] || 'allow') !== 'allow';
  if (want('secrets')) P.secrets.forEach((re) => add('secrets', re));
  if (want('infra')) P.infra.forEach((re) => add('infra', re));
  if (want('people')) { add('people', P.email); add('people', P.phone, isPhone); }
  if (want('money')) add('money', P.money);
  if (want('ids')) P.ids.forEach((re) => add('ids', re));
  if (want('dates')) P.dates.forEach((re) => add('dates', re));
  if (want('orgs')) add('orgs', P.orgSuffix);
  const lists = {
    people: [...(profile.terms?.people || []), ...(entities.people || [])],
    orgs: [...(profile.terms?.orgs || []), ...(entities.orgs || [])],
    dates: entities.places || [],
    custom: profile.terms?.custom || []
  };
  for (const [cat, list] of Object.entries(lists)) {
    if (!want(cat)) continue;
    for (const term of new Set(list.map((t) => String(t).trim()).filter((t) => t.length >= 2))) {
      add(cat, new RegExp(`(?<![\\w])${escRe(term)}(?![\\w])`, 'gi'));
    }
  }
  // Keep non-overlapping matches: earliest start, then longest.
  found.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const out = []; let last = -1;
  for (const f of found) if (f.start >= last) { out.push(f); last = f.end; }
  return out;
}

/** Apply a profile's rules to text. Returns { text, findings, blocked }. `rewrite` (purpose) is handled by the engine. */
function applyRules(text, profile, vault, entities) {
  const findings = detect(text, profile, entities);
  const blocked = [];
  let out = '', pos = 0;
  for (const f of findings) {
    const action = profile.rules?.[f.cat] || 'allow';
    out += text.slice(pos, f.start);
    if (action === 'placeholder') out += vault.token(f.cat, f.value);
    else if (action === 'remove') out += f.cat === 'secrets' ? '[REMOVED]' : '';
    else { if (action === 'block') blocked.push(f); out += f.value; }
    pos = f.end;
  }
  out += text.slice(pos);
  return { text: out, findings: findings.map((f) => ({ cat: f.cat, value: f.value, action: profile.rules?.[f.cat] || 'allow' })), blocked };
}

/** Always-on secret scrub for items sent "as-is": keys and passwords never leave unredacted. */
function scrubSecrets(text, vault) {
  return applyRules(text, { rules: { secrets: 'remove' } }, vault, {}).text;
}

function normaliseProfile(p) {
  const rules = {};
  for (const c of CATEGORIES) rules[c.id] = ACTIONS.includes(p?.rules?.[c.id]) ? p.rules[c.id] : 'allow';
  if (rules.purpose !== 'rewrite' && rules.purpose !== 'allow') rules.purpose = 'allow';
  if (rules.custom === 'rewrite') rules.custom = 'placeholder';
  const list = (a) => (Array.isArray(a) ? a.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 500) : []);
  return {
    id: String(p?.id || `p_${Date.now().toString(36)}`), name: String(p?.name || 'Untitled profile').slice(0, 80),
    rules, terms: { people: list(p?.terms?.people), orgs: list(p?.terms?.orgs), custom: list(p?.terms?.custom) },
    detectWithLocalModel: p?.detectWithLocalModel !== false, builtin: false
  };
}

module.exports = { CATEGORIES, ACTIONS, BUILTIN_PROFILES, Vault, detect, applyRules, scrubSecrets, normaliseProfile };
