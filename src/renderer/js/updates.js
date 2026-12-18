// "Update available": a status-bar pill and a short dialog. The main process does the (permission-gated) check.
U.updates = (() => {
  const { $, esc, toast, modal } = U;
  let info = null;

  function show(u) {
    info = u;
    const pill = $('#st-update');
    if (!pill) return;
    pill.textContent = `Update available · ${u.version}`;
    pill.classList.remove('hidden');
  }

  async function details() {
    if (!info) return;
    const notes = info.notes?.length ? `<ul class="upd-notes">${info.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : '';
    const go = await modal({
      title: `Urgos Studio ${info.version} is available`,
      html: `<p>You have ${esc(info.current)}${info.date ? `. Released ${esc(info.date)}` : ''}.</p>${notes}
        <p class="muted small">Get the new installer from panurgos.com and run it. It upgrades in place and keeps your settings, keys and models.</p>`,
      buttons: [{ label: 'Later', value: false }, { label: 'Get the update', value: true, primary: true }]
    });
    if (go) window.open(info.url);
  }

  /** Help › Check for Updates (manual = always tell the user the outcome). */
  async function check(manual) {
    const r = await panurgos.updates.check();
    if (r.state === 'available') { show(r); if (manual) details(); return r; }
    if (!manual) return r;
    if (r.state === 'current') toast(`You're on the latest version (${r.current}).`, 'ok');
    else if (r.state === 'off') {
      const ok = await modal({
        title: 'Update checks are off',
        body: 'Urgos Studio only checks for new versions if you allow it. The check reads one small file from panurgos.com and sends nothing about you or your code. It is listed in the Network Ledger. Turn on update checks in Settings › Privacy & Security?',
        buttons: [{ label: 'Not now', value: false }, { label: 'Open settings', value: true, primary: true }]
      });
      if (ok) U.settingsUI.open('privacy');
    } else toast(`Couldn't check for updates: ${r.message || 'unknown error'}`, 'bad', 6000);
    return r;
  }

  panurgos.updates.onAvailable((u) => {
    const fresh = !info || info.version !== u.version;
    show(u);
    if (fresh) toast(`Urgos Studio ${u.version} is available. Click "Update available" in the status bar.`, '', 8000);
  });
  panurgos.updates.latest().then((u) => u && show(u));
  document.addEventListener('click', (e) => { if (e.target.closest?.('#st-update')) details(); });

  return { check, details, show };
})();
