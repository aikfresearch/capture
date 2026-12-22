/* AIKF Capture: Oberfläche */
'use strict';
(function () {
  const A = self.AIKF;
  const $ = (id) => document.getElementById(id);
  const text = $('text'), box = $('box'), send = $('send'), dialog = $('setup');
  const DESKTOP_HINT = ' Grosse Dateien kannst du am Desktop direkt in 01_Source_Library/Inbox legen.';
  let files = [];        // {name, mime, size, buf, problem, thumb}
  let adding = Promise.resolve();
  let sending = false;
  let group = null;      // zuletzt gesendete Erfassung für die Statuszeile
  let leftover = 0;
  let confirmRemove = '';

  /* ----- Hilfen ----- */
  function el(tag, cls, content) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (content !== undefined) n.textContent = content;
    return n;
  }
  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(ns, 'svg');
    s.append(Object.assign(document.createElementNS(ns, 'use')));
    s.firstChild.setAttribute('href', '#i-' + name);
    s.setAttribute('aria-hidden', 'true');
    return s;
  }
  function button(cls, label, content, onClick) {
    const b = el('button', cls);
    b.type = 'button';
    b.setAttribute('aria-label', label);
    b.append(content);
    b.addEventListener('click', onClick);
    return b;
  }
  const size = (n) => n < 1024 ? n + ' Bytes' : n < 1048576 ? Math.round(n / 1024) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
  function say(node, message, kind) {
    if (node.textContent !== message) node.textContent = message;
    node.className = 'status' + (kind ? ' ' + kind : '');
  }
  const status = (m, kind) => say($('status'), m, kind);
  function hint(message) {
    $('hint').textContent = message || '';
    $('hint').hidden = !message;
  }
  function insertText(value) {
    const v = value.trim();
    if (!v || text.value.includes(v)) return;
    text.value = text.value.trim() ? text.value.replace(/\s+$/, '') + '\n' + v : v;
  }

  /* ----- Dateien ----- */
  function stamp() {
    const d = new Date(), p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '_' + p(d.getHours()) + '-' + p(d.getMinutes()) + '-' + p(d.getSeconds());
  }
  function addFiles(list, pasted) {
    freshInput();
    const items = Array.from(list);
    adding = adding.then(async () => {
      for (const f of items) {
        let name = f.name || '';
        const ext = A.EXT_BY_MIME[(f.type || '').split(';')[0].toLowerCase()];
        if (pasted && /^(image\/)/.test(f.type) && (!name || /^image\.\w+$/i.test(name))) name = 'Screenshot_' + stamp() + '.' + (ext || 'png');
        if (!name) name = 'Datei_' + stamp();
        if (!A.extOf(name) && ext) name += '.' + ext;
        const item = { name, mime: f.type || 'application/octet-stream', size: f.size, buf: null, problem: A.fileProblem(name, f.size) };
        if (!item.problem) {
          try {
            item.buf = f.buf || await f.arrayBuffer();
            item.size = item.buf.byteLength;
            item.problem = A.fileProblem(name, item.size);
          } catch (e) { item.problem = 'Datei nicht lesbar'; }
        }
        if (!item.problem && /\.(png|jpe?g|gif|webp|bmp)$/i.test(name)) item.thumb = URL.createObjectURL(new Blob([item.buf], { type: f.type || 'image/png' }));
        files.push(item);
      }
      const bad = files.filter((f) => f.problem);
      if (bad.length) {
        hint((bad.length === 1 ? '1 Datei kann' : bad.length + ' Dateien können') + ' nicht gesendet werden.' +
          (bad.some((f) => f.size > A.LIMITS.filesBytes) ? DESKTOP_HINT : ''));
      }
      renderFiles();
    });
    return adding;
  }
  function dropItem(item) {
    if (item.thumb) URL.revokeObjectURL(item.thumb);
    files = files.filter((x) => x !== item);
    if (!files.some((f) => f.problem)) hint('');
    renderFiles();
  }
  function renderFiles() {
    $('files').replaceChildren(...files.map((f) => {
      const li = el('li', f.problem ? 'bad' : '');
      let pic;
      if (f.thumb) {
        pic = el('img', 'thumb');
        pic.alt = '';
        pic.src = f.thumb;
      } else pic = el('span', 'thumb', (A.extOf(f.name) || '?').slice(0, 4).toUpperCase());
      const meta = el('div', 'meta'), name = el('span', 'name', f.name);
      name.title = f.name;
      meta.append(name, el('span', 'sub', f.problem ? 'Wird nicht gesendet: ' + f.problem + ' (' + size(f.size) + ')' : size(f.size)));
      li.append(pic, meta, button('icon-btn', f.name + ' entfernen', icon('x'), () => dropItem(f)));
      return li;
    }));
  }

  /* ----- Eingaben ----- */
  document.addEventListener('paste', (e) => {
    if (dialog.open || !e.clipboardData) return;
    const list = Array.from(e.clipboardData.files);
    const plain = e.clipboardData.getData('text/plain');
    // Office legt neben Text oft ein Vorschaubild ab. Dann zählt der Text.
    if (list.length && !(plain.trim() && list.every((f) => f.type.startsWith('image/')))) {
      e.preventDefault();
      addFiles(list, true);
    } else if (plain && e.target !== text) {
      e.preventDefault();
      insertText(plain);
    }
  });
  let depth = 0;
  document.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; if (!dialog.open) box.classList.add('over'); });
  document.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; box.classList.remove('over'); } });
  document.addEventListener('dragover', (e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    box.classList.remove('over');
    if (dialog.open || !e.dataTransfer) return;
    const dt = e.dataTransfer, good = [];
    let folders = 0;
    const items = Array.from(dt.items || []).filter((i) => i.kind === 'file');
    const all = Array.from(dt.files);
    all.forEach((f, i) => {
      const entry = items[i] && items[i].webkitGetAsEntry && items[i].webkitGetAsEntry();
      if (entry && entry.isDirectory) folders++; else good.push(f);
    });
    if (good.length) addFiles(good);
    else if (!all.length) insertText(dt.getData('text/uri-list').split(/\r?\n/).filter((l) => l && l[0] !== '#').join('\n') || dt.getData('text/plain'));
    if (folders) adding.then(() => hint('Ordner können nicht hinzugefügt werden. Bitte die Dateien einzeln wählen.'));
  });
  for (const id of ['camera', 'doc', 'mail', 'table']) {
    const input = $('pick-' + id);
    input.addEventListener('change', () => { addFiles(input.files, id === 'camera'); input.value = ''; });
  }
  document.querySelector('.tools').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.tool !== 'link') return $('pick-' + b.dataset.tool).click();
    let clip = '';
    try { clip = await navigator.clipboard.readText(); } catch (x) { /* nicht erlaubt oder nicht vorhanden */ }
    const found = A.findUrls(clip);
    if (found.length) { insertText(found.join('\n')); hint(''); }
    else hint('Kein Link in der Zwischenablage gefunden. Du kannst ihn direkt ins Feld einfügen.');
    text.focus();
  });
  text.addEventListener('input', freshInput);
  text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(false); } });

  /* ----- Senden ----- */
  async function submit(allowDuplicate) {
    if (sending) return; // Doppelklickschutz
    sending = true;
    send.disabled = true;
    $('dup').hidden = true;
    group = null; // eine frühere Erfolgsmeldung darf nicht stehen bleiben
    status('Wird gespeichert …');
    try {
      await adding;
      const good = files.filter((f) => !f.problem);
      const value = text.value;
      if (!value.trim() && !good.length) {
        status(files.length ? 'Nicht gesendet: keine zulässige Datei vorhanden.' : 'Bitte zuerst etwas einfügen.', files.length ? 'bad' : '');
        return;
      }
      if (new TextEncoder().encode(value).length > A.LIMITS.textBytes) {
        status('Nicht gesendet: Text ist zu lang. Bitte als TXT-Datei anhängen.', 'bad');
        return;
      }
      const r = await A.enqueue(value, good.map(({ name, mime, size, buf }) => ({ name, mime, size, buf })), allowDuplicate);
      if (r.duplicate !== undefined) {
        const s = Math.max(1, Math.round(r.duplicate / 1000));
        $('dup-text').textContent = 'Denselben Inhalt hast du vor ' + (s === 1 ? '1 Sekunde' : s + ' Sekunden') + ' erfasst. Trotzdem nochmals senden?';
        $('dup').hidden = false;
        $('dup-cancel').focus();
        status('');
        return;
      }
      // Jetzt liegt alles sicher in IndexedDB. Unzulässige Dateien bleiben sichtbar stehen.
      group = r.group;
      if (text.value === value) text.value = '';
      good.forEach(dropItem);
      leftover = files.length;
      await render();
      persist();
      registerSync();
      if (!(await A.getConfig())) openSetup();
      else A.processQueue();
    } catch (e) {
      status('Nicht gespeichert: Speicher auf dem Gerät ist voll oder gesperrt. Dein Inhalt steht noch im Feld.', 'bad');
    } finally {
      sending = false;
      send.disabled = false;
    }
  }
  send.addEventListener('click', () => submit(false));
  $('dup-send').addEventListener('click', () => submit(true));
  $('dup-cancel').addEventListener('click', () => { $('dup').hidden = true; status('Nicht gesendet. Der Inhalt steht noch im Feld.'); text.focus(); });

  /* ----- Anzeige ----- */
  function waitText(e) {
    if (e.final || !e.next || e.next <= Date.now()) return '';
    const m = Math.round((e.next - Date.now()) / 60000);
    return ' Nächster Versuch in ' + (m < 1 ? 'Kürze.' : m === 1 ? '1 Minute.' : m + ' Minuten.');
  }
  function groupStatus(all, configured) {
    const mine = all.filter((e) => e.group === group);
    if (!mine.length) return;
    const n = mine.length;
    const done = mine.filter((e) => !A.isOpen(e)).length;
    const rest = leftover ? (leftover === 1 ? ' 1 Datei' : ' ' + leftover + ' Dateien') + ' nicht gesendet, siehe Liste oben.' : '';
    const part = n > 1 ? ' ' + done + ' von ' + n + ' Teilen gesendet.' : '';
    const failed = mine.find((e) => e.state === 'failed');
    if (failed) return status(A.LABEL.failed + '. ' + failed.error + part + rest, 'bad');
    if (done === n) return status((mine.every((e) => e.state === 'acknowledged') ? A.LABEL.acknowledged : A.LABEL.sent) + (rest ? '.' + rest : ''), rest ? 'bad' : 'good');
    if (!configured) return status(A.LABEL.saved + '. Bitte die Einrichtung abschliessen.' + rest);
    if (navigator.onLine === false) return status(A.LABEL.pending + '. Wird gesendet, sobald du online bist.' + rest);
    status(A.LABEL.pending + (mine.some((e) => e.error) ? '. ' + mine.find((e) => e.error).error : ' …') + part + rest);
  }
  /** Neue Eingabe nach abgeschlossenem Versand: alte Meldung entfernen. */
  function freshInput() {
    if (!sending && /good|bad/.test($('status').className)) { group = null; status(''); }
  }
  let turn = 0;
  async function render() {
    const mine = ++turn;
    let all, configured;
    try { all = await A.listQueue(); configured = !!(await A.getConfig()); } catch (e) { return; }
    if (mine !== turn) return; // eine neuere Anzeige ist unterwegs
    const shown = all.filter((e) => A.isOpen(e) || Date.now() - e.updated < 600000).reverse();
    $('queue').hidden = !shown.length;
    $('queue-list').replaceChildren(...shown.map((e) => {
      const state = e.state === 'saved' && configured ? 'pending' : e.state;
      const busy = state === 'pending' && e.unclear && navigator.onLine !== false && !(e.next > Date.now());
      const li = el('li', state + (busy ? ' busy' : ''));
      li.dataset.id = e.capture_id;
      const dot = el('span', 'dot');
      dot.append(icon({ sent: 'ok', acknowledged: 'ack', failed: 'warn' }[state] || 'clock'));
      const meta = el('div', 'meta'), name = el('span', 'name', e.title + (e.part.count > 1 ? ' (Teil ' + e.part.index + ' von ' + e.part.count + ')' : ''));
      name.title = e.files.map((f) => f.name).join(', ') || e.title;
      const time = new Date(e.created).toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit' });
      meta.append(name, el('span', 'sub', A.LABEL[state] + (e.error && A.isOpen(e) ? '. ' + e.error + waitText(e) : ', ' + time)));
      li.append(dot, meta);
      if (A.isOpen(e)) {
        if (state === 'failed') li.append(button('small', e.title + ' erneut senden', 'Erneut', () => A.retry(e.capture_id)));
        if (confirmRemove === e.capture_id) li.append(button('small', e.title + ' endgültig entfernen', 'Löschen?', () => { confirmRemove = ''; A.removeEntry(e.capture_id); }));
        else if (!busy) li.append(button('icon-btn', e.title + ' aus der Warteschlange entfernen', icon('x'), () => { confirmRemove = e.capture_id; render(); setTimeout(() => { confirmRemove = ''; render(); }, 5000); }));
      }
      return li;
    }));
    if (group) groupStatus(all, configured);
  }

  /* ----- Einrichtung ----- */
  const setupSay = (m, kind) => say($('setup-status'), m, kind);
  function parseLink(value) {
    const i = value.indexOf('#');
    if (i < 0) return null;
    const p = new URLSearchParams(value.slice(i + 1));
    return p.get('url') && p.get('key') ? { url: p.get('url').trim(), token: p.get('key').trim() } : null;
  }
  async function openSetup(preset) {
    const c = await A.getConfig().catch(() => null);
    $('setup-url').value = preset ? preset.url : c ? c.url : '';
    $('setup-key').value = preset ? preset.token : '';
    $('setup-key').placeholder = c ? 'Gespeichert (leer lassen)' : '';
    $('setup-delete').hidden = !c;
    $('setup-delete').textContent = 'Einrichtung löschen';
    setupSay(preset ? (c ? 'Speichern ersetzt die bestehende Einrichtung.' : 'Angaben übernommen. Bitte speichern.') : '');
    if (!dialog.open) dialog.showModal();
  }
  async function setupValues() {
    const url = $('setup-url').value.trim(), token = $('setup-key').value.trim();
    if (!A.validGatewayUrl(url)) { setupSay('Die URL muss mit https://script.google.com/macros/s/ beginnen und mit /exec enden.', 'bad'); return null; }
    const c = await A.getConfig();
    if (!token && c && c.url === url) return c;
    if (!token) { setupSay('Bitte den Capture-Schlüssel eingeben.', 'bad'); return null; }
    return { url, token };
  }
  async function test(config) {
    setupSay('Verbindung wird geprüft …');
    try {
      const r = await A.ping(config);
      if (r.service !== 'aikf-gateway') { setupSay('Unter dieser URL antwortet kein AIKF Gateway.', 'bad'); return 'bad'; }
      if (r.role !== 'capture') { setupSay('Das ist der Agent-Schlüssel. Bitte den Capture-Schlüssel verwenden.', 'bad'); return 'bad'; }
      setupSay('Verbindung steht.', 'good');
      return 'ok';
    } catch (e) {
      setupSay(e.message, 'bad');
      return e.code === 'UNAUTHORIZED' ? 'bad' : 'unknown';
    }
  }
  $('setup-url').addEventListener('input', () => {
    const p = parseLink($('setup-url').value);
    if (p) { $('setup-url').value = p.url; $('setup-key').value = p.token; setupSay('Einrichtungslink übernommen. Bitte speichern.'); }
  });
  $('setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const c = await setupValues();
    if (!c) return;
    $('setup-save').disabled = true;
    const result = await test(c);
    $('setup-save').disabled = false;
    if (result === 'bad') return;
    await A.setConfig(c);
    $('setup-key').value = '';
    persist();
    if (result === 'ok') { dialog.close(); if (!group) status('Einrichtung gespeichert, Verbindung steht.', 'good'); }
    else setupSay('Gespeichert, aber nicht geprüft. ' + $('setup-status').textContent, 'bad');
    $('setup-delete').hidden = false;
    await A.retry();
    render();
  });
  $('setup-test').addEventListener('click', async () => { const c = await setupValues(); if (c) test(c); });
  $('setup-delete').addEventListener('click', async (e) => {
    if (e.target.textContent !== 'Wirklich löschen?') { e.target.textContent = 'Wirklich löschen?'; return; }
    await A.setConfig(null);
    openSetup();
    setupSay('Einrichtung gelöscht.');
  });
  $('open-setup').addEventListener('click', () => openSetup());
  $('setup-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { $('setup-key').value = ''; });

  /* ----- Start ----- */
  function persist() { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); }
  async function registerSync() {
    try { const r = await navigator.serviceWorker.ready; if (r.sync) await r.sync.register('aikf-queue'); } catch (e) { /* optional */ }
  }
  /** Fragment und Parameter sofort aus der Adresszeile entfernen. */
  function readAddress() {
    const link = parseLink(location.hash), q = new URLSearchParams(location.search);
    if (location.hash || location.search) history.replaceState(null, '', location.pathname);
    for (const k of ['text', 'url']) if (q.get(k)) insertText(q.get(k));
    if (q.get('geteilt') === '0') hint('Die geteilten Inhalte konnten nicht übernommen werden.');
    if (link) openSetup(link);
    return link;
  }
  async function readShared() {
    for (const s of await A.takeShared()) {
      if (s.title && !(s.text || '').includes(s.title) && (s.text || s.url)) insertText(s.title);
      insertText(s.text || (s.url ? '' : s.title) || '');
      insertText(s.url || '');
      if (s.files.length) addFiles(s.files);
    }
  }
  function wake() {
    if (document.visibilityState !== 'visible') return;
    A.processQueue(true).catch(() => {}).then(() => A.checkAcknowledged()).catch(() => {});
    render();
  }

  const fresh = readAddress();
  A.onChange(render);
  addEventListener('hashchange', readAddress);
  addEventListener('online', wake);
  addEventListener('offline', render);
  addEventListener('pageshow', (e) => { if (e.persisted) wake(); });
  document.addEventListener('visibilitychange', wake);
  setInterval(() => {
    if (document.visibilityState === 'visible') A.processQueue().catch(() => {}).then(() => A.checkAcknowledged()).catch(() => {}).then(render);
  }, 10000);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  (async () => {
    try {
      await readShared();
      if (!fresh && !(await A.getConfig())) openSetup();
    } catch (e) {
      status('Lokaler Speicher ist nicht verfügbar. Bitte privaten Modus beenden.', 'bad');
      send.disabled = true;
      return;
    }
    wake();
  })();
})();
