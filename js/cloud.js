/* DROPBOX SPRITE LIBRARY. The app sees only its own Dropbox folder. It reads the library, and writes only scene copies
   (exchange/) and a small marker that lets the PC find the folder.
   Sign-in is OAuth with PKCE and a pasted code, so there is no app secret and no redirect address. The token stays in
   this browser's own storage (collection 'local', which is never synced or exported) and goes only to Dropbox.
   dropbox_mirror.py on the PC writes manifest.json and assets/<id>.json; this reads them. No DOM. */
(function (root) {
  'use strict';
  const T = typeof module !== 'undefined' && module.exports ? require('./transfer.js') : root.SpriteTransfer;
  const AUTH = 'https://www.dropbox.com/oauth2/authorize', TOKEN = 'https://api.dropboxapi.com/oauth2/token';
  const DOWNLOAD = 'https://content.dropboxapi.com/2/files/download', UPLOAD = 'https://content.dropboxapi.com/2/files/upload';
  const LIST = 'https://api.dropboxapi.com/2/files/list_folder';
  const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  /* HTTP headers must be plain ASCII */
  const header = o => JSON.stringify(o).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  /* a stored sprite without the fields that only say where it came from: if this differs, it was edited here */
  const picture = a => T.contentHash(Object.assign({}, a, { cloudSha: undefined, cloudHash: undefined, edit: undefined }));
  const valid = (a, id) => !!a && a.id === id && typeof a.name === 'string' && Array.isArray(a.sheets) && a.sheets.every(u => typeof u === 'string' && u.startsWith('data:image/')) &&
    Array.isArray(a.frames) && a.frames.length > 0 && !!a.anims && Object.keys(a.anims).length > 0;

  function createCloud(db, fetcher) {
    const call = fetcher || ((u, o) => root.fetch(u, o));
    let account = {}, list = [], checked = '', access = '', until = 0, running = null, error = '';
    const read = async id => (await db.get('local', id)) || { id, rev: 0 };
    const write = async (id, body) => db.put('local', Object.assign({}, body, { id, rev: (await read(id)).rev }));
    const path = name => (account.folder || '') + '/' + name;

    async function load() {
      account = await read('dropbox');
      const cache = await read('dropbox-manifest');
      list = cache.assets || []; checked = cache.checked || '';
    }

    async function begin(appKey, folder) {
      appKey = String(appKey || '').trim();
      folder = String(folder || '').trim().replace(/\\/g, '/').replace(/^\/*/, '/').replace(/\/+$/, '');
      if (!/^[a-z0-9]{8,40}$/i.test(appKey)) throw new Error('that is not a Dropbox app key');
      const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
      const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
      await write('dropbox', { appKey, folder, verifier });
      account = await read('dropbox');
      return AUTH + '?' + new URLSearchParams({ client_id: appKey, response_type: 'code', token_access_type: 'offline', code_challenge: challenge, code_challenge_method: 'S256' });
    }

    async function token(fields) {
      const r = await call(TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(Object.assign({ client_id: account.appKey }, fields)).toString() });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.access_token) {
        const e = new Error(j.error_description || j.error || 'Dropbox sign-in failed (' + r.status + ')'); e.refused = j.error === 'invalid_grant'; throw e;
      }
      access = j.access_token; until = Date.now() + (j.expires_in || 14400) * 1000 - 60000;
      return j;
    }

    async function finish(code) {
      if (!account.verifier) throw new Error('press OPEN DROPBOX first');
      const j = await token({ grant_type: 'authorization_code', code: String(code || '').trim(), code_verifier: account.verifier });
      if (!j.refresh_token) throw new Error('Dropbox gave no lasting sign-in');
      await write('dropbox', { appKey: account.appKey, folder: account.folder, refresh: j.refresh_token });
      account = await read('dropbox'); error = '';
      await mark().catch(e => { error = e.message; });
    }
    /* the first file written makes Dropbox create the app folder on the PC, where dropbox_mirror.py looks for it */
    const mark = () => upload('sprite-editor.json', JSON.stringify({ app: 'sprite-editor' }), 'overwrite');

    /* removes the sign-in from this device; sprites already downloaded stay */
    async function disconnect() {
      access = ''; list = []; checked = ''; error = '';
      await write('dropbox', { appKey: account.appKey, folder: account.folder });
      await write('dropbox-manifest', { assets: [] });
      account = await read('dropbox');
    }

    /* one call with a current token; signs in again by itself */
    async function send(url, headers, body, again, signal) {
      try {
        if (!access || Date.now() > until) await token({ grant_type: 'refresh_token', refresh_token: account.refresh });
      } catch (e) {
        if (e.refused) { await write('dropbox', { appKey: account.appKey, folder: account.folder }); account = await read('dropbox'); throw new Error('Dropbox sign-in ended: connect again'); }
        throw e;
      }
      const r = await call(url, { method: 'POST', headers: Object.assign({ Authorization: 'Bearer ' + access }, headers), body, signal });
      if (r.status === 401) {
        const why = await r.json().catch(() => ({}));
        if (/missing_scope/.test(JSON.stringify(why))) throw new Error('Dropbox permission missing: tick it on the app’s Permissions tab, then DISCONNECT and connect again');
        if (!again) { access = ''; return send(url, headers, body, true, signal); }
      }
      if (!r.ok && r.status !== 409) throw Object.assign(new Error('Dropbox ' + r.status), { status: r.status });
      return r;
    }
    async function download(name, signal) {
      const r = await send(DOWNLOAD, { 'Dropbox-API-Arg': header({ path: path(name) }) }, undefined, false, signal);
      if (r.status === 409) throw Object.assign(new Error(name + ' is not in the Dropbox folder yet'), { missing: true });
      return r.json();
    }
    async function upload(name, text, mode) {
      const r = await send(UPLOAD, { 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': header({ path: path(name), mode: mode || 'add', autorename: true, mute: true }) }, new TextEncoder().encode(text));
      if (r.status === 409) throw new Error('Dropbox would not write ' + name);
      return r.json().catch(() => ({}));
    }
    /* scene copies; a new one never replaces an older one */
    const putScene = (name, scene) => upload('exchange/' + name, JSON.stringify(scene));
    const getScene = name => download('exchange/' + name);
    const putRepair = (name, record) => upload('repairs/' + name, JSON.stringify(record), 'add');

    /* every scene, kept the same on each connected device. Changed in two places: both are kept. */
    async function syncScenes() {
      const json = { 'Content-Type': 'application/json' }, there = {};
      let r = await send(LIST, json, JSON.stringify({ path: path('scenes') }));
      while (r.status !== 409) {
        const j = await r.json();
        j.entries.forEach(e => { if (e['.tag'] === 'file' && e.name.endsWith('.json')) there[e.name.slice(0, -5)] = e.rev; });
        if (!j.has_more) break;
        r = await send(LIST + '/continue', json, JSON.stringify({ cursor: j.cursor }));
      }
      const state = await read('dropbox-scenes'), seen = Object.assign({}, state.seen), here = await db.list('configs'), changed = [];
      const hash = c => T.contentHash(Object.assign({}, c, { syncedHash: undefined }));
      for (const id of new Set([...here.map(c => c.id), ...Object.keys(there)])) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(id)) continue;
        let mine = here.find(c => c.id === id);
        const was = seen[id] || {};
        if (there[id] && there[id] !== was.rev) {
          const theirs = await download('scenes/' + id + '.json');
          if (!theirs || theirs.id !== id || !Array.isArray(theirs.sprites)) continue;
          if (!mine || (was.hash && hash(mine) === was.hash)) {
            await db.put('configs', Object.assign({}, theirs, { rev: mine ? mine.rev : 0 }), { keepTime: true });
            seen[id] = { rev: there[id], hash: hash(theirs) }; changed.push(id); continue;
          }
          if (hash(mine) === hash(theirs)) { seen[id] = { rev: there[id], hash: hash(mine) }; continue; }
          if (!theirs.deleted) { await db.put('configs', Object.assign({}, theirs, { id: id.slice(0, 80) + '-other-' + there[id].slice(-6), name: theirs.name + ' (other device)', level: 'spare', rev: 0 })); changed.push(id); }
          was.hash = '';                                            // mine goes up over it; theirs is now a copy
        }
        if (mine && hash(mine) !== was.hash) {
          const up = await upload('scenes/' + id + '.json', JSON.stringify(mine), 'overwrite');
          seen[id] = { rev: up.rev || there[id] || 'sent', hash: hash(mine) };
        }
      }
      await write('dropbox-scenes', { seen });
      return changed;
    }

    async function listScenes() {
      const json = { 'Content-Type': 'application/json' }, names = [];
      let r = await send(LIST, json, JSON.stringify({ path: path('exchange') }));
      while (r.status !== 409) {
        const j = await r.json();
        names.push(...j.entries.filter(e => e['.tag'] === 'file' && e.name.endsWith('.sprites.json')).map(e => e.name));
        if (!j.has_more) break;
        r = await send(LIST + '/continue', json, JSON.stringify({ cursor: j.cursor }));
      }
      return names.sort().reverse();
    }

    /* one sprite, saved on this device. A copy edited here is never replaced. */
    async function get(id, signal) {
      const entry = list.find(e => e.id === id), old = await db.get('assets', id);
      if (old && (!entry || old.cloudSha === entry.sha || !old.cloudHash || picture(old) !== old.cloudHash)) return { asset: old, changed: false };
      if (!entry) throw new Error('not in the Dropbox library');
      const got = await download('assets/' + id + '.json', signal);
      if (!valid(got, id)) throw new Error(entry.name + ': the file in Dropbox is damaged');
      const rec = Object.assign({}, got, { rev: old ? old.rev : 0, syncedHash: old ? old.syncedHash : got.syncedHash, cloudSha: entry.sha, cloudHash: picture(got) });
      return { asset: await db.put('assets', rec), changed: true };
    }

    async function run() {
      let manifest;
      try { manifest = await download('manifest.json'); }
      catch (e) {
        if (!e.missing) throw e;
        await mark().catch(() => {});
        throw new Error('connected: waiting for the PC to send the sprites');
      }
      if (!manifest || manifest.type !== 'sprite-library' || !Array.isArray(manifest.assets)) throw new Error('the manifest in Dropbox is not a sprite library');
      const fresh = manifest.assets.filter(e => e && /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(e.id) && typeof e.sha === 'string' && typeof e.name === 'string');
      const known = new Set(list.map(e => e.id)), added = fresh.filter(e => !known.has(e.id)).length, moved = JSON.stringify(list) !== JSON.stringify(fresh);
      list = fresh; checked = new Date().toISOString();
      await write('dropbox-manifest', { assets: list, checked });
      let updated = 0;
      for (const e of list) {
        const old = await db.get('assets', e.id);
        if (old && old.cloudSha && old.cloudSha !== e.sha) {
          try { if ((await get(e.id)).changed) updated++; }
          catch (e) { if (!e.missing) console.warn('Dropbox sprite update:', e.message); }
        }
      }
      return { added, updated, moved };
    }

    function refresh() {
      if (!account.refresh) return Promise.resolve(null);
      running = running || run().then(n => { error = ''; return n; }, e => { error = e instanceof TypeError ? 'no internet: showing what was last seen' : e.message; throw e; })
        .finally(() => { running = null; });
      return running;
    }

    return { load, begin, finish, disconnect, refresh, get, putScene, getScene, listScenes, putRepair, syncScenes,
      get pending() { return !!account.verifier; },
      get connected() { return !!account.refresh; }, get appKey() { return account.appKey || ''; }, get folder() { return account.folder || ''; },
      get entries() { return list; }, get checked() { return checked; }, get error() { return error; } };
  }

  const api = { createCloud, picture };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SpriteCloud = api;
})(typeof window !== 'undefined' ? window : this);
