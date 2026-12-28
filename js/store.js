/* STORAGE and the configuration levels. Collections: 'assets', 'configs', 'requests', 'local' (this device's draft).
   Every record has a rev; a write names the rev it replaces, so nothing is overwritten unseen. A failed write (quota)
   leaves the old record as it was. Backends: companion service, IndexedDB, memory. */
(function (root) {
  'use strict';
  class Conflict extends Error { constructor() { super('changed elsewhere'); this.name = 'Conflict'; } }

  function memory() {
    const data = {};
    const coll = c => data[c] || (data[c] = new Map());
    return { kind: 'memory', list: async c => [...coll(c).values()].map(s => JSON.parse(s)), get: async (c, id) => coll(c).has(id) ? JSON.parse(coll(c).get(id)) : null,
      write: async (c, id, rec, expect) => { const old = coll(c).get(id); if ((old ? JSON.parse(old).rev : 0) !== expect) throw new Conflict(); coll(c).set(id, JSON.stringify(rec)); },
      remove: async (c, id, expect) => { const old = coll(c).get(id); if (expect !== undefined && old && JSON.parse(old).rev !== expect) throw new Conflict(); coll(c).delete(id); } };
  }

  function indexed(name) {
    const open = new Promise((ok, no) => {
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => ['assets', 'configs', 'requests', 'local'].forEach(c => r.result.createObjectStore(c, { keyPath: 'id' }));
      r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
    });
    const run = async (c, mode, fn) => {
      const db = await open;
      return new Promise((ok, no) => {
        const tx = db.transaction(c, mode); let out, why;
        out = fn(tx.objectStore(c), e => { why = e; tx.abort(); });
        tx.oncomplete = () => ok(out && out.result); tx.onabort = tx.onerror = () => no(why || tx.error || new Error('storage failed'));
      });
    };
    return { kind: 'indexeddb', ready: open, list: c => run(c, 'readonly', s => s.getAll()), get: async (c, id) => (await run(c, 'readonly', s => s.get(id))) || null,
      write: (c, id, rec, expect, fail) => run(c, 'readwrite', (s, abort) => {
        const q = s.get(id);
        q.onsuccess = () => { if ((q.result ? q.result.rev : 0) !== expect) abort(new Conflict()); else s.put(rec); };
      }),
      /* checked and removed inside one transaction */
      remove: (c, id, expect) => run(c, 'readwrite', (s, abort) => {
        if (expect === undefined) return s.delete(id);
        const q = s.get(id);
        q.onsuccess = () => { if (q.result && q.result.rev !== expect) abort(new Conflict()); else s.delete(id); };
      }) };
  }

  function service(base, token) {
    const call = async (method, path, body) => {
      const r = await fetch(base + path, { method, headers: { 'X-Sprite': '1', 'X-Token': token || '', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      if (r.status === 409) throw new Conflict();
      if (r.status === 404) return null;
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'service error ' + r.status);
      return j;
    };
    return { kind: 'service', call, list: c => call('GET', 'api/store/' + c), get: (c, id) => call('GET', 'api/store/' + c + '/' + encodeURIComponent(id)),
      write: (c, id, rec, expect) => call('PUT', 'api/store/' + c + '/' + encodeURIComponent(id) + '?expect=' + expect, rec),
      remove: (c, id) => call('DELETE', 'api/store/' + c + '/' + encodeURIComponent(id)) };
  }

  function createStore(backend) {
    return {
      kind: backend.kind, backend,
      list: c => backend.list(c), get: (c, id) => backend.get(c, id), remove: (c, id, expect) => backend.remove(c, id, expect),
      /* rec.rev is the rev it was read at (0 or missing = it must be new) */
      async put(c, rec, opts) {
        const expect = rec.rev || 0, next = Object.assign({}, rec, { rev: expect + 1, savedAt: opts && opts.keepTime && rec.savedAt ? rec.savedAt : new Date().toISOString() });
        await backend.write(c, next.id, next, expect);
        return next;
      }
    };
  }

  /* Global -> game -> song -> level within the song. The most specific layer that has sprites supplies them; appearance keys are merged.
     Within a level the newest save wins. */
  function resolve(all, gameId, songId, levelId) {
    const configs = all.filter(c => !c.deleted);
    const newest = list => list.sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')))[0];
    const chain = [
      newest(configs.filter(c => c.level === 'global')),
      gameId ? newest(configs.filter(c => c.level === 'game' && c.gameId === gameId)) : null,
      songId ? newest(configs.filter(c => c.level === 'song' && c.gameId === gameId && c.songId === songId)) : null,
      songId && levelId ? newest(configs.filter(c => c.level === 'section' && c.gameId === gameId && c.songId === songId && c.levelId === levelId)) : null
    ].filter(Boolean);
    if (!chain.length) return null;
    const top = chain[chain.length - 1];
    const withSprites = [...chain].reverse().find(c => Array.isArray(c.sprites));
    return { from: top.id, level: top.level, name: top.name,
      sprites: withSprites ? JSON.parse(JSON.stringify(withSprites.sprites)) : [],
      appearance: chain.reduce((a, c) => Object.assign(a, c.appearance), {}) };
  }

  /* An export file: the configuration and the assets it names. Images go in only when asked. */
  function exportConfig(config, assets, withImages) {
    const used = [...new Set(config.sprites.map(s => s.asset))];
    return { type: 'sprite-editor-config', version: 1, config, assets: used.map(id => {
      const a = assets[id];
      if (!a) return { id, missing: true };
      return withImages ? a : Object.assign({}, a, { sheets: [], needsImages: true });
    }) };
  }
  function readExport(obj) {
    const c = obj && obj.config;
    if (!obj || obj.type !== 'sprite-editor-config' || !c || c.deleted || !Array.isArray(c.sprites) || typeof c.name !== 'string') throw new Error('not a sprite configuration file');
    const num = v => typeof v === 'number' && isFinite(v);
    if (!c.sprites.every(s => s && typeof s.id === 'string' && typeof s.asset === 'string' && num(s.x) && num(s.y) && num(s.scale) && Array.isArray(s.rules))) throw new Error('configuration file is damaged');
    const assets = (obj.assets || []).filter(a => a && !a.missing && !a.needsImages && Array.isArray(a.sheets) && a.sheets.every(u => typeof u === 'string' && u.startsWith('data:image/')) && Array.isArray(a.frames) && a.anims);
    return { config: c, assets };
  }

  const api = { Conflict, memory, indexed, service, createStore, resolve, exportConfig, readExport };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SpriteStore = api;
})(typeof window !== 'undefined' ? window : this);
