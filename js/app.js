/* The editor screen. Silent: it makes no sound and sends no MIDI. */
(async function () {
  'use strict';
  const E = window.SpriteEngine, A = window.SpriteAssets, S = window.SpriteStore, T = window.SpriteTransfer;
  const $ = id => document.getElementById(id), clone = o => JSON.parse(JSON.stringify(o));
  const h = (tag, props, ...kids) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) if (k === 'class') el.className = v; else if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (k in el && typeof v !== 'string') el[k] = v; else el.setAttribute(k, v);
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
    if (props && props.value !== undefined) el.value = props.value;
    return el;
  };
  const btn = (text, fn, props) => h('button', Object.assign({ onclick: fn, type: 'button' }, props), text);
  const select = (value, options, fn) => h('select', { value, onchange: e => fn(e.target.value) }, options.map(o => { const [v, label] = Array.isArray(o) ? o : [o, o]; return h('option', { value: v }, label); }));
  const field = (value, fn, type) => h('input', { type: type || 'text', value: value === undefined ? '' : value, class: 'grow', onchange: e => fn(e.target.value) });

  const hub = E.createHub(), player = E.createPlayer(hub), renderer = window.SpriteLayer.createRenderer(player);
  const previews = window.SpriteLayer.createRenderer(player, 48);
  const stage = $('stage'), pen = stage.getContext('2d');
  let db, assets = {}, doc, selected = null, tab = 'LAYERS', dirty = false, autoRecall = true, undo = [], redo = [];
  let serviceInfo = null, library = {}, requests = [], files = [], queue = null, message = '', messageUntil = 0;
  const metrics = { frames: 0, render: [], visible: [], handle: [], last: 0, gaps: [] };
  const say = (text, ms) => { message = text; messageUntil = performance.now() + (ms || 4000); };

  /* ---------- storage ---------- */
  try { const b = S.indexed('sprite-editor-v3'); await b.ready; db = S.createStore(b); }
  catch (e) { db = S.createStore(S.memory()); say('⚠️ This browser will not keep data: export before closing', 15000); }
  const service = location.protocol.startsWith('http') && !window.SPRITE_HOSTED ? S.service('') : null;
  let remote = null, pendingLocal = false, syncing = false;
  const conflicts = new Map();                                    // 'configs:id' -> { coll, mine, theirs }
  async function connect() {
    if (!service) return false;
    try { serviceInfo = await service.call('GET', 'api/ping'); } catch (e) { serviceInfo = null; }
    remote = serviceInfo ? S.createStore(service) : null;
    return !!remote;
  }
  await connect();
  const rawPut = db.put.bind(db);
  db.put = (c, rec, opts) => { if (!syncing && c !== 'local') pendingLocal = true; return rawPut(c, rec, opts); };

  async function loadAssets() {
    assets = {}; for (const a of await db.list('assets')) assets[a.id] = a;
    /* an approval not yet in the library stays in force, whatever a download brought */
    for (const p of await db.list('local')) if (p.id.startsWith('approval-') && p.packet && String(assets[p.sprite]?.savedAt || '') < p.approvedAt) assets[p.sprite] = p.packet.asset;
  }
  const picture = a => T.contentHash(Object.assign({}, a, { edit: undefined }));
  /* from = the stored sprite these edits started from. If it has changed since, both versions are kept. */
  async function saveAsset(a, from) {
    let rec;
    try {
      const old = await db.get('assets', a.id);
      if (old && picture(old) === picture(a)) return assets[a.id] = old;
      const fork = old && picture(old) !== from;
      rec = Object.assign({}, a, { rev: old && !fork ? old.rev : 0, syncedHash: old && !fork ? old.syncedHash : undefined, edit: (a.edit || 0) + 1 });
      if (fork) Object.assign(rec, { id: a.id + '-' + A.newId('c').slice(-6), name: a.name + ' (my edit)' });
      rec = assets[rec.id] = await db.put('assets', rec);
      if (fork) say('⚠️ This sprite also changed elsewhere: your version is kept separately', 10000);
    } catch (e) { say('⚠️ Not saved: ' + e.message, 8000); throw e; }
    if (remote) await sync().catch(e => say('PC copy not updated: ' + e.message));
    return rec;
  }

  /* the previous version of a scene is kept before anything replaces it */
  async function keepHistory(rec) {
    if (!rec) return;
    await db.put('local', { id: 'hist-' + rec.id + '-' + Date.now() + '-' + A.newId('h').slice(-4), of: rec.id, scene: rec });
    const mine = (await db.list('local')).filter(h => h.of === rec.id).sort((a, b) => a.id.localeCompare(b.id));
    for (const old of mine.slice(0, -20)) await db.remove('local', old.id);
  }

  /* Two-way copy with the companion. Only a side that has not changed is replaced; if both changed, nothing is
     written and the choice is left to the person. full = also the sprites (large). */
  let syncChain = Promise.resolve();
  function sync(full) {
    const run = syncChain.then(() => doSync(full !== false));
    syncChain = run.catch(() => {});
    return run;
  }
  async function doSync(full) {
    const n = { sent: 0, got: 0, conflicts: 0 };
    if (!remote && !await connect()) return n;
    syncing = true;
    try {
      const wasPending = pendingLocal; pendingLocal = false;
      const here = await db.list('requests'), there = await remote.list('requests');
      for (const r of here) if (!there.some(x => x.id === r.id)) { await remote.put('requests', Object.assign({}, r, { rev: 0 })); n.sent++; }
      for (const r of there) if (!here.some(x => x.id === r.id)) { await db.put('requests', Object.assign({}, r, { rev: 0 })); n.got++; }
      for (const coll of full || wasPending ? ['assets', 'configs'] : ['configs']) await merge(coll, n);
      if (full || wasPending || n.got) await loadAssets();
    } catch (e) {
      pendingLocal = true;
      if (!(e instanceof S.Conflict)) await connect();           // gone away? try again later
      throw e;
    } finally { syncing = false; }
    return n;
  }
  async function merge(coll, n) {
    const here = await db.list(coll), there = await remote.list(coll), keepTime = { keepTime: true };
    for (const id of new Set([...here, ...there].map(c => c.id))) {
      const a = here.find(c => c.id === id), b = there.find(c => c.id === id), key = coll + ':' + id;
      const ha = a && T.contentHash(a), hb = b && T.contentHash(b);
      conflicts.delete(key);
      try {
        if (!b) { await remote.put(coll, Object.assign({}, a, { rev: 0, syncedHash: ha }), keepTime); await db.put(coll, Object.assign({}, a, { syncedHash: ha }), keepTime); n.sent++; }
        else if (!a) { await db.put(coll, Object.assign({}, b, { rev: 0, syncedHash: hb }), keepTime); n.got++; }
        else if (ha === hb) { if (a.syncedHash !== ha) await db.put(coll, Object.assign({}, a, { syncedHash: ha }), keepTime); }
        else if (a.syncedHash === hb) { await remote.put(coll, Object.assign({}, a, { rev: b.rev, syncedHash: ha }), keepTime); await db.put(coll, Object.assign({}, a, { syncedHash: ha }), keepTime); n.sent++; }
        else if (a.syncedHash === ha) { if (coll === 'configs') await keepHistory(a); await db.put(coll, Object.assign({}, b, { rev: a.rev, syncedHash: hb }), keepTime); n.got++; }
        else { conflicts.set(key, { coll, mine: a, theirs: b }); n.conflicts++; }
      } catch (e) {
        if (!(e instanceof S.Conflict)) throw e;                  // changed under our feet: next round decides
        pendingLocal = true;
      }
    }
  }

  /* ---------- the current scene ---------- */
  function apply() { player.set(doc.sprites, assets); if (!doc.sprites.some(s => s.id === selected)) selected = null; }
  let draftRev = 0, draftChain = Promise.resolve(), draftId = '', heard = null, editCount = 0;
  const tabs = window.BroadcastChannel ? new BroadcastChannel('sprite-editor-tabs') : null;
  if (tabs) tabs.onmessage = e => { const m = e.data || {}; if (m.ask && draftId) tabs.postMessage({ have: draftId }); else if (m.have && heard) heard.add(m.have); };
  /* which drafts belong to tabs that are open right now */
  async function liveDrafts() { if (!tabs) return new Set(); const seen = heard = new Set(); tabs.postMessage({ ask: true }); await new Promise(r => setTimeout(r, 300)); return seen; }
  function useDraft(id, rev) { draftId = id; draftRev = rev || 0; try { sessionStorage.setItem('spriteDraft', id); } catch (e) { /* no tab memory */ } }
  const newDraft = () => useDraft('draft-' + A.newId('t'), 0);
  /* unsaved work about to leave the screen is set aside, never dropped */
  function setAside(d, from) {
    db.put('local', { id: 'draft-kept-' + T.contentHash(d), rev: 0, doc: clone(d), dirty: true, base: from, kept: true })
      .catch(e => { if (!(e instanceof S.Conflict)) say('⚠️ Unsaved work not kept: ' + e.message, 15000); });
  }
  function saveDraft() {
    draftChain = draftChain.then(async () => {
      for (let again = 0; again < 2; again++) {
        try { draftRev = (await db.put('local', { id: draftId, rev: draftRev, doc, dirty, base })).rev; return; }
        catch (e) { if (!(e instanceof S.Conflict)) return say('⚠️ Draft not kept: ' + e.message, 8000); newDraft(); }   // another tab holds that one: take our own
      }
    });
    return draftChain;
  }
  const snapshot = () => JSON.stringify({ sprites: doc.sprites, appearance: doc.appearance });
  function mark() { dirty = true; editCount++; undo.push(snapshot()); if (undo.length > 100) undo.shift(); redo = []; }
  function changed(noRedraw) { dirty = true; editCount++; apply(); saveDraft(); if (!noRedraw) draw(); }
  function edit(fn) { mark(); fn(); changed(); }
  function step(from, to) {
    if (!from.length) return;
    to.push(snapshot()); Object.assign(doc, JSON.parse(from.pop())); changed();
  }
  let base = '';                                                 // content of the saved scene these edits started from
  function open(config, preserved) {
    if (dirty && doc) { const h = T.contentHash(doc); if (h !== T.contentHash(config) && h !== preserved) setAside(doc, base); }
    base = T.contentHash(config); doc = clone(config); doc.appearance = doc.appearance || {}; dirty = false; undo = []; redo = []; selected = null; apply(); saveDraft(); draw(); }
  const sel = () => doc.sprites.find(s => s.id === selected);

  function addSprite(asset, over) {
    edit(() => {
      const n = doc.sprites.length;
      const inst = A.instance(asset, Object.assign({ x: 0.2 + (n * 0.17) % 0.65, y: 0.85 }, over));
      doc.sprites.push(inst); selected = inst.id;
    });
    say('Added ' + asset.name);
  }

  /* ---------- configurations ---------- */
  /* after the saved copy changed underneath (sync, another tab): take it if nothing here is unsaved, else ask */
  let asked = '';
  async function adopt() {
    const saved = await db.get('configs', doc.id);
    if (!saved || saved.id !== doc.id) return;
    const hs = T.contentHash(saved);
    if (hs === base) { doc.rev = saved.rev; doc.syncedHash = saved.syncedHash; return saveDraft(); }
    if (saved.deleted) { if (!dirty) { dirty = true; say('⚠️ This scene was deleted on the other device. SAVE AS to keep it.', 10000); saveDraft(); draw(); } return; }
    if (!dirty) { open(saved); return; }
    if (hs === T.contentHash(doc)) { base = hs; dirty = false; doc.rev = saved.rev; doc.syncedHash = saved.syncedHash; return saveDraft(); }
    if (asked !== doc.id + hs) showConflict(doc, saved);       // shown once; SAVE brings it back
  }
  /* is the saved scene (here or on the PC) something these edits have not seen? */
  async function unseen(saved, doc) {
    const mine = T.contentHash(doc), news = c => c && T.contentHash(c) !== base && T.contentHash(c) !== mine;
    if (news(saved)) return saved;
    if (remote) {
      let theirs = null;
      try { theirs = await remote.get('configs', doc.id); } catch (e) { await connect(); }
      if (news(theirs) && !(saved && saved.syncedHash === T.contentHash(theirs))) return theirs;
    }
    return null;
  }
  let saving = Promise.resolve();
  function save() { const run = saving.then(doSave); saving = run.catch(() => {}); return run; }   // one SAVE at a time
  async function doSave() {
    delete doc.deleted;
    const snap = clone(doc);                                      // what this SAVE stores; later edits stay unsaved
    try {
      const saved = await db.get('configs', snap.id);
      const other = await unseen(saved, snap);
      if (other) { showConflict(doc.id === snap.id ? doc : snap, other); say('⚠️ Not saved: this scene changed elsewhere. Your edits are kept.', 8000); return false; }
      await keepHistory(saved && T.contentHash(saved) !== T.contentHash(snap) ? saved : null);
      const rec = await db.put('configs', Object.assign({}, snap, { rev: saved ? saved.rev : 0, syncedHash: saved ? saved.syncedHash : undefined }));
      if (doc.id === snap.id) { doc.rev = rec.rev; doc.savedAt = rec.savedAt; base = T.contentHash(rec); dirty = T.contentHash(doc) !== base; saveDraft(); }
      say('Saved: ' + rec.name + (doc.id === snap.id && dirty ? ' · newer changes not saved yet' : ''));
      if (remote) { await sync().catch(e => say('Saved here; PC later: ' + e.message)); await adopt(); }
      else if (cloud.connected) await cloudScenes();
      else if (service) say('Saved on this device. It goes to the PC when the PC is back.', 6000);
    } catch (e) { say(e instanceof S.Conflict ? '⚠️ Changed in another window. Your edits are kept: SAVE AS.' : '⚠️ Not saved: ' + e.message, 8000); draw(); return false; }
    draw(); return true;
  }
  async function saveAs(name) {
    Object.assign(doc, { id: A.newId('cfg'), name: name || doc.name + ' copy', rev: 0 }); delete doc.syncedHash; delete doc.savedAt;
    base = ''; dirty = true;
    /* a copy never takes over an automatic recall slot that is already held */
    const same = c => !c.deleted && c.level === doc.level && c.gameId === doc.gameId && c.songId === doc.songId && (c.levelId || '') === (doc.levelId || '');
    const held = doc.level !== 'spare' && (await db.list('configs')).some(same);
    if (held) doc.level = 'spare';
    await save();
    if (held) say('Saved as a spare copy. Change USED and SAVE to make it automatic.', 8000);
  }
  async function rename(id, name) {
    try {
      const c = await db.get('configs', id), r = await db.put('configs', Object.assign({}, c, { name }));
      if (id === doc.id) { if (base === T.contentHash(c)) { base = T.contentHash(r); doc.rev = r.rev; } doc.name = name; saveDraft(); }
    } catch (e) { say('⚠️ ' + e.message + '. Not renamed: try again.', 8000); }
    draw();
  }
  const copyScene = (c, label) => db.put('configs', Object.assign({}, c, { id: A.newId('cfg'), name: c.name + ' (' + label + ')', level: 'spare', rev: 0, syncedHash: undefined, deleted: undefined }));
  async function deleteScene(id) {
    const old = await db.get('configs', id);
    if (!old) return;
    await keepHistory(old);
    await db.put('configs', { id, name: old.name, level: 'spare', gameId: '', songId: '', sprites: [], appearance: {}, deleted: true, rev: old.rev, syncedHash: old.syncedHash });
    conflicts.delete('configs:' + id);
    if (doc.id === id && !await recall('', '')) open({ id: A.newId('cfg'), name: 'New scene', level: 'spare', gameId: '', songId: '', sprites: [], appearance: {}, rev: 0 });
    if (remote) await sync().catch(() => {});
  }

  /* what differs, in words */
  function differences(a, b) {
    const out = [], short = v => v === undefined ? '—' : typeof v === 'number' ? String(Math.round(v * 1000) / 1000) : typeof v === 'object' ? JSON.stringify(v).slice(0, 60) : String(v);
    const fields = (label, x, y, skip) => { for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) if (!skip.includes(k) && T.stable(x[k]) !== T.stable(y[k])) out.push([label + k, short(x[k]), short(y[k])]); };
    fields('', a, b, ['sprites', 'id', 'rev', 'savedAt', 'syncedHash']);
    const A2 = a.sprites || [], B2 = b.sprites || [];
    for (const id of new Set([...A2, ...B2].map(x => x.id))) {
      const x = A2.find(s => s.id === id), y = B2.find(s => s.id === id);
      if (!x || !y) out.push([(x || y).name, x ? 'present' : '—', y ? 'present' : '—']); else fields(x.name + ': ', x, y, ['id']);
    }
    if (A2.map(x => x.id).join() !== B2.map(x => x.id).join() && !out.length) out.push(['layer order', 'differs', 'differs']);
    return out;
  }
  function showConflict(mine, theirs) {
    asked = mine.id + T.contentHash(theirs);
    conflicts.set('configs:' + mine.id, { coll: 'configs', mine: clone(mine), theirs });
    show('conflict', h('h3', {}, '⚠️ "' + mine.name + '" was changed in two places. Nothing has been overwritten.'),
      h('div', { class: 'row' }, btn('KEEP MINE (theirs becomes a copy)', () => settle(mine.id, 'mine'), { class: 'on' }), btn('TAKE THEIRS (mine becomes a copy)', () => settle(mine.id, 'theirs'), { class: 'on' }),
        btn('RELOAD / COMPARE AGAIN', async () => { closeOverlay(); if (remote) await sync().catch(() => {}); const c = conflicts.get('configs:' + mine.id); showConflict(mine, c ? c.theirs : theirs); }), btn('DECIDE LATER', closeOverlay)),
      h('table', { class: 'diff' }, h('tr', {}, h('th', {}, 'What'), h('th', {}, 'Mine'), h('th', {}, 'Theirs')), differences(mine, theirs).map(row => h('tr', {}, row.map(c => h('td', {}, c))))));
  }
  async function settle(id, choice) {
    const c = conflicts.get('configs:' + id);
    if (!c) return closeOverlay();
    const mine = doc.id === id ? clone(doc) : c.mine;
    let theirs = c.theirs;
    try {
      if (remote) theirs = await remote.get('configs', id) || theirs;
      if (T.contentHash(theirs) !== T.contentHash(c.theirs)) return showConflict(mine, theirs);   // it moved again: look again
      const saved = await db.get('configs', id);
      await keepHistory(saved);
      const winner = choice === 'mine' ? mine : theirs, loser = choice === 'mine' ? theirs : mine;
      if (!loser.deleted) await copyScene(loser, choice === 'mine' ? 'their copy' : 'my copy');
      if (saved && !saved.deleted && ![T.contentHash(winner), T.contentHash(loser)].includes(T.contentHash(saved))) await copyScene(saved, 'other copy');
      const rec = await db.put('configs', Object.assign({}, winner, { rev: saved ? saved.rev : 0, syncedHash: T.contentHash(theirs) }));
      conflicts.delete('configs:' + id); closeOverlay();
      if (doc.id === id) {
        if (choice === 'mine' && T.contentHash(doc) !== T.contentHash(mine)) { doc.rev = rec.rev; base = T.contentHash(rec); dirty = true; saveDraft(); }   // edited while deciding
        else open(rec, T.contentHash(mine));
      }
      if (remote) { await sync(); await adopt(); }
      say(choice === 'mine' ? 'Yours saved. Theirs kept as a copy.' : 'Theirs loaded. Yours kept as a copy.', 6000);
    } catch (e) { say('⚠️ ' + e.message + '. Nothing lost; try again.', 8000); }
    draw();
  }
  /* sprite frames or animations edited on both devices */
  async function settleAsset(c, choice) {
    const id = c.mine.id, mine = await db.get('assets', id), theirs = (remote && await remote.get('assets', id)) || c.theirs;
    const again = async () => { conflicts.set('assets:' + id, { coll: 'assets', mine: await db.get('assets', id), theirs }); say('⚠️ It changed again. Nothing was replaced: choose once more.', 10000); await loadAssets(); apply(); draw(); };
    if (T.contentHash(theirs) !== T.contentHash(c.theirs)) { await sync(); return draw(); }         // it moved again: list the new pair
    if (T.contentHash(mine) !== T.contentHash(c.mine)) return again();
    const winner = choice === 'mine' ? mine : theirs, loser = choice === 'mine' ? theirs : mine;
    await db.put('assets', Object.assign({}, loser, { id: loser.id + '-' + A.newId('c').slice(-5), name: loser.name + (choice === 'mine' ? ' (their copy)' : ' (my copy)'), rev: 0, syncedHash: undefined }));
    /* replaces only the revision that was compared and copied; anything newer stays where it is */
    try { await db.put('assets', Object.assign({}, winner, { rev: mine.rev, syncedHash: T.contentHash(theirs) })); }
    catch (e) { if (e instanceof S.Conflict) return again(); throw e; }
    conflicts.delete('assets:' + id);
    if (remote) await sync();
    await loadAssets(); apply(); draw();
  }
  /* the newest revision is read when the button is pressed, and removed only if it is still that one */
  async function recoverDraft(id) {
    try {
      let d = await db.get('local', id);
      if (!d || !d.dirty) { say('Nothing left to recover there'); return draw(); }
      await copyScene(d.doc, 'recovered');
      if (!(await liveDrafts()).has(id)) await db.remove('local', id, d.rev);
      say('Recovered as a spare copy: ' + d.doc.name);
    } catch (e) { say(e instanceof S.Conflict ? '⚠️ Newer changes arrived: they are still listed, recover again' : '⚠️ ' + e.message, 10000); }
    draw();
  }
  async function history() {
    const gone = (await db.list('configs')).filter(c => c.deleted).map(c => c.id);
    const list = (await db.list('local')).filter(x => x.of === doc.id || gone.includes(x.of)).sort((a, b) => b.id.localeCompare(a.id));
    show('history', btn('✕ CLOSE', closeOverlay), h('h3', {}, 'Earlier versions of ' + doc.name),
      list.length ? list.map(x => h('div', { class: 'row' }, h('span', { class: 'grow' }, (gone.includes(x.of) ? 'deleted: ' : '') + x.scene.name + ' · ' + (x.scene.savedAt || '').replace('T', ' ').slice(0, 19) + ' · ' + x.scene.sprites.length + ' sprites'),
        btn('RESTORE AS COPY', async () => { const c = await copyScene(x.scene, 'restored'); closeOverlay(); open(c); }))) : h('p', {}, 'None yet.'));
  }
  async function recall(gameId, songId, levelId) {
    const edits = editCount;
    const found = S.resolve((await db.list('configs')).filter(c => c.level !== 'spare'), gameId, songId, levelId);
    if (!found) return false;
    const rec = await db.get('configs', found.from);
    if (!rec || editCount !== edits) return false;                // edited while looking it up: leave the screen alone
    open(rec);
    doc.sprites = found.sprites; doc.appearance = found.appearance; apply(); draw();
    say('Recalled ' + (found.level === 'section' ? 'level' : found.level) + ': ' + found.name);
    return true;
  }
  let lastSong = null;
  hub.on(async e => {
    if (e.type !== 'song') return;
    lastSong = e; say('♫ ' + e.game + ' · ' + e.track);
    if (!autoRecall) return;
    if (dirty) say('Unsaved changes: layout kept. Save, then LOAD the song layout.', 8000);
    else await recall(e.gameId, e.songId, e.levelId);
  });

  function download(name, object) {
    const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(object)], { type: 'application/json' })), download: name });
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  const fileName = () => doc.name.replace(/[^A-Za-z0-9 ._-]+/g, '_').slice(0, 80) + '.sprites.json';
  async function importScene(obj) {
    const read = S.readExport(obj);
    if (obj.formatVersion > T.VERSION) throw new Error('made by a newer editor: nothing was imported');
    for (const a of read.assets) for (const url of a.sheets) A.checkPicture(bytesOf(url));
    /* a sprite already here is never written over: a different version arrives beside it */
    const swap = {};
    for (const a of read.assets) {
      const cur = await db.get('assets', a.id), add = Object.assign({}, a, { rev: 0, syncedHash: undefined });
      if (!cur) await db.put('assets', add);
      else if (picture(cur) !== picture(a)) {
        swap[a.id] = a.id + '-' + picture(a).slice(0, 10);
        if (!await db.get('assets', swap[a.id])) await db.put('assets', Object.assign(add, { id: swap[a.id], name: a.name + ' (imported)' }));
      }
    }
    await loadAssets(); apply();
    const incoming = clone(read.config);
    incoming.sprites.forEach(s => { s.asset = swap[s.asset] || s.asset; });
    const local = await db.get('configs', incoming.id);
    const verdict = local && T.contentHash(local) === T.contentHash(incoming) ? 'same' : T.plan(local, obj);
    let rec = incoming;
    if (verdict === 'same') rec = local;
    else {
      delete rec.syncedHash;
      if (verdict === 'conflict') Object.assign(rec, { id: A.newId('cfg'), name: rec.name + ' (imported)', level: 'spare' });
      rec.rev = verdict === 'update' ? local.rev : 0;
      if (verdict === 'update') { rec.syncedHash = local.syncedHash; await keepHistory(local); }
      rec = await db.put('configs', rec);
    }
    const stays = dirty;                                          // unsaved work stays on screen
    if (!stays) open(rec);
    if (remote) await sync().catch(e => say('PC later: ' + e.message));
    const missing = rec.sprites.filter(s => !assets[s.asset]).length;
    say((verdict === 'conflict' ? '⚠️ Differs from yours: imported as a separate copy' : 'Imported: ' + rec.name + (missing ? ' · ' + missing + ' sprites need their images' : '')) + (stays ? ' · your unsaved scene stays open' : ''), 8000);
    draw();
    return verdict;
  }

  /* ---------- importing pictures ---------- */
  const readAs = (file, how) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(r.error); r[how](file); });
  const bitmap = url => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => no(new Error('picture could not be read')); i.src = url; });
  async function pixels(url) {
    const i = await bitmap(url), c = h('canvas', { width: i.naturalWidth, height: i.naturalHeight }), g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(i, 0, 0);
    return { rgba: g.getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height };
  }
  function toPng(rgba, w, ht) {
    const c = h('canvas', { width: w, height: ht });
    c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba), w, ht), 0, 0);
    return c.toDataURL('image/png');
  }
  async function sha256(bytes) {
    if (!crypto.subtle) return '';                               // not offered to plain-http pages on a phone
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  const bytesOf = url => Uint8Array.from(atob(url.split(',')[1]), c => c.charCodeAt(0));

  /* items: [{name, url (data:), source}] -> one asset, not yet saved */
  async function assetFrom(items, meta) {
    const first = items[0], name = (meta && meta.name) || first.name.replace(/\.\w+$/, '');
    const asset = { id: '', game: E.slug((meta && meta.gameName) || 'My sprites'), gameName: (meta && meta.gameName) || 'My sprites', category: (meta && meta.category) || 'Character',
      name, sheets: [], frames: [], anims: {}, key: null, source: null, rev: 0 };
    const sources = [];
    for (const item of items) {
      let bytes, gif;
      try { bytes = bytesOf(item.url); gif = A.checkPicture(bytes) === 'gif'; if (gif) A.decodeGIF(bytes); }
      catch (e) { throw new Error(item.name + ': ' + e.message); }
      sources.push(Object.assign({ file: item.name, sha256: await sha256(bytes), licence: 'Not stated. Private use only.' }, item.source));
      if (gif) {
        const g = A.decodeGIF(bytes), s = asset.sheets.length;
        const cols = Math.ceil(Math.sqrt(g.frames.length)), rows = Math.ceil(g.frames.length / cols), all = new Uint8ClampedArray(g.w * cols * g.h * rows * 4);
        g.frames.forEach((f, n) => { for (let y = 0; y < g.h; y++) all.set(f.rgba.subarray(y * g.w * 4, (y + 1) * g.w * 4), (((n / cols | 0) * g.h + y) * g.w * cols + (n % cols) * g.w) * 4); });
        const key = A.background(g.frames[0].rgba, g.w, g.h);
        asset.sheets.push(toPng(all, g.w * cols, g.h * rows));
        asset.key = asset.key || key;
        const start = asset.frames.length;
        g.frames.forEach((f, n) => asset.frames.push(A.frameOf({ x: (n % cols) * g.w, y: (n / cols | 0) * g.h, w: g.w, h: g.h }, s, f.ms)));
        asset.anims[items.length > 1 ? item.name.replace(/\.\w+$/, '') : 'Animation'] = A.anim(g.frames.map((f, n) => start + n), { loop: true });
      } else {
        const p = await pixels(item.url), s = asset.sheets.length;
        asset.sheets.push(item.url);
        let found;
        try { found = items.length > 1 ? { key: A.background(p.rgba, p.w, p.h), boxes: [{ x: 0, y: 0, w: p.w, h: p.h }], groups: [[0]] } : A.detect(p.rgba, p.w, p.h, { gap: 1 }); }
        catch (e) { found = { key: A.background(p.rgba, p.w, p.h), boxes: [{ x: 0, y: 0, w: p.w, h: p.h }], groups: [[0]] }; say('⚠️ ' + e.message, 8000); }
        asset.key = asset.key || found.key;
        const start = asset.frames.length;
        found.boxes.forEach(b => asset.frames.push(A.frameOf(b, s, 120)));
        if (items.length === 1) found.groups.forEach((g, n) => asset.anims['Group ' + (n + 1)] = A.anim(g.map(i => start + i), { loop: true }));
      }
    }
    if (items.length > 1 && !Object.keys(asset.anims).length) asset.anims.Sequence = A.anim(asset.frames.map((f, i) => i), { loop: true });
    if (!asset.frames.length) throw new Error('no sprites found in the picture');
    asset.source = sources.length === 1 ? sources[0] : { kind: 'sequence', files: sources, licence: sources[0].licence };
    asset.id = T.assetId(asset.sheets);
    return asset;
  }
  async function takeFiles(list) {
    const all = [...list], json = all.filter(f => f.name.endsWith('.json')), pics = all.filter(f => !f.name.endsWith('.json')).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    try {
      for (const f of json) { try { await importScene(JSON.parse(await readAs(f, 'readAsText'))); } catch (e) { throw new Error(f.name + ': ' + e.message); } }
      if (!pics.length) return;
      const items = [];
      for (const f of pics) items.push({ name: f.name, url: await readAs(f, 'readAsDataURL') });
      const stem = pics[0].name.replace(/\.\w+$/, '').replace(/[ _-]*\d+$/, '');
      const meta = metaFor(pics[0].name);
      meta.name = meta.name || stem || pics[0].name;
      const asset = await assetFrom(items, meta);
      if (assets[asset.id]) { say('Already in the library: ' + assets[asset.id].name); frameEditor(assets[asset.id]); }
      else frameEditor(asset, true);
    } catch (e) { importFailed(e.message); }
  }
  function importFailed(why) {
    say('⚠️ Import failed: ' + why, 8000);
    show('error', h('h3', {}, '⚠️ Import failed. Nothing was added.'), h('p', {}, why), btn('CLOSE', closeOverlay, { class: 'on' }));
  }
  $('filePick').addEventListener('change', async e => { await takeFiles(e.target.files); e.target.value = ''; });

  function metaFor(name, game) {
    const d = A.describe(name) || {}, titles = [...A.GAMES, ...(library.all || [])];
    return { name: d.name, category: d.category, gameName: game || T.matchTitle(d.gameName || name, titles) || d.gameName || 'My sprites' };
  }

  /* a file in the PC's sprite folder or inbox */
  async function importFromPc(file) {
    const got = await service.call('GET', 'api/local/file?folder=' + file.folder + '&name=' + encodeURIComponent(file.name));
    const prov = got.provenance;
    const source = prov ? { url: prov.url, page: prov.page, licence: prov.licence, author: prov.author, fetchedAt: prov.fetchedAt, sha256: got.sha256 } : { sha256: got.sha256 };
    const asset = await assetFrom([{ name: got.name, url: got.data, source }], metaFor(got.name, prov && prov.game));
    return { asset, known: !!assets[asset.id] };
  }
  /* whatever lands in the inbox registers itself */
  async function registerInbox() {
    let added = 0;
    for (const f of files.filter(f => f.folder === 'inbox')) {
      if (Object.values(assets).some(a => a.source && a.source.file === f.name)) continue;
      try { const r = await importFromPc(f); if (!r.known && !await db.get('assets', r.asset.id)) { await saveAsset(r.asset); added++; } } catch (e) { /* left in the inbox */ }
    }
    if (added) say(added + ' new sprite sheet(s) added to the library');
    return added;
  }

  /* ---------- overlay: sprite browser ---------- */
  let overlayKind = '', thumbs = [];
  let disposeCards = () => {};
  function closeOverlay() { disposeCards(); $('overlay').hidden = true; $('overlay').textContent = ''; thumbs = []; overlayKind = ''; }
  function show(kind, ...kids) {
    disposeCards();
    const o = $('overlay'), same = overlayKind === kind;
    overlayKind = kind; o.textContent = ''; o.append(...kids.flat().filter(Boolean)); o.hidden = false;
    if (!same) o.scrollTop = 0;
  }

  function virtualCards(grid, rows, make, reset = false) {
    const overlay = $('overlay'), scroll = reset ? 0 : overlay.scrollTop;
    disposeCards();
    const height = 248, gap = 8, step = height + gap;
    let cards = new Map(), scheduled = 0;
    grid.classList.add('virtual-cards');
    grid.replaceChildren();
    function render() {
      scheduled = 0;
      const width = grid.clientWidth, top = grid.getBoundingClientRect().top;
      const cols = Math.max(1, Math.floor((width + gap) / (160 + gap)));
      const rowCount = Math.ceil(rows.length / cols);
      grid.style.height = Math.max(0, rowCount * step - gap) + 'px';
      const first = Math.max(0, Math.floor((overlay.getBoundingClientRect().top - top) / step) - 1) * cols;
      const last = Math.min(rows.length, (Math.ceil((overlay.getBoundingClientRect().bottom - top) / step) + 1) * cols);
      for (const [index, card] of cards) {
        if (index < first || index >= last) { card.remove(); cards.delete(index); }
      }
      thumbs = thumbs.filter(th => th.c.isConnected);
      for (let index = first; index < last; index++) {
        if (!cards.has(index)) {
          const card = make(rows[index]); cards.set(index, card); grid.append(card);
        }
        const card = cards.get(index), cell = (width + gap) / cols;
        card.style.left = (index % cols) * cell + 'px';
        card.style.top = Math.floor(index / cols) * step + 'px';
        card.style.width = cell - gap + 'px';
        card.style.height = height + 'px';
      }
    }
    const schedule = () => { if (!scheduled) scheduled = requestAnimationFrame(render); };
    const size = new ResizeObserver(schedule);
    size.observe(overlay);
    overlay.addEventListener('scroll', schedule, { passive: true });
    disposeCards = () => {
      size.disconnect(); overlay.removeEventListener('scroll', schedule);
      cancelAnimationFrame(scheduled); cards.clear(); disposeCards = () => {};
    };
    render();
    overlay.scrollTop = scroll;
    schedule();
  }
  function thumb(asset, animName) {
    const c = h('canvas', { class: 'thumb', width: 128, height: 128 });
    thumbs.push({ c, asset, anim: animName || Object.keys(asset.anims)[0] });
    return c;
  }
  function drawThumbs(t) {
    for (const th of thumbs) {
      const bounds = th.c.getBoundingClientRect();
      if (bounds.bottom <= 0 || bounds.top >= innerHeight || !bounds.width) continue;
      const g = th.c.getContext('2d'), a = th.asset, anim = a.anims[th.anim];
      g.clearRect(0, 0, 128, 128); g.imageSmoothingEnabled = false;
      const seq = anim && anim.frames.length ? E.sequence(anim) : [0], f = a.frames[th.still !== undefined ? th.still : seq[Math.floor(t / (a.frames[seq[0]] || { ms: 120 }).ms) % seq.length]];
      if (!f) continue;
      const s = previews.sheet(a, f.s, {});
      if (!s) continue;
      const k = Math.min(128 / f.w, 128 / f.h);
      g.drawImage(s, f.x, f.y, f.w, f.h, (128 - f.w * k) / 2, 128 - f.h * k, f.w * k, f.h * k);
    }
  }
  /* ---------- the Dropbox sprite library ---------- */
  const cloud = window.SpriteCloud.createCloud(db);
  let redrawBrowser = () => {};
  let pcEntries = new Map();
  let cloudEntries = new Map();
  let indexedCloud;
  function listed(id) {
    if (indexedCloud !== cloud.entries) {
      indexedCloud = cloud.entries;
      cloudEntries = new Map(indexedCloud.map(entry => [entry.id, entry]));
    }
    return cloudEntries.get(id) || pcEntries.get(id);
  }
  async function readPcIndex() {
    if (!remote) return;
    const manifest = await service.call('GET', 'api/sprite-index');
    if (manifest?.type === 'sprite-library') pcEntries = new Map(manifest.assets.map(e => [e.id, e]));
  }
  const cloudNew = () => cloud.entries.filter(e => !assets[e.id]);
  /* QUARANTINE and character groups come from the library list; an approval made here wins until the PC has published it */
  const held = a => !a.approved && ((listed(a.id) || {}).quarantine || a.quarantine) || null;
  const grouped = a => { const entry = listed(a.id); return !!(entry && (entry.grouped || entry.duplicateOf)); };
  const inLibrary = a => !held(a) && !grouped(a);
  async function cloudScenes() {
    if (!cloud.connected || remote) return;
    try { if ((await cloud.syncScenes()).length) { await adopt(); if (!dirty) draw(); } }
    catch (e) { if (!(e instanceof TypeError)) say('⚠️ Scenes not synced: ' + e.message, 8000); }
  }
  async function approve(a) {
    const why = held(a);
    if (why && /ROM hack/.test(why.reason)) throw new Error('This comes from a ROM hack: it cannot be approved');
    const manual = a.id.startsWith('a-manual-held-') && a.source?.manual_rejection;
    if (!manual && !['Character', 'Enemy', 'Boss'].includes(a.category)) throw new Error('Set the kind to Character, Enemy or Boss first');
    if (!a.name.trim() || /^(sprite|unidentified|unknown)\b/i.test(a.name)) throw new Error('Name the character first');
    if (!Object.keys(a.anims).length || Object.values(a.anims).some(move =>
      !move.frames.length || move.frames.some(i => !Number.isInteger(i) || !a.frames[i]))) throw new Error('An animation has no valid frames');
    const next = clone(a);
    delete next.quarantine;
    Object.assign(next, { approved: true, savedAt: new Date().toISOString() });
    if (next.source && next.source.arcadeology) next.source.arcadeology.character = next.name.trim();
    const packet = { kind: 'approval', asset: next };
    /* kept here until the library shows it imported: an approval or a correction is never lost to a failed transfer or a restart */
    const key = 'approval-' + next.id, old = await db.get('local', key);
    await noteApproval({ id: key, rev: old ? old.rev : 0, sprite: next.id, title: next.name, approvedAt: next.savedAt,
      file: A.newId('approve') + '.json', packet, status: 'PENDING', error: '', sentAt: 0, since: Date.now() });
    assets[a.id] = await db.put('assets', next); apply();
    await sendApprovals();
    const now = approvals.get(key);
    say(now.status === 'SYNCED' ? 'Approved and in the library.' : now.status === 'FAILED'
      ? '🔴 Approved and kept on this device. It is sent again by itself. ' + now.error : '🟡 Approved. PENDING until the library has it.', 8000);
    return assets[a.id];
  }
  const approvals = new Map();                                   // 'approval-<sprite>' -> its record, as stored
  async function noteApproval(rec) { const saved = await db.put('local', rec); approvals.set(saved.id, saved); return saved; }
  let sendChain = Promise.resolve();
  function sendApprovals() { return (sendChain = sendChain.then(sendWaiting, sendWaiting)); }
  async function inLibraryNow(rec) {                              // the library itself holds this approval, or a newer one
    if (cloud.connected) {
      const e = cloud.entries.find(x => x.id === rec.sprite);
      if (!e || e.quarantine) return false;
      const { asset } = await cloud.get(rec.sprite);
      return !!asset.approved && String(asset.savedAt) >= rec.approvedAt;
    }
    if (!remote) return false;
    const r = await service.call('GET', 'api/approval/' + encodeURIComponent(rec.sprite));
    return !!r.approved && String(r.savedAt) >= rec.approvedAt;
  }
  async function sendWaiting() {
    for (let rec of (await db.list('local')).filter(x => x.id.startsWith('approval-'))) {
      approvals.set(rec.id, rec);
      if (rec.status === 'SYNCED') continue;
      try {
        if (await inLibraryNow(rec).catch(() => false)) { await noteApproval({ ...rec, packet: null, status: 'SYNCED', error: '' }); continue; }
        /* the same file name every time, so sending again cannot make a second import */
        if (!rec.sentAt || Date.now() - rec.sentAt > 6e5) {
          if (cloud.connected) await cloud.putRepair(rec.file, rec.packet);
          else {
            const receipt = remote && await service.call('POST', 'api/approval', rec.packet);
            if (!receipt?.queued) throw new Error('Connect Dropbox or the PC companion.');
          }
          rec = await noteApproval({ ...rec, sentAt: Date.now() });
        }
        const late = Date.now() - rec.since > 36e5;
        await noteApproval({ ...rec, status: late ? 'FAILED' : 'PENDING', error: late ? 'Sent, but the PC has not imported it.' : '' });
      } catch (e) { await noteApproval({ ...rec, status: 'FAILED', error: e.message }); }
    }
  }
  function approvalRows() {
    const rows = [...approvals.values()].filter(r => r.status !== 'SYNCED' || Date.now() - r.since < 864e5);
    if (!rows.length) return null;
    const mark = { PENDING: '🟡', SYNCED: '🟢', FAILED: '🔴' };
    return h('div', { id: 'approvals' }, h('h3', {}, 'Approvals'), rows.map(r => h('div', { class: 'row', 'data-approval': r.sprite, 'data-status': r.status },
      h('span', {}, mark[r.status] + ' ' + r.status + ' · ' + r.title + (r.error ? ' · ' + r.error : '')),
      r.status === 'SYNCED' ? null : btn('RETRY', () => noteApproval({ ...approvals.get(r.id), sentAt: 0 }).then(sendApprovals).then(() => quarantineBrowser()).catch(x => say('⚠️ ' + x.message, 8000))))));
  }
  setTimeout(() => sendApprovals().catch(() => {}), 4000);       // also after a restart
  setInterval(() => { if ([...approvals.values()].some(r => r.status !== 'SYNCED')) { if (cloud.connected) cloudRefresh(); else sendApprovals().catch(() => {}); } }, 60000);
  const repair = { game: '', reason: '' };
  function quarantineBrowser(reset = false) {
    const scroll = reset ? 0 : $('overlay').scrollTop;
    thumbs = [];
    const all = [...Object.values(assets).filter(held), ...cloudNew().filter(e => e.quarantine)];
    const why = a => (assets[a.id] ? held(a) : a.quarantine).reason;
    const pick = (key, label, values) => select(repair[key], [['', label], ...[...new Set(values)].sort().map(x => [x, x])], v => { repair[key] = v; quarantineBrowser(true); });
    const rows = all.filter(a => (!repair.game || a.gameName === repair.game) && (!repair.reason || why(a) === repair.reason));
    const run = fn => async () => { try { await fn(); } catch (e) { say('⚠️ ' + (e instanceof TypeError ? 'No internet' : e.message), 9000); } };
    const full = async e => assets[e.id] || cloudGet(e.id);
    const grid = h('div', { class: 'cards' });
    show('quarantine', h('div', { class: 'row' }, btn('← SPRITE +', browser), h('b', {}, 'Quarantine: ' + rows.length)), approvalRows(),
      h('div', { class: 'row' }, pick('game', 'All games', all.map(a => a.gameName)), pick('reason', 'All reasons', all.map(why))),
      grid);
    virtualCards(grid, rows, e => {
        const a = assets[e.id];
        return h('div', { class: 'card', 'data-held': e.id }, a ? thumb(a) : btn('SHOW', run(async () => { await full(e); quarantineBrowser(); })),
          h('b', {}, e.name), h('div', { class: 'muted' }, e.gameName), h('div', { class: 'muted' }, why(e)),
          /ROM hack/.test(why(e)) ? null : h('div', { class: 'row' }, btn('FIX', run(async () => frameEditor(await full(e))), { class: 'on' }),
            btn('APPROVE', run(async () => { await approve(await full(e)); quarantineBrowser(); }))));
    }, reset);
    $('overlay').scrollTop = scroll;
  }
  /* look for new sprites; quiet unless asked or something changed */
  async function cloudRefresh(asked) {
    if (!cloud.connected) return;
    navigator.storage?.persist?.().catch(() => {});      /* ask the browser not to clear the sign-in and sprites */
    const before = cloud.checked + '|' + cloud.error;
    try {
      const n = await cloud.refresh();
      sendApprovals().catch(() => {});
      if (n.updated) { await loadAssets(); apply(); }
      await cloudScenes();
      const missing = doc.sprites.filter(s => !assets[s.asset] && cloud.entries.some(e => e.id === s.asset));
      for (const s of missing) await cloudGet(s.asset);
      if (n.added || n.updated) say('Dropbox: ' + n.added + ' new, ' + n.updated + ' updated');
      else if (asked) say('Dropbox: nothing new');
      const first = before.startsWith('|') || !before.endsWith('|');      /* never checked, or an error to clear */
      if (overlayKind === 'browser' && (asked || first || n.added || n.updated || n.moved) && !/INPUT|SELECT/.test(document.activeElement.tagName)) redrawBrowser();
    } catch (e) { if (asked) say('⚠️ ' + cloud.error, 8000); if (overlayKind === 'browser' && (asked || before !== cloud.checked + '|' + cloud.error)) redrawBrowser(); }
  }
  async function cloudGet(id, signal, defer = false) {
    const { asset } = await cloud.get(id, signal);
    assets[id] = asset;
    if (!defer) apply();
    return asset;
  }
  function connectDropbox() {
    const key = h('input', { id: 'dbKey', type: 'text', class: 'grow', value: cloud.appKey, autocapitalize: 'off', autocomplete: 'off' });
    const folder = h('input', { id: 'dbFolder', type: 'text', class: 'grow', value: cloud.folder, placeholder: 'empty = the app folder', autocapitalize: 'off' });
    const code = h('input', { id: 'dbCode', type: 'text', class: 'grow', autocapitalize: 'off', autocomplete: 'off' });
    const step2 = h('div', {});
    const fail = e => say('⚠️ ' + e.message, 10000);
    show('dropbox',
      h('div', { class: 'row' }, btn('← BACK', browser), h('b', {}, 'Connect Dropbox (read only)')),
      h('div', { class: 'row' }, h('label', {}, 'App key'), key),
      h('div', { class: 'row' }, h('label', {}, 'Folder'), folder),
      h('div', { class: 'row' }, btn('1. GET CODE', async () => {
        try {
          const url = await cloud.begin(key.value, folder.value);
          step2.textContent = ''; step2.append(h('a', { href: url, target: '_blank', rel: 'noopener', id: 'dbOpen' }, 'OPEN DROPBOX, press Allow, copy the code ↗'));
        } catch (e) { fail(e); }
      }, { class: 'on' })), step2,
      cloud.pending ? h('div', { class: 'muted' }, 'Already have a code? Paste it and press CONNECT. GET CODE again would replace it.') : null,
      h('div', { class: 'row' }, h('label', {}, 'Code'), code),
      h('div', { class: 'row' }, btn('2. CONNECT', async () => {
        try { await cloud.finish(code.value); browser(); await cloudRefresh(true); } catch (e) { fail(e); }
      }, { class: 'on' }), cloud.connected ? btn('DISCONNECT', async () => { await cloud.disconnect(); browser(); say('Dropbox disconnected; downloaded sprites are kept'); }) : null),
      h('div', { id: 'dbNote', class: 'muted' }));
  }
  const offline = { controller: null, attempted: 0, downloaded: 0, failed: new Map(), paused: false };
  const pendingOffline = cloudNew;
  function refreshOfflineBar() {
    const prior = $('cloudBar');
    const progress = $('offlineProgress');
    if (progress && prior.querySelector('[data-cancel-download]') && offline.controller) progress.textContent = offlineProgress();
    else if (prior) prior.replaceWith(cloudBar());
  }
  const offlineProgress = () => offline.downloaded + ' downloaded this run · ' +
    pendingOffline().length + ' remaining' + (offline.paused ? ' · Paused' : '') + (offline.controller ? ' · ' + offline.attempted + ' checked' : '');
  async function getOffline(retryOnly = false) {
    if (offline.controller) return;
    const batch = pendingOffline().filter(e => !retryOnly || offline.failed.has(e.id));
    const controller = offline.controller = new AbortController();
    offline.attempted = offline.downloaded = 0;
    offline.paused = false;
    refreshOfflineBar();
    try {
      for (const e of batch) {
        if (controller.signal.aborted) break;
        const transfer = new AbortController();
        const cancel = () => transfer.abort();
        controller.signal.addEventListener('abort', cancel, { once: true });
        const timer = setTimeout(cancel, 30000);
        try {
          if (!assets[e.id]) { await cloudGet(e.id, transfer.signal, true); offline.downloaded++; }
          offline.failed.delete(e.id);
        } catch (err) {
          if (!controller.signal.aborted) offline.failed.set(e.id, { name: e.name, error:
            transfer.signal.aborted ? 'Timed out' : err instanceof TypeError ? 'Network request failed' : err.message });
          if ([401, 429].includes(err.status) || /Dropbox sign-in ended|Dropbox permission missing/.test(err.message)) {
            offline.paused = true;
          }
        } finally {
          clearTimeout(timer); controller.signal.removeEventListener('abort', cancel);
        }
        if (controller.signal.aborted) break;
        offline.attempted++;
        refreshOfflineBar();
        if (offline.paused) break;
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    } finally {
      offline.paused ||= controller.signal.aborted;
      offline.controller = null;
      apply();
      if (overlayKind === 'browser') redrawBrowser();
      if (overlayKind === 'quarantine') quarantineBrowser();
    }
  }
  const cloudBar = () => h('div', { class: 'row', id: 'cloudBar' },
    cloud.connected ? [btn('REFRESH', () => cloudRefresh(true), { id: 'cloudRefresh', class: 'on' }),
      offline.controller ? btn('CANCEL DOWNLOAD', () => offline.controller?.abort(), { 'data-cancel-download': '' }) :
        pendingOffline().length ? btn(offline.paused ? 'RESUME OFFLINE DOWNLOAD' : 'GET ALL ' + pendingOffline().length + ' FOR OFFLINE', () => getOffline()) : null,
      !offline.controller && pendingOffline().some(e => offline.failed.has(e.id)) ? btn('RETRY FAILED', () => getOffline(true)) : null,
      h('span', { id: 'offlineProgress', class: 'muted', role: 'status' }, offlineProgress()),
      !offline.controller && offline.failed.size ? h('details', {}, h('summary', {}, offline.failed.size + ' failed'),
        h('ul', {}, [...offline.failed.values()].map(f => h('li', {}, f.name + ' · ' + f.error)))) : null,
      h('span', { class: 'grow muted' }, cloud.error || (cloud.checked ? 'Dropbox checked ' + new Date(cloud.checked).toLocaleTimeString() : 'Dropbox not checked yet'))] : null,
    btn(cloud.connected ? 'DROPBOX ⚙' : 'CONNECT DROPBOX', connectDropbox, { id: 'cloudSetup' }));

  const filter = { game: '', text: '', category: '' };
  function browser() {
    const opening = overlayKind !== 'browser';          /* every opening of SPRITE + looks in Dropbox again */
    const scroll = opening ? 0 : $('overlay').scrollTop;
    thumbs = [];
    redrawBrowser = browser;
    const list = Object.values(assets).filter(inLibrary), remoteOnly = cloudNew().filter(e => !e.quarantine && !e.grouped && !e.duplicateOf);
    const games = [...new Set([...A.GAMES, ...list.map(a => a.gameName), ...remoteOnly.map(e => e.gameName)])];
    const grid = h('div', { class: 'cards' }), found = h('div', {});
    const refill = (reset = false) => {
      found.textContent = '';
      const q = filter.text.toLowerCase();
      const hits = list.filter(a => (!filter.game || a.gameName === filter.game) && (!filter.category || a.category === filter.category) &&
        (!q || (a.name + ' ' + a.gameName + ' ' + Object.keys(a.anims).join(' ')).toLowerCase().includes(q)));
      const localCard = a => {
        const aliases = listed(a.id)?.duplicateMoves || {};
        const moves = Object.keys(a.anims).filter(name => !aliases[name]);
        const img = thumb(a, moves[0]), th = thumbs[thumbs.length - 1];
        return h('div', { class: 'card', 'data-asset': a.id }, img, h('b', {}, a.name), h('div', { class: 'muted' }, a.gameName + ' · ' + a.category),
          h('div', { class: 'row' }, select(th.anim, moves, v => { th.anim = v; delete th.still; }),
            btn('ADD', () => { addSprite(a, { anim: th.anim }); }, { class: 'on' }),
            btn('PARTS', () => parts(a)), btn('EDIT', () => frameEditor(a))));
      };
      const waitingCloud = remoteOnly.filter(e => !assets[e.id] && (!filter.game || e.gameName === filter.game) && (!filter.category || e.category === filter.category) &&
        (!q || (e.name + ' ' + e.gameName + ' ' + e.character + ' ' + (e.moves || []).join(' ')).toLowerCase().includes(q)));
      const remoteCard = e => {
        const get = async add => {
          try { const a = await cloudGet(e.id); if (add) addSprite(a); else say('Downloaded ' + a.name); if (overlayKind === 'browser') browser(); }
          catch (err) { say('⚠️ ' + (err instanceof TypeError ? 'No internet: not downloaded yet' : err.message), 8000); }
        };
        return h('div', { class: 'card', 'data-cloud': e.id }, h('b', {}, e.name), h('div', { class: 'muted' }, e.gameName + ' · ' + e.category),
          h('div', { class: 'muted' }, [e.character, (e.moves || []).join(', ')].filter(Boolean).join(' · ')), h('div', { class: 'muted' }, '☁ in Dropbox'),
          h('div', { class: 'row' }, btn('ADD', () => get(true), { class: 'on' }), btn('GET', () => get(false))));
      };
      virtualCards(grid, [...hits, ...waitingCloud], a => assets[a.id] ? localCard(assets[a.id]) : remoteCard(a), reset);
      const name = filter.game || (q && games.find(g => g.toLowerCase().includes(q)));
      if (!hits.length && !waitingCloud.length) found.append(h('p', {}, name ? '🟡 ' + name + ': no sprites yet (pending).' : 'Nothing matches.'));
      const waiting = files.filter(f => (name && T.matchTitle(f.name, [name])) || (q && f.name.toLowerCase().includes(q)));
      if (waiting.length) found.append(h('h3', {}, 'Files on the PC, not imported'), ...waiting.map(fileRow));
      if (name) found.append(h('div', { class: 'row' }, btn('REQUEST ' + name, () => request(name)), T.links(name).map(([l, u]) => h('a', { href: u, target: '_blank', rel: 'noopener' }, l + ' ↗'))));
    };
    show('browser',
      h('div', { class: 'row' }, btn('✕ CLOSE', closeOverlay), btn('QUARANTINE', quarantineBrowser, { id: 'quarantine' }), btn('IMPORT FILES', () => $('filePick').click(), { class: 'on' }), btn('GAMES & SOURCING', () => { closeOverlay(); tab = 'SOURCES'; draw(); })),
      cloudBar(),
      !serviceInfo && !list.length && !remoteOnly.length ? h('p', { id: 'cloudWhy' }, !cloud.connected ? '🔴 This browser is not connected to Dropbox, so there are no sprites to show. Press CONNECT DROPBOX.'
        : cloud.error ? '⚠️ ' + cloud.error : '🔎 Loading the Dropbox library…') : null,
      h('div', { class: 'row' },
        select(filter.game, [['', 'All games'], ...games.map(g => [g, g + (list.some(a => a.gameName === g) || remoteOnly.some(e => e.gameName === g) ? ' (' + (list.filter(a => a.gameName === g).length + remoteOnly.filter(e => e.gameName === g).length) + ')' : ' · pending')])], v => { filter.game = v; refill(true); }),
        select(filter.category, [['', 'All kinds'], ...A.CATEGORIES], v => { filter.category = v; refill(true); }),
        h('input', { type: 'search', class: 'grow', placeholder: 'Search characters, objects…', value: filter.text, oninput: e => { filter.text = e.target.value; refill(true); } })),
      grid, found);
    refill();
    $('overlay').scrollTop = scroll;
    if (opening) cloudRefresh();
  }
  const fileRow = f => h('div', { class: 'row' }, h('span', { class: 'grow' }, f.name), btn('IMPORT', async () => {
    try { const r = await importFromPc(f); frameEditor(r.known ? assets[r.asset.id] : r.asset, !r.known); } catch (e) { importFailed(e.message); }
  }));
  function parts(asset) {
    thumbs = [];
    show('parts', h('div', { class: 'row' }, btn('← BACK', browser), h('b', {}, asset.name + ': tap one picture to add it as a still sprite')),
      h('div', { class: 'cards' }, asset.frames.map((f, i) => { const c = thumb(asset); thumbs[thumbs.length - 1].still = i; return h('div', { class: 'card' }, c, btn('ADD #' + i, () => addSprite(asset, { still: i, name: asset.name + ' #' + i }))); })));
  }

  /* ---------- overlay: frame and animation editor (the picture itself is never changed) ---------- */
  function frameEditor(original, isNew) {
    const a = clone(original), from = picture(original), renames = [];
    thumbs = [];
    let cur = 0, sheetNo = 0, zoom = 2, mode = 'box', drag = null, gap = 1, cw = 32, ch = 32, preview = Object.keys(a.anims)[0];
    const canvas = h('canvas', { id: 'sheet' }), info = h('div', {}), anims = h('div', {});
    const g = canvas.getContext('2d');
    async function paint() {
      const img = await bitmap(a.sheets[sheetNo]);
      canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      canvas.style.width = img.naturalWidth * zoom + 'px';
      g.imageSmoothingEnabled = false; g.drawImage(img, 0, 0); g.lineWidth = 1;
      a.frames.forEach((f, i) => {
        if (f.s !== sheetNo) return;
        g.strokeStyle = i === cur ? '#ffd200' : '#00e676'; g.strokeRect(f.x + 0.5, f.y + 0.5, f.w - 1, f.h - 1);
        g.fillStyle = '#fff'; g.font = '8px monospace'; g.fillText(i, f.x + 1, f.y + 8);
        if (i === cur) { g.fillStyle = '#f36'; g.fillRect(f.x + f.px - 1, f.y + f.py - 2, 3, 3); g.fillStyle = '#ffd200'; g.fillRect(f.x + f.w - 3, f.y + f.h - 3, 3, 3); }
      });
    }
    const at = e => { const r = canvas.getBoundingClientRect(); return [Math.floor((e.clientX - r.left) * canvas.width / r.width), Math.floor((e.clientY - r.top) * canvas.height / r.height)]; };
    canvas.addEventListener('pointerdown', async e => {
      const [x, y] = at(e), f = a.frames[cur];
      if (mode === 'pivot' && f) { f.px = x - f.x; f.py = y - f.y; return refresh(); }
      if (mode === 'colour') { const p = await pixels(a.sheets[sheetNo]), o = (y * p.w + x) * 4; a.key = [p.rgba[o], p.rgba[o + 1], p.rgba[o + 2]]; mode = 'box'; return refresh(); }
      const hit = a.frames.findIndex((b, i) => b.s === sheetNo && x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h);
      if (hit < 0) return;
      const b = a.frames[hit];
      cur = hit; canvas.setPointerCapture(e.pointerId);
      drag = { x, y, from: Object.assign({}, b), size: x > b.x + b.w - 7 && y > b.y + b.h - 7 };
      refresh();
    });
    canvas.addEventListener('pointermove', e => {
      if (!drag) return;
      const [x, y] = at(e), f = a.frames[cur], dx = x - drag.x, dy = y - drag.y;
      if (drag.size) { f.w = Math.max(1, Math.min(canvas.width - f.x, drag.from.w + dx)); f.h = Math.max(1, Math.min(canvas.height - f.y, drag.from.h + dy)); }
      else { f.x = Math.max(0, Math.min(canvas.width - f.w, drag.from.x + dx)); f.y = Math.max(0, Math.min(canvas.height - f.h, drag.from.y + dy)); }
      paint();
    });
    canvas.addEventListener('pointerup', () => { if (drag) { drag = null; refresh(); } });

    function move(d) {
      const j = cur + d;
      if (j < 0 || j >= a.frames.length) return;
      [a.frames[cur], a.frames[j]] = [a.frames[j], a.frames[cur]];
      Object.values(a.anims).forEach(n => n.frames = n.frames.map(i => i === cur ? j : i === j ? cur : i));
      cur = j; refresh();
    }
    function remove() {
      if (a.frames.length < 2) return;
      a.frames.splice(cur, 1);
      Object.entries(a.anims).forEach(([k, n]) => { n.frames = n.frames.filter(i => i !== cur).map(i => i > cur ? i - 1 : i); if (!n.frames.length) delete a.anims[k]; });
      cur = Math.max(0, cur - 1); refresh();
    }
    async function detect(grid) {
      const p = await pixels(a.sheets[sheetNo]);
      let found;
      try { found = grid ? A.gridBoxes(p.w, p.h, cw, ch, p.rgba, a.key) : A.detect(p.rgba, p.w, p.h, { gap, key: a.key }); }
      catch (e) { return say('⚠️ ' + e.message, 8000); }
      if (!found.boxes.length) return say('Nothing found');
      const keep = a.frames.filter(f => f.s !== sheetNo), start = keep.length;
      a.frames = keep.concat(found.boxes.map(b => A.frameOf(b, sheetNo, 120)));
      for (const [k, n] of Object.entries(a.anims)) { n.frames = n.frames.filter(i => i < start); if (!n.frames.length) delete a.anims[k]; }
      found.groups.forEach((gr, n) => a.anims['Group ' + (n + 1)] = A.anim(gr.map(i => start + i), { loop: true }));
      cur = start; preview = Object.keys(a.anims)[0]; refresh();
    }
    async function join() {
      const k = prompt('Join frame ' + cur + ' with which frame number?');
      if (k === null) return;
      const f = a.frames[cur], p = a.frames[+k];
      if (!/^\d+$/.test(k) || !p || +k === cur) return say('No such frame');
      const x = Math.min(-f.px, -p.px), y = Math.min(-f.py, -p.py), w = Math.max(f.w - f.px, p.w - p.px) - x, ht = Math.max(f.h - f.py, p.h - p.py) - y;
      const c = document.createElement('canvas'); c.width = w; c.height = ht;
      const ctx = c.getContext('2d');
      for (const b of [f, p]) ctx.drawImage(await bitmap(a.sheets[b.s]), b.x, b.y, b.w, b.h, -b.px - x, -b.py - y, b.w, b.h);
      a.frames[cur] = { s: a.sheets.length, x: 0, y: 0, w, h: ht, px: -x, py: -y, ms: f.ms };
      a.sheets.push(c.toDataURL('image/png')); sheetNo = a.sheets.length - 1; refresh();
    }
    function refresh() {
      const f = a.frames[cur];
      info.textContent = '';
      info.append(
        h('div', { class: 'row' }, h('b', {}, 'Frame ' + cur + ' of ' + a.frames.length), btn('◀ EARLIER', () => move(-1)), btn('LATER ▶', () => move(1)),
          btn('+ BOX', () => { a.frames.push(A.frameOf({ x: 0, y: 0, w: cw, h: ch }, sheetNo, 120)); cur = a.frames.length - 1; refresh(); }), btn('DELETE', remove), btn('JOIN…', () => join().catch(e => say('⚠️ ' + e.message)))),
        h('div', { class: 'row' }, ['x', 'y', 'w', 'h', 'px', 'py', 'ms'].map(k => h('span', {}, k + ' ', h('input', { type: 'number', value: f[k], style: 'width:80px', onchange: e => { f[k] = Math.round(+e.target.value) || 0; if (k === 'w' || k === 'h') f[k] = Math.max(1, f[k]); refresh(); } })))),
        h('div', { class: 'row' }, btn('PIVOT: TAP', () => { mode = mode === 'pivot' ? 'box' : 'pivot'; refresh(); }, { class: mode === 'pivot' ? 'on' : '' }),
          btn('ALIGN ALL: FEET CENTRE', () => { a.frames.forEach(x => { x.px = Math.floor(x.w / 2); x.py = x.h; }); refresh(); }),
          btn('ALL SAME TIME', () => { a.frames.forEach(x => x.ms = f.ms); refresh(); })));
      anims.textContent = '';
      anims.append(h('h3', {}, 'Animations (frame numbers in play order)'), ...Object.entries(a.anims).map(([name, n]) => h('div', { class: 'item' },
        h('div', { class: 'row' }, field(name, v => { v = v.trim(); if (v && !a.anims[v]) { a.anims[v] = n; delete a.anims[name]; renames.push([name, v]); if (preview === name) preview = v; } refresh(); }),
          select(n.cat, A.ANIM_CATEGORIES, v => n.cat = v)),
        h('div', { class: 'row' }, field(n.frames.join(','), v => { const list = v.split(/[ ,]+/).filter(Boolean).map(Number).filter(i => i >= 0 && i < a.frames.length); if (list.length) n.frames = list; refresh(); }),
          btn('+ #' + cur, () => { n.frames.push(cur); refresh(); })),
        h('div', { class: 'row' }, select(n.mode, [['forward', 'Forward'], ['reverse', 'Reverse'], ['pingpong', 'Ping-pong']], v => n.mode = v),
          h('label', {}, h('input', { type: 'checkbox', checked: n.loop, onchange: e => n.loop = e.target.checked }), ' loops at rest'),
          h('span', {}, 'loop from ', h('input', { type: 'number', value: n.loopFrom || 0, style: 'width:70px', onchange: e => n.loopFrom = Math.max(0, +e.target.value | 0) })),
          btn('PREVIEW', () => { preview = name; thumbs[0].anim = name; }), btn('✕', () => { if (Object.keys(a.anims).length > 1) { delete a.anims[name]; preview = Object.keys(a.anims)[0]; thumbs[0].anim = preview; refresh(); } })))),
        btn('+ ANIMATION', () => { let i = 1; while (a.anims['Custom ' + i]) i++; a.anims['Custom ' + i] = A.anim([cur]); refresh(); }));
      if (thumbs[0]) thumbs[0].anim = a.anims[preview] ? preview : Object.keys(a.anims)[0];
      paint();
    }
    async function done(approval = false) {
      const clean = Object.values(a.anims).every(n => n.frames.length);
      if (!clean) return say('An animation has no frames');
      let saved;
      try {
        if (approval) {
          const old = await db.get('assets', a.id);
          if (!old || picture(old) !== from) throw new Error('This sprite changed elsewhere. Reopen FIX to continue.');
          saved = await approve(a);
        } else saved = await saveAsset(a, from);
      } catch (e) { if (approval) say('⚠️ ' + e.message, 9000); return; }
      if (isNew) addSprite(saved);
      else if (saved.id !== a.id && doc.sprites.some(s => s.asset === a.id)) edit(() => doc.sprites.forEach(s => { if (s.asset === a.id) s.asset = saved.id; }));
      const uses = doc.sprites.filter(s => s.asset === saved.id);
      if (renames.length && uses.length) edit(() => uses.forEach(s => renames.forEach(([was, now]) => renameMove(s, was, now))));
      apply(); if (approval) quarantineBrowser(true); else closeOverlay(); draw();
      return saved;
    }
    show('editor',
      h('div', { class: 'row' }, btn('✕ CANCEL', closeOverlay), btn(isNew ? 'SAVE & ADD' : 'SAVE', () => done(), { class: 'big' }),
        held(original) ? btn('SAVE & APPROVE', () => done(true), { class: 'on' }) : null),
      h('div', { class: 'row' }, h('label', {}, 'Name'), field(a.name, v => a.name = v || a.name)),
      h('div', { class: 'row' }, h('label', {}, 'Game'), h('input', { class: 'grow', value: a.gameName, list: 'gameList', onchange: e => { a.gameName = e.target.value.trim() || 'My sprites'; a.game = E.slug(a.gameName); } }),
        h('datalist', { id: 'gameList' }, A.GAMES.map(x => h('option', { value: x }))), select(a.category, A.CATEGORIES, v => a.category = v)),
      h('div', { class: 'row' }, a.sheets.length > 1 ? select('0', a.sheets.map((s, i) => [String(i), 'Sheet ' + (i + 1)]), v => { sheetNo = +v; paint(); }) : null,
        btn('ZOOM −', () => { zoom = Math.max(0.5, zoom / 1.5); paint(); }), btn('ZOOM +', () => { zoom = Math.min(12, zoom * 1.5); paint(); }),
        btn('PICK BACKGROUND', () => { mode = 'colour'; say('Tap the background colour'); }), btn('NO BACKGROUND', () => { a.key = null; refresh(); })),
      h('div', { id: 'sheetWrap' }, canvas),
      h('div', { class: 'row' }, btn('AUTO FIND', () => detect(false)), 'join gap', h('input', { type: 'number', value: gap, style: 'width:70px', onchange: e => gap = Math.max(0, +e.target.value | 0) }),
        btn('GRID', () => detect(true)), h('input', { type: 'number', value: cw, style: 'width:80px', onchange: e => cw = Math.max(1, +e.target.value | 0) }), '×',
        h('input', { type: 'number', value: ch, style: 'width:80px', onchange: e => ch = Math.max(1, +e.target.value | 0) })),
      info, h('div', { class: 'row' }, thumb(a, preview)), anims);
    thumbs[0].asset = a;
    refresh();
  }

  /* ---------- moves: how each animated sprite chooses what to do ---------- */
  function renameMove(s, was, now) {
    const sw = n => n === was ? now : n, p = s.play;
    s.anim = sw(s.anim); s.idle = sw(s.idle);
    s.rules.forEach(r => { if (r.anim) r.anim = r.anim.map(sw); });
    if (!p) return;
    p.pick = sw(p.pick);
    if (p.off) p.off = p.off.map(sw);
    if (p.speeds && p.speeds[was] !== undefined) { p.speeds[now] = p.speeds[was]; delete p.speeds[was]; }
  }
  const setPlay = (s, change) => edit(() => { s.play = Object.assign({ mode: 'midi' }, s.play, change); });

  /* ONE SHOT / LOOP, where a one-shot goes next, and the one MIDI note that fires this move (a line on the MUSIC tab) */
  function moveExtras(s, p, n, names) {
    const kinds = p.kinds || {}, back = p.back || {};
    const own = r => r.on === 'note' && r.anim && r.anim.length === 1 && r.anim[0] === n && r.lo === r.hi;
    const rule = s.rules.find(own);
    const trigger = (note, ch) => edit(() => {
      s.rules = s.rules.filter(r => !own(r));
      if (note !== '') s.rules.unshift({ on: 'note', ch: ch >= 1 && ch <= 16 ? [ch] : [], lo: Math.max(0, Math.min(127, +note)), hi: Math.max(0, Math.min(127, +note)), anim: [n] });
    });
    const input = (label, value, fn) => h('span', {}, label + ' ', h('input', { type: 'number', value, min: 0, max: 127, 'aria-label': label + ' for ' + n, style: 'width:70px', onchange: e => fn(e.target.value.trim()) }));
    const drive = (p.drive || {})[n] || '';
    const put = (key, v) => setPlay(s, { [key]: Object.assign({}, p[key], { [n]: v }) });
    return h('div', { class: 'row' },
      select(drive, [['', 'MIDI: as before'], ['step', 'STEP'], ['trigger', 'TRIGGER'], ['free', 'FREE RUN'], ['beat', 'BEAT SYNC']], v => put('drive', v)),
      drive && drive !== 'step' ? select((p.retrig || {})[n] || '', [['', 'retrigger: default'], ['restart', 'note again: restart'], ['ignore', 'note again: ignore'], ['queue', 'note again: after this pass']], v => put('retrig', v)) : null,
      drive === 'beat' ? h('span', {}, 'frames/beat ', h('input', { type: 'number', min: 0.1, step: 0.5, value: (p.fpb || {})[n] || 2, 'aria-label': 'frames per beat for ' + n, style: 'width:70px', onchange: e => put('fpb', Math.max(0.1, +e.target.value || 2)) })) : null,
      select(kinds[n] || '', [['', 'as drawn'], ['once', 'ONE SHOT'], ['loop', 'LOOP']], v => setPlay(s, { kinds: Object.assign({}, kinds, { [n]: v }) })),
      select(back[n] || '', [['', 'then: rest'], ...names.filter(x => x !== n).map(x => [x, 'then: ' + x])], v => setPlay(s, { back: Object.assign({}, back, { [n]: v }) })),
      input('note', rule ? rule.lo : '', v => trigger(v, rule ? (rule.ch || [])[0] : 0)),
      input('ch', rule && rule.ch && rule.ch[0] || '', v => rule ? trigger(String(rule.lo), +v) : say('Set the note first')));
  }

  /* ---------- sourcing ---------- */
  const cats = { favourites: true, highscores: true, manual: true, all: false };
  async function refreshSources() {
    requests = await db.list('requests');
    if (serviceInfo) {
      try {
        library = await service.call('GET', 'api/library') || {};
        files = await service.call('GET', 'api/local') || [];
        queue = await service.call('GET', 'api/queue');
        await registerInbox();
      } catch (e) { say('Companion: ' + e.message); }
    }
  }
  async function request(game) {
    const key = T.titleKey(game);
    if (!key) return;
    if (!requests.some(r => T.titleKey(r.game) === key)) { await db.put('requests', { id: 'rq-' + key.replace(/ /g, '-'), game }); requests = await db.list('requests'); if (remote) await sync().catch(() => {}); }
    say('Requested: ' + game + ' (stays until its sprites are here)');
    draw();
  }
  const jobs = () => T.buildQueue(library, requests.map(r => r.game), cats, Object.values(assets).map(a => a.gameName), files, []);
  async function control(action, extra) {
    try { queue = await service.call('POST', 'api/queue', Object.assign({ action }, extra)); } catch (e) { say('⚠️ ' + e.message); }
    draw();
  }

  /* ---------- panels ---------- */
  const panels = {
    LAYERS() {
      const list = doc.sprites.map((s, i) => [s, i]).reverse();
      return [h('div', { class: 'muted' }, 'Top of this list = front. Drag ≡ to reorder.'), list.map(([s, i]) => {
        const flag = (label, key, title) => btn(label, () => edit(() => s[key] = !s[key]), { class: s[key] ? 'on' : '', title });
        const row = h('div', { class: 'item' + (s.id === selected ? ' sel' : ''), 'data-index': i },
          h('div', { class: 'row' }, h('span', { class: 'grip' }, '≡'), btn((assets[s.asset] ? '' : '⚠️ ') + s.name, () => { selected = s.id; draw(); }, { class: 'grow' }),
            btn('▲', () => reorder(i, i + 1)), btn('▼', () => reorder(i, i - 1))),
          h('div', { class: 'row' }, btn(s.visible ? '👁' : '—', () => edit(() => s.visible = !s.visible), { title: 'Show / hide' }), flag('🔒', 'locked', 'Lock'), flag('MUTE', 'mute'), flag('SOLO', 'solo'),
            btn('COPY', () => edit(() => { const c = Object.assign(clone(s), { id: A.newId('sp'), name: s.name + ' copy', x: Math.min(0.95, s.x + 0.08) }); doc.sprites.splice(i + 1, 0, c); selected = c.id; })),
            btn('✕', () => edit(() => doc.sprites.splice(i, 1)), { title: 'Remove' })));
        row.querySelector('.grip').addEventListener('pointerdown', e => {
          e.preventDefault();
          const move = ev => { const over = document.elementFromPoint(ev.clientX, ev.clientY); const item = over && over.closest('.item[data-index]'); document.querySelectorAll('.item.drop').forEach(x => x.classList.remove('drop', 'sel')); if (item) item.classList.add('drop', 'sel'); };
          const up = ev => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
            const over = document.elementFromPoint(ev.clientX, ev.clientY), item = over && over.closest('.item[data-index]');
            if (item && +item.dataset.index !== i) reorder(i, +item.dataset.index); else draw(); };
          window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
        });
        return row;
      }), !doc.sprites.length ? h('p', {}, 'Empty. Press SPRITE +') : null];
    },
    SPRITE() {
      const s = sel();
      if (!s) return [h('p', {}, 'Tap a sprite in the picture or in LAYERS.')];
      const a = assets[s.asset];
      if (!a) return [h('p', {}, '⚠️ This sprite’s images are not on this device. SYNC or import a file that includes them.')];
      const slider = (label, key, min, max, stepBy, to, from) => {
        const out = h('b', {}, format(s[key]));
        let started = false;
        const input = h('input', { type: 'range', id: 'sl-' + key, min, max, step: stepBy, value: to(s[key]),
          oninput: e => { if (!started) { mark(); started = true; } s[key] = from(+e.target.value); out.textContent = format(s[key]); },
          onchange: () => { started = false; changed(true); } });
        return h('div', { class: 'row' }, h('label', {}, label), h('span', { class: 'grow' }, input), out);
      };
      const format = v => Math.round(v * 100) / 100;
      const names = Object.keys(a.anims);
      return [h('div', { class: 'row' }, h('label', {}, 'Name'), field(s.name, v => edit(() => s.name = v || s.name))),
        slider('Size', 'scale', 0, 1000, 1, v => Math.round(1000 * Math.log(v / 0.1) / Math.log(80)), v => Math.round(0.1 * Math.pow(80, v / 1000) * 1000) / 1000),
        slider('Rotate', 'rot', -180, 180, 1, v => v, v => v), slider('Opacity', 'opacity', 0, 1, 0.01, v => v, v => v), slider('Speed', 'speed', 0.1, 4, 0.05, v => v, v => v),
        slider('Across', 'x', 0, 1, 0.001, v => v, v => v), slider('Down', 'y', 0, 1.2, 0.001, v => v, v => v),
        h('div', { class: 'row' }, btn('FLIP ↔', () => edit(() => s.flipH = !s.flipH), { class: s.flipH ? 'on' : '' }), btn('FLIP ↕', () => edit(() => s.flipV = !s.flipV), { class: s.flipV ? 'on' : '' }),
          select(s.blend || 'source-over', [['source-over', 'Normal'], ['lighter', 'Add'], ['screen', 'Screen'], ['multiply', 'Multiply']], v => edit(() => s.blend = v))),
        h('div', { class: 'row' }, h('label', {}, 'Pivot +'), [0, 1].map(k => h('input', { type: 'number', value: (s.pivot || [0, 0])[k], style: 'width:90px', onchange: e => edit(() => { s.pivot = s.pivot || [0, 0]; s.pivot[k] = +e.target.value || 0; }) }))),
        h('div', { class: 'row' }, h('label', {}, 'At rest'), select(s.idle || '', [['', 'first picture'], ...names], v => edit(() => s.idle = v))),
        h('div', { class: 'row' }, h('label', {}, 'Main move'), select(s.anim || names[0], names, v => edit(() => s.anim = v))),
        h('div', { class: 'row' }, h('label', {}, 'Test'), names.map(n => btn(n, () => { const it = player.get(s.id); if (it) player.test(it, n, performance.now()); }))),
        h('div', { class: 'row' }, btn('EDIT FRAMES', () => frameEditor(a))),
        h('h3', {}, 'Colours'), palette(s, a),
        h('div', { class: 'muted' }, (a.source && a.source.licence) || '')];
    },
    MOVES() {
      const animated = doc.sprites.filter(x => assets[x.asset]);
      if (!animated.length) return [h('p', {}, 'No sprites yet. Press SPRITE +')];
      const s = animated.find(x => x.id === selected) || animated[0], a = assets[s.asset], p = s.play || {}, mode = p.mode || 'midi';
      const names = Object.keys(a.anims), off = p.off || [], speeds = p.speeds || {};
      const picked = a.anims[p.pick] ? p.pick : a.anims[s.anim] ? s.anim : names[0];
      const press = (on, extra) => Object.assign({ class: on ? 'on' : '', 'aria-pressed': String(on) }, extra);
      const number = (value, fn, id) => h('input', { type: 'number', id, value, min: 0.1, step: 0.1, style: 'width:80px', onchange: e => fn(Math.max(0.1, +e.target.value || 1)) });
      return [
        h('div', { class: 'row' }, animated.map(x => btn(x.name, () => { selected = x.id; draw(); }, press(x.id === s.id, { 'data-sprite': x.id })))),
        h('div', { class: 'row modes' }, ['midi', 'auto', 'manual', 'random'].map(m => btn(m.toUpperCase(), () => setPlay(s, { mode: m }), press(mode === m, { 'data-mode': m, class: 'grow' + (mode === m ? ' on' : '') })))),
        h('div', { class: 'muted' }, { midi: 'Moves only when MIDI, the beat or Play tells it to (MUSIC tab).', auto: 'Goes through the ticked moves in order.', manual: 'Stays on the move you tap. The beat never changes it.', random: 'Picks a ticked move at random.' }[mode]),
        mode === 'auto' || mode === 'random' ? h('div', { class: 'row' }, h('label', {}, 'Change every'), number(p.every || 8, v => setPlay(s, { every: v }), 'every'),
          select(p.unit || 'beat', [['beat', 'beats'], ['bar', 'bars'], ['sec', 'seconds']], v => setPlay(s, { unit: v }))) : null,
        mode !== 'midi' ? h('label', { class: 'row' }, h('input', { type: 'checkbox', id: 'smooth', checked: p.smooth !== false, onchange: e => setPlay(s, { smooth: e.target.checked }) }), 'Smooth: finish the move before changing') : null,
        h('div', { class: 'row' }, h('label', {}, 'Speed'), number(s.speed, v => edit(() => s.speed = v), 'speed')),
        h('h3', {}, 'Moves (ticked = used) · speed · playback · MIDI note'),
        h('div', { class: 'muted' }, 'Give a move a note, then choose: STEP (one frame per note), TRIGGER (starts it), FREE RUN (own speed) or BEAT SYNC (tempo). ONE SHOT / LOOP is separate.'),
        names.map(n => h('div', { class: 'row move', 'data-move': n },
          h('label', {}, h('input', { type: 'checkbox', checked: !off.includes(n), 'aria-label': 'use ' + n, onchange: e => setPlay(s, { off: e.target.checked ? off.filter(x => x !== n) : off.concat(n) }) })),
          btn(n, () => setPlay(s, { mode: 'manual', pick: n }), press(mode === 'manual' && picked === n, { class: 'grow' + (mode === 'manual' && picked === n ? ' on' : '') })),
          number(speeds[n] || 1, v => setPlay(s, { speeds: Object.assign({}, speeds, { [n]: v }) })),
          moveExtras(s, p, n, names))),
        h('div', { class: 'row' }, btn('EDIT MOVES', () => frameEditor(a)))];
    },
    MUSIC() {
      const s = sel();
      const midi = [h('div', { class: 'row' }, btn('CONNECT MIDI', connectMidi), midiSelect()), h('div', { class: 'muted' }, navigator.requestMIDIAccess ? 'Listens only. Pick the MEGADUB TO GENESYNC cable, or All.' : 'This browser has no Web MIDI (iPhone). Use DEMO; assignments carry over to the PC.')];
      if (!s) return [midi, h('p', {}, 'Select a sprite to edit what moves it.')];
      const a = assets[s.asset], names = a ? Object.keys(a.anims) : [];
      const num = (r, k, label, dflt) => h('span', {}, label + ' ', h('input', { type: 'number', value: r[k] === undefined ? dflt : r[k], style: 'width:76px', onchange: e => edit(() => r[k] = +e.target.value) }));
      return [midi, h('h3', {}, s.name + ': what moves it'), h('div', { class: 'muted' }, 'First matching line wins. Tick several moves for a random pick.'),
        s.rules.map((r, i) => h('div', { class: 'item' },
          h('div', { class: 'row' }, select(r.on, [['note', 'MIDI notes'], ['strip', 'Instrument strip'], ['beat', 'Beat'], ['bar', 'Bar'], ['cc', 'MIDI CC'], ['clock', 'Clock ticks'], ['transport', 'Play pressed'], ['stop', 'Stop pressed']], v => edit(() => { r.on = v; if (v === 'strip') r.strip = r.strip || 'DRUMS'; if (v === 'cc') r.cc = r.cc || 1; })),
            btn('▲', () => i && edit(() => s.rules.splice(i - 1, 0, s.rules.splice(i, 1)[0]))), btn('✕', () => edit(() => s.rules.splice(i, 1)))),
          r.on === 'note' || r.on === 'cc' ? h('div', { class: 'row' }, 'channels', h('input', { value: (r.ch || []).join(','), placeholder: 'all', style: 'width:110px', onchange: e => edit(() => r.ch = e.target.value.split(/[ ,]+/).map(Number).filter(n => n >= 1 && n <= 16)) })) : null,
          r.on === 'strip' ? h('div', { class: 'row' }, select(r.strip, E.STRIPS, v => edit(() => r.strip = v))) : null,
          r.on === 'note' || r.on === 'strip' ? h('div', { class: 'row' }, num(r, 'lo', 'note', 0), num(r, 'hi', 'to', 127)) : null,
          r.on === 'note' || r.on === 'strip' || r.on === 'cc' ? h('div', { class: 'row' }, num(r, 'vlo', 'velocity', 0), num(r, 'vhi', 'to', 127)) : null,
          r.on === 'cc' ? h('div', { class: 'row' }, num(r, 'cc', 'CC number', 1)) : null,
          r.on === 'clock' ? h('div', { class: 'row' }, num(r, 'every', 'every n ticks (24 = a beat)', 6)) : null,
          r.on === 'beat' || r.on === 'bar' ? h('div', { class: 'row' }, num(r, 'every', 'every', 1), h('label', {}, h('input', { type: 'checkbox', checked: !!r.sync, onchange: e => edit(() => r.sync = e.target.checked) }), ' lock to the beat'), r.sync ? num(r, 'fpb', 'frames/beat', 2) : null) : null,
          h('div', { class: 'row' }, names.map(n => h('label', {}, h('input', { type: 'checkbox', checked: (r.anim || []).includes(n), onchange: e => edit(() => { r.anim = (r.anim || []).filter(x => x !== n); if (e.target.checked) r.anim.push(n); }) }), ' ' + n))),
          h('div', { class: 'row' }, h('label', {}, h('input', { type: 'checkbox', checked: !!r.once, onchange: e => edit(() => r.once = e.target.checked) }), ' once only'),
            h('label', {}, h('input', { type: 'checkbox', checked: !!r.velSpeed, onchange: e => edit(() => r.velSpeed = e.target.checked) }), ' harder = faster')))),
        btn('+ LINE', () => edit(() => s.rules.push({ on: 'note', ch: [], lo: 0, hi: 127, anim: [] })))];
    },
    SCENES() {
      const list = h('div', {});
      db.list('configs').then(all => {
        all.filter(c => !c.deleted).sort((a, b) => a.name.localeCompare(b.name)).forEach(c => list.append(h('div', { class: 'item' + (c.id === doc.id ? ' sel' : '') },
          h('div', {}, h('b', {}, c.name), ' ', h('span', { class: 'muted' }, c.level === 'section' ? c.gameId + ' / ' + c.songId + ' / ' + c.levelId : c.level === 'song' ? c.gameId + ' / ' + c.songId : c.level === 'game' ? c.gameId : c.level)),
          h('div', { class: 'row' }, btn('LOAD', () => { if (!dirty || confirm('Discard unsaved changes?')) open(c); }),
            btn('RENAME', () => { const name = prompt('New name', c.name); if (name) rename(c.id, name); }),
            btn('DUPLICATE', async () => { await copyScene(await db.get('configs', c.id), 'copy'); draw(); }),
            btn('DELETE', async () => { if (!confirm('Delete "' + c.name + '" on every device? Earlier versions stay in this device\'s history.')) return; await deleteScene(c.id).catch(e => say('⚠️ ' + e.message + '. Nothing deleted: try again.', 8000)); draw(); })))));
      });
      const unsaved = h('div', {});
      db.list('local').then(all => all.filter(d => d.doc && d.dirty && d.id.startsWith('draft') && d.id !== draftId).forEach(d => unsaved.append(h('div', { class: 'item' },
        h('div', {}, 'Unsaved work: ', h('b', {}, d.doc.name)), btn('RECOVER AS COPY', () => recoverDraft(d.id))))));
      const transfer = [h('div', { class: 'row' }, btn('EXPORT + PICTURES', () => download(fileName(), T.pack(doc, assets, true))), btn('EXPORT LAYOUT ONLY', () => download(fileName(), T.pack(doc, assets, false))),
        btn('IMPORT', () => $('filePick').click()), btn('HISTORY', history))];
      for (const c of conflicts.values()) transfer.push(h('div', { class: 'item sel' }, h('b', {}, '⚠️ Changed on both: ' + c.mine.name),
        c.coll === 'configs' ? btn('COMPARE & RESOLVE', () => { if (doc.id !== c.mine.id) { if (dirty) return say('Save or undo the open scene first'); open(c.mine); } showConflict(c.mine, c.theirs); })
          : h('div', { class: 'row' }, btn('KEEP MINE', () => settleAsset(c, 'mine')), btn('TAKE THEIRS', () => settleAsset(c, 'theirs')))));
      if (!serviceInfo && cloud.connected) transfer.push(h('div', { class: 'row' },
        btn('PUT IN DROPBOX', async () => {
          try {
            const name = fileName().replace('.sprites.json', ' ' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.sprites.json');
            await cloud.putScene(name, T.pack(doc, assets, true)); say('In Dropbox: exchange/' + name, 8000);
          } catch (e) { say('⚠️ ' + (e instanceof TypeError ? 'No internet: not sent' : e.message), 10000); }
        }, { id: 'cloudPut' }),
        btn('GET FROM DROPBOX', async () => {
          try {
            const names = await cloud.listScenes();
            show('exchange', btn('✕ CLOSE', closeOverlay), names.length ? names.map(n => h('div', { class: 'row' }, h('span', { class: 'grow' }, n), btn('IMPORT', async () => {
              closeOverlay();
              try { await importScene(await cloud.getScene(n)); } catch (e) { say('⚠️ ' + e.message, 8000); }
            }))) : h('p', {}, 'No scenes in Dropbox yet.'));
          } catch (e) { say('⚠️ ' + (e instanceof TypeError ? 'No internet' : e.message), 10000); }
        }, { id: 'cloudGet' })));
      if (serviceInfo) transfer.push(h('div', { class: 'row' },
        btn('SYNC WITH PC', async () => { try { const n = await sync(); await adopt(); say('Sent ' + n.sent + ', received ' + n.got + (n.conflicts ? ', ⚠️ ' + n.conflicts + ' to resolve below' : '')); } catch (e) { say('⚠️ ' + e.message); } draw(); }),
        btn('PUT IN DROPBOX', async () => { const name = fileName().replace('.sprites.json', ' ' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.sprites.json'); await service.call('PUT', 'api/exchange/' + encodeURIComponent(name), T.pack(doc, assets, true)); say('Written: exchange/' + name); draw(); }),
        btn('GET FROM DROPBOX', async () => { const names = await service.call('GET', 'api/exchange'); show('exchange', btn('✕ CLOSE', closeOverlay), names.length ? names.map(n => h('div', { class: 'row' }, h('span', { class: 'grow' }, n), btn('IMPORT', async () => { closeOverlay(); await importScene(await service.call('GET', 'api/exchange/' + encodeURIComponent(n))).catch(e => say('⚠️ ' + e.message)); }))) : h('p', {}, 'The exchange folder is empty.')); })));
      const levels = [['global', 'Global default'], ['game', 'For one game'], ['song', 'For one song'], ['section', 'For one level of a song'], ['spare', 'Spare (never automatic)']];
      return [h('div', { class: 'row' }, h('label', {}, 'Name'), field(doc.name, v => { doc.name = v || doc.name; changed(); })),
        h('div', { class: 'row' }, h('label', {}, 'Used'), select(doc.level, levels, v => { doc.level = v; changed(); })),
        ['game', 'song', 'section'].includes(doc.level) ? h('div', { class: 'row' }, h('label', {}, 'Game id'), field(doc.gameId, v => { doc.gameId = v && E.slug(v); changed(); })) : null,
        doc.level === 'song' || doc.level === 'section' ? h('div', { class: 'row' }, h('label', {}, 'Song id'), field(doc.songId, v => { doc.songId = v && E.slug(v); changed(); })) : null,
        doc.level === 'section' ? h('div', { class: 'row' }, h('label', {}, 'Level id'), field(doc.levelId, v => { doc.levelId = v && E.slug(v); changed(); })) : null,
        lastSong ? h('div', { class: 'row' }, h('label', {}, 'Now at level'), field(lastSong.levelId, async v => { lastSong.levelId = v && E.slug(v); if (dirty) return say('Save first, then choose the level'); await recall(lastSong.gameId, lastSong.songId, lastSong.levelId); })) : null,
        lastSong ? h('div', { class: 'row' }, btn('USE PLAYING SONG', () => { doc.level = 'song'; doc.gameId = lastSong.gameId; doc.songId = lastSong.songId; changed(); }), btn('USE PLAYING GAME', () => { doc.level = 'game'; doc.gameId = lastSong.gameId; doc.songId = ''; changed(); })) : null,
        h('div', { class: 'row' }, btn('SAVE', save, { class: 'on' }), btn('SAVE AS', () => { const name = prompt('Name for the new copy', doc.name + ' copy'); if (name) saveAs(name); })),
        h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: autoRecall, onchange: e => autoRecall = e.target.checked }), 'Recall automatically when the song changes'),
        h('div', { class: 'row' }, h('label', {}, 'Backdrop'), h('input', { type: 'color', id: 'bgPick', value: window.SpriteLayer.backdrop(doc.appearance) === 'transparent' ? '#000000' : window.SpriteLayer.backdrop(doc.appearance), onchange: e => edit(() => doc.appearance.bg = e.target.value) }),
          btn('TRANSPARENT', () => edit(() => doc.appearance.bg = window.SpriteLayer.backdrop(doc.appearance) === 'transparent' ? '#000000' : 'transparent'), { id: 'bgClear', class: window.SpriteLayer.backdrop(doc.appearance) === 'transparent' ? 'on' : '', 'aria-pressed': String(window.SpriteLayer.backdrop(doc.appearance) === 'transparent') })),
        transfer, unsaved, h('h3', {}, 'Saved'), list];
    },
    SOURCES() {
      const out = [h('div', { class: 'row' }, h('input', { id: 'reqName', class: 'grow', placeholder: 'Game to request' }), btn('REQUEST', () => request($('reqName').value.trim())))];
      if (!serviceInfo) {
        out.push(h('p', {}, 'No companion here: requests are kept and sync later. Start server.py on the PC for the MEGADUB game lists and searching.'));
        out.push(requests.map(r => h('div', { class: 'item' }, Object.values(assets).some(a => T.titleKey(a.gameName) === T.titleKey(r.game)) ? '✅ ' : '🟡 pending · ', r.game)));
        return out;
      }
      const list = jobs(), results = (queue && queue.results) || {};
      out.push(h('div', { class: 'row' }, T.CATS.map(c => h('label', {}, h('input', { type: 'checkbox', checked: cats[c], onchange: e => { cats[c] = e.target.checked; draw(); } }), ' ' + c + ' (' + (c === 'manual' ? requests.length : (library[c] || []).length) + ')'))));
      out.push(h('div', { class: 'row' },
        btn('SEARCH THESE', async () => { await control('queue', { games: jobs().filter(j => j.status === 'needs-file').map(j => j.game) }); control('resume'); }, { class: 'on' }),
        btn(queue && queue.paused ? 'RESUME' : 'PAUSE', () => control(queue && queue.paused ? 'resume' : 'pause')), btn('REFRESH', async () => { await refreshSources(); draw(); })),
        h('div', {}, queue ? (queue.paused ? '⏸ paused' : '▶ searching') + ' · ' + queue.pending.length + ' waiting' + (queue.current ? ' · now: ' + queue.current : '') : ''),
        h('div', { class: 'muted' }, 'SEARCH finds openly licensed files (Wikimedia Commons). Spriters Resource blocks automated access: tap its link, download there, then IMPORT (or start server.py with --watch and it arrives by itself).'),
        h('div', { class: 'row' }, h('input', { id: 'url', class: 'grow', placeholder: 'OpenGameArt file link, or LPC raw link' }), btn('FETCH', async () => {
          try {
            const link = $('url').value.trim(), got = await service.call('POST', 'api/fetch', { url: link });
            const licence = got.licence || prompt('Licence shown on that page (CC0, CC BY, CC BY-SA, OGA-BY, public domain)', '') || '';
            if (!got.licence && !T.openLicence(licence)) throw new Error('that licence does not allow reuse, or was not given: not imported');
            frameEditor(await assetFrom([{ name: decodeURIComponent(link.split('/').pop()), url: got.data, source: { url: link, page: got.page, licence, author: got.author, fetchedAt: got.fetchedAt, sha256: got.sha256 } }]), true);
          } catch (e) { importFailed(e.message); }
        })));
      const count = {}; list.forEach(j => count[j.status] = (count[j.status] || 0) + 1);
      out.push(h('p', {}, '✅ ready ' + (count.ready || 0) + ' · 📁 file found ' + (count.found || 0) + ' · 🟡 pending ' + (count['needs-file'] || 0)));
      const q = h('input', { type: 'search', class: 'grow', placeholder: 'Search games', oninput: () => fill() }), rows = h('div', {});
      const fill = () => {
        rows.textContent = '';
        const want = q.value.toLowerCase();
        list.filter(j => !want || j.game.toLowerCase().includes(want)).slice(0, 60).forEach(j => {
          const r = results[j.game.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim()];
          const note = j.status === 'ready' ? '✅ ready' : j.status === 'found' ? '📁 ' + j.files.length + ' file(s) to import' : r ? (r.status === 'nothing-open' ? '🟡 pending · nothing openly licensed' : r.status === 'cancelled' ? '⛔ cancelled' : r.status === 'error' ? '🔴 ' + r.error : '⬇ downloaded') : '🟡 pending';
          rows.append(h('div', { class: 'item' }, h('b', {}, j.game), h('span', { class: 'muted' }, ' · ' + j.cat), h('div', {}, note),
            h('div', { class: 'row' }, btn('BROWSE', () => { filter.game = Object.values(assets).some(a => T.titleKey(a.gameName) === j.key) ? Object.values(assets).find(a => T.titleKey(a.gameName) === j.key).gameName : ''; filter.text = filter.game ? '' : j.game; browser(); }),
              r ? btn('RETRY', () => control('retry', { game: j.game })) : null, j.status !== 'ready' ? btn('CANCEL', () => control('cancel', { game: j.game })) : null,
              T.links(j.game).map(([l, u]) => h('a', { href: u, target: '_blank', rel: 'noopener' }, l + ' ↗')))));
        });
        if (list.length > 60 && !want) rows.append(h('p', { class: 'muted' }, 'First 60 of ' + list.length + '. Search to find the rest.'));
      };
      fill();
      out.push(h('div', { class: 'row' }, q), rows, h('h3', {}, 'Files on the PC (' + files.length + ')'), files.map(fileRow));
      return out;
    }
  };
  function palette(s, a) {
    const box = h('div', { class: 'row' });
    pixels(a.sheets[a.frames[0].s]).then(p => {
      const n = new Map(), key = a.key ? a.key.join() : '';
      for (let o = 0; o < p.rgba.length; o += 4) if (p.rgba[o + 3] && p.rgba.slice(o, o + 3).join() !== key) { const c = '#' + [0, 1, 2].map(k => p.rgba[o + k].toString(16).padStart(2, '0')).join(''); n.set(c, (n.get(c) || 0) + 1); }
      [...n].sort((x, y) => y[1] - x[1]).slice(0, 16).forEach(([c]) => box.append(h('input', { type: 'color', value: s.palette[c] || c, title: c, onchange: e => edit(() => { s.palette = Object.assign({}, s.palette, { [c]: e.target.value }); }) })));
      box.append(btn('RESET', () => edit(() => s.palette = {})));
    });
    return box;
  }
  function reorder(i, j) { if (j < 0 || j >= doc.sprites.length) return draw(); edit(() => doc.sprites.splice(j, 0, doc.sprites.splice(i, 1)[0])); }

  function draw() {
    $('tabs').textContent = '';
    $('tabs').append(...Object.keys(panels).map(name => btn(name, () => { tab = name; draw(); }, { class: name === tab ? 'on' : '' })));
    const panel = $('panel'), top = panel.scrollTop;
    panel.textContent = '';
    panel.append(...panels[tab]().flat(Infinity).filter(Boolean));
    panel.scrollTop = top;
    $('undoBtn').disabled = !undo.length; $('redoBtn').disabled = !redo.length;
  }

  /* ---------- touch on the picture ---------- */
  const pointers = new Map();
  let gesture = null;
  const local = e => { const r = stage.getBoundingClientRect(); return [(e.clientX - r.left) * stage.width / r.width, (e.clientY - r.top) * stage.height / r.height]; };
  const spread = () => { const [a, b] = [...pointers.values()]; return Math.hypot(a[0] - b[0], a[1] - b[1]) || 1; };
  stage.addEventListener('pointerdown', e => {
    try { stage.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
    const p = local(e); pointers.set(e.pointerId, p);
    if (pointers.size === 2) {
      const s = sel();
      if (s && !s.locked) { if (!gesture || !gesture.marked) mark(); gesture = { kind: 'pinch', dist: spread(), scale: s.scale, marked: true }; }
      return;
    }
    const top = [...player.items].reverse().find(it => it.inst.visible && renderer.hit(it, p[0], p[1], stage.width, stage.height));
    /* keep hold of the selected sprite if it is under the finger */
    const cur = player.get(selected), it = cur && cur.inst.visible && renderer.hit(cur, p[0], p[1], stage.width, stage.height) ? cur : top;
    const was = selected;
    selected = it ? it.inst.id : null;
    gesture = it && !it.inst.locked ? { kind: 'drag', x: p[0], y: p[1], sx: it.inst.x, sy: it.inst.y, marked: false } : null;
    if (was !== selected) draw();
  });
  stage.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return;
    const p = local(e), s = sel(); pointers.set(e.pointerId, p);
    if (!s || !gesture) return;
    if (gesture.kind === 'pinch' && pointers.size === 2) {
      s.scale = Math.round(Math.min(8, Math.max(0.1, gesture.scale * spread() / gesture.dist)) * 1000) / 1000;
      const sl = $('sl-scale'); if (sl) { sl.value = Math.round(1000 * Math.log(s.scale / 0.1) / Math.log(80)); sl.closest('.row').querySelector('b').textContent = Math.round(s.scale * 100) / 100; }
    } else if (gesture.kind === 'drag') {
      if (!gesture.marked) { if (Math.hypot(p[0] - gesture.x, p[1] - gesture.y) < 4) return; mark(); gesture.marked = true; }
      s.x = Math.min(1.1, Math.max(-0.1, gesture.sx + (p[0] - gesture.x) / stage.width));
      s.y = Math.min(1.3, Math.max(0, gesture.sy + (p[1] - gesture.y) / stage.height));
    }
  });
  const lift = e => {
    if (!pointers.delete(e.pointerId) || pointers.size) return;
    if (gesture && gesture.marked) changed();
    gesture = null;
  };
  stage.addEventListener('pointerup', lift); stage.addEventListener('pointercancel', lift);
  stage.addEventListener('wheel', e => { const s = sel(); if (!s || s.locked) return; e.preventDefault(); edit(() => s.scale = Math.min(8, Math.max(0.1, Math.round(s.scale * (e.deltaY < 0 ? 1.08 : 1 / 1.08) * 1000) / 1000))); }, { passive: false });

  /* ---------- MIDI in, browser channels, demo ---------- */
  let midiAccess = null, midiPick = 'all';
  async function connectMidi() {
    if (!navigator.requestMIDIAccess) return say('No Web MIDI in this browser');
    try { midiAccess = await navigator.requestMIDIAccess(); } catch (e) { return say('⚠️ MIDI refused'); }
    midiAccess.onstatechange = () => { listen(); draw(); };
    listen(); say(midiAccess.inputs.size + ' MIDI input(s)'); draw();
  }
  function listen() {
    for (const input of midiAccess.inputs.values()) input.onmidimessage = midiPick === 'all' || midiPick === input.id ? e => feed([...e.data], performance.now(), e.timeStamp) : null;
  }
  const midiSelect = () => midiAccess ? select(midiPick, [['all', 'All inputs'], ...[...midiAccess.inputs.values()].map(i => [i.id, i.name])], v => { midiPick = v; listen(); }) : null;

  const waiting = [];
  const attacks = () => player.items.reduce((n, it) => n + it.rt.attacks, 0);
  function feed(bytes, now, stamp) {
    const before = attacks(), t0 = performance.now();
    const line = hub.midi(bytes, now);
    if (bytes[0] !== 0xF8) metrics.handle.push(performance.now() - t0);
    if (attacks() > before) waiting.push(stamp || now);
    if (line) lamp(bytes);
  }
  if (window.BroadcastChannel) {
    new BroadcastChannel('genesync-dish').onmessage = e => hub.dishBC(e.data, performance.now());
    new BroadcastChannel('genesync-state').onmessage = e => hub.stateBC(e.data, performance.now());
    new BroadcastChannel('genesync-song').onmessage = e => { if (e.data && e.data.type === 'song') hub.song(e.data.name, e.data.info, performance.now()); };
  }
  const LAMPS = ['CLK', 'DRM', 'BAS', 'CHP', 'LED'], lit = {};
  $('lamps').append(...LAMPS.map(n => h('span', { class: 'lamp', id: 'lamp-' + n }, n)));
  function lamp(bytes) {
    const ch = (bytes[0] & 15) + 1, i = { 10: 'DRM', 1: 'BAS', 2: 'CHP', 3: 'LED' }[ch];
    if ((bytes[0] & 0xF0) === 0x90 && i) lit[i] = performance.now();
  }
  let demo = null;
  function startDemo(bpm) {
    const now = performance.now();
    demo = { next: now, tick: 0, gap: 60000 / ((bpm || 120) * 24), offs: [] };
    feed([0xFA], now); $('demoBtn').classList.add('on'); say('DEMO (silent)');
  }
  function stopDemo() { demo = null; $('demoBtn').classList.remove('on'); feed([0xFC], performance.now()); }
  function runDemo(now) {
    if (!demo) return;
    if (now - demo.next > 400) demo.next = now;                     // the page was in the background
    while (demo.next <= now) {
      const t = demo.tick++, at = demo.next, on = (ch, n, v, len) => { feed([0x90 | ch - 1, n, v], at); demo.offs.push([t + len, ch, n]); };
      feed([0xF8], at);
      demo.offs = demo.offs.filter(([due, ch, n]) => { if (due > t) return true; feed([0x80 | ch - 1, n, 0], at); return false; });
      const sixteenth = t % 6 === 0, s = (t / 6) % 32;
      if (sixteenth) {
        if (s % 8 === 0) on(10, 36, 120, 3);
        if (s % 8 === 4) on(10, 38, 100, 3);
        if (s % 2 === 0) on(10, 42, 60, 2);
        if (s % 4 === 2) on(1, 36 + [0, 0, 3, 5][(s / 8) | 0], 100, 9);
        if (s % 16 === 6 || s % 16 === 14) on(2, 60, 90, 6);
        if (s === 16 || s === 22 || s === 28) on(3, 72 + (s % 7), 110, 18);
      }
      demo.next += demo.gap;
    }
  }
  $('demoBtn').onclick = () => demo ? stopDemo() : startDemo();
  $('playBtn').onclick = () => demo ? null : startDemo();
  $('stopBtn').onclick = () => demo ? stopDemo() : feed([0xFC], performance.now());
  $('addBtn').onclick = browser;
  $('undoBtn').onclick = () => step(undo, redo);
  $('redoBtn').onclick = () => step(redo, undo);
  $('fullBtn').onclick = () => document.fullscreenElement ? document.exitFullscreen() : $('stageBox').requestFullscreen && $('stageBox').requestFullscreen();
  document.addEventListener('keydown', e => {
    if (/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
    if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); e.shiftKey ? step(redo, undo) : step(undo, redo); }
    else if ((e.ctrlKey || e.metaKey) && e.key === 'y') { e.preventDefault(); step(redo, undo); }
    else if (e.key === 'Delete' && selected) edit(() => doc.sprites.splice(doc.sprites.findIndex(s => s.id === selected), 1));
  });

  /* ---------- the picture ---------- */
  function resize() {
    const r = $('stageBox').getBoundingClientRect(), k = Math.min(2, window.devicePixelRatio || 1);
    stage.width = Math.max(1, Math.round(r.width * k)); stage.height = Math.max(1, Math.round(r.height * k));
  }
  new ResizeObserver(resize).observe($('stageBox'));
  const shown = new Map();
  function frame(now) {
    if (metrics.last) { metrics.gaps.push(now - metrics.last); if (metrics.gaps.length > 600) metrics.gaps.shift(); }
    metrics.last = now; metrics.frames++;
    runDemo(performance.now());
    const t = performance.now();
    hub.update(t);
    const bg = window.SpriteLayer.backdrop(doc.appearance), seeThrough = bg === 'transparent';
    $('stageBox').classList.toggle('clear', seeThrough);
    if (seeThrough) pen.clearRect(0, 0, stage.width, stage.height); else { pen.fillStyle = bg; pen.fillRect(0, 0, stage.width, stage.height); }
    let newPicture = false;
    renderer.render(pen, stage.width, stage.height, t, (it, p, at) => {
      if (shown.get(it.inst.id) !== p.anim + p.frame) { shown.set(it.inst.id, p.anim + p.frame); newPicture = true; }
      if (it.inst.id === selected) {
        pen.save(); pen.translate(at.x, at.y); pen.rotate(it.inst.rot * Math.PI / 180);
        pen.strokeStyle = '#ffd200'; pen.lineWidth = 2;
        const u = at.u, fx = it.inst.flipH ? -(at.f.w - at.px) : -at.px, fy = it.inst.flipV ? -(at.f.h - at.py) : -at.py;
        pen.strokeRect(fx * u, fy * u, at.f.w * u, at.f.h * u); pen.restore();
      }
    });
    metrics.render.push(performance.now() - t); if (metrics.render.length > 600) metrics.render.shift();
    if (newPicture && waiting.length) { const drawn = performance.now(); waiting.splice(0).forEach(w => metrics.visible.push(drawn - w)); if (metrics.visible.length > 2000) metrics.visible.splice(0, 1000); }
    else if (waiting.length && t - waiting[0] > 100) waiting.shift();
    drawThumbs(t);
    for (const n of LAMPS) $('lamp-' + n).classList.toggle('lit', n === 'CLK' ? hub.clockRunning() && hub.beat(t) % 1 < 0.25 : t - (lit[n] || -1e9) < 120 || !!(hub.strips[{ DRM: 'DRUMS', BAS: 'BASS', CHP: 'CHOP', LED: 'LEAD' }[n]] || {}).armed);
    $('bpm').textContent = hub.clockRunning() && hub.bpm() ? Math.round(hub.bpm()) + ' BPM' : '– BPM';
    $('note').textContent = (t < messageUntil ? message : '') + (dirty ? ' •' : '');
    requestAnimationFrame(frame);
  }

  /* ---------- start ---------- */
  await loadAssets();
  if (remote) await sync().catch(e => say('Sync: ' + e.message));
  if (typeof SONICBAND_ASSETS !== 'undefined') {
    /* the example is marked as unchanged, so a device's own copy of it never clashes with an edited one */
    const band = A.sonicBand(SONICBAND_ASSETS), seed = r => Object.assign(r, { syncedHash: T.contentHash(r) });
    for (const a of band.assets) if (!assets[a.id]) assets[a.id] = await db.put('assets', seed(Object.assign(a, { rev: 0 })));
    if (!await db.get('configs', band.config.id)) await db.put('configs', seed(band.config));
    if (remote) await sync().catch(e => say('Sync: ' + e.message));
  }
  /* this tab's own draft; failing that, the one a closed tab left behind (unsaved first, then newest) */
  const live = await liveDrafts();
  const drafts = (await db.list('local')).filter(d => d.doc && d.id.startsWith('draft'));
  let stored = '';
  try { stored = sessionStorage.getItem('spriteDraft') || ''; } catch (e) { /* no tab memory */ }
  let draft = drafts.find(d => d.id === stored);
  if (draft && live.has(stored)) newDraft();                      // a duplicated tab: same contents, its own record
  else {
    draft = draft || drafts.filter(d => !d.kept && !live.has(d.id)).sort((a, b) => (b.dirty - a.dirty) || String(b.savedAt).localeCompare(String(a.savedAt)))[0];
    if (draft) useDraft(draft.id, draft.rev); else newDraft();
  }
  for (const d of drafts) if (!d.dirty && d.id !== draftId && !live.has(d.id)) await db.remove('local', d.id, d.rev).catch(() => {});
  if (draft) {
    const saved = await db.get('configs', draft.doc.id);
    if (!draft.dirty && saved && !saved.deleted) open(saved);     // nothing unsaved: always the saved contents, never an old draft
    else {
      /* a draft from before this version names no starting point: the same revision number means nothing has been saved since */
      doc = draft.doc; dirty = draft.dirty; base = draft.base || (saved && saved.rev === draft.doc.rev ? T.contentHash(saved) : ''); apply(); saveDraft(); if (dirty) await adopt();
    }
  } else open(await db.get('configs', 'global-default') || { id: 'global-default', name: 'New scene', level: 'global', gameId: '', songId: '', sprites: [], appearance: {}, rev: 0 });

  /* find the PC again, send what was saved meanwhile, and pick up the other device's saves */
  let beats = 0, busy = false;
  async function heartbeat() {
    if (!service || busy) return;
    busy = true;
    try {
      const was = !!remote;
      if (!await connect()) return;
      beats++;
      if ((!was || pendingLocal || beats % 4 === 0) && !gesture) {
        const n = await sync(!was);
        await readPcIndex();
        await adopt();
        if (!was) { await refreshSources(); say('PC connected'); }
        if ((n.got || n.conflicts) && !overlayKind && !/INPUT|SELECT/.test(document.activeElement.tagName)) draw();
      }
    } catch (e) { /* next beat */ } finally { busy = false; }
  }
  setInterval(heartbeat, 3000);
  window.addEventListener('online', heartbeat);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) heartbeat(); });
  await refreshSources();
  draw();
  requestAnimationFrame(frame);
  setInterval(async () => {
    if (!serviceInfo || !queue || queue.paused || tab !== 'SOURCES' || overlayKind) return;
    await refreshSources(); if (document.activeElement.tagName !== 'INPUT') draw();
  }, 8000);

  /* the Dropbox library: at start, when the internet or the app comes back, and each minute on screen */
  await cloud.load();
  await readPcIndex().catch(() => {});
  cloudRefresh();
  window.addEventListener('online', () => cloudRefresh());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) cloudRefresh(); });
  setInterval(() => { if (!document.hidden && !gesture) cloudRefresh(); }, 60000);

  /* for the automated tests */
  window.spriteApp = {
    ready: true, hub, player, renderer, metrics, feed, startDemo, stopDemo, addSprite, takeFiles, importScene, assetFrom, recall, save, saveAs, sync, request, jobs, refreshSources,
    open, draw, edit, browser, frameEditor, closeOverlay, deleteScene, heartbeat, conflicts, cloud, cloudRefresh,
    get doc() { return doc; }, get assets() { return assets; }, get selected() { return selected; }, set selected(v) { selected = v; draw(); }, get db() { return db; }, get dirty() { return dirty; },
    setTab: n => { tab = n; draw(); }, undo: () => step(undo, redo), redo: () => step(redo, undo)
  };
})();
