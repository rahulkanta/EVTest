/* PackPulse tests: node tests/run-tests.js */
'use strict';
const path = require('path');
for (const f of ['elm.js', 'profiles.js', 'sim.js', 'analysis.js', 'discover.js']) require(path.join(__dirname, '..', 'js', f));
const PP = globalThis.PP;

let failed = 0, passed = 0;
function ok(cond, name, extra) {
  if (cond) { passed++; console.log('  ✓', name); }
  else { failed++; console.log('  ✗', name, extra !== undefined ? JSON.stringify(extra) : ''); }
}

(async () => {
  console.log('Safety gate');
  for (const c of ['010D', '22D001', '0902', '03', '1003', '3E00', 'ATSH7E4', 'ATCRA7EC', 'ATRV', '190209']) ok(PP.safetyCheck(c) === null, `allows ${c}`, PP.safetyCheck(c));
  for (const c of ['04', '14FFFFFF', '2EF190AA', '3101FF00', '1101', '2701', '2F123403', 'ATPP0CSV01', 'ATMA', '1002', '0', 'AT Z;rm']) ok(PP.safetyCheck(c) !== null, `refuses ${c}`);

  console.log('Frame parsing');
  let r = PP.interpret('010D', PP.parseFrames('7E8 03 41 0D 32 AA AA AA AA\r\r', '010D').frames);
  ok(r.ok && r.payload[0] === 0x32, 'single frame with padding');
  const multi = '7EC 10 09 62 D0 05 0D 05 25\r7EC 21 0C E4 05 AA AA AA AA\r';
  r = PP.interpret('22D005', PP.parseFrames(multi, '22D005').frames);
  ok(r.ok && r.payload.length === 6 && r.payload[2] === 0x25 && r.payload[5] === 0x05, 'multi-frame ISO-TP', r.payload);
  r = PP.interpret('22D0FF', PP.parseFrames('7EC 03 7F 22 31 AA AA AA AA', '22D0FF').frames);
  ok(!r.ok && r.nrc === 0x31, 'negative response decoded');
  r = PP.interpret('22D001', PP.parseFrames('7EC 03 7F 22 78\r7EC 05 62 D0 01 12 34\r', '22D001').frames);
  ok(r.ok && r.payload[0] === 0x12, 'response-pending then answer');
  r = PP.interpret('010D', PP.parseFrames('NO DATA\r', '010D').frames);
  ok(!r.ok, 'NO DATA is not ok');
  r = PP.interpret('010D', PP.parseFrames('7E8 03 41 0C 10 00\r7E8 03 41 0D 28\r', '010D').frames);
  ok(r.ok && r.payload[0] === 0x28, 'ignores reply for a different PID');
  r = PP.interpret('010D', PP.parseFrames('7E803410D32', '010D').frames);
  ok(r.ok && r.payload[0] === 0x32, 'adapter that ignores ATS1 (no spaces)');

  console.log('Decoding');
  ok(PP.decode({ type: 'num', start: 0, len: 2, signed: true, scale: 0.1 }, [0xff, 0x38]) === -20, 'signed 16-bit');
  ok(PP.decode({ type: 'num', start: 0, len: 2, endian: 'le' }, [0x34, 0x12]) === 0x1234, 'little-endian');
  ok(PP.decode({ type: 'atrv' }, [], '12.6V') === 12.6, 'ATRV');
  ok(PP.decode({ type: 'ascii' }, [0x41, 0x42, 0x00]) === 'AB', 'ascii');
  ok(JSON.stringify(PP.decode({ type: 'array', count: 2, size: 1, offset: -40 }, [80, 81])) === '[40,41]', 'array');
  ok(PP.validateProfile(PP.BUILTIN_PROFILES[2]).length === 0, 'demo profile valid');
  ok(PP.validateProfile({ id: 'x1', name: 'x', ecus: { e: {} }, params: [{ role: 'soc', ecu: 'e', cmd: '2EF19000' }] }).length > 0, 'profile with write command rejected');

  console.log('End-to-end against the virtual car (deterministic clock)');
  // Synchronous transport: each command advances the simulated car by a fixed step.
  const vt = new PP.VirtualTransport({ seed: 7 });
  const STEP = 0.6; // simulated seconds per command
  const syncT = {
    name: 'sync', cb: null,
    onData(cb) { this.cb = cb; },
    write(text) {
      const cmd = text.replace(/\s/g, '').toUpperCase();
      vt.car.step(STEP);
      const reply = vt.answer(cmd);
      setImmediate(() => this.cb(reply + '\r\r>'));
    },
    now() { return vt.now(); },
  };
  const elm = new PP.Elm327(syncT);
  const info = await elm.init('6');
  ok(/ELM327/.test(info.id), 'init reads adapter id', info);
  const profile = PP.BUILTIN_PROFILES.find((p) => p.id === 'demo');
  const poller = new PP.Poller(elm, profile);
  poller.running = true;
  const samples = [];
  while (vt.car.t < 7800) samples.push(await poller.tick());
  ok(samples.length > 500, `collected ${samples.length} samples over a full demo cycle`);
  const s0 = samples.find((s) => s.cells);
  ok(s0 && s0.cells.length === 96 && s0.cellDeltaMv > 0, '96 cell voltages decoded from multi-frame reply');
  ok(samples.some((s) => s.vin === 'PPDEMO0EV00000001'), 'VIN decoded');
  ok(Object.values(poller.status).every((x) => x.ok), 'every demo parameter answered', Object.entries(poller.status).filter(([, x]) => !x.ok));

  const A = PP.analysis.analyzeSession(samples, { usableKwh: 30.7, refWhKm: 120, cellsInSeries: 96, chemistry: 'LFP' });
  console.log('    summary', JSON.stringify(A.summary));
  console.log('    capacity', JSON.stringify(A.capacity), 'resistance', JSON.stringify(A.resistance));
  console.log('    balance', JSON.stringify(A.balance));
  console.log('    events', JSON.stringify(A.events));
  console.log('    drain', JSON.stringify(A.drain), 'stationaryKw', A.stationaryKw, 'consumption', JSON.stringify(A.consumption));
  console.log('    attribution', JSON.stringify(A.attribution));
  ok(A.events.some((e) => e.kind === 'drop' && e.excess <= -3 && e.excess >= -5), 'finds the ~4-point charge-reading correction');
  ok(A.capacity && Math.abs(A.capacity.ah - 91) < 5, 'capacity ≈ 91 Ah (true value)', A.capacity);
  ok(A.resistance && A.resistance.packMohm > 60 && A.resistance.packMohm < 110, 'pack resistance in the planted range (~80 mΩ)', A.resistance);
  ok(A.balance && (A.balance.lowCapacityCells || []).some((c) => c.id === 37), 'low-capacity cell 37 identified', A.balance && A.balance.lowCapacityCells);
  ok(!(A.balance.lowCapacityCells || []).some((c) => c.id === 61), 'high-resistance cell 61 not mistaken for low capacity');
  ok(A.balance && (A.balance.highResistanceCells || []).some((c) => c.id === 61), 'high-resistance cell 61 identified', A.balance && A.balance.highResistanceCells);
  ok(A.drain && A.drain.pctPerDay > 0 && A.drain.pctPerDay < 10, 'parked drain computed', A.drain);
  ok(A.stationaryKw > 1.2 && A.stationaryKw < 2, 'A/C draw while stopped ≈ 1.6 kW', A.stationaryKw);
  ok(A.consumption && A.consumption.whKm > 60 && A.consumption.whKm < 250, 'driving Wh/km plausible', A.consumption);
  const attributed = A.attribution.items.reduce((a, x) => a + x.pp, 0);
  ok(Math.abs(attributed - A.attribution.netDrop) < 0.6, 'attribution adds up to the net drop', { attributed, net: A.attribution.netDrop });
  ok(A.reasons.length >= 4, `produced ${A.reasons.length} reasons`);
  A.reasons.forEach((x) => console.log('      [' + x.level + ']', x.title));

  console.log('Cell diagnosis');
  const CC = A.cellCheck;
  ok(CC.mode === 'full' && CC.verdict.level === 'concern', 'faulty car: verdict is "damaged"', CC.verdict);
  const c37 = CC.cells.find((c) => c.id === 37), c61 = CC.cells.find((c) => c.id === 61);
  ok(c37 && c37.issues.map((x) => x.type).join() === 'capacity', 'cell 37 flagged for low capacity only', c37);
  ok(c61 && c61.issues.map((x) => x.type).join() === 'resistance', 'cell 61 flagged for high resistance only', c61);
  ok(CC.cells.length === 2, 'no other cells flagged', CC.cells.map((c) => c.id));
  ok(CC.drops.length === 1 && CC.drops[0].cellId === 37 && CC.drops[0].level === 'concern', 'charge drop traced to cell 37 (not the sagging cell 61)', CC.drops);
  const strip = (arr) => arr.map((x) => { const y = { ...x }; delete y.cells; return y; });
  const X = PP.analysis.analyzeSession(strip(samples), { usableKwh: 30.7, chemistry: 'LFP' }).cellCheck;
  ok(X.mode === 'extremes' && X.verdict.level === 'watch', 'highest/lowest only: suspects, not a firm verdict', X.verdict);
  ok(X.cells.some((c) => c.id === 37 && c.issues[0].type === 'capacity') && X.cells.some((c) => c.id === 61 && c.issues[0].type === 'resistance'), 'highest/lowest only: names 37 (capacity) and 61 (resistance)', X.cells);
  ok(X.drops.length === 1 && X.drops[0].cellId === 37, 'highest/lowest only: drop traced to cell 37', X.drops);
  const healthy = await PP.quickDemoSession(profile, null, { faults: false });
  const H = PP.analysis.analyzeSession(healthy, { usableKwh: 30.7, cellsInSeries: 96, chemistry: 'LFP' }).cellCheck;
  ok(H.verdict.level === 'good' && H.cells.length === 0, 'healthy car: no damaged cell (no false alarm)', H.cells);
  ok(H.drops.length === 1 && H.drops[0].level === 'good', 'healthy car: drop explained as a normal re-estimate, not a cell', H.drops);
  const HX = PP.analysis.analyzeSession(strip(healthy), { usableKwh: 30.7, chemistry: 'LFP' }).cellCheck;
  ok(HX.verdict.level === 'good' && HX.cells.length === 0, 'healthy car, highest/lowest only: no false alarm', HX.cells);
  const N = PP.analysis.analyzeSession(samples.map((x) => ({ t: x.t, soc: x.soc, packV: x.packV, packI: x.packI })), { usableKwh: 30.7 }).cellCheck;
  ok(N.mode === 'none' && N.verdict.level === 'na', 'no cell data: says so instead of guessing');

  console.log('Discover');
  const mods = await PP.discover.findModules(elm);
  ok(mods.length === 2 && mods.some((m) => m.tx === '7E4' && m.vin === 'PPDEMO0EV00000001'), 'finds engine + battery modules', mods);
  const snaps = [];
  for (let k = 0; k < 3; k++) {
    const data = await PP.discover.sweep(elm, { tx: '7E4', rx: '7EC' }, 'D000', 'D03F');
    snaps.push({ data, value: Math.round(vt.car.soc + vt.car.bias) }); // what the dashboard would show
    for (let j = 0; j < 400; j++) vt.car.step(6); // let time pass (charge changes)
  }
  ok(Object.keys(snaps[0].data).length === 10, 'sweep finds the 10 demo identifiers', Object.keys(snaps[0].data));
  ok(PP.discover.diff(snaps[0], snaps[1]).some((d) => d.did === 'D001'), 'diff shows D001 changed');
  const cands = PP.discover.calibrate(snaps);
  const rank = cands.findIndex((c) => c.did === 'D001' && c.start === 0 && c.len === 2 && Math.abs(c.scale - 0.01) < 1e-9);
  ok(rank >= 0 && rank < 3, `calibration ranks D001 bytes 0-1 ×0.01 at #${rank + 1}`, { snaps: snaps.map((x) => x.value), top: cands.slice(0, 3) });

  console.log('Manual log');
  const T = (h) => Date.parse('2026-12-01T00:00:00Z') + h * 3.6e6;
  const L = PP.analysis.analyzeLog([
    { t: T(0), soc: 100, odo: 1000 },
    { t: T(1), soc: 88, odo: 1032, state: 'driving', ac: true },
    { t: T(13), soc: 86, odo: 1032, state: 'parked' },
    { t: T(14), soc: 76, odo: 1062, state: 'driving' },
    { t: T(14.5), soc: 71, odo: 1062, state: 'parked' },
  ], { usableKwh: 25, refWhKm: 120 });
  ok(L.avgWhKm === Math.round((22 / 100) * 25000 / 62), 'average Wh/km from SOC and odometer', L.avgWhKm);
  ok(L.withAc && L.noAc && L.withAc.whKm > L.noAc.whKm, 'A/C vs no-A/C split');
  ok(L.reasons.some((x) => /fell 5 points/.test(x.title)), 'flags fast drop while parked');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
