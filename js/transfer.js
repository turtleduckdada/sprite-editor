/* SHARED FORMAT and SOURCING QUEUE logic. No DOM.
   A scene file is the same whether the phone, the desktop editor or (later) GENESYNC wrote it. Fields this editor
   does not understand (for example GENESYNC's tear / warp / ascii settings) are carried through untouched. */
(function (root) {
  'use strict';
  const FORMAT = 'genesynth.sprite-scene', VERSION = 1;
  const stable = v => Array.isArray(v) ? '[' + v.map(stable).join(',') + ']'
    : v && typeof v === 'object' ? '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}' : JSON.stringify(v);
  function hash(text) {
    let a = 0x811c9dc5, b = 0x01000193;
    for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); a = Math.imul(a ^ c, 16777619); b = Math.imul(b ^ c, 2246822519); }
    return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0') + '-' + text.length.toString(16);
  }
  /* what makes two versions of a configuration the same (not its name of record or save time) */
  const contentHash = c => hash(stable(Object.assign({}, c, { rev: undefined, savedAt: undefined, syncedHash: undefined, id: undefined })));
  /* shared asset identifier: the same picture gets the same id on every device */
  const assetId = dataUrls => 'a-' + hash(dataUrls.join('|'));

  function pack(config, assets, withImages) {
    const used = [...new Set(config.sprites.map(s => s.asset))];
    return { type: 'sprite-editor-config', format: FORMAT, formatVersion: VERSION, baseHash: config.syncedHash || null, hash: contentHash(config), config,
      assets: used.map(id => !assets[id] ? { id, missing: true } : withImages ? assets[id] : Object.assign({}, assets[id], { sheets: [], needsImages: true })) };
  }
  /* What to do with an incoming file, given what is here under the same id. Never a silent overwrite. */
  function plan(local, file) {
    if (file.formatVersion > VERSION) return 'too-new';
    if (!local) return 'new';
    const mine = contentHash(local);
    if (mine === contentHash(file.config)) return 'same';
    if (file.baseHash && file.baseHash === mine) return 'update';     // edited from exactly this version
    return 'conflict';
  }

  /* licences that allow reuse; anything with a no-commercial or no-derivatives condition is refused */
  function openLicence(text) {
    const s = String(text || '').trim().toLowerCase();
    if (/(^|[^a-z])(nc|nd|ncsa|ncnd)([^a-z]|$)/.test(s)) return false;
    return /^(cc0([ -]1\.0)?|public domain( mark)?|pd([ -][a-z0-9 .-]+)?|(cc|oga)[ -]by([ -]sa)?([ -]\d(\.\d)?\+?)?([ -](unported|generic|igo|international|[a-z]{2}))?)$/.test(s);
  }

  /* ---- titles ---- */
  const ALIAS = [['bare knuckle', 'streets of rage'], ['toejam and earl', 'toejam earl'], ['toe jam', 'toejam'], ['sonic 2', 'sonic the hedgehog 2'], ['sonic 1', 'sonic the hedgehog'],
    ['sor2', 'streets of rage 2'], ['sor', 'streets of rage'], ['ewj', 'earthworm jim']];
  function titleKey(t) {
    let s = ' ' + String(t).toLowerCase().replace(/\.(png|gif|bmp|zip)$/, '').replace(/\([^)]*\)|\[[^\]]*\]|_[a-z]_/g, ' ').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
    s = s.replace(/ (ii) /g, ' 2 ').replace(/ (iii) /g, ' 3 ').replace(/ the /g, ' ');
    for (const [from, to] of ALIAS) s = s.replace(' ' + from.replace(/ the /g, ' ') + ' ', ' ' + to.replace(/ the /g, ' ') + ' ');
    return s.trim().replace(/toejam and earl/, 'toejam earl').replace(/sonic hedgehog hedgehog/, 'sonic hedgehog');
  }
  /* the longest game title found in a file name, so "Streets of Rage 2" beats "Streets of Rage" */
  function matchTitle(fileName, titles) {
    const f = ' ' + titleKey(fileName) + ' ';
    return titles.map(t => [t, titleKey(t)]).filter(([, k]) => k && f.includes(' ' + k + ' ')).sort((a, b) => b[1].length - a[1].length).map(x => x[0])[0] || null;
  }
  function links(game) {
    const q = encodeURIComponent(game);
    return [['Spriters', 'https://www.spriters-resource.com/search/?q=' + q], ['Retro', 'https://info.sonicretro.org/index.php?search=' + q], ['OpenArt', 'https://opengameart.org/art-search?keys=' + q]];
  }

  /* ---- queue: favourites first, then high scores, then manual requests, then the whole list ---- */
  const CATS = ['favourites', 'highscores', 'manual', 'all'];
  function buildQueue(library, manual, enabled, have, files, cancelled) {
    const lists = Object.assign({ manual }, library), seen = new Set(), out = [];
    CATS.forEach(cat => {
      if (!enabled[cat]) return;
      (lists[cat] || []).forEach(game => {
        const key = titleKey(game);
        if (!key || seen.has(key)) return;
        seen.add(key);
        const found = files.filter(f => matchTitle(f.name, [game]));
        const status = cancelled.includes(key) ? 'cancelled' : have.some(h => titleKey(h) === key) ? 'ready' : found.length ? 'found' : 'needs-file';
        out.push({ game, key, cat, status, files: found.map(f => f.name) });
      });
    });
    return out;
  }

  const api = { openLicence, FORMAT, VERSION, stable, hash, contentHash, assetId, pack, plan, titleKey, matchTitle, links, buildQueue, CATS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SpriteTransfer = api;
})(typeof window !== 'undefined' ? window : this);
