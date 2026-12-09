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
    const b = (s1y * s22 - s2y * s12) / det, c = (s2y * s11 - s1y * s12) / det;
    return { a: my - b * m1 - c * m2, b, c };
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
    out.cellCheck = cellDiagnosis(S, out, cfg);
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
    // cat: 'cell' = about individual cells (shown in the cell section), 'usage' = how the car was used, 'pack' = whole-battery health
    let cat = 'cell';
    const add = (level, title, evidence, advice) => R.push({ level, title, evidence, advice, cat });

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

    cat = 'usage';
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

    cat = 'pack';
    const b = o.balance;
    if (b) {
      const ref = b.endsMv != null ? b.endsMv : b.restMv;
      const where = b.endsMv != null ? 'near empty/full' : b.atRest ? 'at rest' : 'under load (less reliable)';
      if (ref > 80) add('concern', `Cells are far apart: ${ref} mV spread ${where}`, `Highest spread seen: ${b.maxMv} mV.`, 'The weakest cell limits the whole pack, so usable range shrinks and the charge reading can fall quickly near empty. Ask for a balancing check and cell-level test.');
      else if (ref > 40) add('watch', `Cell spread ${ref} mV ${where}`, `Highest spread seen: ${b.maxMv} mV.`, 'Moderate. A full charge that is allowed to finish (balancing happens at the top) often narrows it. Re-check in a few weeks.');
      else add('good', `Cells are well matched (${ref} mV ${where})`, b.endsMv == null && cfg.chemistry !== 'NMC' ? 'On LFP, spread hides in the middle of the charge range; a reading near empty or full is more telling.' : `Highest spread seen: ${b.maxMv} mV.`, null);
      cat = 'cell';
      if (b.lowestCell && b.lowestCell.share >= 60) add(b.growsAtLowSoc ? 'watch' : 'info', `Cell ${b.lowestCell.id} is usually the lowest (${b.lowestCell.share}% of the time under load)`,
        b.growsAtLowSoc ? 'And the spread grows as the charge falls — the pattern of a cell with less capacity than the rest.' : 'The spread does not clearly grow with falling charge.',
        b.growsAtLowSoc ? 'A low-capacity cell makes the pack hit "empty" early. Mention the cell number at service.' : null);
      for (const lc of b.lowCapacityCells || []) add('watch', `Cell ${lc.id} falls behind as the charge drops`, `It loses about ${lc.mvPer10pts} mV more than a typical cell for every 10 points of charge used — the pattern of a cell with less capacity.`, 'A low-capacity cell makes the pack reach "empty" early and often triggers the battery computer to pull the charge reading down. Mention the cell number at service.');
      for (const hc of b.highResistanceCells || []) add('watch', `Cell ${hc.id} sags more than the others under load`, `About ${hc.extraMohm} mΩ more resistance than a typical cell.`, 'High resistance shows up as early voltage sag and heat. Mention the cell number at service.');
      cat = 'pack';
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
    const cc = o.cellCheck;
    if (cc) rows.unshift({ key: 'cells', label: 'Damaged cells', value: cc.mode === 'none' ? '—' : cc.cells.length ? cc.cells.map((c) => '#' + c.id).join(', ') : 'none found',
      source: cc.mode === 'full' ? `checked cell by cell (${cc.coverage.nCells} cells)` : cc.mode === 'extremes' ? 'from highest/lowest cell only' : 'needs cell voltages',
      level: cc.verdict.level });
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

  /* ------------------------------------------------------------------ *
   * Cell diagnosis: is any individual cell damaged, and did a damaged
   * cell cause the charge to drop?
   *   low capacity   — the cell falls further behind the others as the charge drops
   *   high resistance — the cell sags more than the others under load
   *   sits low at rest — imbalance or self-discharge
   * With the full cell list each cell is judged on its own; with only the
   * highest/lowest cell values a suspect can be named but not confirmed.
   * ------------------------------------------------------------------ */
  function cellDiagnosis(S, o, cfg) {
    const res = { mode: 'none', cells: [], drops: [], coverage: {}, verdict: null };
    const socs = S.map((s) => s.soc).filter((v) => v != null);
    const Is = S.map((s) => s.packI).filter((v) => v != null);
    res.coverage = {
      socMin: socs.length ? round(Math.min(...socs), 1) : null,
      socMax: socs.length ? round(Math.max(...socs), 1) : null,
      loadRangeA: Is.length ? round(Math.max(...Is) - Math.min(...Is), 0) : null,
    };
    const rows = S.filter((s) => Array.isArray(s.cells) && s.cells.length > 4 && s.packI != null && s.soc != null);
    const n = rows.length ? rows[0].cells.length : 0;
    const full = rows.filter((s) => s.cells.length === n);
    const typicalCellR = o.resistance && cfg.cellsInSeries ? o.resistance.packMohm / cfg.cellsInSeries : null;

    if (full.length >= 10) {
      res.mode = 'full';
      res.coverage.nCells = n;
      const dev = full.map((s) => { const m = s.cells.reduce((a, b) => a + b, 0) / n; return s.cells.map((v) => (v - m) * 1000); });
      const socList = full.map((s) => s.soc), iList = full.map((s) => s.packI);
      const socSpan = Math.max(...socList) - Math.min(...socList);
      const restIdx = full.map((s, i) => (Math.abs(s.packI) < 5 ? i : -1)).filter((i) => i >= 0);
      // Offset with no load, taken at the highest charge seen: a low-capacity cell barely differs
      // there, so this isolates imbalance / self-discharge from a capacity fault.
      const refSoc = Math.min(Math.max(...socList), 80);
      const B = [], C = [], R = [];
      for (let c = 0; c < n; c++) {
        const f = fit2(iList, socList, dev.map((d) => d[c]));
        B.push(f ? f.b : 0);
        C.push(f ? f.c : 0);
        R.push(f ? f.a + f.c * refSoc : 0);
      }
      res._loadSag = B.map((b) => b - median(B)); // per-cell extra mV per A, used to judge drops fairly
      const spread = (arr) => { const med = median(arr); return { med, mad: median(arr.map((x) => Math.abs(x - med))) || 1e-6 }; };
      const sb = spread(B), sc = spread(C), sr = spread(R);
      const lowSocRow = full.reduce((a, s, i) => (s.soc < full[a].soc ? i : a), 0);
      for (let c = 0; c < n; c++) {
        const issues = [];
        const extraR = -(B[c] - sb.med); // mΩ (mV per A)
        if (res.coverage.loadRangeA >= 30 && extraR / sb.mad > 6 && extraR > 0.2) {
          const bad = extraR > 0.5 || (typicalCellR && extraR / typicalCellR > 0.6);
          issues.push({ type: 'resistance', level: bad ? 'concern' : 'watch', value: round(extraR, 2),
            amount: `+${round(extraR, 2)} mΩ${typicalCellR ? ` (${round((extraR / typicalCellR) * 100, 0)}% above a typical cell)` : ''}`,
            effect: 'Sags more than the others when you accelerate. Under heavy load it hits its low-voltage limit first, which can make the car cut power or pull the charge reading down.' });
        }
        const fall = (C[c] - sc.med) * 10; // extra mV lost per 10 points of charge used
        if (socSpan >= 10 && fall / (sc.mad * 10) > 6 && fall > 1) {
          issues.push({ type: 'capacity', level: fall > 4 ? 'concern' : 'watch', value: round(fall, 1),
            amount: `falls ${round(fall, 1)} mV further behind per 10 points of charge used` + (full[lowSocRow].soc < 40 && dev[lowSocRow][c] < 0 ? `; ${round(-dev[lowSocRow][c], 0)} mV below average at ${round(full[lowSocRow].soc, 0)}% charge` : ''),
            effect: 'Holds less charge than the others, so it reaches "empty" first. The car has to stop at that cell\'s limit, so usable range shrinks and the charge reading drops faster near the bottom.' });
        }
        const low = -(R[c] - sr.med);
        if (restIdx.length >= 5 && low / sr.mad > 6 && low > 15) {
          issues.push({ type: 'rest', level: low > 40 ? 'concern' : 'watch', value: round(low, 0),
            amount: `${round(low, 0)} mV below the typical cell with no load (at ${round(refSoc, 0)}% charge)`,
            effect: 'Sits lower than its neighbours even at rest: out of balance, or losing charge on its own (self-discharge). If the gap grows from week to week, the cell is self-discharging.' });
        }
        if (issues.length) {
          const level = issues.some((x) => x.level === 'concern') ? 'concern' : 'watch';
          res.cells.push({ id: c + 1, level, issues });
        }
      }
      res.cells.sort((a, b) => (a.level === b.level ? a.id - b.id : a.level === 'concern' ? -1 : 1));
      res.series = res.cells.slice(0, 3).map((cl) => ({ id: cl.id, points: full.map((s, i) => [s.t, dev[i][cl.id - 1]]) }));
    } else if (S.some((s) => s.cellMinId != null && s.cellDeltaMv != null)) {
      // Only the highest/lowest cell are known: name a suspect from which cell keeps being lowest.
      res.mode = 'extremes';
      const X = S.filter((s) => s.cellMinId != null && s.cellDeltaMv != null);
      const tally = (arr) => { const t = {}; arr.forEach((s) => (t[s.cellMinId] = (t[s.cellMinId] || 0) + 1)); const top = Object.entries(t).sort((a, b) => b[1] - a[1])[0]; return top ? { id: +top[0], share: top[1] / arr.length, n: arr.length } : null; };
      const atRest = tally(X.filter((s) => s.packI != null && Math.abs(s.packI) < 5));
      const loaded = tally(X.filter((s) => s.packI != null && s.packI > 20));
      // Capacity pattern: the same cell is lowest with no load, and its gap widens as the charge falls.
      const restS = X.filter((s) => s.packI != null && Math.abs(s.packI) < 5 && s.soc != null && atRest && s.cellMinId === atRest.id);
      const capFit = restS.length >= 5 ? linreg(restS.map((s) => s.soc), restS.map((s) => s.cellDeltaMv)) : null;
      const socSpanRest = restS.length ? Math.max(...restS.map((s) => s.soc)) - Math.min(...restS.map((s) => s.soc)) : 0;
      if (atRest && atRest.n >= 5 && atRest.share >= 0.6 && capFit && socSpanRest >= 10 && capFit.slope < -0.4) {
        res.cells.push({ id: atRest.id, level: 'watch', suspected: true, issues: [{ type: 'capacity', level: 'watch', value: round(-capFit.slope * 10, 1),
          amount: `lowest cell ${round(atRest.share * 100, 0)}% of the time with no load; its gap widens ${round(-capFit.slope * 10, 1)} mV per 10 points of charge used`,
          effect: 'Pattern of a cell with less capacity: it reaches "empty" first and pulls the charge reading down near the bottom. Map the full cell list to confirm.' }] });
      }
      // Resistance pattern: a cell that becomes the lowest only under load, with a clearly larger spread then.
      const restMed = median(X.filter((s) => s.packI != null && Math.abs(s.packI) < 5).map((s) => s.cellDeltaMv));
      const loadMed = median(X.filter((s) => s.packI != null && s.packI > 20).map((s) => s.cellDeltaMv));
      if (loaded && loaded.n >= 5 && loaded.share >= 0.6 && (!atRest || loaded.id !== atRest.id) && restMed != null && loadMed != null && loadMed - restMed > 15) {
        res.cells.push({ id: loaded.id, level: 'watch', suspected: true, issues: [{ type: 'resistance', level: 'watch', value: round(loadMed - restMed, 0),
          amount: `lowest cell ${round(loaded.share * 100, 0)}% of the time under load (but not at rest); spread ${round(loadMed, 0)} mV under load vs ${round(restMed, 0)} mV at rest`,
          effect: 'Pattern of a high-resistance cell: it sags first when you accelerate. Map the full cell list to confirm.' }] });
      }
    }

    // Link each sudden charge drop to the cell that was lowest when it happened.
    const flagged = new Map(res.cells.map((c) => [c.id, c]));
    for (const e of (o.events || []).filter((x) => x.kind === 'drop')) {
      let win = S.filter((s) => s.t >= e.t0 - 60e3 && s.t <= e.t1 + 10e3);
      // With the full cell list, judge only from samples that carry it (they can be load-corrected);
      // widen the window a little if the list is read only every few cycles.
      if (res.mode === 'full') {
        let wl = win.filter((s) => Array.isArray(s.cells) && s.cells.length);
        if (wl.length < 2) wl = S.filter((s) => s.t >= e.t0 - 180e3 && s.t <= e.t1 + 60e3 && Array.isArray(s.cells) && s.cells.length);
        if (wl.length) win = wl;
      } else if (res.mode === 'extremes') {
        // Without the full list a sag under load can't be corrected, so use the no-load moments nearest the drop.
        const near = S.filter((s) => Math.abs(s.t - e.t1) <= 15 * 60e3 && s.packI != null && Math.abs(s.packI) < 5 && s.cellMinId != null);
        if (near.length >= 2) win = near;
      }
      const ids = {};
      let gap = null, vmin = null;
      for (const s of win) {
        let id = s.cellMinId, g = s.cellDeltaMv;
        if (Array.isArray(s.cells) && s.cells.length) {
          // Remove each cell's own extra sag under the present current, so a high-resistance
          // cell dipping under load is not mistaken for the cell that ran out of charge.
          const m = s.cells.reduce((a, b) => a + b, 0) / s.cells.length;
          const adj = s.cells.map((v, k) => (v - m) * 1000 - (res._loadSag && s.packI != null ? (res._loadSag[k] || 0) * s.packI : 0));
          const lo = Math.min(...adj);
          id = adj.indexOf(lo) + 1;
          g = -lo;
        }
        if (id != null) ids[id] = (ids[id] || 0) + 1;
        if (g != null) gap = gap == null ? g : Math.max(gap, g);
        if (s.cellMin != null) vmin = vmin == null ? s.cellMin : Math.min(vmin, s.cellMin);
      }
      const top = Object.entries(ids).sort((a, b) => b[1] - a[1])[0];
      const cellId = top ? +top[0] : null;
      const known = cellId != null && flagged.get(cellId);
      let cause, level;
      if (known && known.issues.some((x) => x.type === 'capacity' || x.type === 'rest')) {
        level = known.suspected ? 'watch' : 'concern';
        cause = `${known.suspected ? 'Probably' : 'Most likely'} caused by cell ${cellId}: it was the lowest cell${gap != null ? `, ${round(gap, 0)} mV below the ${res.mode === 'full' ? 'average' : 'highest'}` : ''}${vmin != null ? ` (${round(vmin, 3)} V)` : ''}, and it is ${known.suspected ? 'the suspected' : 'flagged above as a'} low-capacity cell. The battery computer re-estimated the charge from that weak cell.`;
      } else if (known) {
        level = 'watch';
        cause = `Cell ${cellId} was the lowest cell when it happened${gap != null ? ` (${round(gap, 0)} mV below)` : ''} and is flagged for high resistance — it may have dipped under load and triggered the correction.`;
      } else if (cellId != null && gap != null && gap > 50) {
        level = 'watch';
        cause = `Cell ${cellId} was ${round(gap, 0)} mV below the ${res.mode === 'full' ? 'average' : 'highest'} at the time. That is a large gap, but this session alone does not show a lasting fault in it — record another session that goes as low to check.`;
      } else if (cellId != null) {
        level = 'good';
        cause = 'No single cell stood out at the time (all cells close together), so this looks like the battery computer\'s normal re-estimate on a flat LFP voltage curve, not a damaged cell.';
      } else {
        level = 'na';
        cause = 'No cell readings were available at that moment, so the cause cannot be tied to a cell.';
      }
      res.drops.push({ ...e, cellId, gapMv: gap != null ? round(gap, 0) : null, vmin, level, cause });
    }

    // Overall verdict
    const damaged = res.cells.filter((c) => c.level === 'concern');
    const watch = res.cells.filter((c) => c.level === 'watch');
    const kinds = (c) => c.issues.map((x) => ({ capacity: 'low capacity', resistance: 'high resistance', rest: 'sits low at rest' }[x.type])).join(' + ');
    const lowEnough = res.coverage.socMin != null && res.coverage.socMin <= (cfg.chemistry === 'NMC' ? 40 : 30);
    const linked = res.drops.filter((d) => d.level === 'concern');
    if (res.mode === 'none') {
      res.verdict = { level: 'na', title: 'No cell data in this recording', text: 'Cell checks need cell voltages. Map at least "highest cell" and "lowest cell" (with their cell numbers) — or better, the full cell list — on the Discover tab, then record again.' };
    } else if (damaged.length) {
      res.verdict = { level: 'concern', title: `${damaged.length === 1 ? 'Cell' : 'Cells'} ${damaged.map((c) => c.id).join(', ')} ${damaged.length === 1 ? 'looks' : 'look'} damaged`,
        text: damaged.map((c) => `Cell ${c.id}: ${kinds(c)}.`).join(' ') + (linked.length ? ` ${linked.length === 1 ? 'The sudden charge drop' : `${linked.length} sudden charge drops`} in this recording ${linked.length === 1 ? 'was' : 'were'} caused by a damaged cell.` : '') + ' Show the cell numbers to the service centre and ask for a cell-level test.' };
    } else if (watch.length) {
      res.verdict = { level: 'watch', title: `${watch.length === 1 ? 'Cell' : 'Cells'} ${watch.map((c) => c.id).join(', ')} ${watch.some((c) => c.suspected) ? 'suspected' : 'showing early signs'}`,
        text: watch.map((c) => `Cell ${c.id}: ${kinds(c)}.`).join(' ') + (res.drops.some((d) => d.level === 'watch' && flagged.has(d.cellId)) ? ' A sudden charge drop in this recording points to one of these cells.' : '') + ' Not yet clearly damaged. Record again in a few weeks (ideally down to ~20% charge) and see whether it gets worse.' };
    } else {
      res.verdict = { level: 'good', title: 'No damaged cell found',
        text: (res.mode === 'extremes' ? 'No cell is consistently the weakest. With only highest/lowest cell values a fault can hide; mapping the full cell list gives a cell-by-cell check. ' : 'Every cell behaves like the others under load and as the charge falls. ') +
          (lowEnough ? '' : `This recording only went down to ${res.coverage.socMin}% charge. Weak ${cfg.chemistry === 'NMC' ? '' : 'LFP '}cells show up mainly below ~${cfg.chemistry === 'NMC' ? 40 : 30}%, so record a drive that goes lower to be sure.`) };
    }
    res.coverage.lowEnough = lowEnough;
    delete res._loadSag;
    return res;
  }

  PP.analysis = { analyzeSession, cellDiagnosis, analyzeLog, fillForward, DEFAULTS, KIND_LABEL, linreg, median };
})(typeof window !== 'undefined' ? window : globalThis);
