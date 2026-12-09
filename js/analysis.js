/*
 * PackPulse — battery assessment and "why did my charge drop?" analysis.
 * Pure functions over recorded samples / manual log entries; no DOM, so they are unit-tested.
 *
 * Sample fields (any may be missing): t (ms), soc, soh, packV, packI (+ = discharge, A),
 * cellMax, cellMin, cellMaxId, cellMinId, cells[], tMax, tMin, temps[], speed (km/h),
 * odo (km), aux12V, ambient, charging, powerKw, cellDeltaMv.
 */
(function (root) {
  'use strict';
  const PP = (root.PP = root.PP || {});

  const DEFAULTS = {
    usableKwh: 25, // nominal pack energy; user can override
    refWhKm: 120, // typical real-world consumption for a small EV; user can override
    cellsInSeries: null,
    maxGapS: 180, // a longer silence means the car (or the logger) was asleep
  };

  const FILL_MAX_AGE_MS = 90e3;
  const FILLABLE = ['soc', 'soh', 'packV', 'cellMax', 'cellMin', 'cellMaxId', 'cellMinId', 'tMax', 'tMin', 'odo', 'aux12V', 'ambient', 'charging', 'cellDeltaMv'];

  function median(a) {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  function linreg(xs, ys) {
    const n = xs.length;
    if (n < 3) return null;
    const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
    let sxx = 0, sxy = 0, syy = 0;
    for (let i = 0; i < n; i++) {
      sxx += (xs[i] - mx) ** 2;
      sxy += (xs[i] - mx) * (ys[i] - my);
      syy += (ys[i] - my) ** 2;
    }
    if (!sxx) return null;
    const slope = sxy / sxx;
    return { slope, intercept: my - slope * mx, r2: syy ? (sxy * sxy) / (sxx * syy) : 0, n };
  }
  /** Least squares y = a + b·x1 + c·x2. */
  function fit2(x1, x2, y) {
    const n = y.length;
    if (n < 5) return null;
    const m = (a) => a.reduce((p, q) => p + q, 0) / n;
    const m1 = m(x1), m2 = m(x2), my = m(y);
    let s11 = 0, s22 = 0, s12 = 0, s1y = 0, s2y = 0;
    for (let i = 0; i < n; i++) {
      const a = x1[i] - m1, b = x2[i] - m2, c = y[i] - my;
      s11 += a * a; s22 += b * b; s12 += a * b; s1y += a * c; s2y += b * c;
    }
    const det = s11 * s22 - s12 * s12;
    if (Math.abs(det) < 1e-9) return null;
    return { b: (s1y * s22 - s2y * s12) / det, c: (s2y * s11 - s1y * s12) / det };
  }
  const round = (v, d) => (v == null || !isFinite(v) ? null : Math.round(v * 10 ** (d || 0)) / 10 ** (d || 0));

  /** Carry slow-polled values forward so every sample can be used; mark how stale they are. */
  function fillForward(samples) {
    const last = {};
    return samples
      .filter((s) => s && isFinite(s.t))
      .sort((a, b) => a.t - b.t)
      .map((s0) => {
        const s = { ...s0 };
        for (const k of FILLABLE) {
          if (s[k] != null) last[k] = { v: s[k], t: s.t };
          else if (last[k] && s.t - last[k].t <= FILL_MAX_AGE_MS) s[k] = last[k].v;
        }
        if (s.packV != null && s.packI != null) s.powerKw = (s.packV * s.packI) / 1000;
        if (s.cellMax != null && s.cellMin != null) s.cellDeltaMv = (s.cellMax - s.cellMin) * 1000;
        return s;
      });
  }

  function classify(a, b, cfg) {
    const dt = (b.t - a.t) / 1000;
    if (dt > cfg.maxGapS) return 'offline';
    const sp = Math.max(a.speed || 0, b.speed || 0);
    const I = b.packI != null ? b.packI : a.packI;
    if (sp > 3) return 'driving';
    if (b.charging === 1 || (I != null && I < -2)) return 'charging';
    if (I == null) return 'stationary';
    const p = b.powerKw != null ? b.powerKw : 0;
    return p > 0.4 ? 'stationary-on' : 'parked';
  }

  const KIND_LABEL = {
    driving: 'Driving',
    charging: 'Charging',
    'stationary-on': 'Stopped, car on (A/C, accessories)',
    parked: 'Parked, low draw',
    stationary: 'Stopped (no current data)',
    offline: 'No data (car asleep or logger off)',
  };

  /* ------------------------------------------------------------------ *
   * Main session analysis
   * ------------------------------------------------------------------ */
  function analyzeSession(rawSamples, config) {
    const cfg = { ...DEFAULTS, ...(config || {}) };
    const S = fillForward(rawSamples || []);
    const out = { cfg, n: S.length, reasons: [], segments: [], breakdown: {}, events: [] };
    if (S.length < 2) return out;

    const vNom = median(S.map((s) => s.packV).filter((v) => v != null)) || null;
    const nominalAh = vNom ? (cfg.usableKwh * 1000) / vNom : null;
    const hasCurrent = S.some((s) => s.packI != null);
    const hasSoc = S.some((s) => s.soc != null);

    // ---------- interval pass ----------
    const bd = {};
    let cumAh = 0, distance = 0, eOut = 0, eIn = 0, regen = 0;
    const socPts = []; // for capacity regression: cumulative Ah vs SOC
    const intervals = [];
    for (let i = 1; i < S.length; i++) {
      const a = S[i - 1], b = S[i];
      const dt = (b.t - a.t) / 1000;
      if (dt <= 0) continue;
      const kind = classify(a, b, cfg);
      const slot = (bd[kind] = bd[kind] || { kind, label: KIND_LABEL[kind], seconds: 0, dSoc: 0, kwh: 0, km: 0, socKnown: false });
      slot.seconds += dt;
      let ah = null, kwh = null;
      if (kind !== 'offline' && a.packI != null && b.packI != null) {
        ah = ((a.packI + b.packI) / 2) * dt / 3600;
        if (a.powerKw != null && b.powerKw != null) {
          kwh = ((a.powerKw + b.powerKw) / 2) * dt / 3600;
          slot.kwh += kwh;
          if (kwh > 0) eOut += kwh; else if (kind === 'charging') eIn += -kwh; else regen += -kwh;
        }
        cumAh += ah;
      }
      let km = 0;
      if (a.odo != null && b.odo != null && b.odo >= a.odo && b.odo - a.odo < 5) km = b.odo - a.odo;
      else if (kind === 'driving') km = (((a.speed || 0) + (b.speed || 0)) / 2) * dt / 3600;
      slot.km += km;
      distance += km;
      let dSoc = null;
      if (a.soc != null && b.soc != null) {
        dSoc = b.soc - a.soc;
        slot.dSoc += dSoc;
        slot.socKnown = true;
      }
      intervals.push({ a, b, dt, kind, ah, kwh, km, dSoc });
      if (b.soc != null && kind !== 'offline') socPts.push({ t: b.t, ah: cumAh, soc: b.soc });
    }
    out.breakdown = bd;

    // ---------- SOC corrections (charge reading jumps that energy flow does not explain) ----------
    const events = [];
    if (hasSoc) {
      let run = null;
      const flush = () => {
        if (run && Math.abs(run.excess) >= 1.5) events.push(run);
        run = null;
      };
      for (const iv of intervals) {
        if (iv.dSoc == null || iv.kind === 'offline') { flush(); continue; }
        let expected = 0;
        if (iv.ah != null && nominalAh) expected = (-iv.ah / nominalAh) * 100;
        else if (iv.kind !== 'stationary' && iv.kind !== 'parked') { flush(); continue; } // cannot judge
        const excess = iv.dSoc - expected;
        const sign = excess <= -0.3 ? -1 : excess >= 0.3 ? 1 : 0;
        if (!sign || (run && run.sign !== sign) || (run && iv.a.t - run.t1 > 1000)) flush();
        if (!sign) continue;
        if (!run) run = { sign, t0: iv.a.t, t1: iv.b.t, from: iv.a.soc, to: iv.b.soc, excess: 0, expected: 0, during: iv.kind, energyBased: iv.ah != null };
        run.t1 = iv.b.t;
        run.to = iv.b.soc;
        run.excess += excess;
        run.expected += expected;
        if ((run.t1 - run.t0) / 1000 > 300) flush(); // sustained gradual drift is not a "step"
      }
      flush();
    }
    out.events = events.map((e) => ({
      t0: e.t0, t1: e.t1, from: round(e.from, 1), to: round(e.to, 1),
      excess: round(e.excess, 1), expected: round(e.expected, 1),
      kind: e.sign < 0 ? 'drop' : 'rise', during: e.during, energyBased: e.energyBased,
    }));

    // ---------- capacity (Ah counted vs SOC change, with SOC corrections removed) ----------
    if (hasCurrent && socPts.length > 10) {
      let shift = 0, ei = 0;
      const sorted = [...events].sort((x, y) => x.t0 - y.t0);
      const xs = [], ys = [];
      for (const p of socPts) {
        while (ei < sorted.length && sorted[ei].t1 <= p.t) shift -= sorted[ei++].excess;
        xs.push(p.ah);
        ys.push(p.soc + shift);
      }
      const range = Math.max(...ys) - Math.min(...ys);
      const fit = linreg(xs, ys);
      if (fit && fit.slope < 0 && range >= 8) {
        const capAh = -100 / fit.slope;
        const capKwh = vNom ? (capAh * vNom) / 1000 : null;
        out.capacity = {
          ah: round(capAh, 1), kwh: round(capKwh, 1), socRange: round(range, 1), r2: round(fit.r2, 3),
          vsNominalPct: capKwh ? round((capKwh / cfg.usableKwh) * 100, 0) : null,
          confidence: range >= 30 && fit.r2 > 0.98 ? 'good' : range >= 15 && fit.r2 > 0.95 ? 'fair' : 'low',
        };
      }
    }

    // ---------- internal resistance from voltage sag vs current ----------
    if (hasCurrent) {
      const slopes = [];
      for (let i = 0; i < S.length; i++) {
        const w = [];
        for (let j = i; j < S.length && S[j].t - S[i].t <= 60e3; j++) if (S[j].packV != null && S[j].packI != null) w.push(S[j]);
        if (w.length < 6) continue;
        const Is = w.map((s) => s.packI);
        if (Math.max(...Is) - Math.min(...Is) < 20) continue;
        const socs = w.map((s) => s.soc).filter((v) => v != null);
        if (socs.length && Math.max(...socs) - Math.min(...socs) > 1) continue;
        const f = linreg(Is, w.map((s) => s.packV));
        if (f && f.slope < 0 && f.r2 > 0.8) slopes.push(-f.slope);
        i += Math.max(0, w.length - 2);
      }
      if (slopes.length >= 2) {
        const r = median(slopes);
        out.resistance = {
          packMohm: round(r * 1000, 0), windows: slopes.length,
          cellMohm: cfg.cellsInSeries ? round((r * 1000) / cfg.cellsInSeries, 2) : null,
        };
      }
    }

    // ---------- cell balance and weak cells ----------
    const deltas = S.filter((s) => s.cellDeltaMv != null);
    if (deltas.length) {
      const rest = deltas.filter((s) => s.packI == null || Math.abs(s.packI) < 5);
      const pick = rest.length ? rest : deltas;
      const ends = pick.filter((s) => s.soc != null && (s.soc < 20 || s.soc > 95));
      const counts = {};
      deltas.forEach((s) => { if (s.cellMinId != null && (s.packI == null || s.packI > 5)) counts[s.cellMinId] = (counts[s.cellMinId] || 0) + 1; });
      const lowCells = Object.entries(counts).sort((x, y) => y[1] - x[1]);
      const totalLow = lowCells.reduce((a, [, c]) => a + c, 0);
      const fitDelta = linreg(deltas.filter((s) => s.soc != null).map((s) => s.soc), deltas.filter((s) => s.soc != null).map((s) => s.cellDeltaMv));
      out.balance = {
        restMv: round(median(pick.map((s) => s.cellDeltaMv)), 0),
        maxMv: round(Math.max(...deltas.map((s) => s.cellDeltaMv)), 0),
        endsMv: ends.length ? round(median(ends.map((s) => s.cellDeltaMv)), 0) : null,
        atRest: rest.length > 0,
        lowestCell: lowCells.length ? { id: +lowCells[0][0], share: round((lowCells[0][1] / totalLow) * 100, 0) } : null,
        growsAtLowSoc: fitDelta && fitDelta.slope < -0.4 && fitDelta.r2 > 0.3,
      };
      // Per-cell outliers, when the full cell list is available. Each cell's deviation from the
      // pack mean is fitted as  a + b·current + c·SOC:  b exposes extra resistance (sag under load),
      // c exposes missing capacity (the cell falls behind as the pack empties).
      const withCells = S.filter((s) => Array.isArray(s.cells) && s.cells.length > 4 && s.packI != null && s.soc != null);
      if (withCells.length >= 10) {
        const n = withCells[0].cells.length;
        const rows = withCells.filter((s) => s.cells.length === n);
        const socs = rows.map((s) => s.soc);
        const socSpan = Math.max(...socs) - Math.min(...socs);
        const bs = [], cs = [];
        for (let c = 0; c < n; c++) {
          const f = fit2(rows.map((s) => s.packI), socs, rows.map((s) => (s.cells[c] - s.cells.reduce((a, b) => a + b, 0) / n) * 1000));
          bs.push(f ? f.b : 0);
          cs.push(f ? f.c : 0);
        }
        const outliers = (arr, sign) => {
          const med = median(arr);
          const mad = median(arr.map((x) => Math.abs(x - med))) || 1e-6;
          return arr.map((x, i) => ({ id: i + 1, d: sign * (x - med), z: (sign * (x - med)) / mad })).filter((x) => x.z > 6);
        };
        out.balance.highResistanceCells = outliers(bs, -1).filter((x) => x.d > 0.2).map((x) => ({ id: x.id, extraMohm: round(x.d, 2) }));
        // mV lost per 10 points of falling charge, relative to the typical cell
        out.balance.lowCapacityCells = socSpan >= 10 ? outliers(cs, 1).filter((x) => x.d * 10 > 1).map((x) => ({ id: x.id, mvPer10pts: round(x.d * 10, 1) })) : [];
        out.balance.lowestCell = null;
      }
    }

    // ---------- temperatures ----------
    const tmax = S.map((s) => s.tMax).filter((v) => v != null);
    const tmin = S.map((s) => s.tMin).filter((v) => v != null);
    if (tmax.length) {
      const spreads = S.filter((s) => s.tMax != null && s.tMin != null).map((s) => s.tMax - s.tMin);
      out.thermal = { max: round(Math.max(...tmax), 1), min: round(Math.min(...(tmin.length ? tmin : tmax)), 1), maxSpread: spreads.length ? round(Math.max(...spreads), 1) : null };
    }

    // ---------- consumption ----------
    const drive = bd.driving;
    if (drive && drive.km > 0.5) {
      const bins = [[0, 30], [30, 60], [60, 90], [90, 999]].map(([lo, hi]) => ({ label: hi > 900 ? `${lo}+ km/h` : `${lo}–${hi} km/h`, lo, hi, km: 0, kwh: 0 }));
      for (const iv of intervals) {
        if (iv.kind !== 'driving' || iv.kwh == null) continue;
        const sp = ((iv.a.speed || 0) + (iv.b.speed || 0)) / 2;
        const bin = bins.find((x) => sp >= x.lo && sp < x.hi);
        bin.km += iv.km;
        bin.kwh += iv.kwh;
      }
      out.consumption = {
        km: round(drive.km, 1),
        whKm: drive.kwh ? round((drive.kwh * 1000) / drive.km, 0) : null,
        whKmFromSoc: drive.socKnown ? round(((-drive.dSoc / 100) * cfg.usableKwh * 1000) / drive.km, 0) : null,
        bySpeed: bins.filter((x) => x.km > 0.2).map((x) => ({ label: x.label, km: round(x.km, 1), whKm: round((x.kwh * 1000) / x.km, 0) })),
      };
    }
    const stopOn = bd['stationary-on'];
    if (stopOn && stopOn.seconds > 60) out.stationaryKw = round(stopOn.kwh / (stopOn.seconds / 3600), 2);

    // ---------- parked drain ----------
    const parkedSlots = ['parked', 'offline'].map((k) => bd[k]).filter((x) => x && x.socKnown);
    const parkedH = parkedSlots.reduce((a, x) => a + x.seconds, 0) / 3600;
    if (parkedH >= 0.5) {
      const d = parkedSlots.reduce((a, x) => a + x.dSoc, 0);
      const pk = bd.parked && bd.parked.kwh && bd.parked.seconds > 600 ? bd.parked : null;
      out.drain = { hours: round(parkedH, 1), dSoc: round(d, 1), pctPerDay: round((-d / parkedH) * 24, 1), watts: pk ? round((pk.kwh / (pk.seconds / 3600)) * 1000, 0) : null };
      // Energy measured while parked is more precise than a 1-point charge reading over a short park.
      if (pk && parkedH < 6) out.drain.pctPerDay = round(((pk.kwh / (pk.seconds / 3600)) * 24 / cfg.usableKwh) * 100, 1);
    }

    // ---------- 12 V ----------
    const v12 = S.map((s) => s.aux12V).filter((v) => v != null);
    if (v12.length) out.aux12V = { min: round(Math.min(...v12), 2), max: round(Math.max(...v12), 2) };

    // ---------- headline ----------
    const first = S.find((s) => s.soc != null), last = [...S].reverse().find((s) => s.soc != null);
    out.summary = {
      start: S[0].t, end: S[S.length - 1].t, hours: round((S[S.length - 1].t - S[0].t) / 3.6e6, 2),
      socStart: first ? round(first.soc, 1) : null, socEnd: last ? round(last.soc, 1) : null,
      dSoc: first && last ? round(last.soc - first.soc, 1) : null, km: round(distance, 1),
      energyOutKwh: round(eOut, 2), energyInKwh: round(eIn, 2), regenKwh: round(regen, 2), hasCurrent, hasSoc,
    };
    out.attribution = attributeDrop(out, cfg);
    out.reasons = explain(out, cfg);
    out.scorecard = scorecard(S, out, cfg);
    return out;
  }

  /** Split the session's net SOC fall into causes, in percentage points of charge. */
  function attributeDrop(o, cfg) {
    const bd = o.breakdown;
    const items = [];
    const pp = (kwh) => (kwh / cfg.usableKwh) * 100;
    const drive = bd.driving;
    if (drive) {
      let total = drive.kwh ? pp(drive.kwh) : drive.socKnown ? -drive.dSoc : null;
      if (total != null) {
        let ac = null;
        if (o.stationaryKw != null && drive.seconds) ac = Math.min(total, pp(o.stationaryKw * (drive.seconds / 3600)));
        let fast = null;
        const fastBins = (o.consumption && o.consumption.bySpeed || []).filter((b) => /90\+|60–90/.test(b.label) && b.whKm > cfg.refWhKm);
        if (fastBins.length) fast = fastBins.reduce((a, b) => a + pp(((b.whKm - cfg.refWhKm) * b.km) / 1000), 0);
        const base = total - (ac || 0) - (fast || 0);
        items.push({ key: 'drive', label: 'Driving (moving the car)', pp: round(base, 1), how: drive.kwh ? 'energy measured' : 'from charge reading' });
        if (fast) items.push({ key: 'speed', label: 'Extra from driving faster than ~60 km/h', pp: round(fast, 1), how: `above ${cfg.refWhKm} Wh/km reference` });
        if (ac) items.push({ key: 'ac', label: 'A/C and accessories while driving', pp: round(ac, 1), how: `estimated from ${o.stationaryKw} kW draw seen while stopped` });
      }
    }
    const drops = o.events.filter((e) => e.kind === 'drop');
    for (const [k, label] of [['stationary-on', 'Stopped with car on (A/C, accessories)'], ['parked', 'Parked (standby draw)'], ['offline', 'While car was asleep / not logged']]) {
      const x = bd[k];
      if (!x) continue;
      const fromEnergy = !!x.kwh && k !== 'offline';
      let v = fromEnergy ? pp(x.kwh) : x.socKnown ? -x.dSoc : null;
      // A jump detected from the charge reading alone is already inside this slot's change: report it once, below.
      if (v != null && !fromEnergy) v -= drops.filter((e) => e.during === k && !e.energyBased).reduce((a, e) => a - e.excess, 0);
      if (v != null && Math.abs(v) >= 0.05) items.push({ key: k, label, pp: round(v, 1), how: fromEnergy ? 'energy measured' : 'from charge reading' });
    }
    const corr = drops.reduce((a, e) => a - e.excess, 0);
    if (corr) items.push({ key: 'bms', label: 'Charge-reading corrections by the battery computer', pp: round(corr, 1), how: 'reading jumped without matching energy use' });
    const charged = bd.charging && bd.charging.socKnown ? bd.charging.dSoc : 0;
    const net = o.summary.dSoc;
    if (net != null && o.summary.hasCurrent) {
      const explained = items.reduce((a, x) => a + x.pp, 0);
      const rest = -(net - charged) - explained;
      if (Math.abs(rest) >= 0.5) items.push({ key: 'other', label: 'Not explained by energy flow (rounding, or real capacity differs from your setting)', pp: round(rest, 1), how: 'remainder' });
    }
    return { netDrop: net != null ? round(-(net - charged), 1) : null, charged: round(charged, 1), items };
  }

  /** Turn findings into plain-language reasons with evidence and what to do. */
  function explain(o, cfg) {
    const R = [];
    const add = (level, title, evidence, advice) => R.push({ level, title, evidence, advice });

    for (const e of o.events.filter((x) => x.kind === 'drop')) {
      add('watch', `The charge reading jumped down ${Math.abs(e.excess)} points at about ${e.from}%`,
        `It went from ${e.from}% to ${e.to}% in ${Math.max(1, Math.round((e.t1 - e.t0) / 1000))} s while the energy used only accounts for ${Math.abs(e.expected)} points.`,
        cfg.chemistry === 'NMC'
          ? 'The battery computer corrected its estimate. Repeated large corrections point to a calibration or weak-cell problem worth a service check.'
          : 'LFP cells hold an almost flat voltage between ~20% and ~90%, so the battery computer\'s estimate slowly drifts and is corrected when voltage finally moves near empty or full. Charging to 100% now and then (and letting it finish balancing) keeps the estimate honest. Frequent jumps of several points deserve a service visit.');
    }
    for (const e of o.events.filter((x) => x.kind === 'rise')) {
      add('info', `The charge reading jumped up ${e.excess} points at about ${e.from}%`, 'The battery computer re-estimated upwards (common after a rest period).', 'Nothing to do; it shows the estimate was low before.');
    }

    const c = o.consumption;
    if (c && c.whKm) {
      if (c.whKm > cfg.refWhKm * 1.15) {
        const fast = c.bySpeed.find((b) => b.label.startsWith('90'));
        add('watch', `Driving used ${c.whKm} Wh/km — ${round((c.whKm / cfg.refWhKm - 1) * 100, 0)}% above your ${cfg.refWhKm} Wh/km reference`,
          [fast ? `At 90 km/h and above: ${fast.whKm} Wh/km over ${fast.km} km.` : null, o.stationaryKw ? `A/C and accessories drew about ${o.stationaryKw} kW when stopped.` : null].filter(Boolean).join(' ') || `Over ${c.km} km.`,
          'Speed is the biggest lever (air drag grows with the square of speed). Pre-cool while plugged in, keep tyres at the door-pillar pressure, and avoid long idling with A/C on.');
      } else add('good', `Driving consumption ${c.whKm} Wh/km is within your reference`, `Over ${c.km} km.`, null);
    }
    if (o.stationaryKw != null && o.stationaryKw > 0.6) {
      const perHour = round((o.stationaryKw / cfg.usableKwh) * 100, 1);
      add('watch', `Sitting with the car on drew ${o.stationaryKw} kW (≈ ${perHour}% charge per hour)`, 'Measured while the car was stopped but switched on.', 'A/C on high is the usual cause. Shorter idle periods or a warmer set-point will help.');
    }
    if (o.drain) {
      const d = o.drain;
      if (d.pctPerDay > 2) add('concern', `Parked drain is high: ${d.pctPerDay}% per day`, `${d.watts != null ? `Average standby draw ${d.watts} W, measured. ` : ''}${-d.dSoc} points lost over ${d.hours} h parked.`,
        'Unplug the OBD adapter when not logging (it can keep modules awake), check for aftermarket accessories, dash-cams or alarms, and have the 12 V battery and its DC-DC charging checked. If it persists, ask for a sleep-current test.');
      else if (d.pctPerDay > 1) add('watch', `Parked drain ${d.pctPerDay}% per day`, `${d.watts != null ? `Average standby draw ${d.watts} W. ` : ''}${-d.dSoc} points over ${d.hours} h parked.`, 'Somewhat high. The car tops up its 12 V battery from the main pack; connected-car features and a plugged-in adapter add to it.');
      else add('good', `Parked drain is low (${d.pctPerDay}% per day)`, `Over ${d.hours} h parked.`, null);
    }

    const b = o.balance;
    if (b) {
      const ref = b.endsMv != null ? b.endsMv : b.restMv;
      const where = b.endsMv != null ? 'near empty/full' : b.atRest ? 'at rest' : 'under load (less reliable)';
      if (ref > 80) add('concern', `Cells are far apart: ${ref} mV spread ${where}`, `Highest spread seen: ${b.maxMv} mV.`, 'The weakest cell limits the whole pack, so usable range shrinks and the charge reading can fall quickly near empty. Ask for a balancing check and cell-level test.');
      else if (ref > 40) add('watch', `Cell spread ${ref} mV ${where}`, `Highest spread seen: ${b.maxMv} mV.`, 'Moderate. A full charge that is allowed to finish (balancing happens at the top) often narrows it. Re-check in a few weeks.');
      else add('good', `Cells are well matched (${ref} mV ${where})`, b.endsMv == null && cfg.chemistry !== 'NMC' ? 'On LFP, spread hides in the middle of the charge range; a reading near empty or full is more telling.' : `Highest spread seen: ${b.maxMv} mV.`, null);
      if (b.lowestCell && b.lowestCell.share >= 60) add(b.growsAtLowSoc ? 'watch' : 'info', `Cell ${b.lowestCell.id} is usually the lowest (${b.lowestCell.share}% of the time under load)`,
        b.growsAtLowSoc ? 'And the spread grows as the charge falls — the pattern of a cell with less capacity than the rest.' : 'The spread does not clearly grow with falling charge.',
        b.growsAtLowSoc ? 'A low-capacity cell makes the pack hit "empty" early. Mention the cell number at service.' : null);
      for (const lc of b.lowCapacityCells || []) add('watch', `Cell ${lc.id} falls behind as the charge drops`, `It loses about ${lc.mvPer10pts} mV more than a typical cell for every 10 points of charge used — the pattern of a cell with less capacity.`, 'A low-capacity cell makes the pack reach "empty" early and often triggers the battery computer to pull the charge reading down. Mention the cell number at service.');
      for (const hc of b.highResistanceCells || []) add('watch', `Cell ${hc.id} sags more than the others under load`, `About ${hc.extraMohm} mΩ more resistance than a typical cell.`, 'High resistance shows up as early voltage sag and heat. Mention the cell number at service.');
    }
    if (o.capacity) {
      const cap = o.capacity;
      if (cap.vsNominalPct != null && cap.confidence !== 'low') {
        const lvl = cap.vsNominalPct < 80 ? 'concern' : cap.vsNominalPct < 90 ? 'watch' : 'good';
        add(lvl, `Measured capacity ≈ ${cap.kwh} kWh (${cap.vsNominalPct}% of the ${cfg.usableKwh} kWh setting)`, `From ${cap.socRange} points of charge change; fit quality ${cap.confidence}.`,
          lvl === 'good' ? null : 'Capacity below about 80% of new usually means wear. Repeat over a long charge (e.g. 20→100%) for a firmer figure, and compare with the SOH the car reports.');
      }
    }
    if (o.thermal) {
      const t = o.thermal;
      if (t.max > 50) add('concern', `Pack reached ${t.max} °C`, 'Above ~50 °C the car limits power and wear speeds up.', 'Avoid back-to-back fast charges in the heat; park in shade.');
      else if (t.max > 42) add('watch', `Pack reached ${t.max} °C`, 'Warm. Fast-charge speed may be limited.', null);
      if (t.min < 12) add('info', `Pack was cold (${t.min} °C)`, 'Cold cells deliver less of their energy and regenerative braking is limited.', 'Range comes back as the pack warms. Charging right before driving helps.');
      if (t.maxSpread != null && t.maxSpread > 8) add('watch', `Temperatures inside the pack differed by ${t.maxSpread} °C`, 'Uneven heating or cooling.', 'Have the cooling system checked if this repeats.');
    }
    if (o.resistance) {
      const r = o.resistance;
      add('info', `Pack resistance ≈ ${r.packMohm} mΩ${r.cellMohm ? ` (~${r.cellMohm} mΩ per cell group)` : ''}`, `From ${r.windows} acceleration/braking windows.`, 'Save this number — the trend over months matters more than the value itself. A rise of 30–50% indicates ageing.');
    }
    if (o.aux12V) {
      if (o.aux12V.min < 11.8) add('concern', `12 V system dipped to ${o.aux12V.min} V`, 'A weak 12 V battery causes warning lights, failed starts and extra drain from the main pack.', 'Have the 12 V battery load-tested.');
      else if (o.aux12V.max < 13.2 && o.breakdown.driving) add('watch', `12 V system never rose above ${o.aux12V.max} V while running`, 'With the car on, the DC-DC converter normally holds 13.5–14.5 V.', 'Have the DC-DC converter / 12 V charging checked.');
    }
    const order = { concern: 0, watch: 1, info: 2, good: 3 };
    return R.sort((x, y) => order[x.level] - order[y.level]);
  }

  function scorecard(S, o, cfg) {
    const last = [...S].reverse();
    const latest = (k) => { const s = last.find((x) => x[k] != null); return s ? s[k] : null; };
    const rows = [];
    const soh = latest('soh');
    rows.push({ key: 'soh', label: 'State of health', value: soh != null ? `${round(soh, 1)}%` : '—', source: soh != null ? 'reported by battery computer' : 'not available',
      level: soh == null ? 'na' : soh >= 90 ? 'good' : soh >= 80 ? 'watch' : 'concern' });
    rows.push({ key: 'cap', label: 'Measured capacity', value: o.capacity ? `${o.capacity.kwh ?? '—'} kWh (${o.capacity.ah} Ah)` : '—',
      source: o.capacity ? `calculated · ${o.capacity.confidence} confidence` : 'needs ≥ 8 points of charge change with current data',
      level: !o.capacity || o.capacity.confidence === 'low' || o.capacity.vsNominalPct == null ? 'na' : o.capacity.vsNominalPct >= 90 ? 'good' : o.capacity.vsNominalPct >= 80 ? 'watch' : 'concern' });
    const b = o.balance;
    const ref = b ? (b.endsMv != null ? b.endsMv : b.restMv) : null;
    rows.push({ key: 'bal', label: 'Cell spread', value: ref != null ? `${ref} mV` : '—', source: b ? (b.endsMv != null ? 'reported · near empty/full' : b.atRest ? 'reported · at rest' : 'reported · under load') : 'not available',
      level: ref == null ? 'na' : ref <= 40 ? 'good' : ref <= 80 ? 'watch' : 'concern' });
    rows.push({ key: 'temp', label: 'Pack temperature range', value: o.thermal ? `${o.thermal.min} – ${o.thermal.max} °C` : '—', source: o.thermal ? 'reported' : 'not available',
      level: !o.thermal ? 'na' : o.thermal.max > 50 ? 'concern' : o.thermal.max > 42 ? 'watch' : 'good' });
    rows.push({ key: 'res', label: 'Pack resistance', value: o.resistance ? `${o.resistance.packMohm} mΩ` : '—', source: o.resistance ? 'calculated · track the trend' : 'needs current & voltage while driving', level: o.resistance ? 'info' : 'na' });
    rows.push({ key: 'use', label: 'Driving consumption', value: o.consumption && o.consumption.whKm ? `${o.consumption.whKm} Wh/km` : o.consumption && o.consumption.whKmFromSoc ? `${o.consumption.whKmFromSoc} Wh/km` : '—',
      source: o.consumption ? (o.consumption.whKm ? 'calculated from energy' : 'calculated from charge reading') : 'needs a drive',
      level: !o.consumption ? 'na' : (o.consumption.whKm || o.consumption.whKmFromSoc) > cfg.refWhKm * 1.15 ? 'watch' : 'good' });
    rows.push({ key: 'drain', label: 'Parked drain', value: o.drain ? `${o.drain.pctPerDay}% / day` : '—', source: o.drain ? 'calculated' : 'needs ≥ 30 min parked',
      level: !o.drain ? 'na' : o.drain.pctPerDay > 2 ? 'concern' : o.drain.pctPerDay > 1 ? 'watch' : 'good' });
    rows.push({ key: '12v', label: '12 V system', value: o.aux12V ? `${o.aux12V.min} – ${o.aux12V.max} V` : '—', source: o.aux12V ? 'measured' : 'not available',
      level: !o.aux12V ? 'na' : o.aux12V.min < 11.8 ? 'concern' : 'good' });
    return rows;
  }

  /* ------------------------------------------------------------------ *
   * Manual log (no adapter needed): SOC and odometer noted by hand.
   * Each entry describes what happened *since the previous entry*.
   * ------------------------------------------------------------------ */
  function analyzeLog(entries, config) {
    const cfg = { ...DEFAULTS, ...(config || {}) };
    const E = [...(entries || [])].filter((e) => isFinite(e.t) && isFinite(e.soc)).sort((a, b) => a.t - b.t);
    const legs = [];
    for (let i = 1; i < E.length; i++) {
      const a = E[i - 1], b = E[i];
      const hours = (b.t - a.t) / 3.6e6;
      const dSoc = b.soc - a.soc;
      const km = a.odo != null && b.odo != null && b.odo >= a.odo ? b.odo - a.odo : null;
      const leg = { from: a, to: b, kind: b.state || (km ? 'driving' : 'parked'), hours: round(hours, 2), dSoc: round(dSoc, 1), km: km != null ? round(km, 1) : null, ac: !!b.ac, ambient: b.ambient };
      if (leg.kind === 'driving' && km > 0 && dSoc < 0) {
        leg.whKm = round(((-dSoc / 100) * cfg.usableKwh * 1000) / km, 0);
        leg.kmPerPct = round(km / -dSoc, 2);
      }
      if (leg.kind === 'parked' && hours >= 1) leg.pctPerDay = round((-dSoc / hours) * 24, 2);
      legs.push(leg);
    }
    const drives = legs.filter((l) => l.whKm != null);
    const parks = legs.filter((l) => l.pctPerDay != null);
    const totKm = drives.reduce((a, l) => a + l.km, 0);
    const totPct = drives.reduce((a, l) => a - l.dSoc, 0);
    const avgWhKm = totKm ? round(((totPct / 100) * cfg.usableKwh * 1000) / totKm, 0) : null;
    const grp = (f) => { const d = drives.filter(f); const km = d.reduce((a, l) => a + l.km, 0); const pct = d.reduce((a, l) => a - l.dSoc, 0); return km ? { km: round(km, 0), whKm: round(((pct / 100) * cfg.usableKwh * 1000) / km, 0), n: d.length } : null; };
    const withAc = grp((l) => l.ac), noAc = grp((l) => !l.ac);
    const parkH = parks.reduce((a, l) => a + l.hours, 0);
    const drainPerDay = parkH ? round((parks.reduce((a, l) => a - l.dSoc, 0) / parkH) * 24, 2) : null;
    const reasons = [];
    if (avgWhKm != null) {
      reasons.push({ level: avgWhKm > cfg.refWhKm * 1.15 ? 'watch' : 'good', title: `Average ${avgWhKm} Wh/km → about ${round((cfg.usableKwh * 1000) / avgWhKm, 0)} km from 100% to 0%`, evidence: `${round(totKm, 0)} km over ${drives.length} logged drive(s). Assumes ${cfg.usableKwh} kWh usable.`, advice: null });
      const worst = [...drives].sort((a, b) => b.whKm - a.whKm)[0];
      if (worst && avgWhKm && worst.whKm > avgWhKm * 1.3 && drives.length > 2) reasons.push({ level: 'info', title: `Thirstiest drive: ${worst.whKm} Wh/km`, evidence: `${worst.km} km${worst.ac ? ' with A/C' : ''}${worst.from.note ? ' — ' + worst.from.note : ''}${worst.to.note ? ' — ' + worst.to.note : ''}.`, advice: 'Compare with your notes: speed, traffic, load and A/C use explain most of the difference.' });
    }
    if (withAc && noAc && withAc.n >= 1 && noAc.n >= 1) reasons.push({ level: 'info', title: `A/C drives used ${withAc.whKm} Wh/km vs ${noAc.whKm} Wh/km without`, evidence: `${withAc.km} km with A/C, ${noAc.km} km without.`, advice: null });
    if (drainPerDay != null) reasons.push({ level: drainPerDay > 2 ? 'concern' : drainPerDay > 1 ? 'watch' : 'good', title: `Parked drain ${drainPerDay}% per day`, evidence: `${round(parkH, 0)} h of parking logged.`, advice: drainPerDay > 1 ? 'Unplug any OBD adapter, check accessories, and have the 12 V battery checked. Readings at 1% resolution need ≥ 24 h of parking to be meaningful.' : null });
    const jumps = legs.filter((l) => l.kind === 'parked' && l.hours < 2 && l.dSoc <= -3);
    for (const j of jumps) reasons.push({ level: 'watch', title: `Charge fell ${-j.dSoc} points in ${j.hours} h while parked`, evidence: 'Too fast for normal standby draw.', advice: 'This is often the battery computer correcting its estimate (common on LFP when last full charge was long ago). Charge to 100% and watch whether it repeats.' });
    return { legs, avgWhKm, drainPerDay, withAc, noAc, reasons };
  }

  PP.analysis = { analyzeSession, analyzeLog, fillForward, DEFAULTS, KIND_LABEL, linreg, median };
})(typeof window !== 'undefined' ? window : globalThis);
