/*
 * PackPulse — vehicle profiles: which module to ask, what to ask, how to decode the reply.
 * Decoding is declarative (no eval), so an imported profile can never run code.
 */
(function (root) {
  'use strict';
  const PP = (root.PP = root.PP || {});

  /** Fields a parameter can feed. Units are fixed so the analysis can rely on them. */
  const ROLES = {
    soc: { label: 'State of charge (BMS)', unit: '%' },
    socDisplay: { label: 'State of charge (dashboard)', unit: '%' },
    soh: { label: 'State of health', unit: '%' },
    packV: { label: 'Pack voltage', unit: 'V' },
    packI: { label: 'Pack current (+ = discharge)', unit: 'A' },
    cellMax: { label: 'Highest cell voltage', unit: 'V' },
    cellMin: { label: 'Lowest cell voltage', unit: 'V' },
    cellMaxId: { label: 'Highest cell number', unit: '' },
    cellMinId: { label: 'Lowest cell number', unit: '' },
    cells: { label: 'All cell voltages', unit: 'V' },
    tMax: { label: 'Highest pack temperature', unit: '°C' },
    tMin: { label: 'Lowest pack temperature', unit: '°C' },
    temps: { label: 'All pack temperatures', unit: '°C' },
    speed: { label: 'Vehicle speed', unit: 'km/h' },
    odo: { label: 'Odometer', unit: 'km' },
    aux12V: { label: '12 V system voltage', unit: 'V' },
    ambient: { label: 'Outside temperature', unit: '°C' },
    charging: { label: 'Charging flag', unit: '' },
    remainKwh: { label: 'Energy remaining (BMS)', unit: 'kWh' },
    capacityAh: { label: 'Capacity (BMS)', unit: 'Ah' },
    vin: { label: 'VIN', unit: '' },
  };

  const VARIANTS = {
    'punch-mr': { name: 'Tata Punch.ev — Medium Range (25 kWh)', nominalKwh: 25, chemistry: 'LFP' },
    'punch-lr': { name: 'Tata Punch.ev — Long Range (35 kWh)', nominalKwh: 35, chemistry: 'LFP' },
    custom: { name: 'Other / custom', nominalKwh: 30, chemistry: 'LFP' },
  };

  const genericObd = {
    id: 'generic-obd',
    name: 'Generic OBD-II (standard PIDs)',
    description:
      'Standard, publicly specified OBD-II identifiers. Works on many cars, but EVs often answer only a few of them. ' +
      'Battery detail (cells, temperatures, current) on Tata EVs needs manufacturer identifiers — use Discover to find them.',
    protocol: '6',
    ecus: { obd: { tx: '7DF', rx: '', name: 'Any module (functional address)' } },
    params: [
      { id: 'obd_soc', role: 'soc', ecu: 'obd', cmd: '015B', decode: { type: 'num', start: 0, len: 1, scale: 100 / 255 }, every: 1, verified: true,
        note: 'SAE PID 5B "hybrid/EV battery pack remaining life". Not every EV reports it.' },
      { id: 'obd_speed', role: 'speed', ecu: 'obd', cmd: '010D', decode: { type: 'num', start: 0, len: 1, scale: 1 }, every: 1, verified: true },
      { id: 'obd_12v', role: 'aux12V', ecu: 'obd', cmd: '0142', decode: { type: 'num', start: 0, len: 2, scale: 0.001 }, every: 5, verified: true },
      { id: 'obd_amb', role: 'ambient', ecu: 'obd', cmd: '0146', decode: { type: 'num', start: 0, len: 1, offset: -40 }, every: 10, verified: true },
      { id: 'obd_odo', role: 'odo', ecu: 'obd', cmd: '01A6', decode: { type: 'num', start: 0, len: 4, scale: 0.1 }, every: 10, verified: true },
      { id: 'adapter_v', role: 'aux12V', ecu: 'adapter', cmd: 'ATRV', decode: { type: 'atrv' }, every: 5, verified: true,
        note: 'Voltage at the OBD socket measured by the adapter itself.' },
      { id: 'obd_vin', role: 'vin', ecu: 'obd', cmd: '0902', decode: { type: 'ascii' }, every: 0, verified: true },
    ],
  };

  // Starting point for the user's own car. Identifiers are deliberately empty:
  // no public, verified list exists, so the user fills them in with Discover.
  const punchTemplate = {
    id: 'punch-template',
    name: 'Tata Punch.ev — my calibration (starts empty)',
    description:
      'Standard OBD-II PIDs plus empty slots for battery-module identifiers. The 7E4/7EC address is only a common ' +
      'convention, not confirmed for Tata — use Discover → Find modules to see which addresses your car answers on, ' +
      'then fill each slot from Discover → Compare snapshots.',
    protocol: '6',
    ecus: {
      obd: { tx: '7DF', rx: '', name: 'Any module (functional address)' },
      bms: { tx: '7E4', rx: '7EC', name: 'Battery management (address unconfirmed)', session: '' },
    },
    params: genericObd.params.map((p) => ({ ...p })).concat(
      ['soc', 'soh', 'packV', 'packI', 'cellMax', 'cellMin', 'tMax', 'tMin', 'cells'].map((role) => ({
        id: 'bms_' + role, role, ecu: 'bms', cmd: '', decode: role === 'cells' ? { type: 'array', start: 0, count: 0, size: 2, scale: 0.001 } : { type: 'num', start: 0, len: 1, scale: 1 },
        every: role === 'cells' ? 10 : 1, verified: false, note: 'Empty — fill from Discover.',
      }))
    ),
  };

  // Matches the built-in virtual adapter only. These identifiers are invented for the demo.
  const demoProfile = {
    id: 'demo',
    name: 'Demo car (virtual adapter only)',
    description: 'A made-up car served by the built-in virtual adapter, so every screen can be tried without a car. Its identifiers are fictional.',
    protocol: '6',
    nominalKwh: 30.7,
    cellsInSeries: 96,
    ecus: {
      obd: { tx: '7DF', rx: '', name: 'Any module' },
      bms: { tx: '7E4', rx: '7EC', name: 'Demo battery module' },
    },
    params: [
      { id: 'd_soc', role: 'soc', ecu: 'bms', cmd: '22D001', decode: { type: 'num', start: 0, len: 2, scale: 0.01 }, every: 1, verified: true },
      { id: 'd_soh', role: 'soh', ecu: 'bms', cmd: '22D002', decode: { type: 'num', start: 0, len: 2, scale: 0.01 }, every: 20, verified: true },
      { id: 'd_v', role: 'packV', ecu: 'bms', cmd: '22D003', decode: { type: 'num', start: 0, len: 2, scale: 0.1 }, every: 1, verified: true },
      { id: 'd_i', role: 'packI', ecu: 'bms', cmd: '22D004', decode: { type: 'num', start: 0, len: 2, signed: true, scale: 0.1 }, every: 1, verified: true },
      { id: 'd_cmax', role: 'cellMax', ecu: 'bms', cmd: '22D005', decode: { type: 'num', start: 0, len: 2, scale: 0.001 }, every: 2, verified: true },
      { id: 'd_cmaxid', role: 'cellMaxId', ecu: 'bms', cmd: '22D005', decode: { type: 'num', start: 2, len: 1 }, every: 2, verified: true },
      { id: 'd_cmin', role: 'cellMin', ecu: 'bms', cmd: '22D005', decode: { type: 'num', start: 3, len: 2, scale: 0.001 }, every: 2, verified: true },
      { id: 'd_cminid', role: 'cellMinId', ecu: 'bms', cmd: '22D005', decode: { type: 'num', start: 5, len: 1 }, every: 2, verified: true },
      { id: 'd_temps', role: 'temps', ecu: 'bms', cmd: '22D011', decode: { type: 'array', start: 0, count: 8, size: 1, offset: -40 }, every: 4, verified: true },
      { id: 'd_cells', role: 'cells', ecu: 'bms', cmd: '22D010', decode: { type: 'array', start: 0, count: 96, size: 2, scale: 0.001 }, every: 6, verified: true },
      { id: 'd_chg', role: 'charging', ecu: 'bms', cmd: '22D020', decode: { type: 'num', start: 0, len: 1 }, every: 3, verified: true },
      { id: 'o_speed', role: 'speed', ecu: 'obd', cmd: '010D', decode: { type: 'num', start: 0, len: 1 }, every: 1, verified: true },
      { id: 'o_odo', role: 'odo', ecu: 'obd', cmd: '01A6', decode: { type: 'num', start: 0, len: 4, scale: 0.1 }, every: 5, verified: true },
      { id: 'o_amb', role: 'ambient', ecu: 'obd', cmd: '0146', decode: { type: 'num', start: 0, len: 1, offset: -40 }, every: 10, verified: true },
      { id: 'a_12v', role: 'aux12V', ecu: 'adapter', cmd: 'ATRV', decode: { type: 'atrv' }, every: 5, verified: true },
      { id: 'o_vin', role: 'vin', ecu: 'obd', cmd: '0902', decode: { type: 'ascii' }, every: 0, verified: true },
    ],
  };

  /* ------------------------------------------------------------------ *
   * Decoding
   * ------------------------------------------------------------------ */
  function readInt(bytes, start, len, signed, endian) {
    if (start + len > bytes.length) return null;
    let v = 0;
    for (let i = 0; i < len; i++) {
      const b = endian === 'le' ? bytes[start + len - 1 - i] : bytes[start + i];
      v = v * 256 + b;
    }
    if (signed && v >= Math.pow(2, 8 * len - 1)) v -= Math.pow(2, 8 * len);
    return v;
  }

  function decode(spec, payload, rawText) {
    const d = spec || { type: 'num', start: 0, len: 1 };
    const scale = d.scale == null ? 1 : Number(d.scale);
    const offset = Number(d.offset || 0);
    switch (d.type) {
      case 'atrv': {
        const m = /([0-9]+(?:\.[0-9]+)?)\s*V/i.exec(rawText || '');
        return m ? parseFloat(m[1]) : null;
      }
      case 'ascii':
        return String.fromCharCode(...payload.filter((b) => b >= 0x20 && b < 0x7f)).trim() || null;
      case 'bit': {
        const b = payload[d.start || 0];
        return b == null ? null : (b >> (d.bit || 0)) & 1;
      }
      case 'array': {
        const out = [];
        const size = d.size || 1;
        const count = d.count || Math.floor((payload.length - (d.start || 0)) / size);
        for (let i = 0; i < count; i++) {
          const v = readInt(payload, (d.start || 0) + i * size, size, !!d.signed, d.endian);
          if (v == null) break;
          out.push(v * scale + offset);
        }
        return out.length ? out : null;
      }
      default: {
        const v = readInt(payload, d.start || 0, d.len || 1, !!d.signed, d.endian);
        return v == null ? null : v * scale + offset;
      }
    }
  }

  /** Fill in values that follow from others (cell extremes from the cell list, power, spread). */
  function derive(s) {
    if (Array.isArray(s.cells) && s.cells.length) {
      let hi = -Infinity, lo = Infinity, hiI = 0, loI = 0;
      s.cells.forEach((v, i) => {
        if (v > hi) { hi = v; hiI = i + 1; }
        if (v < lo) { lo = v; loI = i + 1; }
      });
      if (s.cellMax == null) { s.cellMax = hi; s.cellMaxId = hiI; }
      if (s.cellMin == null) { s.cellMin = lo; s.cellMinId = loI; }
    }
    if (Array.isArray(s.temps) && s.temps.length) {
      if (s.tMax == null) s.tMax = Math.max(...s.temps);
      if (s.tMin == null) s.tMin = Math.min(...s.temps);
    }
    if (s.packV != null && s.packI != null) s.powerKw = (s.packV * s.packI) / 1000;
    if (s.cellMax != null && s.cellMin != null) s.cellDeltaMv = (s.cellMax - s.cellMin) * 1000;
    return s;
  }

  /** Validate a profile someone pasted or imported. Returns a list of problems (empty = fine). */
  function validateProfile(p) {
    const errs = [];
    if (!p || typeof p !== 'object') return ['not a JSON object'];
    if (!p.id || !/^[a-z0-9_-]{2,40}$/i.test(p.id)) errs.push('id must be 2–40 letters, digits, - or _');
    if (!p.name) errs.push('name is missing');
    if (!p.ecus || typeof p.ecus !== 'object') errs.push('ecus is missing');
    if (!Array.isArray(p.params)) errs.push('params must be a list');
    else
      p.params.forEach((x, i) => {
        if (!ROLES[x.role]) errs.push(`param ${i + 1}: unknown role "${x.role}"`);
        if (x.cmd) {
          const why = PP.safetyCheck(x.cmd);
          if (why) errs.push(`param ${i + 1} (${x.cmd}): ${why}`);
        }
        if (x.ecu !== 'adapter' && p.ecus && !p.ecus[x.ecu]) errs.push(`param ${i + 1}: unknown ecu "${x.ecu}"`);
      });
    return errs;
  }

  /* ------------------------------------------------------------------ *
   * Poller: asks for each parameter on its own cadence and builds samples.
   * ------------------------------------------------------------------ */
  class Poller {
    constructor(elm, profile, opts) {
      this.elm = elm;
      this.profile = profile;
      this.onSample = (opts && opts.onSample) || (() => {});
      this.onStatus = (opts && opts.onStatus) || (() => {});
      this.running = false;
      this.cycle = 0;
      this.dead = new Map(); // cmd -> consecutive failures
      this.last = {};
      this.status = {}; // param id -> {ok, reason, value}
    }

    async readOnce(param) {
      const p = this.profile;
      if (param.ecu === 'adapter') {
        const raw = await this.elm.send(param.cmd, 2000);
        return { ok: true, value: decode(param.decode, [], raw) };
      }
      const ecu = p.ecus[param.ecu] || {};
      const res = await this.elm.request(param.cmd, ecu, param.timeoutMs || 2500);
      if (!res.ok) return { ok: false, reason: res.reason };
      const v = decode(param.decode, res.payload, res.raw);
      return v == null ? { ok: false, reason: 'reply too short for the decode rule' } : { ok: true, value: v };
    }

    async tick() {
      const sample = { t: this.elm.now() };
      const cache = new Map(); // one request per command per tick, shared by params decoding the same reply
      for (const param of this.profile.params) {
        if (!param.cmd) continue;
        const due = param.every === 0 ? this.cycle === 0 : this.cycle % (param.every || 1) === 0;
        if (!due) continue;
        const fails = this.dead.get(param.cmd) || 0;
        if (fails >= 3 && this.cycle % 30 !== 0) continue; // back off silent identifiers
        let res;
        try {
          if (param.ecu !== 'adapter' && cache.has(param.cmd)) {
            const r = cache.get(param.cmd);
            res = r.ok ? { ok: true, value: decode(param.decode, r.payload, r.raw) } : r;
          } else if (param.ecu !== 'adapter') {
            const ecu = this.profile.ecus[param.ecu] || {};
            const r = await this.elm.request(param.cmd, ecu, param.timeoutMs || 2500);
            cache.set(param.cmd, r);
            res = r.ok ? { ok: true, value: decode(param.decode, r.payload, r.raw) } : r;
          } else res = await this.readOnce(param);
        } catch (e) {
          res = { ok: false, reason: e.message };
        }
        if (res.ok && res.value != null) {
          this.dead.set(param.cmd, 0);
          if (sample[param.role] == null) sample[param.role] = res.value;
          this.status[param.id] = { ok: true, value: res.value, at: sample.t };
        } else {
          this.dead.set(param.cmd, fails + 1);
          this.status[param.id] = { ok: false, reason: res.reason || 'no value', at: sample.t };
        }
        if (!this.running) break;
      }
      this.cycle++;
      derive(sample);
      this.onStatus(this.status);
      return sample;
    }

    async start(intervalMs) {
      this.running = true;
      this.cycle = 0;
      while (this.running) {
        const began = Date.now();
        const s = await this.tick();
        if (!this.running) break;
        this.onSample(s);
        const wait = Math.max(50, (intervalMs || 1000) - (Date.now() - began));
        await new Promise((r) => setTimeout(r, wait));
      }
    }

    stop() {
      this.running = false;
    }
  }

  PP.ROLES = ROLES;
  PP.VARIANTS = VARIANTS;
  PP.BUILTIN_PROFILES = [punchTemplate, genericObd, demoProfile];
  PP.decode = decode;
  PP.derive = derive;
  PP.validateProfile = validateProfile;
  PP.Poller = Poller;
})(typeof window !== 'undefined' ? window : globalThis);
