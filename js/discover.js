/*
 * PackPulse — Discover: find which modules answer, which identifiers they hold, and
 * work out how a reply encodes a value you can see on the dashboard.
 * Everything here is read-only: module discovery uses "tester present" (3E 00) and
 * identifier sweeps use "read data by identifier" (22 xx xx) only.
 */
(function (root) {
  'use strict';
  const PP = (root.PP = root.PP || {});

  const ADDRESS_PAIRS = ['7E0', '7E1', '7E2', '7E3', '7E4', '7E5', '7E6', '7E7'].map((tx) => ({ tx, rx: (parseInt(tx, 16) + 8).toString(16).toUpperCase() }));

  async function findModules(elm, pairs, onProgress, shouldStop) {
    const found = [];
    const list = pairs && pairs.length ? pairs : ADDRESS_PAIRS;
    for (let i = 0; i < list.length; i++) {
      if (shouldStop && shouldStop()) break;
      const p = list[i];
      onProgress && onProgress(i, list.length, p);
      const hit = { tx: p.tx, rx: p.rx, alive: false };
      try {
        const r = await elm.request('3E00', p, 1200);
        hit.alive = r.ok || r.nrc != null;
        if (!hit.alive) {
          const r2 = await elm.request('22F190', p, 1500);
          hit.alive = r2.ok || r2.nrc != null;
        }
        if (hit.alive) {
          const vin = await elm.request('22F190', p, 1500).catch(() => ({}));
          if (vin.ok) hit.vin = String.fromCharCode(...vin.payload.filter((b) => b >= 0x20 && b < 0x7f));
          const part = await elm.request('22F187', p, 1500).catch(() => ({}));
          if (part.ok) hit.part = String.fromCharCode(...part.payload.filter((b) => b >= 0x20 && b < 0x7f)).trim();
        }
      } catch (e) {
        hit.error = e.message;
      }
      if (hit.alive) found.push(hit);
    }
    onProgress && onProgress(list.length, list.length);
    return found;
  }

  /** Sweep a range of identifiers on one module; returns {did -> bytes} for those that answered. */
  async function sweep(elm, target, fromHex, toHex, onProgress, shouldStop) {
    const from = parseInt(fromHex, 16), to = parseInt(toHex, 16);
    if (!(from >= 0 && to <= 0xffff && to >= from)) throw new Error('Range must be 0000–FFFF, start ≤ end');
    if (to - from > 4096) throw new Error('Sweep at most 4096 identifiers at a time');
    const hits = {};
    let quiet = 0;
    for (let did = from; did <= to; did++) {
      if (shouldStop && shouldStop()) break;
      const h = did.toString(16).toUpperCase().padStart(4, '0');
      onProgress && onProgress(did - from, to - from + 1, h, Object.keys(hits).length);
      let r;
      try {
        r = await elm.request('22' + h, target, 1500);
      } catch (e) {
        r = { ok: false, reason: e.message };
      }
      if (r.ok) {
        hits[h] = r.payload;
        quiet = 0;
      } else if (!r.nrc) {
        if (++quiet >= 12) throw new Error('The module stopped answering (12 silent requests in a row). Is the car still on?');
      } else quiet = 0;
    }
    onProgress && onProgress(to - from + 1, to - from + 1, null, Object.keys(hits).length);
    return hits;
  }

  /** Identifiers whose bytes differ between snapshots, with the positions that changed. */
  function diff(snapA, snapB) {
    const out = [];
    for (const did of Object.keys(snapA.data)) {
      const a = snapA.data[did], b = snapB.data[did];
      if (!b) continue;
      const changed = [];
      for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) changed.push(i);
      if (changed.length) out.push({ did, a, b, changed });
    }
    return out.sort((x, y) => x.did.localeCompare(y.did));
  }

  const NICE = [1, 0.5, 0.25, 0.2, 0.1, 0.05, 0.02, 0.01, 0.005, 0.002, 0.001, 0.0001, 100 / 255, 1 / 255, 2, 4, 5, 10, 1 / 1024, 1 / 64, 1 / 16, 1 / 8, 1 / 3, 1 / 32];
  const NICE_OFFSETS = [0, -40, -50, -100, -273.15, -1000, -32768];

  /**
   * Given snapshots with a known value noted for each (e.g. dashboard charge %), list byte
   * positions whose raw number maps to that value by a tidy linear rule.
   * points: [{data: {did: bytes[]}, value: number}]  (two or more)
   */
  function calibrate(points, opts) {
    const P = points.filter((p) => p && p.data && isFinite(p.value));
    if (P.length < 2) return [];
    const tol = (opts && opts.tolerance) || 0.6; // allowed error in value units (dashboard rounding)
    const cands = [];
    const dids = Object.keys(P[0].data).filter((d) => P.every((p) => p.data[d]));
    for (const did of dids) {
      const minLen = Math.min(...P.map((p) => p.data[did].length));
      for (const len of [1, 2, 4]) {
        for (let start = 0; start + len <= minLen; start++) {
          for (const signed of len === 4 ? [false] : [false, true]) {
            for (const endian of len === 1 ? ['be'] : ['be', 'le']) {
              const raws = P.map((p) => PP.decode({ type: 'num', start, len, signed, endian }, p.data[did]));
              if (new Set(raws).size < 2) continue;
              const fit = PP.analysis.linreg(raws, P.map((p) => p.value));
              if (!fit || fit.slope === 0) continue;
              // snap to the closest tidy scale/offset, then check every point within tolerance
              let best = null;
              for (const sc of NICE.flatMap((n) => [n, -n])) {
                for (const off of [...NICE_OFFSETS, Math.round(fit.intercept * 10) / 10]) {
                  const err = Math.max(...raws.map((r, i) => Math.abs(r * sc + off - P[i].value)));
                  if (err <= tol && (!best || err < best.err)) best = { sc, off, err };
                }
              }
              if (best) {
                const tidy = NICE_OFFSETS.includes(best.off) ? 0 : 1;
                cands.push({ did, start, len, signed, endian, scale: best.sc, offset: best.off, err: best.err, score: best.err + tidy * 0.3 + (len === 4 ? 0.2 : 0) + (signed ? 0.05 : 0) + (endian === 'le' ? 0.1 : 0) });
              }
            }
          }
        }
      }
    }
    return cands.sort((a, b) => a.score - b.score).slice(0, 25);
  }

  PP.discover = { ADDRESS_PAIRS, findModules, sweep, diff, calibrate };
})(typeof window !== 'undefined' ? window : globalThis);
