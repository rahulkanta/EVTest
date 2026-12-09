/*
 * PackPulse — ways to reach an ELM327-compatible adapter from a browser.
 *   BleTransport    Web Bluetooth (Chrome / Edge on Android, Windows, macOS, Linux, ChromeOS)
 *   SerialTransport Web Serial (desktop Chrome / Edge: USB adapters and paired classic-Bluetooth COM ports)
 * Every transport exposes: connect(), disconnect(), write(text), onData(cb), name, now().
 */
(function (root) {
  'use strict';
  const PP = (root.PP = root.PP || {});

  // Service UUIDs used by common BLE OBD adapters. Any one is enough; requesting
  // all of them lets the browser expose whichever the adapter has.
  const BLE_SERVICES = [
    '0000fff0-0000-1000-8000-00805f9b34fb',
    '0000ffe0-0000-1000-8000-00805f9b34fb',
    '000018f0-0000-1000-8000-00805f9b34fb',
    'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
    '0000beef-0000-1000-8000-00805f9b34fb',
  ];

  class BleTransport {
    constructor() {
      this.name = 'Bluetooth LE';
      this.cb = () => {};
      this.dec = new TextDecoder();
      this.enc = new TextEncoder();
      this.onDisconnect = () => {};
    }
    static supported() {
      return typeof navigator !== 'undefined' && !!navigator.bluetooth;
    }
    onData(cb) {
      this.cb = cb;
    }
    async connect() {
      this.device = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: BLE_SERVICES });
      this.device.addEventListener('gattserverdisconnected', () => this.onDisconnect());
      const server = await this.device.gatt.connect();
      let services = [];
      for (const uuid of BLE_SERVICES) {
        try { services.push(await server.getPrimaryService(uuid)); } catch (e) { /* not on this adapter */ }
      }
      if (!services.length) throw new Error('This device does not expose a known OBD adapter service.');
      for (const svc of services) {
        const chars = await svc.getCharacteristics();
        const notify = chars.find((c) => c.properties.notify || c.properties.indicate);
        const write = chars.find((c) => c.properties.writeWithoutResponse || c.properties.write);
        if (notify && write) {
          this.rx = notify;
          this.tx = write;
          break;
        }
      }
      if (!this.rx) throw new Error('Adapter found, but no readable/writable channel on it.');
      this.rx.addEventListener('characteristicvaluechanged', (ev) => this.cb(this.dec.decode(ev.target.value)));
      await this.rx.startNotifications();
      this.name = 'Bluetooth LE · ' + (this.device.name || 'adapter');
    }
    async write(text) {
      const bytes = this.enc.encode(text);
      for (let i = 0; i < bytes.length; i += 20) {
        const chunk = bytes.slice(i, i + 20);
        if (this.tx.properties.writeWithoutResponse && this.tx.writeValueWithoutResponse) await this.tx.writeValueWithoutResponse(chunk);
        else await this.tx.writeValue(chunk);
      }
    }
    async disconnect() {
      try { if (this.device && this.device.gatt.connected) this.device.gatt.disconnect(); } catch (e) { /* ignore */ }
    }
    now() {
      return Date.now();
    }
  }

  class SerialTransport {
    constructor(baud) {
      this.baud = baud || 38400;
      this.name = 'USB / serial';
      this.cb = () => {};
      this.onDisconnect = () => {};
    }
    static supported() {
      return typeof navigator !== 'undefined' && !!navigator.serial;
    }
    onData(cb) {
      this.cb = cb;
    }
    async connect() {
      this.port = await navigator.serial.requestPort();
      await this.port.open({ baudRate: this.baud });
      this.writer = this.port.writable.getWriter();
      this.reading = true;
      this._readLoop();
      this.name = `USB / serial · ${this.baud} baud`;
    }
    async _readLoop() {
      const dec = new TextDecoder();
      while (this.reading && this.port.readable) {
        this.reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            if (value) this.cb(dec.decode(value));
          }
        } catch (e) {
          break;
        } finally {
          try { this.reader.releaseLock(); } catch (e) { /* ignore */ }
        }
      }
      if (this.reading) this.onDisconnect();
    }
    async write(text) {
      await this.writer.write(new TextEncoder().encode(text));
    }
    async disconnect() {
      this.reading = false;
      try { if (this.reader) await this.reader.cancel(); } catch (e) { /* ignore */ }
      try { this.writer.releaseLock(); } catch (e) { /* ignore */ }
      try { await this.port.close(); } catch (e) { /* ignore */ }
    }
    now() {
      return Date.now();
    }
  }

  PP.BleTransport = BleTransport;
  PP.SerialTransport = SerialTransport;
})(typeof window !== 'undefined' ? window : globalThis);
