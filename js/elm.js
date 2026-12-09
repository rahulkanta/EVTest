/*
 * PackPulse — ELM327 driver, ISO-TP response assembly and the read-only safety gate.
 * Plain script (no modules) so the app also runs when opened straight from disk.
 */
(function (root) {
  'use strict';
  const PP = (root.PP = root.PP || {});

  /* ------------------------------------------------------------------ *
   * Safety gate. PackPulse only ever *reads* from the car. Every command
   * that reaches the adapter passes through here first.
   * ------------------------------------------------------------------ */
  const VEHICLE_RULES = [
    { re: /^01[0-9A-F]{2}$/, why: 'OBD mode 01 live data' },
    { re: /^02[0-9A-F]{2}(00)?$/, why: 'OBD mode 02 freeze frame' },
    { re: /^0[37A]$/, why: 'read stored / pending / permanent codes' },
    { re: /^09[0-9A-F]{2}$/, why: 'OBD mode 09 vehicle info' },
    { re: /^22([0-9A-F]{4}){1,3}$/, why: 'UDS read data by identifier' },
    { re: /^19(01|02|0A)[0-9A-F]{0,2}$/, why: 'UDS read fault code information' },
    { re: /^10(01|03)$/, why: 'UDS default / extended diagnostic session (needed by some modules for reads)' },
    { re: /^3E(00|80)?$/, why: 'UDS tester present' },
  ];
  const ADAPTER_RULES = [
    /^ATZ$/, /^ATWS$/, /^ATI$/, /^AT@1$/, /^ATRV$/, /^ATDPN?$/, /^ATE[01]$/, /^ATL[01]$/,
    /^ATS[01]$/, /^ATH[01]$/, /^ATAT[012]$/, /^ATST[0-9A-F]{2}$/, /^ATSP[0-9A-C]$/,
    /^ATTP[0-9A-C]$/, /^ATCAF[01]$/, /^ATSH([0-9A-F]{3}|[0-9A-F]{6})$/, /^ATCP[0-9A-F]{2}$/,
    /^ATCRA([0-9A-F]{3}|[0-9A-F]{8})?$/, /^ATAR$/, /^ATFCSM[01]$/, /^ATD$/, /^ATM0$/,
  ];
  // Explicitly named so the refusal message is useful.
  const NEVER = {
    '04': 'clears fault codes', '14': 'clears fault codes', '2E': 'writes data to a module',
    '2F': 'drives actuators', '31': 'runs module routines', '11': 'resets a module',
    '27': 'unlocks security access', '28': 'disables bus communication', '85': 'changes DTC settings',
    '34': 'starts a firmware download', '36': 'transfers firmware', '3D': 'writes memory', '2C': 'defines data',
  };

  function normalise(cmd) {
    return String(cmd || '').toUpperCase().replace(/\s+/g, '');
  }

  /** Returns null when the command is allowed, or a human-readable reason when refused. */
  function safetyCheck(cmd) {
    const c = normalise(cmd);
    if (!c) return null; // empty line = "repeat last" on ELM; harmless, but we never send it anyway
    if (!/^[0-9A-Z@]+$/.test(c)) return 'contains characters that are not hex or AT syntax';
    if (c.startsWith('AT')) {
      return ADAPTER_RULES.some((r) => r.test(c)) ? null : 'adapter command not on the read-only list';
    }
    if (!/^[0-9A-F]+$/.test(c) || c.length % 2) return 'not a whole number of hex bytes';
    const sid = c.slice(0, 2);
    if (NEVER[sid]) return `service ${sid} ${NEVER[sid]} — PackPulse never sends it`;
    return VEHICLE_RULES.some((r) => r.re.test(c)) ? null : `service ${sid} is not on the read-only list`;
  }

  /* ------------------------------------------------------------------ *
   * Response parsing
   * ------------------------------------------------------------------ */
  const ERROR_WORDS = [
    'NO DATA', 'CAN ERROR', 'UNABLE TO CONNECT', 'BUS ERROR', 'BUS BUSY', 'BUFFER FULL',
    'STOPPED', 'FB ERROR', 'DATA ERROR', 'ACT ALERT', 'LV RESET', 'ERROR', '?',
  ];

  function cleanLines(raw, sentCmd) {
    const sent = normalise(sentCmd);
    return String(raw || '')
      .replace(/>/g, '')
      .split(/[\r\n]+/)
      .map((l) => l.trim())
      .filter((l) => l && !/^SEARCHING/i.test(l) && !/^BUS INIT/i.test(l) && normalise(l) !== sent);
  }

  /**
   * Turn ELM327 output (headers on, spaces on) into one byte array per responding module.
   * Handles single frames and ISO-TP first/consecutive frames.
   * headerLen: 1 token for 11-bit ("7E8"), 4 tokens for 29-bit ("18 DA F1 10").
   */
  function parseFrames(raw, sentCmd, opts) {
    const o = opts || {};
    const lines = cleanLines(raw, sentCmd);
    const errors = [];
    const byEcu = new Map(); // header -> {expect, data[]}
    for (const line of lines) {
      const upper = line.toUpperCase();
      if (upper === 'OK') continue;
      if (ERROR_WORDS.some((w) => upper === w || upper.startsWith(w + ' ') || (w.length > 2 && upper.includes(w)))) {
        errors.push(upper);
        continue;
      }
      let tokens = upper.split(/\s+/);
      // Adapter with spaces off despite ATS1: split a 3-char header then byte pairs.
      if (tokens.length === 1 && /^[0-9A-F]+$/.test(tokens[0]) && tokens[0].length > 4) {
        const t = tokens[0];
        const head = t.length % 2 === 1 ? t.slice(0, 3) : '';
        const rest = t.slice(head.length).match(/../g) || [];
        tokens = head ? [head, ...rest] : rest;
      }
      if (!tokens.every((t) => /^[0-9A-F]+$/.test(t) || /^[0-9A-F]:$/.test(t))) {
        errors.push(upper);
        continue;
      }
      let header = 'ECU';
      if (tokens[0].length === 3) header = tokens.shift();
      else if (o.extended && tokens.length >= 5 && tokens.slice(0, 4).every((t) => t.length === 2)) {
        header = tokens.splice(0, 4).join('');
      } else if (tokens[0].length === 8) header = tokens.shift();
      if (/^[0-9A-F]:$/.test(tokens[0])) tokens.shift(); // "0:" style continuation lines
      const bytes = tokens.filter((t) => t.length === 2).map((t) => parseInt(t, 16));
      if (!bytes.length) continue;
      let slot = byEcu.get(header);
      const pci = bytes[0] >> 4;
      if (pci === 0 && bytes[0] > 0 && bytes[0] <= 7) {
        const msg = bytes.slice(1, 1 + (bytes[0] & 0x0f));
        // A "response pending" (7F xx 78) is replaced by whatever follows from the same module.
        slot = { expect: msg.length, data: msg };
        byEcu.set(header, slot);
      } else if (pci === 1) {
        const len = ((bytes[0] & 0x0f) << 8) | bytes[1];
        slot = { expect: len, data: bytes.slice(2) };
        byEcu.set(header, slot);
      } else if (pci === 2 && slot) {
        slot.data.push(...bytes.slice(1));
      } else if (!slot) {
        // No PCI byte (CAF0 or odd clone): keep the raw bytes.
        byEcu.set(header, { expect: bytes.length, data: bytes });
      } else {
        slot.data.push(...bytes);
      }
    }
    const out = [];
    for (const [header, s] of byEcu) out.push({ header, bytes: s.data.slice(0, s.expect) });
    return { frames: out, errors, lines };
  }

  /** Interpret a UDS / OBD reply against the request that produced it. */
  function interpret(reqHex, frames) {
    const req = normalise(reqHex).match(/../g).map((b) => parseInt(b, 16));
    const sid = req[0];
    let negative = null;
    for (const f of frames) {
      const b = f.bytes;
      if (b[0] === sid + 0x40) {
        // Echoed identifier must match (PID for 01/09, DID for 22).
        const echo = sid === 0x22 ? 3 : sid === 0x01 || sid === 0x02 || sid === 0x09 ? 2 : 1;
        let ok = true;
        for (let i = 1; i < echo && i < req.length; i++) if (b[i] !== req[i]) ok = false;
        if (!ok) continue;
        let payloadStart = echo;
        if (sid === 0x09 && req[1] !== 0x00 && b.length > 3) payloadStart = 3; // skip item count
        if (sid === 0x03 || sid === 0x07 || sid === 0x0a) payloadStart = 1;
        return { ok: true, header: f.header, bytes: b, payload: b.slice(payloadStart) };
      }
      if (b[0] === 0x7f && b[1] === sid && b[2] !== 0x78) negative = { header: f.header, nrc: b[2] };
    }
    if (negative) return { ok: false, header: negative.header, nrc: negative.nrc, reason: nrcText(negative.nrc) };
    return { ok: false, reason: 'no reply' };
  }

  const NRC = {
    0x10: 'general reject', 0x11: 'service not supported', 0x12: 'sub-function not supported',
    0x13: 'wrong message length', 0x22: 'conditions not correct', 0x31: 'request out of range (identifier not used)',
    0x33: 'security access denied', 0x7e: 'not supported in this session', 0x7f: 'service not supported in this session',
  };
  function nrcText(n) {
    return `module refused (NRC ${n.toString(16).toUpperCase().padStart(2, '0')}: ${NRC[n] || 'other'})`;
  }

  /* ------------------------------------------------------------------ *
   * The adapter driver
   * ------------------------------------------------------------------ */
  class Elm327 {
    constructor(transport, opts) {
      this.t = transport;
      this.log = (opts && opts.log) || (() => {});
      this.buf = '';
      this.waiter = null;
      this.queue = Promise.resolve();
      this.header = null;
      this.rxFilter = null;
      this.extended = false;
      this.session = {};
      this.t.onData((text) => this._onData(text));
    }

    _onData(text) {
      this.buf += text;
      const i = this.buf.indexOf('>');
      if (i >= 0 && this.waiter) {
        const out = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        const w = this.waiter;
        this.waiter = null;
        clearTimeout(w.timer);
        w.resolve(out);
      }
    }

    /** Send one line and resolve with everything up to the '>' prompt. Serialised. */
    send(cmd, timeoutMs) {
      const c = normalise(cmd);
      const refused = safetyCheck(c);
      if (refused) return Promise.reject(new Error(`Blocked "${c}": ${refused}`));
      const run = () =>
        new Promise((resolve, reject) => {
          this.buf = '';
          const timer = setTimeout(() => {
            this.waiter = null;
            reject(new Error(`timeout waiting for reply to ${c}`));
          }, timeoutMs || 3000);
          this.waiter = { resolve, timer };
          this.log('tx', c);
          Promise.resolve(this.t.write(c + '\r')).catch((e) => {
            clearTimeout(timer);
            this.waiter = null;
            reject(e);
          });
        }).then((out) => {
          this.log('rx', out.trim());
          return out;
        });
      const p = this.queue.then(run, run);
      this.queue = p.catch(() => {});
      return p;
    }

    async init(protocol) {
      this.header = null;
      this.rxFilter = null;
      this.session = {};
      try { await this.send('ATZ', 4000); } catch (e) { /* some clones never answer ATZ; continue */ }
      const id = (await this.send('ATI', 2000).catch(() => '')).trim();
      for (const c of ['ATE0', 'ATL0', 'ATS1', 'ATH1', 'ATAT1', 'ATCAF1']) await this.send(c, 2000);
      await this.send('ATSP' + (protocol || '6'), 2000);
      this.extended = ['7', '9', 'B'].includes(String(protocol || '6').toUpperCase());
      const volts = (await this.send('ATRV', 2000).catch(() => '')).trim();
      return { id: id.replace(/[\r\n>]+/g, ' ').trim(), volts };
    }

    async setTarget(tx, rx) {
      tx = normalise(tx || '7DF');
      rx = normalise(rx || '');
      if (this.header !== tx) {
        if (tx.length === 8) {
          await this.send('ATCP' + tx.slice(0, 2));
          await this.send('ATSH' + tx.slice(2));
        } else await this.send('ATSH' + tx);
        this.header = tx;
      }
      if (this.rxFilter !== rx) {
        await this.send(rx ? 'ATCRA' + rx : 'ATAR');
        this.rxFilter = rx;
      }
    }

    /**
     * Read-only request to a module. Returns interpret() result plus raw text.
     * target = {tx, rx, session}; session '1003' is entered once per module before reads.
     */
    async request(reqHex, target, timeoutMs) {
      const t = target || {};
      await this.setTarget(t.tx, t.rx);
      if (t.session && this.session[t.tx] !== t.session) {
        await this.send('10' + t.session.replace(/^10/, ''), 2000).catch(() => {});
        this.session[t.tx] = t.session;
      }
      const raw = await this.send(reqHex, timeoutMs || 2500);
      const parsed = parseFrames(raw, reqHex, { extended: this.extended });
      const res = interpret(reqHex, parsed.frames);
      res.raw = raw.trim();
      if (!res.ok && parsed.errors.length && res.reason === 'no reply') res.reason = parsed.errors[0].toLowerCase();
      return res;
    }

    now() {
      return this.t.now ? this.t.now() : Date.now();
    }
  }

  function hex(bytes) {
    return Array.from(bytes || []).map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
  }

  PP.safetyCheck = safetyCheck;
  PP.parseFrames = parseFrames;
  PP.interpret = interpret;
  PP.Elm327 = Elm327;
  PP.hex = hex;
  PP.normaliseCmd = normalise;
})(typeof window !== 'undefined' ? window : globalThis);
