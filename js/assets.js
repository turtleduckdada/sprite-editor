/* SPRITE ASSETS: GIF reading, frame finding, the library's asset shape and the Sonic Band example. No DOM.
   Asset: { id, game, gameName, category, name, sheets: [dataURL], frames: [{s,x,y,w,h,px,py,ms}],
            anims: { name: { frames: [i], mode, loop, cat } }, key: [r,g,b]|null, source: {...}, rules } */
(function (root) {
  'use strict';

  const MAX_PIXELS = 16e6, MAX_ANIMATION = 64e6;
  /* A picture file must be whole: a cut-off one is refused, not half shown. Returns 'png', 'gif' or 'bmp'. */
  function checkPicture(b) {
    const text = (at, n) => String.fromCharCode(...b.subarray(at, at + n));
    const be = at => (b[at] << 24 | b[at + 1] << 16 | b[at + 2] << 8 | b[at + 3]) >>> 0;
    if (b[0] === 0x89 && text(1, 3) === 'PNG') {
      for (let p = 8, first = true; p + 12 <= b.length; first = false) {
        const n = be(p), name = text(p + 4, 4);
        if (p + 12 + n > b.length) break;
        if (first && (name !== 'IHDR' || be(p + 8) * be(p + 12) > MAX_PIXELS)) throw new Error('PNG is damaged or too large');
        if (name === 'IEND') return 'png';
        p += 12 + n;
      }
      throw new Error('PNG is incomplete (the file is cut short)');
    }
    if (b[0] === 66 && b[1] === 77) {
      if (b.length < 26 || ((b[2] | b[3] << 8 | b[4] << 16 | b[5] << 24) >>> 0) > b.length) throw new Error('BMP is incomplete');
      return 'bmp';
    }
    if (text(0, 3) === 'GIF') return 'gif';
    throw new Error('not a PNG, GIF or BMP picture');
  }

  /* Every frame of a GIF, fully composed: { w, h, frames: [{ rgba, ms }] } */
  function decodeGIF(bytes) {
    let p = 0;
    const cut = () => { throw new Error('GIF is incomplete (the file is cut short)'); };
    const u8 = () => p < bytes.length ? bytes[p++] : cut(), u16 = () => u8() | u8() << 8;
    const sig = String.fromCharCode(...bytes.subarray(0, 6));
    if (sig !== 'GIF87a' && sig !== 'GIF89a') throw new Error('not a GIF');
    p = 6;
    const w = u16(), h = u16(), flags = u8(); p += 2;
    if (!w || !h || w * h > 16e6) throw new Error('GIF size not supported');
    const table = n => { if (p + n * 3 > bytes.length) cut(); const t = bytes.subarray(p, p + n * 3); p += n * 3; return t; };
    const global = flags & 128 ? table(2 << (flags & 7)) : null;
    const blocks = () => { const out = []; let n; while ((n = u8())) { if (p + n > bytes.length) cut(); for (let i = 0; i < n; i++) out.push(bytes[p + i]); p += n; } return out; };
    const canvas = new Uint8ClampedArray(w * h * 4), frames = [];
    let delay = 100, clear = -1, disposal = 0;
    for (;;) {                                          // ends only at the file's own end mark
      const tag = u8();
      if (tag === 0x3B) break;
      if (tag === 0x21) {
        const label = u8(), data = blocks();
        if (label === 0xF9) { disposal = data[0] >> 2 & 7; delay = (data[1] | data[2] << 8) * 10 || 100; clear = data[0] & 1 ? data[3] : -1; }
        continue;
      }
      if (tag !== 0x2C) throw new Error('bad GIF block');
      const x = u16(), y = u16(), fw = u16(), fh = u16(), f = u8();
      const colours = f & 128 ? table(2 << (f & 7)) : global;
      if (!colours || !fw || !fh || fw * fh > MAX_PIXELS || (frames.length + 1) * w * h > MAX_ANIMATION) throw new Error('GIF is damaged or too large');
      const min = u8(), data = blocks(), size = 1 << min, end = size + 1;
      const out = new Uint8Array(fw * fh), prefix = new Int32Array(4096), suffix = new Uint8Array(4096), stack = [];
      let bits = min + 1, next = end + 1, buf = 0, have = 0, at = 0, prev = -1, first = 0, n = 0;
      for (let i = 0; i < size; i++) suffix[i] = i;
      while (n < out.length) {
        while (have < bits && at < data.length) { buf |= data[at++] << have; have += 8; }
        if (have < bits) break;
        const code = buf & ((1 << bits) - 1); buf >>>= bits; have -= bits;
        if (code === size) { bits = min + 1; next = end + 1; prev = -1; continue; }
        if (code === end) break;
        let c = code;
        if (c >= next) { stack.push(first); c = prev; }
        while (c > end) { stack.push(suffix[c]); c = prefix[c]; }
        first = suffix[c]; stack.push(first);
        while (stack.length) out[n++] = stack.pop();
        if (prev >= 0 && next < 4096) { prefix[next] = prev; suffix[next] = first; next++; if (next === 1 << bits && bits < 12) bits++; }
        prev = code;
      }
      if (n < out.length) throw new Error('GIF is damaged: a frame is incomplete');
      const backup = disposal === 3 ? canvas.slice() : null;
      const rows = [];
      if (f & 64) { for (const [s, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) for (let r = s; r < fh; r += step) rows.push(r); }
      for (let r = 0; r < fh; r++) {
        const dy = y + (f & 64 ? rows[r] : r);
        for (let c = 0; c < fw; c++) {
          const v = out[r * fw + c], o = (dy * w + x + c) * 4;
          if (v === clear || x + c >= w || dy >= h) continue;
          canvas[o] = colours[v * 3]; canvas[o + 1] = colours[v * 3 + 1]; canvas[o + 2] = colours[v * 3 + 2]; canvas[o + 3] = 255;
        }
      }
      frames.push({ rgba: canvas.slice(), ms: delay });
      if (disposal === 2) for (let r = y; r < Math.min(h, y + fh); r++) canvas.fill(0, (r * w + x) * 4, (r * w + Math.min(w, x + fw)) * 4);
      if (backup) canvas.set(backup);
      delay = 100; clear = -1; disposal = 0;
    }
    if (!frames.length) throw new Error('GIF has no pictures');
    return { w, h, frames };
  }

  /* The background colour: null if the border is already see-through, else the commonest border colour. */
  function background(rgba, w, h) {
    const seen = new Map(); let clear = 0, total = 0;
    const look = (x, y) => {
      const o = (y * w + x) * 4; total++;
      if (rgba[o + 3] === 0) clear++; else { const k = rgba[o] << 16 | rgba[o + 1] << 8 | rgba[o + 2]; seen.set(k, (seen.get(k) || 0) + 1); }
    };
    for (let x = 0; x < w; x++) { look(x, 0); look(x, h - 1); }
    for (let y = 1; y < h - 1; y++) { look(0, y); look(w - 1, y); }
    const best = [...seen].sort((a, b) => b[1] - a[1])[0];
    if (!best || clear > total / 2 || best[1] < total * 0.4) return null;
    return [best[0] >> 16, best[0] >> 8 & 255, best[0] & 255];
  }
  /* A copy with the key colour see-through. The source is not changed. */
  function keyOut(rgba, key) {
    const out = new Uint8ClampedArray(rgba);
    if (key) for (let o = 0; o < out.length; o += 4) if (out[o] === key[0] && out[o + 1] === key[1] && out[o + 2] === key[2]) out[o + 3] = 0;
    return out;
  }

  /* Boxes round each separate drawing. gap joins pieces this close; rows are offered as animation groups. */
  function detect(rgba, w, h, opts) {
    const o = Object.assign({ gap: 1, minArea: 12, key: undefined }, opts);
    const key = o.key === undefined ? background(rgba, w, h) : o.key;
    const solid = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) solid[i] = rgba[i * 4 + 3] > 0 && !(key && rgba[i * 4] === key[0] && rgba[i * 4 + 1] === key[1] && rgba[i * 4 + 2] === key[2]) ? 1 : 0;
    let boxes = [];
    const stack = [];
    for (let i = 0; i < w * h; i++) {
      if (solid[i] !== 1) continue;
      let x0 = w, y0 = h, x1 = 0, y1 = 0, area = 0;
      stack.push(i); solid[i] = 2;
      while (stack.length) {
        const j = stack.pop(), x = j % w, y = (j - x) / w;
        area++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < w && ny < h && solid[ny * w + nx] === 1) { solid[ny * w + nx] = 2; stack.push(ny * w + nx); }
        }
      }
      boxes.push({ x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, area });
      if (boxes.length > 4000) throw new Error('too many pieces: set the background colour or use a grid');
    }
    const g = o.gap;
    for (let merged = true; merged;) {
      merged = false;
      for (let a = 0; a < boxes.length; a++) for (let b = a + 1; b < boxes.length; b++) {
        const p = boxes[a], q = boxes[b];
        if (p.x - g <= q.x + q.w && q.x - g <= p.x + p.w && p.y - g <= q.y + q.h && q.y - g <= p.y + p.h) {
          const x = Math.min(p.x, q.x), y = Math.min(p.y, q.y);
          boxes[a] = { x, y, w: Math.max(p.x + p.w, q.x + q.w) - x, h: Math.max(p.y + p.h, q.y + q.h) - y, area: p.area + q.area };
          boxes.splice(b--, 1); merged = true;
        }
      }
    }
    boxes = boxes.filter(b => b.area >= o.minArea).sort((a, b) => a.y - b.y);
    const rows = [];
    for (const b of boxes) {
      const row = rows.find(r => b.y + b.h / 2 >= r.y0 && b.y + b.h / 2 <= r.y1);
      if (row) { row.boxes.push(b); row.y0 = Math.min(row.y0, b.y); row.y1 = Math.max(row.y1, b.y + b.h); }
      else rows.push({ y0: b.y, y1: b.y + b.h, boxes: [b] });
    }
    rows.forEach(r => r.boxes.sort((a, b) => a.x - b.x));
    let n = 0;
    return { key, boxes: rows.flatMap(r => r.boxes.map(({ x, y, w, h }) => ({ x, y, w, h }))), groups: rows.map(r => r.boxes.map(() => n++)) };
  }
  /* Equal cells; empty cells are left out when the pixels are given. */
  function gridBoxes(w, h, cw, ch, rgba, key) {
    const boxes = [], groups = [];
    cw = Math.max(1, cw | 0); ch = Math.max(1, ch | 0);
    for (let y = 0; y + ch <= h; y += ch) {
      const row = [];
      for (let x = 0; x + cw <= w; x += cw) {
        let used = !rgba;
        for (let j = y; j < y + ch && !used; j++) for (let i = x; i < x + cw; i++) {
          const o = (j * w + i) * 4;
          if (rgba[o + 3] && !(key && rgba[o] === key[0] && rgba[o + 1] === key[1] && rgba[o + 2] === key[2])) { used = true; break; }
        }
        if (used) { row.push(boxes.length); boxes.push({ x, y, w: cw, h: ch }); }
      }
      if (row.length) groups.push(row);
    }
    return { key: key || null, boxes, groups };
  }

  const frameOf = (b, s, ms) => ({ s: s || 0, x: b.x, y: b.y, w: b.w, h: b.h, px: Math.floor(b.w / 2), py: b.h, ms: ms || 120 });
  const anim = (frames, over) => Object.assign({ frames, mode: 'forward', loop: false, cat: 'Custom' }, over);
  const newId = p => p + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);

  const note = (channels, over) => Object.assign({ on: 'note', ch: channels, lo: 0, hi: 127, anim: [] }, over);
  const strip = (name, over) => Object.assign({ on: 'strip', strip: name, anim: [] }, over);

  /* The five characters and seven sheets of Sonic Band V002 (SONICBAND_ASSETS), as library assets and a configuration. */
  function sonicBand(src) {
    const people = [
      ['mach', 'Mach (drums)', ['MachAnim'], [note([10], { anim: ['Perform'], hit: true }), strip('DRUMS', { anim: ['Perform'], hit: true })], [0.50, 0.55]],
      ['max', 'Max (bass)', ['MaxAnim'], [note([1]), strip('BASS')], [0.16, 0.86]],
      ['sharps', 'Sharps (guitar)', ['Sharps'], [note([2]), strip('CHOP')], [0.34, 0.92]],
      ['vector', 'Vector (keys)', ['Vector'], [note([3]), strip('LEAD')], [0.84, 0.86]],
      ['sonic', 'Sonic (dance)', ['SonicDance1', 'SonicDance2', 'SonicDance3'],
        [{ on: 'beat', sync: true, fpb: 2, anim: [] }, strip('DRUMS', { once: true, anim: [] })], [0.64, 0.95], { play: { mode: 'auto', every: 8, unit: 'beat' } }]
    ];
    const assets = [], sprites = [];
    people.forEach(([key, name, names, rules, at, extra]) => {
      const a = { id: 'sonicband-' + key, game: 'sonic-the-hedgehog', gameName: 'Sonic the Hedgehog', category: 'Character', name,
        sheets: [], frames: [], anims: {}, key: null, rules,
        source: { kind: 'sonic-band-v002', url: 'https://hiddenpalace.org/File:' + names[0] + '.gif', licence: 'Unverified. Private use only.', sha256: names.map(n => src[n].gifSha256) } };
      names.forEach((n, s) => {
        const sheet = src[n], first = a.frames.length;
        a.sheets.push(sheet.src);
        for (let i = 0; i < sheet.frames; i++) a.frames.push({ s, x: i * sheet.frameWidth, y: 0, w: sheet.frameWidth, h: sheet.frameHeight, px: sheet.pivot[0], py: sheet.pivot[1], ms: sheet.delaysMs[i] });
        const label = names.length > 1 ? 'Dance ' + (s + 1) : 'Perform';
        a.anims[label] = anim(a.frames.slice(first).map((f, i) => first + i), { cat: names.length > 1 ? 'Dance' : 'Instrument performance' });
      });
      assets.push(a);
      sprites.push(instance(a, Object.assign({ id: 'sb-' + key, x: at[0], y: at[1] }, extra)));
    });
    return { assets, config: { id: 'global-default', name: 'Sonic Band', level: 'global', gameId: '', songId: '', sprites, appearance: { bg: '#000000' } } };
  }

  /* A new sprite in the scene. scale 1 = one sprite pixel is one 240th of the stage height. */
  function instance(asset, over) {
    const rules = JSON.parse(JSON.stringify(asset.rules || [{ on: 'note', ch: [], lo: 0, hi: 127, anim: [] }]));
    return Object.assign({ id: newId('sp'), asset: asset.id, name: asset.name, x: 0.5, y: 0.8, scale: 1, rot: 0, flipH: false, flipV: false, opacity: 1,
      blend: 'source-over', visible: true, locked: false, mute: false, solo: false, speed: 1, idle: '', anim: Object.keys(asset.anims)[0] || '', palette: {}, pivot: [0, 0], rules }, over);
  }

  /* "Sega Genesis - Streets of Rage 2 - Playable Characters - Axel.png" -> game, kind and name */
  function describe(fileName) {
    const parts = String(fileName).replace(/\.\w+$/, '').split(' - ').map(x => x.trim()).filter(Boolean);
    if (parts.length < 3 || !/genesis|mega ?drive|32x|sega|master system|snes|arcade/i.test(parts[0])) return null;
    const kinds = [['Boss', /boss/i], ['Enemy', /enem/i], ['Weapon', /weapon/i], ['Projectile', /projectile/i], ['Effect', /effect/i],
      ['Environment', /stage|level|background|tileset|scenery|zone|round/i], ['Object', /object|item|pickup|misc/i], ['Character', /character|playable|npc/i]];
    const section = parts.slice(2).join(' ');
    return { gameName: parts[1], name: parts[parts.length - 1], category: (kinds.find(k => k[1].test(section)) || ['Character'])[0] };
  }
  const CATEGORIES = ['Character', 'Enemy', 'Boss', 'Object', 'Weapon', 'Projectile', 'Effect', 'Environment'];
  const ANIM_CATEGORIES = ['Idle', 'Dance', 'Walk', 'Run', 'Jump', 'Punch', 'Kick', 'Attack', 'Special attack', 'Instrument performance', 'Custom'];
  const GAMES = ['Sonic the Hedgehog', 'Sonic the Hedgehog 2', 'Streets of Rage 2', 'ToeJam & Earl', 'Earthworm Jim', 'Golden Axe'];

  const api = { checkPicture, describe, decodeGIF, background, keyOut, detect, gridBoxes, frameOf, anim, newId, instance, sonicBand, CATEGORIES, ANIM_CATEGORIES, GAMES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SpriteAssets = api;
})(typeof window !== 'undefined' ? window : this);
