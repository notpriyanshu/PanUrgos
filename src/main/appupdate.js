// Urgos Studio — "Update available" check.
//
// Reads one small public file, https://panurgos.com/version.json, which is updated when a new version ships:
//   { "version": "1.1.0", "date": "2027-01-10", "notes": ["What changed", ...] }
// Only runs when the user allows update checks (Settings › Privacy & Security), goes through the guarded
// network layer (allow-listed host, logged in the Network Ledger) and sends nothing but the request itself.
// It never downloads or installs anything: it tells the user, who gets the new installer from panurgos.com.

const UPDATE_URL = 'https://panurgos.com/version.json';
const DOWNLOAD_URL = 'https://panurgos.com/#download';

/** Compare dotted versions: 1 if a > b, -1 if a < b, 0 if equal. Pre-release tags count as older. */
function compare(a, b) {
  const parse = (v) => {
    const [core, pre] = String(v).trim().replace(/^v/i, '').split('-');
    return { n: core.split('.').map((x) => parseInt(x, 10) || 0), pre: pre || '' };
  };
  const A = parse(a), B = parse(b);
  for (let i = 0; i < Math.max(A.n.length, B.n.length); i++) {
    const d = (A.n[i] || 0) - (B.n[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  if (A.pre && !B.pre) return -1;
  if (!A.pre && B.pre) return 1;
  return A.pre < B.pre ? -1 : A.pre > B.pre ? 1 : 0;
}

function createUpdater({ net, getSettings, currentVersion }) {
  let last = null; // the newest available update found this session

  /** @returns {{state:'off'|'current'|'available'|'error', current:string, version?, notes?, date?, url?, message?}} */
  async function check() {
    const current = currentVersion();
    if (!getSettings().privacy?.allowUpdates) return { state: 'off', current };
    try {
      const j = await net.getJson(UPDATE_URL, { scope: 'app', purpose: 'Check for a new Urgos Studio version' });
      if (!j || typeof j.version !== 'string' || !/^v?\d+(\.\d+){0,3}(-[\w.]+)?$/.test(j.version.trim())) throw new Error('The version file is not in the expected format.');
      if (compare(j.version, current) <= 0) { last = null; return { state: 'current', current }; }
      const notes = (Array.isArray(j.notes) ? j.notes : j.notes ? [j.notes] : []).map((n) => String(n).slice(0, 300)).slice(0, 12);
      last = { state: 'available', current, version: j.version.trim().replace(/^v/i, ''), date: typeof j.date === 'string' ? j.date.slice(0, 20) : '', notes, url: DOWNLOAD_URL };
      return last;
    } catch (e) {
      return { state: 'error', current, message: e.message };
    }
  }

  return { check, latest: () => last };
}

module.exports = { createUpdater, compare, UPDATE_URL, DOWNLOAD_URL };
