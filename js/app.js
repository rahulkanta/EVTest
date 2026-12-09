/* PackPulse — user interface. */
(function () {
  'use strict';
  const PP = window.PP;
  const { kv, sessions, download, toCsv } = PP.store;

  /* ------------------------------------------------------------------ *
   * Small DOM helper: h('div', {class, text, on: {click}}, ...children)
   * Strings become text nodes — never HTML.
   * ------------------------------------------------------------------ */
  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    const p = props || {};
    for (const k in p) {
      const v = p[k];
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k === 'on') for (const ev in v) e.addEventListener(ev, v[ev]);
      else if (k === 'style') Object.assign(e.style, v);
      else if (k in e && typeof v !== 'string') e[k] = v;
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid instanceof Node ? kid : String(kid));
    return e;
  }
  const $ = (sel) => document.querySelector(sel);
  const fmt = (v, d, unit) => (v == null || !isFinite(v) ? '—' : (+v).toFixed(d == null ? 1 : d) + (unit ? ' ' + unit : ''));
  const when = (t) => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const dur = (s) => (s < 90 ? Math.round(s) + ' s' : s < 5400 ? Math.round(s / 60) + ' min' : (s / 3600).toFixed(1) + ' h');
  let toastTimer;
  function toast(msg, ms) {
    const t = $('#toast');
    t.textContent = msg;
    t.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.style.display = 'none'), ms || 3500);
  }
  const STATUS_TEXT = { good: 'Good', watch: 'Watch', concern: 'Concern', info: 'Info', na: 'No data' };
  const statusChip = (level) => h('span', { class: 'status ' + level, text: STATUS_TEXT[level] || level });

  /* ------------------------------------------------------------------ *
   * State
   * ------------------------------------------------------------------ */
  const state = {
    settings: Object.assign({ variant: 'punch-mr', usableKwh: 25, refWhKm: 120, cellsInSeries: '', chemistry: 'LFP', theme: 'dark', baud: 38400, interval: 1000, adapter: 'ble' }, kv.get('settings', {})),
    userProfiles: kv.get('profiles', []),
    activeProfileId: kv.get('activeProfile', 'punch-template'),
    log: kv.get('log', []),
    snapshots: kv.get('snapshots', []),
    conn: null, // {transport, elm, poller, kind, info, loop}
    live: [],
    recording: null,
    report: { source: 'live', session: null },
    console: [],
    paramStatus: {},
    view: 'connect',
  };
  const saveSettings = () => kv.set('settings', state.settings);
  function allProfiles() {
    return [...state.userProfiles, ...PP.BUILTIN_PROFILES];
  }
  function activeProfile() {
    return allProfiles().find((p) => p.id === state.activeProfileId) || PP.BUILTIN_PROFILES[0];
  }
  function analysisConfig(profile) {
    const s = state.settings;
    const p = profile || activeProfile();
    const usingDemo = p && p.id === 'demo';
    return {
      usableKwh: usingDemo ? p.nominalKwh : +s.usableKwh || 25,
      refWhKm: +s.refWhKm || 120,
      cellsInSeries: usingDemo ? p.cellsInSeries : +s.cellsInSeries || null,
      chemistry: s.chemistry,
    };
  }

  /* ------------------------------------------------------------------ *
   * Navigation and theme
   * ------------------------------------------------------------------ */
  const VIEWS = { connect: renderConnect, live: renderLive, report: renderReport, log: renderLog, sessions: renderSessions, discover: renderDiscover, profiles: renderProfiles, help: renderHelp };
  function show(view) {
    state.view = view;
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + view));
    VIEWS[view]();
    window.scrollTo(0, 0);
  }
  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]');
    if (b) show(b.dataset.view);
  });
  function applyTheme() {
    document.documentElement.dataset.theme = state.settings.theme;
    document.querySelector('meta[name=theme-color]').content = state.settings.theme === 'light' ? '#f9f9f9' : '#0b0b0b';
  }
  $('#theme-btn').addEventListener('click', () => {
    state.settings.theme = state.settings.theme === 'light' ? 'dark' : 'light';
    saveSettings();
    applyTheme();
    VIEWS[state.view]();
  });

  /* ------------------------------------------------------------------ *
   * Connection
   * ------------------------------------------------------------------ */
  function logLine(kind, text) {
    state.console.push({ kind, text, t: Date.now() });
    if (state.console.length > 400) state.console.splice(0, 100);
    const c = $('#console');
    if (c) {
      c.append(h('div', { class: kind }, (kind === 'tx' ? '› ' : kind === 'err' ? '✖ ' : '‹ ') + text));
      c.scrollTop = c.scrollHeight;
    }
  }
  function updatePills() {
    const p = $('#conn-pill');
    p.textContent = state.conn ? state.conn.transport.name : 'Not connected';
    p.classList.toggle('on', !!state.conn);
    $('#rec-pill').hidden = !state.recording;
  }

  async function connect(kind) {
    if (state.conn) await disconnect();
    let transport;
    try {
      if (kind === 'ble') {
        if (!PP.BleTransport.supported()) throw new Error('This browser has no Web Bluetooth. Use Chrome or Edge on Android, Windows, macOS, Linux or ChromeOS.');
        transport = new PP.BleTransport();
      } else if (kind === 'serial') {
        if (!PP.SerialTransport.supported()) throw new Error('This browser has no Web Serial. Use desktop Chrome or Edge.');
        transport = new PP.SerialTransport(+state.settings.baud);
      } else transport = new PP.VirtualTransport({ speedup: 20 });
      if (kind === 'demo' && state.activeProfileId !== 'demo') {
        state.activeProfileId = 'demo';
        kv.set('activeProfile', 'demo');
        toast('Switched to the "Demo car" profile for the virtual adapter.');
      }
      transport.onDisconnect = () => {
        if (state.conn && state.conn.transport === transport) {
          logLine('err', 'adapter disconnected');
          toast('Adapter disconnected.');
          teardown();
        }
      };
      logLine('rx', 'connecting via ' + transport.name);
      await transport.connect();
      const elm = new PP.Elm327(transport, { log: (k, t) => logLine(k, t) });
      const profile = activeProfile();
      const info = await elm.init(profile.protocol || '6');
      logLine('rx', `adapter: ${info.id || 'unknown'} · socket voltage ${info.volts || '?'}`);
      state.conn = { transport, elm, kind, info, profile };
      startPolling();
      updatePills();
      toast('Connected. Reading ' + profile.name + '.');
      show('live');
    } catch (e) {
      logLine('err', e.message);
      toast(e.name === 'NotFoundError' ? 'No adapter chosen.' : e.message, 6000);
      try { if (transport) await transport.disconnect(); } catch (x) { /* ignore */ }
      state.conn = null;
      updatePills();
      if (state.view === 'connect') renderConnect();
    }
  }

  function startPolling() {
    const c = state.conn;
    if (!c) return;
    c.profile = activeProfile();
    c.poller = new PP.Poller(c.elm, c.profile, {
      onSample: onSample,
      onStatus: (st) => { state.paramStatus = st; },
    });
    c.loop = c.poller.start(+state.settings.interval || 1000).catch((e) => logLine('err', 'polling stopped: ' + e.message));
  }
  async function pausePolling() {
    const c = state.conn;
    if (!c || !c.poller) return;
    c.poller.stop();
    await c.loop;
    c.poller = null;
  }
  function teardown() {
    if (state.conn && state.conn.poller) state.conn.poller.stop();
    state.conn = null;
    if (state.recording) stopRecording();
    updatePills();
    if (state.view === 'connect' || state.view === 'live') VIEWS[state.view]();
  }
  async function disconnect() {
    const c = state.conn;
    if (!c) return;
    await pausePolling();
    try { await c.transport.disconnect(); } catch (e) { /* ignore */ }
    logLine('rx', 'disconnected');
    teardown();
  }

  let liveRenderPending = false;
  function onSample(s) {
    state.live.push(s);
    if (state.live.length > 30000) state.live.splice(0, 5000);
    const r = state.recording;
    if (r) {
      r.samples.push(s);
      if (r.samples.length % 25 === 0) sessions.put(r).catch(() => {});
    }
    if (state.view === 'live' && !liveRenderPending) {
      liveRenderPending = true;
      setTimeout(() => {
        liveRenderPending = false;
        if (state.view === 'live') updateLive();
      }, 900);
    }
  }

  function startRecording(name) {
    const p = activeProfile();
    state.recording = {
      id: 's' + Date.now().toString(36),
      name: name || 'Recording ' + new Date().toLocaleString(),
      startedAt: state.conn ? state.conn.elm.now() : Date.now(),
      source: state.conn ? state.conn.kind : 'unknown',
      profileId: p.id,
      config: analysisConfig(p),
      samples: [],
    };
    updatePills();
  }
  async function stopRecording() {
    const r = state.recording;
    if (!r) return;
    state.recording = null;
    r.endedAt = r.samples.length ? r.samples[r.samples.length - 1].t : r.startedAt;
    if (r.samples.length) {
      await sessions.put(r);
      state.report = { source: r.id, session: r };
      toast(`Saved "${r.name}" (${r.samples.length} samples).`);
    }
    updatePills();
  }

  /* ------------------------------------------------------------------ *
   * Connect view
   * ------------------------------------------------------------------ */
  function renderConnect() {
    const root = $('#view-connect');
    const s = state.settings;
    const variantSel = h('select', { on: { change: (e) => {
      s.variant = e.target.value;
      if (PP.VARIANTS[s.variant]) { s.usableKwh = PP.VARIANTS[s.variant].nominalKwh; s.chemistry = PP.VARIANTS[s.variant].chemistry; }
      saveSettings(); renderConnect();
    } } }, Object.entries(PP.VARIANTS).map(([k, v]) => h('option', { value: k, selected: s.variant === k, text: v.name })));
    const num = (key, label, step, hint) => h('label', { class: 'field' }, label,
      h('input', { type: 'number', step: step || 'any', value: s[key], inputmode: 'decimal', on: { change: (e) => { s[key] = e.target.value; saveSettings(); } } }),
      hint ? h('small', { text: hint }) : null);
    const car = h('div', { class: 'card' },
      h('h2', { text: 'Your car' }),
      h('div', { class: 'row' }, h('label', { class: 'field' }, 'Model', variantSel),
        h('label', { class: 'field' }, 'Cell chemistry', h('select', { on: { change: (e) => { s.chemistry = e.target.value; saveSettings(); } } },
          h('option', { value: 'LFP', selected: s.chemistry === 'LFP', text: 'LFP (lithium iron phosphate)' }), h('option', { value: 'NMC', selected: s.chemistry === 'NMC', text: 'NMC / other' })))),
      h('div', { class: 'row' }, num('usableKwh', 'Battery energy (kWh)', '0.1', 'Nominal size; used to turn energy into % of charge.'),
        num('refWhKm', 'Reference consumption (Wh/km)', '1', 'Your normal figure. 110–130 is typical for a small EV in mixed driving.'),
        num('cellsInSeries', 'Cells in series (optional)', '1', 'If known; gives per-cell resistance.')),
    );

    const kind = s.adapter;
    const pick = (k) => () => { s.adapter = k; saveSettings(); renderConnect(); };
    const bleOk = PP.BleTransport.supported(), serOk = PP.SerialTransport.supported();
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
    const adapter = h('div', { class: 'card' },
      h('h2', { text: 'Adapter' }),
      h('div', { class: 'choice' },
        h('button', { class: 'btn' + (kind === 'ble' ? ' sel' : ''), on: { click: pick('ble') } }, 'Bluetooth LE', h('small', { text: bleOk ? 'BLE ELM327 adapters (Vgate iCar, OBDLink CX, Veepeak BLE…)' : 'Not available in this browser' })),
        h('button', { class: 'btn' + (kind === 'serial' ? ' sel' : ''), on: { click: pick('serial') } }, 'USB / serial port', h('small', { text: serOk ? 'USB cables, or a classic-Bluetooth adapter paired as a COM port (desktop)' : 'Not available in this browser' })),
        h('button', { class: 'btn' + (kind === 'demo' ? ' sel' : ''), on: { click: pick('demo') } }, 'Demo car', h('small', { text: 'Virtual adapter and a made-up car — try everything without a car' }))),
      kind === 'serial' ? h('div', { class: 'row', style: { marginTop: '0.6rem' } }, h('label', { class: 'field' }, 'Baud rate',
        h('select', { on: { change: (e) => { s.baud = +e.target.value; saveSettings(); } } }, [9600, 38400, 115200, 230400, 500000].map((b) => h('option', { value: b, selected: +s.baud === b, text: b + (b === 38400 ? ' (most ELM327)' : b === 115200 ? ' (many USB)' : '') }))))) : null,
      h('div', { class: 'row', style: { marginTop: '0.6rem' } },
        h('label', { class: 'field' }, 'Vehicle profile', h('select', { on: { change: (e) => { state.activeProfileId = e.target.value; kv.set('activeProfile', e.target.value); renderConnect(); } } },
          allProfiles().map((p) => h('option', { value: p.id, selected: p.id === state.activeProfileId, text: p.name })))),
        h('label', { class: 'field' }, 'Read every', h('select', { on: { change: (e) => { s.interval = +e.target.value; saveSettings(); } } },
          [[500, '0.5 s'], [1000, '1 s'], [2000, '2 s'], [5000, '5 s']].map(([v, l]) => h('option', { value: v, selected: +s.interval === v, text: l }))))),
      h('p', { class: 'muted', text: activeProfile().description }),
      h('div', { class: 'row', style: { marginTop: '0.6rem' } },
        state.conn
          ? h('button', { class: 'btn danger', text: 'Disconnect', on: { click: () => disconnect() } })
          : h('button', { class: 'btn primary', text: kind === 'demo' ? 'Start demo car' : 'Connect', disabled: (kind === 'ble' && !bleOk) || (kind === 'serial' && !serOk), on: { click: () => connect(kind) } }),
        state.conn ? h('span', { class: 'muted', text: `${state.conn.transport.name} · ${state.conn.info.id || ''}` }) : null),
      isIOS && kind !== 'demo' ? h('div', { class: 'notice warn', text: 'iPhone/iPad browsers do not offer Web Bluetooth. Use an Android phone or a laptop with Chrome/Edge, or try a Web-Bluetooth-capable iOS browser app. The SOC log and demo work everywhere.' }) : null,
      kind === 'ble' && bleOk ? h('div', { class: 'notice', text: 'Plug the adapter into the OBD socket (under the dashboard, driver side), switch the car on, then press Connect and pick the adapter from the list. Do not pair it in phone settings first — BLE adapters connect from here.' }) : null,
    );

    const demo = h('div', { class: 'card' },
      h('h2', { text: 'See a full report right now' }),
      h('p', { class: 'muted', text: 'Generates a two-hour simulated session for the made-up demo car — city and highway driving, idling with A/C, parking, a fast charge — and opens its report. The demo car has a weak cell, a high-resistance cell and a battery computer that over-reports charge, so you can see what the findings look like.' }),
      h('button', { class: 'btn', text: 'Generate demo session', on: { click: async (e) => {
        e.target.disabled = true;
        e.target.textContent = 'Simulating…';
        const demoP = PP.BUILTIN_PROFILES.find((p) => p.id === 'demo');
        const samples = await PP.quickDemoSession(demoP, (f) => (e.target.textContent = `Simulating… ${Math.round(f * 100)}%`));
        const sess = { id: 'demo' + Date.now().toString(36), name: 'Demo session (simulated car)', startedAt: samples[0].t, endedAt: samples[samples.length - 1].t, source: 'demo', profileId: 'demo', config: analysisConfig(demoP), samples };
        await sessions.put(sess);
        state.report = { source: sess.id, session: sess };
        show('report');
      } } }));

    const cmdInput = h('input', { placeholder: 'e.g. ATRV or 22F190', style: { flex: 1 } });
    const consoleCard = h('details', { class: 'card' }, h('summary', { text: 'Adapter console' }),
      h('p', { class: 'muted', text: 'Every command, including ones typed here, passes the read-only gate: anything that could clear codes, write data, run routines or reset modules is refused before it reaches the car.' }),
      h('div', { id: 'console', class: 'console' }, state.console.map((l) => h('div', { class: l.kind }, (l.kind === 'tx' ? '› ' : l.kind === 'err' ? '✖ ' : '‹ ') + l.text))),
      h('form', { class: 'row', style: { marginTop: '0.5rem' }, on: { submit: async (e) => {
        e.preventDefault();
        if (!state.conn) return toast('Connect first.');
        const why = PP.safetyCheck(cmdInput.value);
        if (why) return logLine('err', `refused ${PP.normaliseCmd(cmdInput.value)}: ${why}`);
        try { await state.conn.elm.send(cmdInput.value, 4000); } catch (x) { logLine('err', x.message); }
        cmdInput.value = '';
      } } }, cmdInput, h('button', { class: 'btn', type: 'submit', text: 'Send' })));

    root.replaceChildren(h('div', { class: 'grid2' }, car, adapter), h('div', { style: { height: '0.9rem' } }), demo, consoleCard);
    const c = $('#console');
    if (c) c.scrollTop = c.scrollHeight;
  }

  /* ------------------------------------------------------------------ *
   * Live view
   * ------------------------------------------------------------------ */
  const TILE_DEFS = [
    ['soc', 'Charge', 1, '%'], ['soh', 'Health (SOH)', 1, '%'], ['packV', 'Pack voltage', 1, 'V'], ['packI', 'Current', 1, 'A'],
    ['powerKw', 'Power', 2, 'kW'], ['cellMax', 'Highest cell', 3, 'V'], ['cellMin', 'Lowest cell', 3, 'V'], ['cellDeltaMv', 'Cell spread', 0, 'mV'],
    ['tMax', 'Pack temp max', 1, '°C'], ['tMin', 'Pack temp min', 1, '°C'], ['speed', 'Speed', 0, 'km/h'], ['aux12V', '12 V system', 2, 'V'], ['odo', 'Odometer', 1, 'km'], ['ambient', 'Outside', 0, '°C'],
  ];
  function renderLive() {
    const root = $('#view-live');
    if (!state.conn && !state.live.length) {
      root.replaceChildren(h('div', { class: 'card' }, h('h2', { text: 'Not connected' }), h('p', { text: 'Connect an adapter (or start the demo car) on the Connect tab.' }),
        h('button', { class: 'btn primary', text: 'Go to Connect', on: { click: () => show('connect') } })));
      return;
    }
    const nameIn = h('input', { placeholder: 'Name, e.g. "Office commute, A/C on"', style: { flex: 1, minWidth: '200px' } });
    const rec = state.recording
      ? h('div', { class: 'card row between' }, h('div', {}, h('strong', { text: '● Recording: ' + state.recording.name }), h('div', { class: 'muted', id: 'rec-info' })),
          h('div', { class: 'row' }, h('button', { class: 'btn primary', text: 'Stop & save', on: { click: async () => { await stopRecording(); renderLive(); } } })))
      : h('div', { class: 'card' }, h('div', { class: 'row' }, nameIn,
          h('button', { class: 'btn primary', text: '● Start recording', disabled: !state.conn, on: { click: () => { startRecording(nameIn.value.trim()); renderLive(); } } }),
          h('button', { class: 'btn', text: 'Report on live data', disabled: state.live.length < 5, on: { click: () => { state.report = { source: 'live' }; show('report'); } } })),
        h('p', { class: 'muted', text: 'Record a whole drive, an overnight park or a charge to get a report. Keep this screen open (and the phone awake) while recording.' }));
    root.replaceChildren(rec,
      h('div', { class: 'tiles', id: 'tiles' }),
      h('div', { class: 'grid2' },
        chartCard('c-soc', 'Charge', '%'), chartCard('c-pow', 'Battery power', 'kW · below 0 = charging'),
        chartCard('c-delta', 'Cell spread', 'mV'), chartCard('c-temp', 'Pack temperature', '°C', [['Max', 'var(--series-2)'], ['Min', 'var(--series-1)']])),
      h('div', { class: 'card chart-card', style: { marginTop: '0.9rem' } }, h('h3', {}, 'Cell voltages ', h('small', { class: 'muted', id: 'cells-note', text: 'difference from the average cell, mV' })), h('div', { id: 'c-cells' })),
      h('details', { class: 'card' }, h('summary', { text: 'What the car is answering' }), h('div', { class: 'scroll-x', id: 'param-table' })));
    updateLive();
  }
  function chartCard(id, title, sub, legend) {
    return h('div', { class: 'card chart-card' }, h('h3', {}, title, h('small', { class: 'muted', text: sub })),
      legend ? h('div', { class: 'legend' }, legend.map(([n, c]) => h('span', {}, h('i', { style: { background: c } }), n))) : null,
      h('div', { id }));
  }
  function updateLive() {
    const L = state.live;
    // latest known value of each field, however old (slow-polled values are read every few cycles)
    const last = {};
    for (let i = L.length - 1, seen = 0; i >= 0 && i >= L.length - 400 && seen < 40; i--) {
      for (const k in L[i]) if (last[k] == null && L[i][k] != null) { last[k] = L[i][k]; seen++; }
    }
    if (last.packV != null && last.packI != null) last.powerKw = (last.packV * last.packI) / 1000;
    const tiles = $('#tiles');
    if (!tiles) return;
    const profile = state.conn ? state.conn.profile : activeProfile();
    const roleSrc = {};
    for (const p of profile.params) if (p.cmd) roleSrc[p.role] = p.ecu === 'adapter' ? 'adapter' : p.cmd.startsWith('22') ? 'battery module' : 'OBD-II';
    tiles.replaceChildren(...TILE_DEFS.map(([k, label, d, unit]) => {
      const src = roleSrc[k] || (k === 'powerKw' || k === 'cellDeltaMv' ? 'calculated' : (k === 'cellMax' || k === 'cellMin') && roleSrc.cells ? 'from cell list' : (k === 'tMax' || k === 'tMin') && roleSrc.temps ? 'from sensors' : 'not mapped');
      let extra = '';
      if (k === 'cellMax' && last.cellMaxId != null) extra = ' · #' + last.cellMaxId;
      if (k === 'cellMin' && last.cellMinId != null) extra = ' · #' + last.cellMinId;
      return h('div', { class: 'tile' }, h('div', { class: 'k', text: label }), h('div', { class: 'v' }, last[k] == null ? '—' : (+last[k]).toFixed(d), h('small', { text: last[k] == null ? '' : ' ' + unit })), h('div', { class: 's', text: src + extra }));
    }));
    if (state.recording) {
      const ri = $('#rec-info');
      const r = state.recording;
      if (ri) ri.textContent = `${r.samples.length} samples · ${dur(((r.samples.length ? r.samples[r.samples.length - 1].t : r.startedAt) - r.startedAt) / 1000)}`;
    }
    const W = L.filter((s) => s.t >= (L.length ? L[L.length - 1].t : 0) - 3 * 3.6e6);
    const pts = (k) => W.filter((s) => s[k] != null).map((s) => [s.t, s[k]]);
    PP.charts.lineChart($('#c-soc'), [{ name: 'Charge', color: 'var(--series-1)', points: pts('soc') }], { unitShort: '%', decimals: 1 });
    PP.charts.lineChart($('#c-pow'), [{ name: 'Power', color: 'var(--series-1)', points: pts('powerKw') }], { unitShort: 'kW', decimals: 1, zero: true, empty: 'Needs pack voltage and current' });
    PP.charts.lineChart($('#c-delta'), [{ name: 'Spread', color: 'var(--series-1)', points: pts('cellDeltaMv') }], { unitShort: 'mV', decimals: 0, zero: true, empty: 'Needs highest/lowest cell voltages' });
    PP.charts.lineChart($('#c-temp'), [{ name: 'Max', color: 'var(--series-2)', points: pts('tMax') }, { name: 'Min', color: 'var(--series-1)', points: pts('tMin') }], { unitShort: '°C', decimals: 1, empty: 'Needs pack temperatures' });
    const withCells = [...L].reverse().find((s) => Array.isArray(s.cells) && s.cells.length);
    if (withCells) {
      const cells = withCells.cells;
      const mean = cells.reduce((a, b) => a + b, 0) / cells.length;
      let hi = 0, lo = 0;
      cells.forEach((v, i) => { if (v > cells[hi]) hi = i; if (v < cells[lo]) lo = i; });
      PP.charts.barChart($('#c-cells'), cells.map((v, i) => ({ label: 'Cell ' + (i + 1), value: (v - mean) * 1000, note: v.toFixed(3) + ' V', mark: i === hi || i === lo ? String(i + 1) : null, color: i === lo ? 'var(--series-2)' : 'var(--series-1)' })), { unitShort: 'mV', decimals: 1, height: 170, label: 'Cell voltage difference from average' });
      $('#cells-note').textContent = `difference from the average cell (${mean.toFixed(3)} V), mV · lowest cell #${lo + 1} in orange`;
    } else PP.charts.barChart($('#c-cells'), [], { empty: 'The profile does not read individual cell voltages yet.' });
    const pt = $('#param-table');
    if (pt) {
      pt.replaceChildren(h('table', {}, h('tr', {}, h('th', { text: 'Reads' }), h('th', { text: 'Request' }), h('th', { text: 'Latest' })),
        profile.params.filter((p) => p.cmd).map((p) => {
          const st = state.paramStatus[p.id];
          const v = st ? (st.ok ? (Array.isArray(st.value) ? `${st.value.length} values` : typeof st.value === 'number' ? (+st.value).toFixed(3) : st.value) : '✖ ' + st.reason) : '…';
          return h('tr', {}, h('td', { text: (PP.ROLES[p.role] || {}).label || p.role }), h('td', { class: 'mono', text: `${p.ecu === 'adapter' ? 'adapter' : (profile.ecus[p.ecu] || {}).tx || '?'} ${p.cmd}` }), h('td', { text: String(v) }));
        })));
    }
  }

  /* ------------------------------------------------------------------ *
   * Report view
   * ------------------------------------------------------------------ */
  async function renderReport() {
    const root = $('#view-report');
    const list = await sessions.list();
    const sel = h('select', { on: { change: async (e) => {
      const v = e.target.value;
      state.report = v === 'live' || v === 'rec' ? { source: v } : { source: v, session: await sessions.get(v) };
      renderReport();
    } } },
    h('option', { value: 'live', selected: state.report.source === 'live', text: `Live data since connecting (${state.live.length} samples)` }),
    state.recording ? h('option', { value: 'rec', selected: state.report.source === 'rec', text: `Current recording (${state.recording.samples.length})` }) : null,
    list.map((s) => h('option', { value: s.id, selected: state.report.source === s.id, text: `${s.name} — ${when(s.startedAt)} (${s.count})` })));
    let samples = [], cfg = analysisConfig(), title = 'Live data';
    if (state.report.source === 'live') samples = state.live;
    else if (state.report.source === 'rec' && state.recording) { samples = state.recording.samples; title = state.recording.name; }
    else if (state.report.session) {
      samples = state.report.session.samples;
      title = state.report.session.name;
      const prof = allProfiles().find((p) => p.id === state.report.session.profileId);
      cfg = analysisConfig(prof); // current settings, so a corrected battery size applies to old sessions too
    }
    const controls = h('div', { class: 'card no-print' }, h('div', { class: 'row' }, h('label', { class: 'field' }, 'Report on', sel),
      h('button', { class: 'btn', text: 'Print / save PDF', on: { click: () => window.print() } }),
      h('button', { class: 'btn', text: 'Export CSV', disabled: !samples.length, on: { click: () => download(`packpulse-${(title || 'data').replace(/[^a-z0-9]+/gi, '-')}.csv`, toCsv(samples), 'text/csv') } })));
    if (samples.length < 5) {
      root.replaceChildren(controls, h('div', { class: 'card' }, h('h2', { text: 'Not enough data yet' }),
        h('p', { text: 'Record a drive, a parked period or a charge on the Live tab — or generate a demo session on the Connect tab to see what a report looks like.' })));
      return;
    }
    const A = PP.analysis.analyzeSession(samples, cfg);
    const S = A.summary;
    const head = h('div', { class: 'card' }, h('h2', { text: title }),
      h('p', { class: 'muted', text: `${when(S.start)} → ${when(S.end)} · ${dur(S.hours * 3600)} · ${S.km != null ? S.km + ' km' : ''} · charge ${fmt(S.socStart, 1)}% → ${fmt(S.socEnd, 1)}%` }),
      h('p', { class: 'muted', text: `Assumes ${cfg.usableKwh} kWh battery, ${cfg.chemistry} cells. Values marked "reported" come from the car; "calculated" ones are PackPulse estimates.` }),
      !S.hasCurrent ? h('div', { class: 'notice warn', text: 'No pack current in this data, so sudden charge drops cannot be detected and cell resistance cannot be checked. Map pack current and voltage on the Discover tab to unlock them.' }) : null);

    // ---- Cells and the charge drop ----
    const CC = A.cellCheck;
    const ISSUE = { capacity: 'Low capacity', resistance: 'High resistance', rest: 'Sits low at rest' };
    const cells = h('div', { class: 'card' }, h('h2', { text: 'Is a damaged cell behind the charge drop?' }),
      h('div', { class: 'finding' }, statusChip(CC.verdict.level), h('div', { class: 't', text: CC.verdict.title }), h('div', { class: 'ev', text: CC.verdict.text })));
    if (CC.cells.length) {
      cells.append(h('h3', { text: 'Cells that stand out', style: { marginTop: '0.8rem' } }),
        h('table', { class: 'stack-table' }, h('tr', {}, h('th', { text: 'Cell' }), h('th', { text: 'Problem' }), h('th', { text: 'Evidence' }), h('th', { text: 'What it does to your charge' })),
          CC.cells.flatMap((c) => c.issues.map((x) => h('tr', {},
            h('td', { class: 'cell-id', text: 'Cell ' + c.id }),
            h('td', { 'data-label': 'Problem' }, h('div', { style: { fontWeight: 600 }, text: ISSUE[x.type] + (c.suspected ? ' (suspected)' : '') }), statusChip(x.level)),
            h('td', { 'data-label': 'Evidence', text: x.amount }), h('td', { 'data-label': 'Effect', text: x.effect }))))));
    }
    cells.append(h('h3', { text: 'Sudden charge drops in this recording', style: { marginTop: '0.8rem' } }));
    if (!S.hasCurrent) cells.append(h('p', { class: 'muted', text: 'Needs pack current to tell a sudden drop from normal use.' }));
    else if (!CC.drops.length) cells.append(h('p', { class: 'muted', text: 'None. The charge reading fell only as fast as the energy taken out of the battery, so no cell pulled it down.' }));
    else CC.drops.forEach((d) => cells.append(h('div', { class: 'finding' }, statusChip(d.level),
      h('div', { class: 't', text: `${when(d.t0)}: charge fell from ${d.from}% to ${d.to}% — ${fmt(Math.abs(d.excess), 1)} points more than the energy used explains` }),
      h('div', { class: 'ev', text: d.cause }))));
    const cov = CC.coverage;
    cells.append(h('p', { class: 'muted', style: { marginTop: '0.6rem' }, text:
      (CC.mode === 'full' ? `Checked all ${cov.nCells} cells one by one.` : CC.mode === 'extremes' ? 'Checked from the highest/lowest cell readings only (map the full cell list for a cell-by-cell check).' : 'No cell readings.') +
      (cov.socMin != null ? ` Charge range in this recording: ${cov.socMin}–${cov.socMax}%.` : '') + (cov.loadRangeA != null ? ` Current range: ${cov.loadRangeA} A.` : '') +
      ' Best results: a drive that goes down to about 20% charge, including some firm acceleration, with a few minutes parked at the end.' }));
    const cellChart = h('div', { class: 'card chart-card' });
    if (CC.series && CC.series.length) {
      const colors = ['var(--series-2)', 'var(--series-1)', 'var(--series-3)'];
      cellChart.append(h('h3', {}, 'Flagged cells compared with the average cell', h('small', { class: 'muted', text: 'mV · below 0 = lower than average' })),
        h('div', { class: 'legend' }, CC.series.map((x, i) => h('span', {}, h('i', { style: { background: colors[i] } }), 'Cell ' + x.id))), h('div', { id: 'r-cells' }));
    } else cellChart.append(h('h3', {}, 'Cell spread', h('small', { class: 'muted', text: 'highest minus lowest cell, mV' })), h('div', { id: 'r-cells' }));

    const score = h('div', { class: 'card' }, h('h2', { text: 'Battery check' }), h('div', { class: 'score' },
      A.scorecard.map((r) => h('div', { class: 'tile ' + r.level }, h('div', { class: 'row between' }, h('span', { class: 'k', text: r.label }), statusChip(r.level)), h('div', { class: 'v', text: r.value }), h('div', { class: 's', text: r.source })))));
    const packReasons = A.reasons.filter((r) => r.cat === 'pack');
    const findings = h('div', { class: 'card' }, h('h2', { text: 'Whole-battery checks' }),
      packReasons.length ? packReasons.map((r) => h('div', { class: 'finding' }, statusChip(r.level), h('div', { class: 't', text: r.title }), r.evidence ? h('div', { class: 'ev', text: r.evidence }) : null, r.advice ? h('div', { class: 'adv', text: r.advice }) : null))
        : h('p', { class: 'muted', text: 'Nothing to report yet — longer recordings with more data give more findings.' }));

    const F = PP.analysis.fillForward(samples);
    const pts = (k) => F.filter((s) => s[k] != null).map((s) => [s.t, s[k]]);
    const charts = h('div', { class: 'grid2' }, cellChart, chartCard('r-soc', 'Charge over the recording', '%'));
    root.replaceChildren(controls, head, cells, charts, h('div', { style: { height: '0.9rem' } }), score, findings);
    if (CC.series && CC.series.length) {
      const colors = ['var(--series-2)', 'var(--series-1)', 'var(--series-3)'];
      PP.charts.lineChart($('#r-cells'), CC.series.map((x, i) => ({ name: 'Cell ' + x.id, short: '#' + x.id, color: colors[i], points: x.points })), { unitShort: 'mV', decimals: 0, zero: true });
    } else PP.charts.lineChart($('#r-cells'), [{ name: 'Spread', color: 'var(--series-1)', points: pts('cellDeltaMv') }], { unitShort: 'mV', decimals: 0, zero: true, empty: 'Needs highest/lowest cell voltages' });
    PP.charts.lineChart($('#r-soc'), [{ name: 'Charge', color: 'var(--series-1)', points: pts('soc') }], { unitShort: '%', decimals: 1 });
  }

  /* ------------------------------------------------------------------ *
   * Manual SOC log
   * ------------------------------------------------------------------ */
  function renderLog() {
    const root = $('#view-log');
    const nowLocal = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    const prev = [...state.log].sort((a, b) => b.t - a.t)[0];
    const f = {
      t: h('input', { type: 'datetime-local', value: nowLocal, required: true }),
      soc: h('input', { type: 'number', min: 0, max: 100, step: 'any', inputmode: 'decimal', required: true, placeholder: 'e.g. 74' }),
      odo: h('input', { type: 'number', step: 'any', inputmode: 'decimal', placeholder: prev && prev.odo != null ? String(prev.odo) : 'km' }),
      state: h('select', {}, h('option', { value: 'driving', text: 'Driving' }), h('option', { value: 'parked', text: 'Parked' }), h('option', { value: 'charging', text: 'Charging' })),
      ac: h('input', { type: 'checkbox' }),
      ambient: h('input', { type: 'number', step: 'any', placeholder: '°C' }),
      note: h('input', { placeholder: 'e.g. highway, 4 people, rain' }),
    };
    const form = h('form', { class: 'card', on: { submit: (e) => {
      e.preventDefault();
      const entry = { id: 'l' + Date.now().toString(36), t: new Date(f.t.value).getTime(), soc: +f.soc.value, odo: f.odo.value === '' ? null : +f.odo.value, state: f.state.value, ac: f.ac.checked, ambient: f.ambient.value === '' ? null : +f.ambient.value, note: f.note.value.trim() };
      if (!isFinite(entry.t) || !isFinite(entry.soc)) return toast('Time and charge % are needed.');
      state.log.push(entry);
      kv.set('log', state.log);
      toast('Added.');
      renderLog();
    } } },
    h('h2', { text: 'Add a reading' }),
    h('p', { class: 'muted', text: 'No adapter needed. Note the charge % and odometer from the dashboard. Each entry describes what happened since the previous one — so log at the start and end of every drive, before and after parking overnight, and before and after charging.' }),
    h('div', { class: 'row' }, h('label', { class: 'field' }, 'When', f.t), h('label', { class: 'field' }, 'Charge %', f.soc), h('label', { class: 'field' }, 'Odometer (km)', f.odo)),
    h('div', { class: 'row' }, h('label', { class: 'field' }, 'Since the last reading the car was', f.state), h('label', { class: 'field' }, 'Outside temp', f.ambient),
      h('label', { class: 'field', style: { flex: 'none' } }, 'A/C used', f.ac)),
    h('div', { class: 'row' }, h('label', { class: 'field' }, 'Note', f.note)),
    h('div', { class: 'row', style: { marginTop: '0.5rem' } }, h('button', { class: 'btn primary', type: 'submit', text: 'Add reading' })));

    const cfg = analysisConfig(activeProfile().id === 'demo' ? PP.BUILTIN_PROFILES[0] : null);
    const L = PP.analysis.analyzeLog(state.log, cfg);
    const findings = h('div', { class: 'card' }, h('h2', { text: 'What the log says' }),
      L.reasons.length ? L.reasons.map((r) => h('div', { class: 'finding' }, statusChip(r.level), h('div', { class: 't', text: r.title }), r.evidence ? h('div', { class: 'ev', text: r.evidence }) : null, r.advice ? h('div', { class: 'adv', text: r.advice }) : null))
        : h('p', { class: 'muted', text: 'Add at least two readings (with odometer for drives) to see consumption and drain.' }));
    const sorted = [...state.log].sort((a, b) => b.t - a.t);
    const legBy = new Map(L.legs.map((l) => [l.to.id, l]));
    const table = h('div', { class: 'card' }, h('div', { class: 'row between' }, h('h2', { text: 'Readings' }),
      h('div', { class: 'row' },
        h('button', { class: 'btn small', text: 'Export', disabled: !state.log.length, on: { click: () => download('packpulse-soc-log.json', JSON.stringify(state.log, null, 1)) } }),
        h('label', { class: 'btn small' }, 'Import', h('input', { type: 'file', accept: '.json,application/json', hidden: true, on: { change: async (e) => {
          try {
            const arr = JSON.parse(await e.target.files[0].text());
            if (!Array.isArray(arr)) throw new Error('not a list');
            const clean = arr.filter((x) => x && isFinite(x.t) && isFinite(x.soc)).map((x) => ({ id: String(x.id || 'l' + Math.random().toString(36).slice(2)), t: +x.t, soc: +x.soc, odo: x.odo == null ? null : +x.odo, state: ['driving', 'parked', 'charging'].includes(x.state) ? x.state : 'parked', ac: !!x.ac, ambient: x.ambient == null ? null : +x.ambient, note: String(x.note || '').slice(0, 200) }));
            const ids = new Set(state.log.map((x) => x.id));
            state.log.push(...clean.filter((x) => !ids.has(x.id)));
            kv.set('log', state.log);
            toast(`Imported ${clean.length} readings.`);
            renderLog();
          } catch (x) { toast('Could not read that file: ' + x.message); }
        } } })))),
      h('div', { class: 'scroll-x' }, h('table', {}, h('tr', {}, h('th', { text: 'When' }), h('th', { class: 'num', text: 'Charge' }), h('th', { class: 'num', text: 'Odometer' }), h('th', { text: 'Since previous' }), h('th', { class: 'num', text: 'Result' }), h('th', { text: '' })),
        sorted.map((e) => {
          const leg = legBy.get(e.id);
          let res = '';
          if (leg && leg.whKm != null) res = `${leg.km} km · ${leg.whKm} Wh/km`;
          else if (leg && leg.pctPerDay != null) res = `${fmt(leg.dSoc, 1)} pts in ${leg.hours} h (${leg.pctPerDay}%/day)`;
          else if (leg) res = `${leg.dSoc > 0 ? '+' : ''}${fmt(leg.dSoc, 1)} pts`;
          return h('tr', {}, h('td', { text: when(e.t) }), h('td', { class: 'num', text: fmt(e.soc, 0, '%') }), h('td', { class: 'num', text: e.odo != null ? fmt(e.odo, 0) : '—' }),
            h('td', { text: `${e.state}${e.ac ? ' · A/C' : ''}${e.note ? ' · ' + e.note : ''}` }), h('td', { class: 'num', text: res }),
            h('td', {}, h('button', { class: 'btn small danger', text: 'Delete', 'aria-label': 'Delete reading', on: { click: () => { state.log = state.log.filter((x) => x.id !== e.id); kv.set('log', state.log); renderLog(); } } })));
        }))));
    root.replaceChildren(h('div', { class: 'grid2' }, form, findings), h('div', { style: { height: '0.9rem' } }), table);
  }

  /* ------------------------------------------------------------------ *
   * Sessions
   * ------------------------------------------------------------------ */
  async function renderSessions() {
    const root = $('#view-sessions');
    const list = await sessions.list();
    const importBtn = h('label', { class: 'btn' }, 'Import session', h('input', { type: 'file', accept: '.json,application/json', hidden: true, on: { change: async (e) => {
      try {
        const s = JSON.parse(await e.target.files[0].text());
        if (!s || !Array.isArray(s.samples)) throw new Error('no samples in file');
        s.id = 'i' + Date.now().toString(36);
        s.name = String(s.name || 'Imported session').slice(0, 120);
        s.samples = s.samples.filter((x) => x && isFinite(x.t));
        s.startedAt = s.samples.length ? s.samples[0].t : Date.now();
        await sessions.put(s);
        toast('Imported.');
        renderSessions();
      } catch (x) { toast('Could not import: ' + x.message); }
    } } }));
    root.replaceChildren(h('div', { class: 'card' }, h('div', { class: 'row between' }, h('h2', { text: 'Saved sessions' }), importBtn),
      h('p', { class: 'muted', text: 'Stored only in this browser. Export to keep a copy, compare months apart, or move to another device.' }),
      list.length ? h('div', { class: 'scroll-x' }, h('table', {}, h('tr', {}, h('th', { text: 'Name' }), h('th', { text: 'Started' }), h('th', { class: 'num', text: 'Samples' }), h('th', { text: '' })),
        list.map((s) => h('tr', {}, h('td', { text: s.name }), h('td', { text: when(s.startedAt) }), h('td', { class: 'num', text: s.count }),
          h('td', {}, h('div', { class: 'row' },
            h('button', { class: 'btn small', text: 'Report', on: { click: async () => { state.report = { source: s.id, session: await sessions.get(s.id) }; show('report'); } } }),
            h('button', { class: 'btn small', text: 'JSON', on: { click: async () => download(`packpulse-${s.id}.json`, JSON.stringify(await sessions.get(s.id))) } }),
            h('button', { class: 'btn small', text: 'CSV', on: { click: async () => download(`packpulse-${s.id}.csv`, toCsv((await sessions.get(s.id)).samples), 'text/csv') } }),
            h('button', { class: 'btn small danger', text: 'Delete', on: { click: async () => { if (confirm(`Delete "${s.name}"?`)) { await sessions.del(s.id); renderSessions(); } } } }))))))) : h('p', { text: 'No sessions yet.' })));
  }

  /* ------------------------------------------------------------------ *
   * Discover
   * ------------------------------------------------------------------ */
  const disc = { busy: false, stop: false, modules: null, tx: '7E4', rx: '7EC', from: 'D000', to: 'D0FF', label: '', known: '', watchDid: '', watch: null, selA: null, selB: null, role: 'soc', session: '' };
  function saveSnaps() {
    // keep storage bounded
    if (state.snapshots.length > 30) state.snapshots = state.snapshots.slice(-30);
    kv.set('snapshots', state.snapshots);
  }
  async function exclusive(fn) {
    if (!state.conn) return toast('Connect an adapter first.');
    if (disc.busy) return;
    disc.busy = true;
    disc.stop = false;
    const wasPolling = !!(state.conn && state.conn.poller);
    await pausePolling();
    try { await fn(state.conn.elm); } catch (e) { toast(e.message, 6000); logLine('err', e.message); }
    disc.busy = false;
    if (wasPolling && state.conn) startPolling();
    renderDiscover();
  }
  function ensureUserProfile() {
    let p = activeProfile();
    if (!state.userProfiles.includes(p)) {
      const copy = JSON.parse(JSON.stringify(p));
      copy.id = p.id === 'punch-template' ? 'my-punch' : 'my-' + p.id;
      let n = 2;
      while (allProfiles().some((x) => x.id === copy.id)) copy.id = copy.id.replace(/-\d+$/, '') + '-' + n++;
      copy.name = p.id === 'punch-template' ? 'My Punch.ev' : 'My copy of ' + p.name;
      state.userProfiles.push(copy);
      state.activeProfileId = copy.id;
      kv.set('activeProfile', copy.id);
      p = copy;
    }
    return p;
  }
  function saveProfiles() {
    kv.set('profiles', state.userProfiles);
  }
  function renderDiscover() {
    const root = $('#view-discover');
    const inp = (key, ph, w) => h('input', { value: disc[key], placeholder: ph, style: { width: w || '90px' }, on: { input: (e) => (disc[key] = e.target.value.trim()) } });
    const prog = h('div', { class: 'progress' }, h('div', { id: 'disc-prog' }));
    const progText = h('div', { class: 'muted', id: 'disc-text' });
    const setProg = (f, t) => { const b = $('#disc-prog'); if (b) b.style.width = Math.round(f * 100) + '%'; const x = $('#disc-text'); if (x) x.textContent = t; };
    const intro = h('div', { class: 'card' }, h('h2', { text: 'Discover your car\'s battery data' }),
      h('p', { text: 'Tata does not publish the identifiers its battery module uses, so PackPulse helps you find them on your own car. Every request here only reads. Do this parked, with the car switched on (READY).' }),
      h('ol', {}, h('li', { text: 'Find modules — see which addresses answer.' }), h('li', { text: 'Sweep a module — record every identifier that answers, as a labelled snapshot. Note a value you can see (e.g. the dashboard charge %).' }),
        h('li', { text: 'Take more snapshots after the value has changed (drive a little, or charge). Three or more make the match reliable.' }), h('li', { text: 'Calibrate — PackPulse tests every byte position for a tidy rule that reproduces your noted values, and you add the best match to your profile.' })),
      state.conn ? null : h('div', { class: 'notice warn', text: 'Not connected. Snapshots you already took can still be compared and calibrated.' }));

    const modules = h('div', { class: 'card' }, h('h3', { text: '1 · Find modules' }),
      h('p', { class: 'muted', text: 'Tries the eight standard diagnostic addresses (7E0–7E7) with "tester present" and asks each for its VIN and part number.' }),
      h('div', { class: 'row' }, h('button', { class: 'btn', text: disc.busy ? 'Busy…' : 'Find modules', disabled: disc.busy || !state.conn, on: { click: () => exclusive(async (elm) => {
        disc.modules = await PP.discover.findModules(elm, null, (i, n, p) => setProg(i / n, p ? 'Trying ' + p.tx : 'Done'), () => disc.stop);
      }) } })),
      disc.modules ? (disc.modules.length ? h('table', {}, h('tr', {}, h('th', { text: 'Ask on' }), h('th', { text: 'Answers on' }), h('th', { text: 'VIN / part' }), h('th', { text: '' })),
        disc.modules.map((m) => h('tr', {}, h('td', { class: 'mono', text: m.tx }), h('td', { class: 'mono', text: m.rx }), h('td', { text: [m.vin, m.part].filter(Boolean).join(' · ') || '—' }),
          h('td', {}, h('button', { class: 'btn small', text: 'Use for sweep', on: { click: () => { disc.tx = m.tx; disc.rx = m.rx; renderDiscover(); } } })))))
        : h('p', { text: 'No module answered on 7E0–7E7. The car may use other addresses or 29-bit identifiers; check that the car is on, and try the adapter console.' })) : null);

    const sweep = h('div', { class: 'card' }, h('h3', { text: '2 · Sweep identifiers into a snapshot' }),
      h('div', { class: 'row' }, h('label', { class: 'field', style: { flex: 'none' } }, 'Ask on', inp('tx', '7E4')), h('label', { class: 'field', style: { flex: 'none' } }, 'Answers on', inp('rx', '7EC')),
        h('label', { class: 'field', style: { flex: 'none' } }, 'From', inp('from', '0100')), h('label', { class: 'field', style: { flex: 'none' } }, 'To', inp('to', '01FF')),
        h('label', { class: 'field', style: { flex: 'none' } }, 'Session', h('select', { on: { change: (e) => (disc.session = e.target.value) } }, h('option', { value: '', selected: !disc.session, text: 'default' }), h('option', { value: '03', selected: disc.session === '03', text: 'extended (10 03)' })))),
      h('div', { class: 'row', style: { marginTop: '0.5rem' } }, h('label', { class: 'field' }, 'Snapshot label', inp('label', 'e.g. after charging, parked', '100%')),
        h('label', { class: 'field', style: { flex: 'none' } }, 'Dashboard value now (optional)', inp('known', 'e.g. 78'))),
      h('p', { class: 'muted', text: 'Ranges to try first: F180–F1FF (standard identification), then blocks such as 0100–01FF, 4800–49FF, D000–D1FF, DD00–DDFF. A 256-identifier sweep takes 10–60 s depending on the adapter.' }),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', text: 'Sweep', disabled: disc.busy || !state.conn, on: { click: () => exclusive(async (elm) => {
          const target = { tx: disc.tx, rx: disc.rx, session: disc.session };
          const hits = await PP.discover.sweep(elm, target, disc.from, disc.to, (i, n, d, found) => setProg(i / n, d ? `Reading ${d} · ${found} answered` : `Done · ${found} answered`), () => disc.stop);
          const data = {};
          for (const k in hits) data[k] = Array.from(hits[k]);
          state.snapshots.push({ id: 'n' + Date.now().toString(36), at: Date.now(), label: disc.label || 'Snapshot ' + (state.snapshots.length + 1), tx: disc.tx, rx: disc.rx, range: disc.from + '–' + disc.to, data, value: disc.known === '' ? null : +disc.known });
          saveSnaps();
          toast(`Snapshot saved: ${Object.keys(hits).length} identifiers answered.`);
        }) } }),
        h('button', { class: 'btn', text: 'Stop', disabled: !disc.busy, on: { click: () => (disc.stop = true) } })),
      h('div', { style: { marginTop: '0.5rem' } }, prog, progText));

    const snaps = state.snapshots;
    const snapCard = h('div', { class: 'card' }, h('h3', { text: '3 · Snapshots' }),
      snaps.length ? h('div', { class: 'scroll-x' }, h('table', {}, h('tr', {}, h('th', { text: 'A' }), h('th', { text: 'B' }), h('th', { text: 'Label' }), h('th', { text: 'Module / range' }), h('th', { class: 'num', text: 'Answered' }), h('th', { text: 'Noted value' }), h('th', { text: '' })),
        snaps.map((s) => h('tr', {},
          h('td', {}, h('input', { type: 'radio', name: 'sa', checked: disc.selA === s.id, on: { change: () => { disc.selA = s.id; renderDiscover(); } } })),
          h('td', {}, h('input', { type: 'radio', name: 'sb', checked: disc.selB === s.id, on: { change: () => { disc.selB = s.id; renderDiscover(); } } })),
          h('td', { text: `${s.label} · ${when(s.at)}` }), h('td', { class: 'mono', text: `${s.tx} ${s.range}` }), h('td', { class: 'num', text: Object.keys(s.data).length }),
          h('td', {}, h('input', { type: 'number', step: 'any', value: s.value == null ? '' : s.value, style: { width: '80px' }, on: { change: (e) => { s.value = e.target.value === '' ? null : +e.target.value; saveSnaps(); } } })),
          h('td', {}, h('div', { class: 'row' },
            h('button', { class: 'btn small', text: 'Export', on: { click: () => download(`packpulse-snapshot-${s.id}.json`, JSON.stringify(s)) } }),
            h('button', { class: 'btn small danger', text: 'Delete', on: { click: () => { state.snapshots = snaps.filter((x) => x !== s); saveSnaps(); renderDiscover(); } } }))))))) : h('p', { class: 'muted', text: 'No snapshots yet.' }),
      h('label', { class: 'btn small', style: { marginTop: '0.5rem', display: 'inline-block' } }, 'Import snapshot', h('input', { type: 'file', accept: '.json', hidden: true, on: { change: async (e) => {
        try {
          const s = JSON.parse(await e.target.files[0].text());
          if (!s || typeof s.data !== 'object') throw new Error('not a snapshot');
          const data = {};
          for (const k in s.data) if (/^[0-9A-F]{4}$/i.test(k) && Array.isArray(s.data[k])) data[k.toUpperCase()] = s.data[k].map((b) => +b & 255);
          state.snapshots.push({ id: 'n' + Date.now().toString(36), at: +s.at || Date.now(), label: String(s.label || 'Imported').slice(0, 80), tx: String(s.tx || '?').slice(0, 8), rx: String(s.rx || '').slice(0, 8), range: String(s.range || '').slice(0, 20), data, value: s.value == null ? null : +s.value });
          saveSnaps();
          renderDiscover();
        } catch (x) { toast('Could not import: ' + x.message); }
      } } })));

    const A = snaps.find((s) => s.id === disc.selA), B = snaps.find((s) => s.id === disc.selB);
    const diffCard = h('div', { class: 'card' }, h('h3', { text: '4 · Compare two snapshots (A → B)' }));
    if (A && B && A !== B) {
      const D = PP.discover.diff(A, B);
      const bytes = (arr, changed) => h('span', { class: 'mono' }, arr.map((b, i) => h('span', { class: changed.includes(i) ? 'chg' : '', text: b.toString(16).toUpperCase().padStart(2, '0') + ' ' })));
      diffCard.append(h('p', { class: 'muted', text: `${D.length} identifiers changed. Highlighted bytes differ. Values that rise while charging and fall while driving are charge, energy or voltage candidates; ones that flip sign between driving and charging are current.` }),
        h('div', { class: 'scroll-x' }, h('table', {}, h('tr', {}, h('th', { text: 'ID' }), h('th', { text: 'A' }), h('th', { text: 'B' })),
          D.slice(0, 150).map((d) => h('tr', {}, h('td', { class: 'mono', text: d.did }), h('td', {}, bytes(d.a, d.changed)), h('td', {}, bytes(d.b, d.changed)))))));
    } else diffCard.append(h('p', { class: 'muted', text: 'Pick snapshot A and B in the table above.' }));

    const withVal = snaps.filter((s) => s.value != null);
    const roleSel = h('select', { on: { change: (e) => { disc.role = e.target.value; renderDiscover(); } } }, Object.entries(PP.ROLES).filter(([k]) => !['cells', 'temps', 'vin', 'cellMaxId', 'cellMinId'].includes(k)).map(([k, r]) => h('option', { value: k, selected: disc.role === k, text: `${r.label}${r.unit ? ' (' + r.unit + ')' : ''}` })));
    const cal = h('div', { class: 'card' }, h('h3', { text: '5 · Calibrate: which bytes hold my value?' }),
      h('p', { class: 'muted', text: `Uses snapshots with a noted value (${withVal.length} now). Each noted value should be what you saw when that snapshot was taken, in the unit shown.` }),
      h('div', { class: 'row' }, h('label', { class: 'field' }, 'The noted values are', roleSel)));
    if (withVal.length >= 2) {
      const tol = disc.role === 'packV' ? 1.5 : disc.role === 'packI' ? 2 : disc.role.startsWith('cell') ? 0.01 : disc.role === 'odo' ? 1 : 0.6;
      const C = PP.discover.calibrate(withVal, { tolerance: tol });
      if (!C.length) cal.append(h('p', { text: 'No byte position reproduces all noted values with a tidy rule. Check the noted values, or sweep another range.' }));
      else {
        if (withVal.length < 3) cal.append(h('div', { class: 'notice warn', text: 'With only two snapshots many positions fit by chance. Add a third snapshot at a clearly different value before trusting a match.' }));
        cal.append(h('div', { class: 'scroll-x' }, h('table', {}, h('tr', {}, h('th', { text: 'ID' }), h('th', { text: 'Bytes' }), h('th', { text: 'Rule' }), h('th', { class: 'num', text: 'Worst error' }), h('th', { text: '' })),
          C.slice(0, 12).map((c) => h('tr', {}, h('td', { class: 'mono', text: '22 ' + c.did }), h('td', { text: `${c.start}–${c.start + c.len - 1}${c.signed ? ' signed' : ''}${c.endian === 'le' ? ' little-endian' : ''}` }),
            h('td', { class: 'mono', text: `raw × ${+c.scale.toPrecision(4)}${c.offset ? (c.offset > 0 ? ' + ' : ' − ') + Math.abs(c.offset) : ''}` }), h('td', { class: 'num', text: (+c.err.toFixed(3)).toString() }),
            h('td', {}, h('button', { class: 'btn small', text: 'Add to my profile', on: { click: () => {
              const p = ensureUserProfile();
              const snap = withVal[0];
              let ecuKey = Object.keys(p.ecus).find((k) => p.ecus[k].tx === snap.tx);
              if (!ecuKey) { ecuKey = 'm' + snap.tx; p.ecus[ecuKey] = { tx: snap.tx, rx: snap.rx, name: 'Module ' + snap.tx }; }
              const param = { id: 'u_' + disc.role + '_' + Date.now().toString(36), role: disc.role, ecu: ecuKey, cmd: '22' + c.did, decode: { type: 'num', start: c.start, len: c.len, signed: c.signed, endian: c.endian, scale: c.scale, offset: c.offset }, every: 1, verified: withVal.length >= 3, note: `Calibrated from ${withVal.length} snapshots on ${new Date().toLocaleDateString()}` };
              // replace an empty placeholder for the same role, if any
              const empty = p.params.findIndex((x) => x.role === disc.role && !x.cmd);
              if (empty >= 0) p.params.splice(empty, 1, param); else p.params.push(param);
              saveProfiles();
              toast(`Added to "${p.name}". Reconnect (or restart polling) to use it.`);
              if (state.conn && !disc.busy) { pausePolling().then(startPolling); }
            } } })))))));
      }
    }

    const watchOut = h('div', { class: 'mono', id: 'watch-out', style: { marginTop: '0.4rem' } });
    const watch = h('div', { class: 'card' }, h('h3', { text: 'Watch one identifier live' }),
      h('p', { class: 'muted', text: 'Reads one identifier every second and highlights bytes that change. Switch the A/C or headlights on and off and watch for current; press the accelerator gently in READY for power.' }),
      h('div', { class: 'row' }, h('label', { class: 'field', style: { flex: 'none' } }, 'Identifier', inp('watchDid', 'D004')),
        disc.watch ? h('button', { class: 'btn', text: 'Stop watching', on: { click: () => (disc.watch.stop = true) } })
          : h('button', { class: 'btn', text: 'Watch', disabled: disc.busy || !state.conn, on: { click: () => exclusive(async (elm) => {
            if (!/^[0-9A-F]{4}$/i.test(disc.watchDid)) throw new Error('Identifier must be 4 hex digits, e.g. D004');
            disc.watch = { stop: false };
            renderDiscover();
            let prev = null;
            while (!disc.watch.stop && state.conn) {
              const r = await elm.request('22' + disc.watchDid.toUpperCase(), { tx: disc.tx, rx: disc.rx, session: disc.session }, 1500).catch((e) => ({ ok: false, reason: e.message }));
              const out = $('#watch-out');
              if (out) {
                if (r.ok) {
                  const cur = Array.from(r.payload);
                  out.replaceChildren(...cur.map((b, i) => h('span', { class: prev && prev[i] !== b ? 'chg' : '', text: b.toString(16).toUpperCase().padStart(2, '0') + ' ' })), h('span', { class: 'muted', text: '  ' + new Date().toLocaleTimeString() }));
                  prev = cur;
                } else out.textContent = '✖ ' + r.reason;
              }
              await new Promise((res) => setTimeout(res, 1000));
            }
            disc.watch = null;
          }) } })),
      watchOut);

    root.replaceChildren(intro, h('div', { class: 'grid2' }, modules, sweep), h('div', { style: { height: '0.9rem' } }), snapCard, diffCard, cal, watch);
  }

  /* ------------------------------------------------------------------ *
   * Profiles
   * ------------------------------------------------------------------ */
  function renderProfiles() {
    const root = $('#view-profiles');
    const p = activeProfile();
    const isUser = state.userProfiles.includes(p);
    const ta = h('textarea', { spellcheck: false }, JSON.stringify(p, null, 2));
    const msg = h('div');
    const saveFromText = () => {
      let obj;
      try { obj = JSON.parse(ta.value); } catch (e) { msg.replaceChildren(h('div', { class: 'notice warn', text: 'Not valid JSON: ' + e.message })); return; }
      const errs = PP.validateProfile(obj);
      if (errs.length) { msg.replaceChildren(h('div', { class: 'notice warn' }, h('strong', { text: 'Not saved:' }), h('ul', {}, errs.map((e) => h('li', { text: e }))))); return; }
      if (PP.BUILTIN_PROFILES.some((b) => b.id === obj.id)) obj.id = 'my-' + obj.id;
      state.userProfiles = state.userProfiles.filter((x) => x !== p && x.id !== obj.id);
      state.userProfiles.push(obj);
      state.activeProfileId = obj.id;
      kv.set('activeProfile', obj.id);
      saveProfiles();
      toast('Profile saved.');
      renderProfiles();
    };
    root.replaceChildren(
      h('div', { class: 'card' }, h('div', { class: 'row' }, h('label', { class: 'field' }, 'Active profile', h('select', { on: { change: (e) => { state.activeProfileId = e.target.value; kv.set('activeProfile', e.target.value); renderProfiles(); } } },
        allProfiles().map((x) => h('option', { value: x.id, selected: x.id === p.id, text: x.name + (state.userProfiles.includes(x) ? ' (yours)' : ' (built-in)') }))))),
        h('p', { class: 'muted', text: p.description || '' }),
        h('div', { class: 'scroll-x' }, h('table', {}, h('tr', {}, h('th', { text: 'Reads' }), h('th', { text: 'Module' }), h('th', { text: 'Request' }), h('th', { text: 'Decode' }), h('th', { text: 'Status' })),
          p.params.map((x) => h('tr', {}, h('td', { text: (PP.ROLES[x.role] || {}).label || x.role }), h('td', { class: 'mono', text: x.ecu === 'adapter' ? 'adapter' : `${(p.ecus[x.ecu] || {}).tx || '?'}→${(p.ecus[x.ecu] || {}).rx || 'any'}` }),
            h('td', { class: 'mono', text: x.cmd || '(empty)' }),
            h('td', { class: 'mono', text: x.decode ? (x.decode.type === 'num' || !x.decode.type ? `bytes ${x.decode.start || 0}+${x.decode.len || 1}${x.decode.signed ? ' s' : ''} ×${+(x.decode.scale ?? 1).toPrecision(4)}${x.decode.offset ? ' ' + (x.decode.offset > 0 ? '+' : '') + x.decode.offset : ''}` : x.decode.type) : '' }),
            h('td', {}, x.cmd ? (x.verified ? statusChip('good') : h('span', { class: 'status watch', text: 'Unverified' })) : h('span', { class: 'status na', text: 'Empty' }))))))),
      h('div', { class: 'card' }, h('h3', { text: isUser ? 'Edit (JSON)' : 'Built-in — edit to save your own copy' }),
        h('p', { class: 'muted', text: 'Decoding is declarative (byte positions, scale, offset); profiles cannot contain code, and any write or clear command is rejected on save.' }),
        ta, msg,
        h('div', { class: 'row', style: { marginTop: '0.5rem' } },
          h('button', { class: 'btn primary', text: isUser ? 'Save' : 'Save as my profile', on: { click: saveFromText } }),
          h('button', { class: 'btn', text: 'Export', on: { click: () => download(`packpulse-profile-${p.id}.json`, JSON.stringify(p, null, 2)) } }),
          h('label', { class: 'btn' }, 'Import', h('input', { type: 'file', accept: '.json', hidden: true, on: { change: async (e) => { ta.value = await e.target.files[0].text(); saveFromText(); } } })),
          isUser ? h('button', { class: 'btn danger', text: 'Delete', on: { click: () => { if (!confirm('Delete this profile?')) return; state.userProfiles = state.userProfiles.filter((x) => x !== p); saveProfiles(); state.activeProfileId = 'punch-template'; kv.set('activeProfile', 'punch-template'); renderProfiles(); } } }) : null)));
  }

  /* ------------------------------------------------------------------ *
   * Help
   * ------------------------------------------------------------------ */
  function renderHelp() {
    const root = $('#view-help');
    const sec = (title, ...items) => [h('h3', { text: title }), ...items];
    const ul = (...li) => h('ul', {}, li.map((t) => h('li', { text: t })));
    root.replaceChildren(h('div', { class: 'card help' },
      h('h2', { text: 'How to use PackPulse' }),
      ...sec('Two ways to assess your battery',
        ul('Without an adapter: the SOC log tab. Note charge % and odometer at the start and end of drives, and before and after parking. PackPulse works out Wh/km, range from 100%, the effect of A/C, and parked drain.',
          'With an OBD adapter: live readings, recorded sessions, and a full report — capacity, cell balance, weak cells, resistance, temperatures, and a breakdown of where each point of charge went.')),
      ...sec('What you need',
        ul('An ELM327-compatible OBD-II adapter. Bluetooth LE models connect from Android phones and laptops; USB models (and classic Bluetooth paired as a COM port) work on laptops. Cheap clones vary — if one misbehaves, a better-known brand usually fixes it.',
          'Chrome or Edge (Android, Windows, macOS, Linux, ChromeOS). iPhone/iPad browsers have no Web Bluetooth.',
          'The page must be opened from https:// or from a file on your computer for Bluetooth/USB access.')),
      ...sec('Getting battery data from a Punch.ev',
        ul('Standard OBD-II gives little on most EVs. The battery module answers manufacturer-specific identifiers, which Tata does not publish, and PackPulse does not ship guessed ones.',
          'Use Discover: find modules, sweep identifier ranges into snapshots while noting what the dashboard shows, then let Calibrate find the bytes. Map at least charge %, pack voltage and pack current first — those unlock most of the report.',
          'Export your finished profile and keep it; you can share it with other owners (it contains no personal data).')),
      ...sec('Reading the results',
        ul('"Reported" values come from the car. "Calculated" values are PackPulse estimates; each shows how it was worked out.',
          'Capacity needs a big change in charge (≥ 30 points, e.g. a 20→100% charge) for a firm figure.',
          'Cell spread on LFP is only meaningful near empty or full; in the middle the voltage curve is flat and hides differences.',
          'Pack resistance is most useful as a trend: record the same kind of drive every few months and compare.',
          'Sudden charge drops are corrections by the battery computer. The report says whether a damaged cell caused one, or whether it was a normal re-estimate (common on LFP if the car has not been charged to 100% for a while).')),
      ...sec('Is a damaged cell behind my charge drop?',
        ul('The report checks every cell for three signs of damage: low capacity (falls behind the others as the charge drops), high resistance (sags more under load), and sitting low at rest (imbalance or self-discharge).',
          'Each sudden charge drop — the reading falling faster than the energy taken out explains — is traced to the cell that was lowest at that moment, corrected for its own sag under load. If that cell is flagged, it is named as the likely cause; if all cells were close together, the drop is a normal re-estimate by the battery computer, not a damaged cell.',
          'Best data: map the full cell-voltage list (not only highest/lowest cell), then record a drive that goes down to about 20% charge, with some firm acceleration and a few minutes parked at the end.',
          'With only highest/lowest cell readings PackPulse can name a suspect but not confirm it.',
          'Repeat every few weeks: a cell whose gap keeps growing is getting worse.')),
      ...sec('Safety and privacy',
        ul('PackPulse only reads. A gate in the code refuses clear-codes, write, routine, reset and security-access commands before they reach the adapter — including in imported profiles and the console.',
          'Read while parked, or let a passenger operate the phone. Do not interact with the screen while driving.',
          'Everything is stored in this browser. Nothing is sent anywhere.',
          'This is a diagnostic aid, not a substitute for an authorised service check. Battery or warranty decisions should be made with your service centre.'))));
  }

  /* ------------------------------------------------------------------ *
   * Boot
   * ------------------------------------------------------------------ */
  applyTheme();
  updatePills();
  show('connect');
  window.addEventListener('beforeunload', (e) => {
    if (state.recording && state.recording.samples.length) {
      sessions.put(state.recording);
      e.preventDefault();
      e.returnValue = '';
    }
  });
  let resizeT;
  window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (state.view === 'live') updateLive(); else if (state.view === 'report') renderReport(); }, 250); });
  window.PackPulse = { state, show }; // for debugging from the console
})();
