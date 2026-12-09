/*
 * PackPulse — local storage. Everything stays on this device; nothing is uploaded.
 * Settings, profiles and the manual log live in localStorage; recorded sessions
 * (which can be large) live in IndexedDB.
 */
(function (root) {
  'use strict';
  const PP = (root.PP = root.PP || {});
  const KEY = 'packpulse.v1.';

  const kv = {
    get(name, fallback) {
      try {
        const v = localStorage.getItem(KEY + name);
        return v == null ? fallback : JSON.parse(v);
      } catch (e) {
        return fallback;
      }
    },
    set(name, value) {
      localStorage.setItem(KEY + name, JSON.stringify(value));
    },
  };

  let dbp = null;
  function db() {
    if (!dbp)
      dbp = new Promise((resolve, reject) => {
        const req = indexedDB.open('packpulse', 1);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains('sessions')) d.createObjectStore('sessions', { keyPath: 'id' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    return dbp;
  }
  function tx(mode, fn) {
    return db().then(
      (d) =>
        new Promise((resolve, reject) => {
          const t = d.transaction('sessions', mode);
          const st = t.objectStore('sessions');
          const r = fn(st);
          t.oncomplete = () => resolve(r && r.result !== undefined ? r.result : undefined);
          t.onerror = () => reject(t.error);
        })
    );
  }

  const sessions = {
    put: (s) => tx('readwrite', (st) => st.put(s)),
    get: (id) => tx('readonly', (st) => st.get(id)),
    del: (id) => tx('readwrite', (st) => st.delete(id)),
    list: () =>
      tx('readonly', (st) => st.getAll()).then((all) =>
        (all || [])
          .map((s) => ({ id: s.id, name: s.name, startedAt: s.startedAt, endedAt: s.endedAt, count: (s.samples || []).length, source: s.source, profileId: s.profileId }))
          .sort((a, b) => b.startedAt - a.startedAt)
      ),
  };

  function download(filename, text, type) {
    const blob = new Blob([text], { type: type || 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 1000);
  }

  const CSV_COLS = ['t', 'soc', 'soh', 'packV', 'packI', 'powerKw', 'cellMax', 'cellMaxId', 'cellMin', 'cellMinId', 'cellDeltaMv', 'tMax', 'tMin', 'speed', 'odo', 'aux12V', 'ambient', 'charging'];
  function toCsv(samples) {
    const lines = [['time', ...CSV_COLS.slice(1), 'cells'].join(',')];
    for (const s of samples) {
      const row = CSV_COLS.map((k, i) => (i === 0 ? new Date(s.t).toISOString() : s[k] == null ? '' : typeof s[k] === 'number' ? +s[k].toFixed(4) : s[k]));
      row.push(Array.isArray(s.cells) ? '"' + s.cells.map((v) => v.toFixed(3)).join(' ') + '"' : '');
      lines.push(row.join(','));
    }
    return lines.join('\n');
  }

  PP.store = { kv, sessions, download, toCsv };
})(typeof window !== 'undefined' ? window : globalThis);
