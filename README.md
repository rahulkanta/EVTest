# PackPulse — EV battery check in your browser

PackPulse reads your EV's battery data through a cheap ELM327-type OBD-II adapter. It assesses battery health and explains **why your state of charge (SOC) dropped**. It runs in Chrome or Edge on Android phones and laptops, installs nothing, and keeps all data on your device.

It was written with the Tata Punch.ev (LFP pack, 25 / 35 kWh) in mind, but nothing is hard-wired to one car.

## What it does

| | |
|---|---|
| **Live** | Charge, health (SOH), pack voltage and current, power, highest/lowest cell, cell spread, pack temperatures, speed, 12 V system, odometer. Includes a per-cell voltage chart. |
| **Record and report** | Record a drive, an overnight park or a charge. The report covers:<br>• damaged cells (named by number) and whether they caused a charge drop<br>• state of health and measured capacity<br>• cell balance<br>• pack resistance<br>• temperature range<br>• 12 V health |
| **Is a damaged cell behind the charge drop?** | Checks every cell for three signs of damage:<br>• **low capacity**: falls behind the others as the charge drops<br>• **high resistance**: sags more under load<br>• **sits low at rest**: imbalance or self-discharge<br>Each sudden charge drop (the reading falling faster than the energy used explains) is traced to the cell that was lowest at that moment, after correcting for that cell's own sag under load. The report then says either "caused by damaged cell N" or "normal re-estimate, no damaged cell". With only highest/lowest cell values mapped, it names suspects instead of confirming them. |
| **SOC log (no adapter needed)** | Note charge % and odometer by hand. You get Wh/km, range from 100%, A/C vs no-A/C, and parked drain. |
| **Discover** | Finds the battery module's identifiers on *your* car (see below), with read-only sweeps, snapshot comparison and automatic calibration. |
| **Demo car** | A virtual adapter and a made-up car with planted faults, so you can try every screen without a car. |

## Important: Punch.ev battery identifiers

Tata does not publish the diagnostic identifiers its battery module uses. I found no reliable public list, and PackPulse does **not** ship guessed or copied ones.

Out of the box you get the standard OBD-II readings, plus the **Discover** workflow to map your car once:

1. **Find modules.** Shows which diagnostic addresses answer.
2. **Sweep** a module's identifier ranges into a *snapshot*. Note the charge % shown on the dashboard.
3. Take two or more further snapshots after the charge has changed. Drive a bit, or charge.
4. **Calibrate.** PackPulse tests every byte position and suggests the rule that reproduces your noted values. Press **Add to my profile**.
5. Map at least *charge %, pack voltage and pack current* first. Then map the **full cell-voltage list** if the car offers it. The cell check works best with it; with only highest/lowest cell it can name suspects but not confirm them.
6. Export the profile and keep it. It contains no personal data, so you can share it with other owners.

## Running it

**Laptop (Windows / macOS / Linux / ChromeOS):** open `index.html` in Chrome or Edge.
If Bluetooth or USB access is refused when opened from a file, serve the folder locally instead:

```bash
cd packpulse
```

```bash
python3 -m http.server 8000
```

Then open `http://localhost:8000`.

**Android phone:** the page must be served over `https://`. The easiest free options:
- **Netlify Drop** (app.netlify.com/drop): drag the `packpulse` folder onto the page.
- **GitHub Pages:** push the folder to a repository and enable Pages.
- Then open the URL in Chrome on the phone. "Add to Home screen" makes it feel like an app.

**iPhone / iPad:** Safari has no Web Bluetooth. The SOC log and the demo work. For live data, use an Android phone or a laptop, or a Web-Bluetooth browser app such as Bluefy.

## Adapters

- **Bluetooth LE ELM327** (for example Vgate iCar Pro BLE, OBDLink CX, Veepeak BLE+): works on Android and laptops. Connect from the app, not from the phone's Bluetooth settings.
- **USB ELM327:** laptops, via "USB / serial port". Try 38400 baud first, then 115200.
- **Classic Bluetooth (SPP) adapters:** laptops only, once paired as a COM port. Phones can't use them from a browser.
- **Wi-Fi adapters:** not supported. Browsers can't open raw TCP connections.

Very cheap clones are hit-and-miss. If one misbehaves, a known brand usually fixes it.

## Safety

- **Read-only by construction.** A gate in `js/elm.js` refuses anything that could clear codes, write data, run routines, reset modules, unlock security or reflash. The gate applies to everything sent to the adapter, including imported profiles and the console. The test suite checks it.
- **Profiles can't contain code.** Decoding is declarative: byte positions, scale and offset.
- **Use it while parked**, or let a passenger operate it.
- **Unplug the adapter when you're not logging.** Some adapters keep modules awake and drain the battery.
- **It's an aid, not a verdict.** Make battery and warranty decisions with your service centre.

## Development

Plain JavaScript, no build step, no dependencies.

```bash
node tests/run-tests.js
```

The tests run the full stack (driver → ISO-TP parsing → profile decoding → poller → analysis → Discover calibration) against the virtual car on a simulated clock. They check that the analysis finds the planted faults:
- the 91 Ah capacity
- the ~77 mΩ pack resistance
- low-capacity cell 37
- high-resistance cell 61
- the 4-point charge drop, traced to cell 37

They also check that a fault-free car raises no false alarm.

| File | Purpose |
|---|---|
| `js/elm.js` | ELM327 driver, ISO-TP reassembly, read-only safety gate |
| `js/transports.js` | Web Bluetooth and Web Serial |
| `js/profiles.js` | Vehicle profiles, declarative decoding, poller |
| `js/analysis.js` | Battery assessment and SOC-drop attribution (pure functions) |
| `js/discover.js` | Module finder, identifier sweep, snapshot diff, calibration |
| `js/sim.js` | Virtual adapter and demo car |
| `js/store.js` | localStorage / IndexedDB, CSV export |
| `js/charts.js` | SVG charts |
| `js/app.js` | User interface |

## Legal

PackPulse is independent and not affiliated with or endorsed by Tata Motors. Vehicle names are used only to describe compatibility. It uses only public standards: SAE J1979 / ISO 15765 OBD-II, ISO 14229 UDS, and the ELM327 command set. Its code, the demo car and its identifiers are original.

Licensed under the MIT License (see `LICENSE`).
