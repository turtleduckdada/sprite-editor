/* SPRITE ENGINE V003, grown from the Sonic Band V002 engine. No DOM, no audio, no MIDI output.
   createHub(): MEGADUB's activity (MIDI bytes and the same-browser channels) -> musical state and events.
   createPlayer(hub): a sprite instance + its asset + the time -> which frame to draw.

   Dish sources are kept apart (MIDI ch 12 and BroadcastChannel). The browser report wins while it is fresh;
   when it stops, the MIDI state (MEGADUB sends it only on change, so it is current) takes over without inventing an attack. */
(function (root) {
  'use strict';
  const STRIPS = ['DRUMS', 'BASS', 'CHOP', 'LEAD'], NEVER = -1e9;
  const CLOCK_LOST = 500, AFTER_STOP = 300, BC_FRESH = 500, DISH_SILENCE = 4000, ON = 6, RISE = 16, REATTACK = 90;
  const YIELD_DRUMS = 150, YIELD_NOTES = 2000, ABSORB = 150;

  function createHub() {
    const t0 = { playing: false, ticks: 0, lastTickAt: 0, tickMs: 0, intervals: [], run: 0, stoppedAt: NEVER, halted: false };
    const transport = Object.assign({}, t0);
    const strips = {}, listeners = [], pending = [];
    let lastDish = NEVER, appliedAt = 0, statePlaying, songText = '', infoText = '', collecting = null;
    const src = () => ({ level: 0, note: -1 });
    STRIPS.forEach(s => { strips[s] = { midi: src(), bc: src(), bcAt: NEVER, level: 0, note: -1, floor: 0, onsetAt: NEVER, armed: false, muted: false }; });
    const emit = e => listeners.forEach(f => f(e));
    const clockRunning = () => transport.playing && transport.lastTickAt > 0;
    const bpm = () => transport.tickMs ? 60000 / (transport.tickMs * 24) : 0;
    const guarded = t => t - transport.stoppedAt < AFTER_STOP;

    /* Work out one strip's level from whichever source is in charge. attack = false: only take over the state. */
    function settle(name, t, attack) {
      const s = strips[name], from = t - s.bcAt < BC_FRESH ? s.bc : s.midi;
      const level = from.level, note = from.note, was = s.level >= ON, on = level >= ON;
      const onset = attack && on && !guarded(t) && (!was || (level - s.floor >= RISE && t - s.onsetAt > REATTACK) ||
        (name !== 'DRUMS' && note > 0 && s.note > 0 && note !== s.note && t - s.onsetAt > REATTACK));
      s.level = level; s.note = note;
      s.floor = onset || !on || !attack ? level : Math.min(s.floor, level);
      if (!on) s.armed = false;
      if (!attack && on && !s.muted) s.armed = true;                 // taking over: it really is sounding
      if (onset && !s.muted) { s.armed = true; s.onsetAt = t; emit({ type: 'hit', strip: name, note, vel: Math.min(127, level), t }); }
      return onset && !s.muted;
    }
    function setMute(name, on, t) {
      const s = strips[name];
      if (s.muted === on) return;
      s.muted = on; s.armed = false; s.floor = s.level;              // nothing heard during a mute is replayed after it
      emit({ type: 'mute', strip: name, on, t });
    }
    function clearStrips() { STRIPS.forEach(n => { const s = strips[n]; Object.assign(s, { midi: src(), bc: src(), bcAt: NEVER, level: 0, note: -1, floor: 0, armed: false }); }); pending.length = 0; appliedAt = 0; }
    function halt(t, guard) {
      const was = transport.playing;
      Object.assign(transport, t0, { intervals: [], stoppedAt: guard ? t : transport.stoppedAt, halted: true });
      clearStrips();
      emit({ type: 'reset', t });
      emit({ type: 'transport', playing: false, was, t });
    }
    function play(t) { transport.playing = true; transport.halted = false; transport.stoppedAt = NEVER; emit({ type: 'transport', playing: true, t }); }
    function reset() { halt(0, false); transport.halted = false; transport.stoppedAt = NEVER; lastDish = NEVER; statePlaying = undefined; STRIPS.forEach(n => { strips[n].muted = false; }); }

    function beatEvents(t) {
      if (transport.ticks >= 0 && transport.ticks % 24 === 0) emit({ type: 'beat', n: transport.ticks / 24, t });
      if (transport.ticks >= 0 && transport.ticks % 96 === 0) emit({ type: 'bar', n: transport.ticks / 96, t });
    }
    function clockTick(t) {
      if (guarded(t)) return;
      const gap = t - transport.lastTickAt, steady = transport.lastTickAt && gap > 2 && gap < 200;
      if (steady) {
        transport.intervals.push(gap);
        if (transport.intervals.length > 48) transport.intervals.shift();
        transport.tickMs = transport.intervals.reduce((a, b) => a + b, 0) / transport.intervals.length;
      }
      transport.run = steady ? transport.run + 1 : 1;
      transport.lastTickAt = t;
      if (transport.playing) { transport.ticks++; emit({ type: 'tick', n: transport.ticks, t }); beatEvents(t); }
      else if (transport.run >= 3) play(t);                          // joined in the middle of a tune
    }

    /* Call every frame: delayed reports fall due, lost feeds are noticed. */
    function update(t) {
      while (pending.length && pending[0].due <= t) { const p = pending.shift(); applyReport(p.strips, p.due, p.at); }
      if (transport.lastTickAt && t - transport.lastTickAt > CLOCK_LOST) halt(t, false);
      STRIPS.forEach(n => {
        const s = strips[n];
        if (s.bcAt > NEVER && t - s.bcAt >= BC_FRESH) { s.bcAt = NEVER; s.bc = src(); settle(n, t, false); }
      });
      /* only Dish traffic proves the Dish feed is alive: notes and clock on other channels do not */
      if (t - lastDish > DISH_SILENCE) STRIPS.forEach(n => { const s = strips[n]; if (s.level) { s.midi = src(); settle(n, t, false); } });
    }
    function applyReport(list, t, at) {
      if (guarded(t) || (at && at < appliedAt)) return;          // an older picture of the desk never replaces a newer one
      if (at) appliedAt = at;
      list.slice(0, 4).forEach((x, i) => {
        const s = strips[STRIPS[i]];
        s.bc = { level: Math.round((x.level || 0) * 127), note: x.note > 0 ? x.note : -1 }; s.bcAt = t;
        settle(STRIPS[i], t, true);
      });
    }
    /* 'genesync-dish': data.at is when the sound is heard (Date.now() clock). */
    function dishBC(data, t, wallNow) {
      if (!data || !Array.isArray(data.strips)) return;
      const wait = Math.min(1000, Math.max(0, (Number(data.at) || 0) - (wallNow === undefined ? Date.now() : wallNow)));
      if (wait > 2) { pending.push({ due: t + wait, at: Number(data.at), strips: data.strips }); pending.sort((a, b) => a.due - b.due); }
      else applyReport(data.strips, t, Number(data.at) || 0);
    }
    /* 'genesync-state' */
    function stateBC(m, t) {
      if (!m || typeof m !== 'object') return;
      if (Array.isArray(m.stripMutes)) m.stripMutes.slice(0, 4).forEach((on, i) => setMute(STRIPS[i], !!on, t));
      if (typeof m.playing === 'boolean' && m.playing !== statePlaying) {
        statePlaying = m.playing;
        if (!m.playing) halt(t, true); else play(t);
      }
    }
    /* 'genesync-song' or channel 12 letters: name "Game|Track", info "key=value;..." */
    function song(name, info, t) {
      const [game, track] = String(name || '').split('|'), facts = {};
      String(info || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) facts[p.slice(0, i)] = p.slice(i + 1); });
      if (game) emit({ type: 'song', gameId: slug(game), songId: facts.fp ? 'fp-' + slug(facts.fp) : slug(track || game), game, track: track || '', levelId: facts.level ? slug(facts.level) : '', t });
    }

    /* One MIDI message. Returns a short line for the monitor, or null. */
    function midi(bytes, t) {
      update(t);
      const status = bytes[0];
      if (status === 0xF8) { clockTick(t); return null; }
      if (status === 0xFA || status === 0xFB) {
        if (status === 0xFA) transport.ticks = -1;
        emit({ type: 'release', t }); play(t);
        return status === 0xFA ? 'START' : 'CONTINUE';
      }
      if (status === 0xFC) { halt(t, true); return 'STOP'; }
      if (status === 0xF2 && bytes.length === 3) { const n = bytes[1] | bytes[2] << 7; emit({ type: 'release', t }); transport.ticks = n * 6 - 1; return 'POSITION ' + n; }
      if (status >= 0xF0 || status < 0x80 || bytes.length !== 3) return null;
      const type = status & 0xF0, ch = (status & 15) + 1, a = bytes[1], b = bytes[2];
      if (type === 0x90 || type === 0x80) {
        const on = type === 0x90 && b > 0;
        if (on && guarded(t)) return null;
        emit({ type: on ? 'on' : 'off', ch, note: a, vel: b, t });
        return (on ? 'ON  ' : 'OFF ') + 'ch' + ch + ' n' + a + (on ? ' v' + b : '');
      }
      if (type !== 0xB0) return null;
      if (a === 120 || a === 123) { emit({ type: 'alloff', ch, t }); return 'ALL OFF ch' + ch; }
      if (ch === 12) {                                                 // MEGADUB's Dish, state and song feed
        if (a >= 30 && a <= 46) lastDish = t;
        if (a >= 30 && a <= 33) { if (guarded(t)) return null; strips[STRIPS[a - 30]].midi.level = b; return settle(STRIPS[a - 30], t, true) ? 'DISH ' + STRIPS[a - 30] : null; }
        if (a >= 40 && a <= 43) { if (guarded(t)) return null; strips[STRIPS[a - 40]].midi.note = b || -1; return settle(STRIPS[a - 40], t, true) ? 'DISH ' + STRIPS[a - 40] + ' n' + b : null; }
        if (a >= 70 && a <= 73) { setMute(STRIPS[a - 70], b >= 64, t); return STRIPS[a - 70] + (b >= 64 ? ' MUTED' : ' ON'); }
        if (a === 50) { statePlaying = b >= 64; if (b < 64) halt(t, true); else { transport.stoppedAt = NEVER; transport.halted = false; } return b < 64 ? 'STOPPED' : 'PLAYING'; }
        if (a === 23) { collecting = 'info'; infoText = ''; return null; }
        if (a === 20) { collecting = 'name'; songText = ''; return null; }
        if (a === 21) { if (collecting === 'info') infoText += String.fromCharCode(b); else if (collecting === 'name') songText += String.fromCharCode(b); return null; }
        if (a === 24) { collecting = null; return null; }
        if (a === 22) { collecting = null; song(songText, infoText, t); return 'SONG ' + songText; }
      }
      if (ch === 14 && a >= 87 && a <= 90) { setMute(STRIPS[a - 87], b >= 64, t); return 'MUTE_' + STRIPS[a - 87] + (b >= 64 ? ' ON' : ' OFF'); }   // the shared map's proposed mutes
      emit({ type: 'cc', ch, cc: a, value: b, t });
      return 'CC  ch' + ch + ' ' + a + ' ' + b;
    }

    function beat(t) {
      const part = transport.playing && transport.tickMs ? Math.min(1, Math.max(0, (t - transport.lastTickAt) / transport.tickMs)) : 0;
      return Math.max(0, transport.ticks + part) / 24;
    }
    return { midi, dishBC, stateBC, song, update, reset, beat, bpm, clockRunning, transport, strips, on: f => listeners.push(f) };
  }

  const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x';

  /* The order an animation's frames are played in. */
  function sequence(anim) {
    const f = anim.frames.slice();
    if (anim.mode === 'reverse') f.reverse();
    if (anim.mode === 'pingpong') return f.concat(f.slice(1, -1).reverse());
    return f;
  }

  /* inst.play: { mode: 'midi'|'auto'|'manual'|'random', every, unit: 'beat'|'bar'|'sec', smooth, pick, off: [names], speeds: {name: x} }.
     No play (or mode 'midi') = moved by the rules alone, as before. */
  const modeOf = inst => inst.play && ['auto', 'manual', 'random'].includes(inst.play.mode) ? inst.play.mode : 'midi';

  /* A rule: { on: 'note'|'strip'|'beat'|'bar'|'cc'|'transport', ch: [], lo, hi, vlo, vhi, strip, cc, every,
              anim: [names], once, sync, velSpeed } */
  function createPlayer(hub, random) {
    random = random || Math.random;
    const items = [];
    const fresh = () => ({ anim: null, startAt: NEVER, releasedAt: NEVER, waitAt: null, offset: 0, shown: -1, held: new Map(),
      noteAt: NEVER, stripAt: NEVER, rule: null, vel: 100, attacks: 0, run: null });
    const rules = (it, kind) => it.inst.rules.filter(r => r.on === kind);
    const muted = it => it.inst.rules.some(r => r.on === 'strip') && it.inst.rules.filter(r => r.on === 'strip').every(r => hub.strips[r.strip] && hub.strips[r.strip].muted);
    const audible = it => it.inst.mute !== true && !muted(it) && (it.inst.solo || !items.some(o => o.inst.solo));
    const owned = (it, rule, t) => t - it.rt.noteAt < (rule.strip === 'DRUMS' ? YIELD_DRUMS : YIELD_NOTES);
    const animName = it => it.rt.anim && it.asset.anims[it.rt.anim] ? it.rt.anim
      : it.asset.anims[it.inst.idle] ? it.inst.idle : it.inst.anim && it.asset.anims[it.inst.anim] ? it.inst.anim : Object.keys(it.asset.anims)[0];

    const kindOf = (it, n) => (it.inst.play && it.inst.play.kinds && it.inst.play.kinds[n]) || '';   // '' as before, 'once', 'loop'
    const backOf = (it, n) => { const b = it.inst.play && it.inst.play.back && it.inst.play.back[n]; return b && b !== n && it.asset.anims[b] ? b : null; };
    /* MIDI playback per move: 'step', 'trigger', 'free', 'beat'; '' = as before */
    const driveOf = (it, n) => { const d = it.inst.play && it.inst.play.drive && it.inst.play.drive[n]; return ['step', 'trigger', 'free', 'beat'].includes(d) ? d : ''; };
    const retrigOf = (it, n, d) => (it.inst.play && it.inst.play.retrig && it.inst.play.retrig[n]) || (d === 'free' || d === 'beat' ? 'ignore' : 'restart');
    const fpbOf = (it, n) => Math.max(0.1, +(it.inst.play && it.inst.play.fpb && it.inst.play.fpb[n]) || 2);
    const disabled = (it, n) => !!(it.inst.play && (it.inst.play.off || []).includes(n));
    const pace = (it, n) => Math.max(0.05, it.inst.speed * ((it.inst.play && it.inst.play.speeds && it.inst.play.speeds[n]) || 1));

    /* true if a move was started */
    function attack(it, rule, t, vel) {
      if (muted(it)) return false;
      let names = (rule && rule.anim || []).filter(n => it.asset.anims[n]);
      /* AUTO / MANUAL / RANDOM keep their own movement unless the MIDI line names a move */
      if (!names.length && modeOf(it.inst) !== 'midi') return false;
      if (names.length && !(rule && rule.on === 'test')) { names = names.filter(n => !disabled(it, n)); if (!names.length) return false; }
      const name = names.length ? names[Math.floor(random() * names.length) % names.length] : animName(it);
      const drive = driveOf(it, name), rt = it.rt;
      if (drive) {
        const running = rt.anim === name && rt.drive === drive && rt.startAt > NEVER;
        if (drive === 'step') { rt.step = running ? rt.step + 1 : 0; Object.assign(rt, { anim: name, drive, startAt: running ? rt.startAt : t, releasedAt: NEVER, waitAt: t, rule: { driven: true } }); rt.attacks++; return true; }
        const retrig = running ? retrigOf(it, name, drive) : '';
        if (retrig === 'ignore') return true;
        if (retrig === 'queue') { rt.queued = true; return true; }
        Object.assign(rt, { anim: name, drive, startAt: t, beat0: hub.clockRunning() ? hub.beat(t) : null, queued: false, releasedAt: NEVER, waitAt: t, rule: { driven: true }, vel: vel === undefined ? 100 : vel });
        rt.attacks++;
        return true;
      }
      rt.drive = '';
      const seq = sequence(it.asset.anims[name]), was = seq.indexOf(it.rt.shown);
      /* always differs from the picture on screen: one-shots start at the start, loops move one frame on */
      it.rt.offset = (rule && rule.once) || it.asset.anims[name].loopFrom > 0 ? (was === 0 || it.rt.shown < 0 ? 1 % seq.length : 0) : (Math.max(0, was) + 1) % seq.length;
      Object.assign(it.rt, { anim: name, startAt: t, releasedAt: NEVER, waitAt: t, rule, vel: vel === undefined ? 100 : vel });
      it.rt.attacks++;
      return true;
    }
    const inRange = (r, e) => (!r.ch || !r.ch.length || r.ch.includes(e.ch)) && e.note >= (r.lo || 0) && e.note <= (r.hi === undefined ? 127 : r.hi);
    const velOk = (r, v) => v >= (r.vlo || 0) && v <= (r.vhi === undefined ? 127 : r.vhi);

    hub.on(e => {
      for (const it of items) {
        const rt = it.rt;
        if (e.type === 'on') {
          const r = rules(it, 'note').find(r => inRange(r, e) && velOk(r, e.vel));
          if (!r) continue;
          rt.noteAt = e.t;
          const key = e.ch + ':' + e.note;
          rt.held.set(key, (rt.held.get(key) || 0) + 1);             // two sources need two offs
          if (e.t - rt.stripAt < ABSORB) {                             // the Dish rise was this same hit
            rt.stripAt = NEVER;
            const own = (r.anim || []).filter(n => it.asset.anims[n]);
            if (own.length && !own.includes(rt.anim)) { if (attack(it, r, e.t, e.vel)) rt.attacks--; }   // but the note names the move
            else rt.rule = r;
            continue;
          }
          attack(it, r, e.t, e.vel);
        } else if (e.type === 'off') {
          const key = e.ch + ':' + e.note, n = rt.held.get(key);
          if (!n) continue;
          if (n > 1) rt.held.set(key, n - 1); else rt.held.delete(key);
          if (!rt.held.size) rt.releasedAt = e.t;
        } else if (e.type === 'hit') {
          const r = rules(it, 'strip').find(r => r.strip === e.strip && velOk(r, e.vel) && (r.strip === 'DRUMS' || e.note < 0 || (e.note >= (r.lo || 0) && e.note <= (r.hi === undefined ? 127 : r.hi))));
          if (r && !owned(it, r, e.t)) { attack(it, r, e.t, e.vel); rt.stripAt = e.t; }
        } else if (e.type === 'beat' || e.type === 'bar') {
          const r = rules(it, e.type).find(r => !r.sync && e.n % (r.every || 1) === 0);
          if (r && modeOf(it.inst) === 'midi') attack(it, r, e.t);
        } else if (e.type === 'tick') {
          const r = rules(it, 'clock').find(r => e.n % (r.every || 6) === 0);
          if (r && modeOf(it.inst) === 'midi') attack(it, r, e.t);
        } else if (e.type === 'cc') {
          const r = rules(it, 'cc').find(r => r.cc === e.cc && (!r.ch || !r.ch.length || r.ch.includes(e.ch)) && velOk(r, e.value));
          if (r) attack(it, r, e.t, e.value);
        } else if (e.type === 'transport' && e.playing) {
          const r = rules(it, 'transport')[0];
          if (r) attack(it, r, e.t);
        } else if (e.type === 'transport' && e.was) {
          const r = rules(it, 'stop')[0];
          if (r) attack(it, r, e.t);
        } else if (e.type === 'release') { if (rt.held.size) rt.releasedAt = e.t; rt.held.clear(); }
        else if (e.type === 'reset') rest(it);
        else if (e.type === 'alloff' && it.inst.rules.some(r => r.on === 'note' && (!r.ch || !r.ch.length || r.ch.includes(e.ch)))) rest(it);
        else if (e.type === 'mute' && e.on && muted(it)) rest(it);
      }
    });
    function rest(it) { Object.assign(it.rt, { drive: '', step: 0, queued: false, anim: null, startAt: NEVER, releasedAt: NEVER, waitAt: null, run: null }); it.rt.held.clear(); }

    /* The movement of an AUTO / MANUAL / RANDOM sprite when no MIDI move is running. Returns null = at rest. */
    function moving(it, t, sync) {
      const p = it.inst.play, rt = it.rt, anims = it.asset.anims, all = Object.keys(anims), mode = p.mode;
      const on = all.filter(n => !disabled(it, n));
      const picked = anims[p.pick] ? p.pick : anims[it.inst.anim] ? it.inst.anim : all[0];
      if (hub.transport.halted || (mode !== 'manual' && !on.length)) { rt.run = null; return null; }
      const beats = hub.clockRunning() ? hub.beat(t) : null, lock = sync && beats !== null ? sync.fpb || 2 : 0;
      const unit = p.unit || 'beat', every = Math.max(0.1, +p.every || 8);
      const key = [mode, unit, every, lock, beats !== null].join();
      let r = rt.run;
      if (!r || r.key !== key || (beats !== null && beats < r.lastBeat - 0.5)) r = rt.run = { key, born: t, name: null, t0: t, beat0: 0, slot: null, target: null, mark: null, lastBeat: 0 };
      r.lastBeat = beats === null ? 0 : beats;
      /* which stretch of the change interval this is: song position when the clock runs, so AUTO lines up with the tune */
      const size = every * (unit === 'bar' ? 4 : 1);
      const slot = unit === 'sec' ? Math.floor((t - r.born) / (every * 1000) + 1e-6) : Math.floor((beats !== null ? beats : (t - r.born) / 500) / size + 1e-6);
      let target = picked;
      if (mode === 'auto') target = on[slot % on.length];
      if (mode === 'random') {
        if (slot !== r.slot || !on.includes(r.target)) { const others = on.filter(n => n !== r.target); const from = others.length ? others : on; r.target = from[Math.floor(random() * from.length) % from.length]; }
        target = r.target;
      }
      r.slot = slot;
      /* a finished ONE SHOT hands over to its return move until something else is asked for */
      const wanted = target;
      if (r.done && r.done !== wanted) r.done = null;
      if (r.done) target = backOf(it, r.done) || (anims[it.inst.idle] && it.inst.idle !== r.done ? it.inst.idle : r.done);
      const lockOf = n => driveOf(it, n) === 'free' ? 0 : driveOf(it, n) === 'beat' && beats !== null ? fpbOf(it, n) : lock;
      const frames = name => sequence(anims[name]);
      const length = name => frames(name).reduce((a, i) => a + Math.max(10, it.asset.frames[i].ms || 100), 0);
      const cycles = name => Math.floor((lockOf(name) ? (beats - r.beat0) * lockOf(name) * pace(it, name) / frames(name).length : (t - r.t0) * pace(it, name) / length(name)) + 1e-6);
      const start = (name, time, beat) => { r.name = name; r.t0 = time; r.beat0 = beat; r.mark = null; };
      if (r.name === null) start(target, t, 0);
      else if (!anims[r.name] || (mode !== 'manual' && !on.includes(r.name)) || (target !== r.name && p.smooth === false)) start(target, t, beats || 0);
      else if (target !== r.name) {
        if (r.mark === null) r.mark = cycles(r.name);
        if (cycles(r.name) > r.mark) {                               // the move has reached its end: now change
          const l = lockOf(r.name), n = r.mark + 1, v = pace(it, r.name), at = r.t0 + n * length(r.name) / v, beat = l ? r.beat0 + n * frames(r.name).length / (l * v) : 0;
          start(target, t - at > 500 ? t : at, l && beats - beat > 1 ? beats : beat);
        }
      } else r.mark = null;
      if (kindOf(it, r.name) === 'once' && cycles(r.name) >= 1) {
        const back = backOf(it, r.name) || (anims[it.inst.idle] && it.inst.idle !== r.name ? it.inst.idle : null);
        if (r.name === wanted) r.done = r.name;
        if (!back) { const s = frames(r.name); return { name: r.name, seq: s, frame: s[s.length - 1] }; }
        start(back, t, beats || 0);
      }
      const seq = frames(r.name), v = pace(it, r.name);
      const l = lockOf(r.name);
      if (l) return { name: r.name, seq, frame: seq[((Math.floor((beats - r.beat0) * l * v + 1e-6) % seq.length) + seq.length) % seq.length] };
      let ms = (Math.max(0, t - r.t0) * v) % length(r.name), k = 0;
      while (ms >= Math.max(10, it.asset.frames[seq[k]].ms || 100)) ms -= Math.max(10, it.asset.frames[seq[k++]].ms || 100);
      return { name: r.name, seq, frame: seq[k] };
    }

    /* a move fired by MIDI in one of the four modes; note-off does not stop it. null = finished, at rest */
    function driven(it, t) {
      const rt = it.rt, asset = it.asset, name = rt.anim, drive = rt.drive;
      const seq = sequence(asset.anims[name]), n = seq.length, dur = i => Math.max(10, asset.frames[i].ms || 100);
      const once = (kindOf(it, name) || (drive === 'trigger' ? 'once' : 'loop')) === 'once';
      const speed = Math.max(0.05, pace(it, name) * (rt.rule && rt.rule.velSpeed ? 0.5 + rt.vel / 127 : 1));
      let pos, done;
      if (drive === 'step') { pos = rt.step; done = once && pos >= n; }
      else if (drive === 'beat') {
        /* musical tempo from the clock; with no clock, 120 BPM */
        if (hub.clockRunning() && rt.beat0 === null) rt.beat0 = hub.beat(t);
        const beats = hub.clockRunning() ? hub.beat(t) - rt.beat0 : (t - rt.startAt) / 500;
        pos = Math.floor(Math.max(0, beats) * fpbOf(it, name) * speed + 1e-6); done = once && pos >= n;
      } else {
        const total = seq.reduce((a, i) => a + dur(i), 0);
        let ms = Math.max(0, t - rt.startAt) * speed, k = Math.floor(ms / total) * n;
        ms %= total;
        while (ms >= dur(seq[k % n])) ms -= dur(seq[k++ % n]);
        pos = k; done = once && pos >= n;
      }
      if (rt.queued && pos >= n) { Object.assign(rt, { startAt: t, beat0: hub.clockRunning() ? hub.beat(t) : null, queued: false }); return { name, seq, frame: seq[0] }; }
      if (!done) return { name, seq, frame: seq[pos % n] };
      const back = rt.rule && rt.rule.returned ? null : backOf(it, name);
      if (!back) { Object.assign(rt, { startAt: NEVER, anim: null, drive: '', step: 0 }); return null; }
      Object.assign(rt, { anim: back, drive: driveOf(it, back) || 'free', startAt: t, beat0: hub.clockRunning() ? hub.beat(t) : null, step: 0, rule: { driven: true, returned: true } });
      const s = sequence(asset.anims[back]);
      return { name: back, seq: s, frame: s[0] };
    }

    function sustaining(it, t) {
      const r = it.rt.rule, kind = it.rt.anim ? kindOf(it, it.rt.anim) : '';
      if (kind) return kind === 'loop';
      if (r && (r.once || r.hit)) return false;             // drum-like: one pass per hit, held or not
      if (it.rt.held.size) return true;
      return rules(it, 'strip').some(r => !r.once && !r.hit && hub.strips[r.strip] && hub.strips[r.strip].armed && !hub.strips[r.strip].muted && !owned(it, r, t));
    }

    /* { frame: index into asset.frames, anim, playing, silenced } */
    function pose(it, t) {
      const rt = it.rt, inst = it.inst, asset = it.asset;
      const mode = modeOf(inst);
      const sync = inst.rules.find(r => r.sync && (r.on === 'beat' || r.on === 'bar'));
      const dur = i => Math.max(10, asset.frames[i].ms || 100);
      let name = animName(it), frame, playing = false;
      /* a steady strip with no new attack (a source handoff, or notes going quiet) still plays */
      if (mode === 'midi' && rt.startAt <= NEVER && !sync && sustaining(it, t)) {
        const r = rules(it, 'strip').find(r => !r.once && !r.hit);
        if (r) { attack(it, r, t); rt.waitAt = null; rt.attacks--; name = rt.anim; }
      }
      let seq = sequence(asset.anims[name]);
      /* loop point: frames before loopFrom are a lead-in, the rest repeat */
      const loopFrom = () => Math.max(0, Math.min(seq.length - 1, asset.anims[rt.anim || name].loopFrom | 0));
      if (rt.drive && rt.startAt > NEVER && asset.anims[rt.anim]) {
        const m = driven(it, t);
        if (m) { name = m.name; seq = m.seq; frame = m.frame; playing = true; }
        else { name = animName(it); seq = sequence(asset.anims[name]); }
      } else if (mode === 'midi' && sync && hub.clockRunning()) {
        const n = sync.anim && sync.anim.filter(a => asset.anims[a]);
        if (n && n.length) { name = n[Math.floor(hub.beat(t) / 8) % n.length]; seq = sequence(asset.anims[name]); }
        frame = seq[Math.floor(hub.beat(t) * (sync.fpb || 2) * pace(it, name)) % seq.length]; playing = true;
      } else if (rt.startAt > NEVER) {
        const rule = rt.rule, speed = Math.max(0.05, pace(it, name) * (rule && rule.velSpeed ? 0.5 + rt.vel / 127 : 1));
        const lf = loopFrom(), span = seq.length - lf, at = p => seq[p < seq.length ? p : lf + (p - seq.length) % span];
        const total = seq.slice(lf).reduce((a, i) => a + dur(i), 0);
        /* steps since the attack, honouring each frame's own duration */
        const stepAt = time => {
          let ms = Math.max(0, time - rt.startAt) * speed, k = 0;
          while (rt.offset + k < lf && ms >= dur(at(rt.offset + k))) ms -= dur(at(rt.offset + k++));
          if (ms >= total) { k += Math.floor(ms / total) * span; ms %= total; }
          while (ms >= dur(at(rt.offset + k))) ms -= dur(at(rt.offset + k++));
          return k;
        };
        const step = stepAt(t);
        let end = Infinity;
        if (!sustaining(it, t)) {
          const n = seq.length, once = (rule && rule.once) || kindOf(it, name) === 'once';
          const min = Math.max(once ? 1 : n - 1, rt.releasedAt > rt.startAt ? stepAt(rt.releasedAt) + 1 : 1);
          end = min + (span - ((rt.offset + min - n) % span + span) % span) % span;   // play on to the loop point, no snap
        }
        if (step < end) { frame = at(rt.offset + step); playing = true; }
        else {
          const back = rule && rule.returned ? null : backOf(it, name);
          if (back) { Object.assign(rt, { anim: back, startAt: t, releasedAt: NEVER, rule: { returned: true }, offset: 0 }); name = back; seq = sequence(asset.anims[name]); frame = seq[0]; playing = true; }
          else { rt.startAt = NEVER; rt.anim = null; name = animName(it); seq = sequence(asset.anims[name]); }
        }
      }
      if (frame === undefined && mode !== 'midi') {
        const m = moving(it, t, sync);
        if (m) { name = m.name; seq = m.seq; frame = m.frame; playing = true; }
      }
      if (frame === undefined) {
        const idle = asset.anims[inst.idle];
        frame = idle && idle.loop ? sequence(idle)[Math.floor(t * inst.speed / dur(idle.frames[0])) % sequence(idle).length] : seq[0];
      }
      if (inst.still !== undefined && inst.still !== null && asset.frames[inst.still]) { frame = inst.still; playing = false; }
      const silenced = !audible(it);
      if (silenced) { frame = seq[0]; playing = false; }
      rt.shown = frame;
      return { frame, anim: name, playing, silenced };
    }

    return {
      items,
      /* keeps the running state of instances that are still there (undo, edits) */
      set(instances, assets) {
        const old = new Map(items.map(i => [i.inst.id, i.rt]));
        items.length = 0;
        instances.forEach(inst => { const asset = assets[inst.asset]; if (asset && asset.frames.length) items.push({ inst, asset, rt: old.get(inst.id) || fresh() }); });
      },
      get: id => items.find(i => i.inst.id === id),
      attack, pose, audible, release: it => { it.rt.releasedAt = it.rt.startAt; },
      test: (it, anim, t) => attack(it, { anim: [anim], once: false, on: 'test' }, t)
    };
  }

  const api = { createHub, createPlayer, sequence, slug, STRIPS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SpriteEngine = api;
})(typeof window !== 'undefined' ? window : this);
