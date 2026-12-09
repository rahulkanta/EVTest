/*
 * PackPulse — virtual ELM327 adapter attached to a simulated, made-up electric car.
 * It lets every screen be tried without a car. Time runs faster than real life
 * (default 20x) so a drive → park → fast-charge cycle plays out in about 7 minutes.
 * Built-in quirks to find: one weak-capacity cell, one high-resistance cell, and a
 * BMS that over-reports charge until the pack nears empty, then corrects in one step.
 */
(function (root) {
  'use strict';
  const PP = (root.PP = root.PP || {});

  // LFP open-circuit voltage curve (generic textbook shape): [SOC %, volts]
  const OCV = [[0, 2.9], [3, 3.05], [8, 3.17], [15, 3.22], [25, 3.255], [40, 3.28], [60, 3.30], [70, 3.315],
    [80, 3.33], [90, 3.34], [96, 3.37], [99, 3.45], [100, 3.55]];
  function ocv(soc) {
    const s = Math.max(0, Math.min(100, soc));
    for (let i = 1; i < OCV.length; i++) {
      if (s <= OCV[i][0]) {
        const [s0, v0] = OCV[i - 1], [s1, v1] = OCV[i];
        return v0 + ((v1 - v0) * (s - s0)) / (s1 - s0);
      }
    }
    return OCV[OCV.length - 1][1];
  }

  // Scenario, in simulated seconds. Loops.
  const PHASES = [
    { until: 1200, kind: 'city' },
    { until: 2100, kind: 'highway' },
    { until: 2400, kind: 'idle-ac' },
    { until: 6000, kind: 'asleep' },
    { until: 7200, kind: 'dc-charge' },
    { until: 7800, kind: 'asleep' },
  ];
  const LOOP = PHASES[PHASES.length - 1].until;

  class VirtualCar {
    constructor(seed, opts) {
      const faults = !(opts && opts.faults === false);
      let x = seed || 7;
      this.rand = () => ((x = (x * 16807) % 2147483647) / 2147483647);
      this.n = 96;
      this.capAh = 100 * 0.91; // pack has lost ~9 %
      this.soc = 38; // true state of charge
      this.bias = 4; // BMS over-reports by this much until it re-anchors
      this.odo = 18234.2;
      this.speed = 0;
      this.current = 0;
      this.ambient = 31;
      this.t = 0;
      this.temps = new Array(8).fill(30).map((v, i) => v + (i % 3) * 0.6);
      this.relCap = new Array(this.n).fill(1).map(() => 1 + (this.rand() - 0.5) * 0.01);
      if (faults) this.relCap[36] = 0.93; // cell 37: weak capacity
      this.offset = new Array(this.n).fill(0).map(() => (this.rand() - 0.5) * 0.6);
      this.res = new Array(this.n).fill(0.0008).map((r) => r * (0.9 + this.rand() * 0.2));
      if (faults) this.res[60] = 0.0017; // cell 61: high resistance
    }
    phase() {
      const p = this.t % LOOP;
      return PHASES.find((ph) => p < ph.until).kind;
    }
    step(dt) {
      const kind = this.phase();
      const prevSpeed = this.speed;
      let target = 0;
      const tt = this.t;
      if (kind === 'city') target = Math.max(0, 28 + 22 * Math.sin(tt / 40) + 8 * Math.sin(tt / 7.3) + (Math.sin(tt / 95) > 0.85 ? -60 : 0));
      if (kind === 'highway') target = 88 + 10 * Math.sin(tt / 60) + 4 * Math.sin(tt / 11);
      this.speed += Math.max(-3, Math.min(2, target - this.speed)) * Math.min(1, dt);
      this.speed = Math.max(0, this.speed);
      const v = this.speed / 3.6;
      const a = (this.speed - prevSpeed) / 3.6 / dt;
      let kw = 0;
      if (kind === 'city' || kind === 'highway') {
        const wheel = (0.5 * 1.2 * 0.75 * v * v * v + 0.011 * 1450 * 9.81 * v + 1450 * a * v) / 1000;
        kw = wheel > 0 ? wheel / 0.88 : wheel * 0.6; // regen recovers ~60 %
        kw += 1.1; // air-conditioning and electronics
      } else if (kind === 'idle-ac') kw = 1.6;
      else if (kind === 'asleep') kw = 0.06;
      else if (kind === 'dc-charge') kw = this.soc < 80 ? -25 : -25 * Math.max(0.15, (100 - this.soc) / 20);
      if (kind === 'dc-charge' && this.soc >= 99.5) kw = 0;
      const packV = this.packVoltage(0);
      this.current = (kw * 1000) / packV;
      this.soc -= ((this.current * dt) / 3600 / this.capAh) * 100;
      this.soc = Math.max(0.5, Math.min(100, this.soc));
      this.odo += (v * dt) / 1000;
      // BMS estimate error collapses when the low-voltage knee exposes it.
      if (this.soc < 25 && this.bias > 0) this.bias = Math.max(0, this.bias - dt * 0.15);
      // Temperatures: I²R heating, cooling towards ambient (+ active cooling during DC charge).
      const heat = (this.current * this.current * 0.077) / 1000; // kW into the pack
      this.temps = this.temps.map((T, i) => {
        const cool = kind === 'dc-charge' && T > 33 ? 0.02 : 0;
        return T + dt * (heat * (0.9 + 0.05 * i) * 0.06 - (T - this.ambient) * 0.0004 - cool * (T - 30));
      });
      this.t += dt;
    }
    cellVoltages() {
      return this.relCap.map((rc, i) => {
        const cs = 100 - (100 - this.soc) / rc + this.offset[i];
        return ocv(cs) - this.current * this.res[i];
      });
    }
    packVoltage() {
      return this.cellVoltages().reduce((a, b) => a + b, 0);
    }
    awake() {
      return this.phase() !== 'asleep';
    }
  }

  function u16(v) {
    v = Math.round(v) & 0xffff;
    return [v >> 8, v & 0xff];
  }
  function hex2(b) {
    return b.toString(16).toUpperCase().padStart(2, '0');
  }
  function frames(header, payload) {
    const lines = [];
    const pad = (arr) => arr.concat(new Array(8 - arr.length).fill(0xaa)).slice(0, 8);
    if (payload.length <= 7) lines.push(pad([payload.length, ...payload]));
    else {
      lines.push(pad([0x10 | (payload.length >> 8), payload.length & 0xff, ...payload.slice(0, 6)]));
      for (let i = 6, seq = 1; i < payload.length; i += 7, seq++) lines.push(pad([0x20 | (seq & 0xf), ...payload.slice(i, i + 7)]));
    }
    return lines.map((l) => header + ' ' + l.map(hex2).join(' ')).join('\r');
  }

  class VirtualTransport {
    constructor(opts) {
      this.speedup = (opts && opts.speedup) || 20;
      this.name = `Virtual adapter (demo car, ${this.speedup}x time)`;
      this.car = new VirtualCar(opts && opts.seed, opts);
      this.cb = () => {};
      this.header = '7DF';
      this.realStart = Date.now();
      this.simStart = Date.parse('2026-12-01T08:00:00+05:30');
      this.lastReal = Date.now();
      this.onDisconnect = () => {};
      this.log = [];
    }
    static supported() {
      return true;
    }
    onData(cb) {
      this.cb = cb;
    }
    async connect() {}
    async disconnect() {}
    now() {
      return this.simStart + this.car.t * 1000;
    }
    advance() {
      const real = Date.now();
      let dt = ((real - this.lastReal) / 1000) * this.speedup;
      this.lastReal = real;
      while (dt > 0) {
        const s = Math.min(1, dt);
        this.car.step(s);
        dt -= s;
      }
    }
    write(text) {
      const cmd = text.replace(/[\r\n\s]/g, '').toUpperCase();
      this.advance();
      const reply = this.answer(cmd);
      setTimeout(() => this.cb(reply + '\r\r>'), 15 + Math.random() * 20);
    }
    answer(cmd) {
      if (cmd.startsWith('AT')) {
        if (cmd === 'ATZ' || cmd === 'ATWS' || cmd === 'ATI') return 'ELM327 v1.5 (PackPulse virtual)';
        if (cmd === 'ATRV') return (this.car.awake() ? 13.9 + Math.random() * 0.1 : 12.45 + Math.random() * 0.05).toFixed(1) + 'V';
        if (cmd === 'ATDPN') return 'A6';
        if (cmd.startsWith('ATSH')) this.header = cmd.slice(4);
        return 'OK';
      }
      const c = this.car;
      const req = cmd.match(/../g).map((h) => parseInt(h, 16));
      const toEngine = this.header === '7DF' || this.header === '7E0';
      const toBms = this.header === '7E4';
      if (toEngine && req[0] === 0x01) {
        const pid = req[1];
        const map = {
          0x00: [0x00, 0x18, 0x00, 0x01], // 0D, 0? minimal set + continuation
          0x0d: [Math.round(c.speed)],
          0x46: [Math.round(c.ambient + 40)],
          0x42: u16((c.awake() ? 13.9 : 12.45) * 1000),
          0xa6: (() => { const v = Math.round(c.odo * 10); return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]; })(),
        };
        if (map[pid]) return frames('7E8', [0x41, pid, ...map[pid]]);
        return 'NO DATA';
      }
      if (toEngine && req[0] === 0x09 && req[1] === 0x02) {
        return frames('7E8', [0x49, 0x02, 0x01, ...'PPDEMO0EV00000001'.split('').map((ch) => ch.charCodeAt(0))]);
      }
      if (toEngine && (req[0] === 0x03 || req[0] === 0x07)) return frames('7E8', [req[0] + 0x40, 0x00]);
      if (req[0] === 0x3e) return toBms || toEngine ? frames(toBms ? '7EC' : '7E8', [0x7e, 0x00]) : 'NO DATA';
      if (req[0] === 0x10) return toBms || toEngine ? frames(toBms ? '7EC' : '7E8', [0x50, req[1], 0x00, 0x32, 0x01, 0xf4]) : 'NO DATA';
      if (toBms && req[0] === 0x22) {
        const did = (req[1] << 8) | req[2];
        const cells = c.cellVoltages();
        let max = -1, min = 9, maxI = 0, minI = 0;
        cells.forEach((v, i) => { if (v > max) { max = v; maxI = i + 1; } if (v < min) { min = v; minI = i + 1; } });
        const temp = (T) => Math.round(T + 40);
        const data = {
          0xd001: () => u16((c.soc + c.bias) * 100),
          0xd002: () => u16(91.0 * 100),
          0xd003: () => u16(c.packVoltage() * 10),
          0xd004: () => u16(c.current * 10),
          0xd005: () => [...u16(max * 1000), maxI, ...u16(min * 1000), minI],
          0xd010: () => cells.flatMap((v) => u16(v * 1000)),
          0xd011: () => c.temps.map(temp),
          0xd020: () => [c.current < -1 ? 1 : 0],
          0xd030: () => [0x01, 0x07, 0x22], // software version (decoy for Discover)
          0xd031: () => u16(c.capAh * 10),
          0xf190: () => 'PPDEMO0EV00000001'.split('').map((ch) => ch.charCodeAt(0)),
        }[did];
        if (!data) return frames('7EC', [0x7f, 0x22, 0x31]);
        return frames('7EC', [0x62, req[1], req[2], ...data()]);
      }
      if (req[0] === 0x22 && toEngine) return frames('7E8', [0x7f, 0x22, 0x31]);
      if (req[0] === 0x19 && toBms) return frames('7EC', [0x59, req[1], 0xff]);
      return 'NO DATA';
    }
  }

  /**
   * Run the whole stack (driver → profile → poller) against a fresh virtual car on a
   * simulated clock, as fast as the CPU allows. Returns the samples of one full cycle.
   */
  async function quickDemoSession(profile, onProgress, opts) {
    const vt = new VirtualTransport(Object.assign({ seed: 7 }, opts));
    const STEP = 0.6;
    const sync = {
      name: 'virtual (fast)', cb: null,
      onData(cb) { this.cb = cb; },
      write(text) {
        vt.car.step(STEP);
        const reply = vt.answer(text.replace(/\s/g, '').toUpperCase());
        Promise.resolve().then(() => this.cb(reply + '\r\r>'));
      },
      now() { return vt.now(); },
    };
    const elm = new PP.Elm327(sync);
    await elm.init('6');
    const poller = new PP.Poller(elm, profile);
    poller.running = true;
    const samples = [];
    while (vt.car.t < LOOP) {
      samples.push(await poller.tick());
      if (samples.length % 50 === 0) {
        if (onProgress) onProgress(vt.car.t / LOOP);
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    return samples;
  }

  PP.quickDemoSession = quickDemoSession;
  PP.VirtualTransport = VirtualTransport;
  PP.VirtualCar = VirtualCar;
})(typeof window !== 'undefined' ? window : globalThis);
