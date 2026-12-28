/* THE SPRITE LAYER: draws one scene into any canvas. The editor uses it, and GENESYNC's Layer Editor can use it as
   one layer type: the host owns ordering between layers, blend, opacity, TEAR, WARP, ASCII, master FX and recording.
   Browser only. */
(function (root) {
  'use strict';
  function createRenderer(player, imageLimit = Infinity) {
    const images = new Map(), painted = new Map();
    function image(url) {
      let i = images.get(url);
      if (!i) {
        i = new Image(); i.src = url;
        if (images.size >= imageLimit) images.delete(images.keys().next().value);
      } else if (Number.isFinite(imageLimit)) images.delete(url);
      images.set(url, i);
      return i.complete && i.naturalWidth ? i : null;
    }
    /* the sheet with its background keyed out and the palette swaps applied, made once */
    function sheet(asset, n, palette) {
      const url = asset.sheets[n], img = image(url);
      if (!img) return null;
      const swaps = Object.entries(palette || {});
      if (!asset.key && !swaps.length) return img;
      const k = url.length + ':' + url.slice(-48) + JSON.stringify([asset.key, swaps]);
      let c = painted.get(k);
      if (!c) {
        c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
        const g = c.getContext('2d'); g.drawImage(img, 0, 0);
        const d = g.getImageData(0, 0, c.width, c.height), p = d.data;
        const map = new Map(swaps.map(([from, to]) => [parseInt(from.slice(1), 16), parseInt(to.slice(1), 16)]));
        const key = asset.key ? asset.key[0] << 16 | asset.key[1] << 8 | asset.key[2] : -1;
        for (let o = 0; o < p.length; o += 4) {
          const v = p[o] << 16 | p[o + 1] << 8 | p[o + 2];
          if (v === key) p[o + 3] = 0;
          else if (map.has(v)) { const t = map.get(v); p[o] = t >> 16; p[o + 1] = t >> 8 & 255; p[o + 2] = t & 255; }
        }
        g.putImageData(d, 0, 0);
        if (painted.size > 64) painted.clear();
        painted.set(k, c);
      }
      return c;
    }
    /* screen pixels per sprite pixel */
    const unit = (inst, H) => Math.max(0.01, inst.scale * H / 240);

    function place(it, frame, W, H) {
      const f = it.asset.frames[frame], i = it.inst, u = unit(i, H);
      return { f, u, x: Math.round(i.x * W), y: Math.round(i.y * H), px: f.px + (i.pivot ? i.pivot[0] : 0), py: f.py + (i.pivot ? i.pivot[1] : 0) };
    }
    /* array order is layer order: first is at the back */
    function render(g, W, H, t, drawn) {
      g.imageSmoothingEnabled = false;
      for (const it of player.items) {
        const i = it.inst;
        if (!i.visible) continue;
        const p = player.pose(it, t), at = place(it, p.frame, W, H), s = sheet(it.asset, at.f.s, i.palette);
        if (s) {
          g.save();
          g.translate(at.x, at.y); g.rotate(i.rot * Math.PI / 180); g.scale(at.u * (i.flipH ? -1 : 1), at.u * (i.flipV ? -1 : 1));
          g.globalAlpha = i.opacity * (p.silenced ? 0.35 : 1); g.globalCompositeOperation = i.blend || 'source-over';
          g.drawImage(s, at.f.x, at.f.y, at.f.w, at.f.h, -at.px, -at.py, at.f.w, at.f.h);
          g.restore();
        }
        if (drawn) drawn(it, p, at);
      }
    }
    /* is (x, y) inside this sprite's box, after rotation and flips? */
    function hit(it, x, y, W, H) {
      const at = place(it, Math.max(0, it.rt.shown), W, H), i = it.inst, a = -i.rot * Math.PI / 180;
      const dx = x - at.x, dy = y - at.y;
      const lx = (dx * Math.cos(a) - dy * Math.sin(a)) / (at.u * (i.flipH ? -1 : 1)), ly = (dx * Math.sin(a) + dy * Math.cos(a)) / (at.u * (i.flipV ? -1 : 1));
      return lx >= -at.px && lx <= at.f.w - at.px && ly >= -at.py && ly <= at.f.h - at.py;
    }
    return { render, hit, place, image, sheet };
  }

  /* black unless chosen otherwise; the old built-in navy counts as "not chosen" */
  const backdrop = a => !a || !a.bg || a.bg === '#1b1830' ? '#000000' : a.bg;

  /* A self-contained layer for a host such as GENESYNC. assets = { id: asset }. */
  function createSpriteLayer(scene, assets) {
    const hub = root.SpriteEngine.createHub(), player = root.SpriteEngine.createPlayer(hub), renderer = createRenderer(player);
    let current = scene;
    player.set(current.sprites, assets);
    return {
      type: 'sprites', blend: 'source-over', opacity: 1, hub,
      midi: (bytes, t) => hub.midi(bytes, t),
      render(canvas, t) { const g = canvas.getContext('2d'); hub.update(t); g.clearRect(0, 0, canvas.width, canvas.height);
        const chosen = current.appearance && current.appearance.bg;                  // none or 'transparent' = the host shows through
        if (chosen && chosen !== 'transparent') { g.fillStyle = backdrop(current.appearance); g.fillRect(0, 0, canvas.width, canvas.height); }
        renderer.render(g, canvas.width, canvas.height, t); },
      load(next, more) { current = next; player.set(current.sprites, more || assets); },
      serialize: () => JSON.parse(JSON.stringify(current))
    };
  }
  root.SpriteLayer = { createRenderer, createSpriteLayer, backdrop };
})(window);
