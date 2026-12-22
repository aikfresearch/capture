/* AIKF Capture: Speicher, Warteschlange und Versand. Läuft im Fenster und im Service Worker. */
'use strict';
(function (scope) {
  const MB = 1024 * 1024;
  const LIMITS = { filesBytes: 17 * MB, files: 50, textBytes: 200 * 1024, urls: 50, urlChars: 4096, keepDone: 20, dupMs: 120000 };
  const EXT = new Set(('pdf doc docx xls xlsx csv txt md rtf ppt pptx odt ods png jpg jpeg gif webp heic heif tif tiff bmp ' +
    'eml msg html htm json xml').split(' '));
  const EXT_BY_MIME = {
    'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
    'image/heic': 'heic', 'image/heif': 'heif', 'image/tiff': 'tiff', 'image/bmp': 'bmp', 'text/plain': 'txt',
    'text/csv': 'csv', 'text/markdown': 'md', 'text/html': 'html', 'message/rfc822': 'eml',
    'application/vnd.ms-outlook': 'msg', 'application/json': 'json', 'application/xml': 'xml', 'text/xml': 'xml',
    'application/msword': 'doc', 'application/vnd.ms-excel': 'xls',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx'
  };
  const LABEL = {
    saved: 'Lokal gespeichert', pending: 'Versand ausstehend', failed: 'Versand fehlgeschlagen',
    sent: 'Versand erfolgreich', acknowledged: 'Research Agent hat Nachricht übernommen'
  };
  // Der Server hat sicher nichts versendet. Alles andere gilt als unklar.
  const NOT_SENT = new Set(['UNAUTHORIZED', 'BAD_REQUEST', 'TOO_LARGE', 'TYPE_BLOCKED', 'QUOTA', 'BUSY']);
  const FINAL = new Set(['UNAUTHORIZED', 'BAD_REQUEST', 'TOO_LARGE', 'TYPE_BLOCKED']);
  const MESSAGE = {
    UNAUTHORIZED: 'Schlüssel ungültig oder gesperrt. Bitte Einrichtung prüfen.',
    TOO_LARGE: 'Für den Versand zu gross.', TYPE_BLOCKED: 'Dateityp nicht erlaubt.',
    BAD_REQUEST: 'Vom Gateway abgelehnt.', QUOTA: 'Tageskontingent von Gmail erreicht.',
    BUSY: 'Gateway ist ausgelastet.', SEND_UNCLEAR: 'Versandstatus wird geprüft.',
    INTERNAL: 'Fehler im Gateway.', NETWORK: 'Keine Verbindung zum Gateway.',
    INVALID: 'Unerwartete Antwort. Bitte Web-App-URL und Freigabe prüfen.'
  };

  /* ----- IndexedDB ----- */
  let dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const r = indexedDB.open('aikf-capture', 1);
        r.onupgradeneeded = () => {
          r.result.createObjectStore('config');
          r.result.createObjectStore('queue', { keyPath: 'capture_id' });
          r.result.createObjectStore('blobs');
          r.result.createObjectStore('shared', { autoIncrement: true });
        };
        r.onsuccess = () => {
          const d = r.result;
          d.onversionchange = () => { d.close(); dbPromise = null; };
          d.onclose = () => { dbPromise = null; };
          resolve(d);
        };
        r.onerror = () => { dbPromise = null; reject(r.error); };
      });
    }
    return dbPromise;
  }
  /** Führt fn in einer Transaktion aus. fn erhält Stores und eine Hilfe, die Requests abwartet. */
  async function tx(stores, mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction(stores, mode);
      let result;
      const req = (r) => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
      t.oncomplete = () => resolve(result);
      t.onabort = () => reject(t.error || new Error('Speichern abgebrochen'));
      t.onerror = () => {};
      Promise.resolve(fn(Object.fromEntries(stores.map((s) => [s, t.objectStore(s)])), req))
        .then((v) => { result = v; }, (e) => { try { t.abort(); } catch (x) { /* schon beendet */ } reject(e); });
    });
  }
  const getConfig = () => tx(['config'], 'readonly', (s, q) => q(s.config.get('gateway')));
  const setConfig = (v) => tx(['config'], 'readwrite', (s, q) => q(v ? s.config.put(v, 'gateway') : s.config.delete('gateway')));
  const listQueue = async () => (await tx(['queue'], 'readonly', (s, q) => q(s.queue.getAll()))).sort((a, b) => a.created - b.created || a.part.index - b.part.index);
  const getEntry = (id) => tx(['queue'], 'readonly', (s, q) => q(s.queue.get(id)));
  const removeEntry = async (id) => {
    await tx(['queue', 'blobs'], 'readwrite', async (s, q) => { await q(s.queue.delete(id)); await q(s.blobs.delete(id)); });
    changed();
  };
  async function patch(id, fields) {
    const e = await tx(['queue'], 'readwrite', async (s, q) => {
      const cur = await q(s.queue.get(id));
      if (!cur) return null;
      Object.assign(cur, fields, { updated: Date.now() });
      await q(s.queue.put(cur));
      return cur;
    });
    changed();
    return e;
  }

  /* ----- Benachrichtigung zwischen Tabs ----- */
  const channel = 'BroadcastChannel' in scope ? new BroadcastChannel('aikf-capture') : null;
  const listeners = new Set();
  if (channel) channel.onmessage = () => listeners.forEach((f) => f());
  function changed() {
    listeners.forEach((f) => f());
    if (channel) channel.postMessage('changed');
  }

  /* ----- Hilfen ----- */
  const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  const sha256 = async (data) => hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? new TextEncoder().encode(data) : data));
  const extOf = (name) => (/\.([a-z0-9]+)$/i.exec(name) || ['', ''])[1].toLowerCase();
  function newId() {
    const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let r = '';
    while (r.length < 10) for (const b of crypto.getRandomValues(new Uint8Array(16))) if (b < 252 && r.length < 10) r += abc[b % 36];
    return 'CAP-' + new Date().toISOString().replace(/[-:]|\.\d+/g, '') + '-' + r;
  }
  function isoLocal(d) {
    const p = (n) => String(Math.abs(Math.trunc(n))).padStart(2, '0');
    const o = -d.getTimezoneOffset();
    return new Date(d.getTime() + o * 60000).toISOString().slice(0, 19) + (o < 0 ? '-' : '+') + p(o / 60) + ':' + p(o % 60);
  }
  function findUrls(text) {
    const out = [];
    for (const m of text.matchAll(/https?:\/\/[^\s<>"]+/gi)) {
      let u = m[0].replace(/[.,;:!?'»“”]+$/, '');
      if (u.endsWith(')') && !u.includes('(')) u = u.slice(0, -1);
      if (u.length > 8 && u.length <= LIMITS.urlChars && !out.includes(u)) out.push(u);
    }
    return out.slice(0, LIMITS.urls);
  }
  function toBase64(buf) {
    const u8 = new Uint8Array(buf);
    if (u8.toBase64) return u8.toBase64();
    let s = '';
    const step = 0x8000 - (0x8000 % 3); // Vielfaches von 3: Teilstücke bleiben zusammensetzbar
    for (let i = 0; i < u8.length; i += step) s += btoa(String.fromCharCode.apply(null, u8.subarray(i, i + step)));
    return s;
  }
  /** Prüft eine Datei. Liefert einen Grund oder leer. */
  function fileProblem(name, size) {
    if (!EXT.has(extOf(name))) return 'Dateityp nicht erlaubt';
    if (size === 0) return 'Datei ist leer';
    if (size > LIMITS.filesBytes) return 'Zu gross, höchstens 17 MB';
    return '';
  }
  function validGatewayUrl(url) {
    if (/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url)) return true;
    // Nur für lokale Tests. Die ausgelieferte CSP lässt localhost nicht zu.
    return scope.location.hostname === 'localhost' && /^http:\/\/localhost:\d+\/[\w/.-]*$/.test(url);
  }

  /* ----- Erfassen ----- */
  /**
   * Speichert eine Erfassung lokal, bei Bedarf in mehreren Teilen.
   * files: [{name, mime, size, buf}]. Liefert {group} oder {duplicate: Alter in ms}.
   */
  async function enqueue(text, files, allowDuplicate) {
    const urls = findUrls(text);
    for (const f of files) f.sha256 = await sha256(f.buf);
    const hash = await sha256(JSON.stringify([text, files.map((f) => [f.name, f.sha256])]));
    const bins = [[]];
    let sum = 0;
    for (const f of files) {
      if (bins.at(-1).length && (sum + f.size > LIMITS.filesBytes || bins.at(-1).length >= LIMITS.files)) { bins.push([]); sum = 0; }
      bins.at(-1).push(f);
      sum += f.size;
    }
    const now = new Date();
    const ids = bins.map(newId);
    let host = '';
    try { host = urls.length ? new URL(urls[0]).hostname.replace(/^www\./, '') : ''; } catch (e) { /* Titel bleibt neutral */ }
    const configured = !!(await getConfig());
    const res = await tx(['queue', 'blobs'], 'readwrite', async (s, q) => {
      if (!allowDuplicate) {
        const twin = (await q(s.queue.getAll())).filter((e) => e.hash === hash && now - e.created < LIMITS.dupMs)
          .sort((a, b) => b.created - a.created)[0];
        if (twin) return { duplicate: now - twin.created };
      }
      for (let i = 0; i < bins.length; i++) {
        const meta = bins[i].map((f) => ({ name: f.name, mime: f.mime, size: f.size, sha256: f.sha256 }));
        await q(s.blobs.put({ text: i ? '' : text, urls: i ? [] : urls, bufs: bins[i].map((f) => f.buf) }, ids[i]));
        await q(s.queue.put({
          capture_id: ids[i], group: ids[0], part: { index: i + 1, count: bins.length }, hash,
          captured_at: isoLocal(now), created: now.getTime(), updated: now.getTime(),
          title: host || (bins[i][0] && bins[i][0].name) || 'Text', files: meta,
          state: configured ? 'pending' : 'saved', unclear: false, attempts: 0, next: 0, error: ''
        }));
      }
      return { group: ids[0] };
    });
    changed();
    return res;
  }

  /* ----- Gateway ----- */
  class ApiError extends Error {
    constructor(code, detail) { super(detail || MESSAGE[code] || MESSAGE.INTERNAL); this.code = code; }
  }
  async function call(config, payload, timeoutMs) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs || 30000);
    let res, data;
    try {
      res = await fetch(config.url, {
        method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ v: 1, token: config.token, ...payload }),
        redirect: 'follow', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: ctl.signal
      });
      data = await res.text();
    } catch (e) {
      throw new ApiError('NETWORK');
    } finally {
      clearTimeout(timer);
    }
    try { data = JSON.parse(data); } catch (e) { data = null; }
    if (!data || typeof data.ok !== 'boolean') throw new ApiError('INVALID');
    if (!data.ok) throw new ApiError(MESSAGE[data.error] ? data.error : 'INTERNAL', typeof data.message === 'string' ? data.message.slice(0, 200) : '');
    return data;
  }
  const ping = (config) => call(config, { action: 'ping' });

  /* ----- Versand ----- */
  const backoff = (n) => Math.min(15 * 60000, 5000 * 2 ** Math.min(n, 9)) * (0.85 + Math.random() * 0.3);

  async function markSent(entry, state, messageId) {
    await tx(['queue', 'blobs'], 'readwrite', async (s, q) => {
      const cur = await q(s.queue.get(entry.capture_id));
      if (!cur) return;
      Object.assign(cur, {
        state: state === 'acknowledged' ? 'acknowledged' : 'sent', message_id: messageId || cur.message_id || '',
        unclear: false, error: '', updated: Date.now(), checked: Date.now()
      });
      await q(s.queue.put(cur));
      await q(s.blobs.delete(entry.capture_id)); // Inhalte nach Erfolg lokal löschen
      const done = (await q(s.queue.getAll())).filter((e) => e.state === 'sent' || e.state === 'acknowledged')
        .sort((a, b) => b.created - a.created);
      for (const old of done.slice(LIMITS.keepDone)) await q(s.queue.delete(old.capture_id));
    });
    changed();
  }

  async function sendOne(config, id) {
    let entry = await getEntry(id);
    if (!entry || !isOpen(entry)) return;
    const attempts = entry.attempts + 1;
    let submitted = false;
    try {
      if (entry.unclear) {
        const st = await call(config, { action: 'status', capture_id: id });
        if (st.state === 'sent' || st.state === 'acknowledged') return void await markSent(entry, st.state, st.message_id);
        if (st.state !== 'unknown') throw new ApiError('SEND_UNCLEAR');
      }
      const content = await tx(['blobs'], 'readonly', (s, q) => q(s.blobs.get(id)));
      if (!content) return void await patch(id, { state: 'failed', final: true, unclear: false, error: 'Inhalt lokal nicht mehr vorhanden.' });
      // Vor dem Absenden als unklar markieren: Ein Absturz führt so nie zu blindem Neuversand.
      entry = await patch(id, { state: 'pending', unclear: true, error: '' });
      if (!entry) return; // inzwischen entfernt
      submitted = true;
      const capture = {
        schema: 'aikf-capture/1', capture_id: id, captured_at: entry.captured_at, client: 'pwa',
        text: content.text, urls: content.urls,
        files: entry.files.map((f, i) => ({ ...f, data_b64: toBase64(content.bufs[i]) }))
      };
      if (entry.part.count > 1) capture.part = { ...entry.part, group_id: entry.group };
      const bytes = entry.files.reduce((n, f) => n + f.size, 0);
      const r = await call(config, { action: 'send', capture }, 90000 + bytes / 50); // mindestens rund 50 KB/s
      if (r.status !== 'sent' || r.capture_id !== id || !r.message_id) throw new ApiError('SEND_UNCLEAR');
      await markSent(entry, 'sent', r.message_id);
    } catch (e) {
      const code = e.code && MESSAGE[e.code] ? e.code : 'INTERNAL';
      const fields = { attempts, error: code === 'SEND_UNCLEAR' ? MESSAGE.SEND_UNCLEAR : e.code ? e.message : MESSAGE.INTERNAL, code };
      // Eine Ablehnung der Statusabfrage sagt nichts über den früheren Versand aus.
      if (submitted && NOT_SENT.has(code)) fields.unclear = false;
      if (FINAL.has(code)) Object.assign(fields, { state: 'failed', final: true });
      else {
        fields.state = code === 'SEND_UNCLEAR' || code === 'NETWORK' ? 'pending' : 'failed';
        fields.final = (code === 'INTERNAL' || code === 'INVALID') && attempts >= 8; // dann nur noch von Hand
        fields.next = Date.now() + (code === 'QUOTA' ? 3600000 : backoff(attempts));
      }
      await patch(id, fields);
      if (code === 'NETWORK' || code === 'UNAUTHORIZED' || code === 'QUOTA') return 'stop';
    }
  }

  const isOpen = (e) => e.state === 'saved' || e.state === 'pending' || e.state === 'failed';

  /** Nur ein Tab oder Worker sendet gleichzeitig. */
  async function exclusive(fn) {
    if (scope.navigator.locks) return scope.navigator.locks.request('aikf-queue', fn);
    const me = Math.random().toString(36).slice(2);
    const lease = (ms) => tx(['config'], 'readwrite', async (s, q) => {
      const cur = await q(s.config.get('lease'));
      if (cur && cur.owner !== me && cur.until > Date.now()) return false;
      await q(s.config.put({ owner: me, until: Date.now() + ms }, 'lease'));
      return true;
    });
    if (!(await lease(90000))) return; // der Timer der App versucht es später erneut
    const beat = setInterval(() => lease(90000).catch(() => {}), 20000);
    try { return await fn(); } finally { clearInterval(beat); await lease(0); }
  }

  let running = null, again = '';
  /** Arbeitet fällige Einträge ab. force: Wartezeiten ignorieren (online, App-Start, Sichtbarkeit). */
  function processQueue(force) {
    if (running) { again = force ? 'force' : again || 'normal'; return running; }
    running = (async () => {
      do {
        again = '';
        await exclusive(async () => {
          const seen = new Set();
          for (;;) {
            const config = await getConfig();
            if (!config || scope.navigator.onLine === false) return;
            const e = (await listQueue()).find((x) => isOpen(x) && !x.final && !seen.has(x.capture_id) &&
              ((force && x.code !== 'QUOTA') || x.next <= Date.now()));
            if (!e) return;
            seen.add(e.capture_id);
            if (await sendOne(config, e.capture_id) === 'stop') return;
          }
        });
        force = again === 'force';
      } while (again);
    })().finally(() => { running = null; });
    return running;
  }

  /** Fragt bei gesendeten Einträgen nach, ob der Research Agent übernommen hat. */
  async function checkAcknowledged() {
    const config = await getConfig();
    if (!config || scope.navigator.onLine === false) return;
    const due = (await listQueue()).filter((e) => e.state === 'sent' && Date.now() - e.created < 7 * 86400000 &&
      Date.now() - (e.checked || 0) > 55000).slice(-5);
    for (const e of due) {
      try {
        const r = await call(config, { action: 'status', capture_id: e.capture_id });
        if (r.state === 'acknowledged') await patch(e.capture_id, { state: 'acknowledged', checked: Date.now() });
        else await tx(['queue'], 'readwrite', async (s, q) => { // still, ohne Aktualisierungszeit
          const cur = await q(s.queue.get(e.capture_id));
          if (cur) await q(s.queue.put({ ...cur, checked: Date.now() }));
        });
      } catch (x) { return; }
    }
  }
  /** Gibt endgültig gescheiterte Einträge wieder frei (Knopf "Erneut" oder neue Einrichtung). */
  async function retry(id) {
    for (const e of await listQueue()) {
      if (isOpen(e) && (id ? e.capture_id === id : e.code === 'UNAUTHORIZED' || e.state === 'saved')) {
        await patch(e.capture_id, { state: 'pending', final: false, next: 0, error: '', code: '' });
      }
    }
    return processQueue();
  }

  const addShared = (v) => tx(['shared'], 'readwrite', (s, q) => q(s.shared.add(v)));
  const takeShared = () => tx(['shared'], 'readwrite', async (s, q) => {
    const all = await q(s.shared.getAll());
    await q(s.shared.clear());
    return all;
  });

  scope.AIKF = {
    LIMITS, LABEL, EXT, EXT_BY_MIME, extOf, fileProblem, findUrls, validGatewayUrl,
    getConfig, setConfig, listQueue, removeEntry, enqueue, processQueue, checkAcknowledged, retry, isOpen, ping,
    addShared, takeShared, onChange: (f) => listeners.add(f)
  };
})(self);
