'use strict';
/*
 * Homebridge plugin for cheap "LEDBLE-01-xxxx" Bluetooth LE RGB strip controllers
 * (the ones paired with the "LED LAMP" phone app, AMICCOM BLE chip).
 *
 * Protocol: write-without-response to characteristic FFE1 (service FFE0), 9-byte frames:
 *   on          7e ff 04 01 ff ff ff ff ef
 *   off         7e ff 04 00 ff ff ff ff ef
 *   colour      7e ff 05 03 RR GG BB ff ef
 *   brightness  7e ff 01 BB 00 ff ff ff ef   (BB = 0..100)
 *
 * Firmware quirk: right after connecting, the controller sends an unsolicited ATT "Exchange MTU
 * Response" (03 17 00). noble matches it to whatever request is pending, then drops the real answer,
 * so service discovery never finishes. patchGatt() makes noble skip the MTU exchange and ignore
 * MTU responses it did not ask for.
 *
 * Adapter resets: every noble instance sends HCI Reset when it starts (another plugin, a scan script).
 * The controller then drops all links without a Disconnection Complete event, and noble keeps the dead
 * link forever: writes without response still "succeed" and nothing reconnects. The kernel keeps it too,
 * and reconnects then silently reuse it. watchAdapter() and the write acknowledgement check detect this,
 * make the kernel drop the link and hand noble the missing event (see LedBleLink.drop).
 * Both rely on internals of the pinned @stoprocent/noble 2.3.2.
 */
const path = require('path');

const PLUGIN_NAME = 'homebridge-ledble-lamp';
const PLATFORM_NAME = 'LedBle';

const SERVICE_UUID = 'ffe0';
const CHAR_UUID = 'ffe1';
// noble's default supervision timeout is 420 ms, far too short for these weak radios: allow 6 s fades
const CONN_PARAMS = { minInterval: 0x0018, maxInterval: 0x0030, latency: 0, timeout: 0x0258 };
const SUPERVISION_MS = CONN_PARAMS.timeout * 10;
// the controller has a tiny buffer: do not burst frames
const FRAME_GAP_MS = 40;
const UNREACHABLE_AFTER_MS = 120000;
// a live link reports every packet as sent within a few connection intervals; a fading one is
// disconnected by the controller after SUPERVISION_MS. Still unsent after this means a dead link.
const ACK_TIMEOUT_MS = SUPERVISION_MS + 2000;
// tell the user when a command had to wait this long for the connection
const SLOW_COMMAND_MS = 3000;
// after HCI Disconnect, wait this long for a real Disconnection Complete before assuming a dead link
const DROP_GRACE_MS = 1000;
const WRITE_TIMEOUT_MS = 5000;

const HCI_EVENT_PKT = 0x04;
const EVT_DISCONN_COMPLETE = 0x05;
const REASON_CONNECTION_TIMEOUT = 0x08;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout: ${what}`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

const cmd = {
  on: () => Buffer.from([0x7e, 0xff, 0x04, 0x01, 0xff, 0xff, 0xff, 0xff, 0xef]),
  off: () => Buffer.from([0x7e, 0xff, 0x04, 0x00, 0xff, 0xff, 0xff, 0xff, 0xef]),
  color: (r, g, b) => Buffer.from([0x7e, 0xff, 0x05, 0x03, r, g, b, 0xff, 0xef]),
  brightness: (v) => Buffer.from([0x7e, 0xff, 0x01, v, 0x00, 0xff, 0xff, 0xff, 0xef]),
};

/** HomeKit hue (0-360) and saturation (0-100) to full-value RGB; brightness is a separate command. */
function hsvToRgb(h, s) {
  const c = Math.max(0, Math.min(100, s)) / 100;
  const hh = ((h % 360) + 360) % 360;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = 1 - c;
  let rgb;
  if (hh < 60) rgb = [c, x, 0];
  else if (hh < 120) rgb = [x, c, 0];
  else if (hh < 180) rgb = [0, c, x];
  else if (hh < 240) rgb = [0, x, c];
  else if (hh < 300) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return rgb.map((v) => Math.round((v + m) * 255));
}

let noble = null;
function getNoble() {
  if (noble) return noble;
  const n = require('@stoprocent/noble');
  noble = n.default || n;
  patchGatt();
  return noble;
}

function patchGatt() {
  const gattPath = path.join(path.dirname(require.resolve('@stoprocent/noble')), 'lib', 'hci-socket', 'gatt.js');
  const Gatt = require(gattPath);
  if (Gatt.prototype.__ledblePatched) return;
  Gatt.prototype.exchangeMtu = function () { this.emit('mtu', this._address, 23); };
  const original = Gatt.prototype.onAclStreamData;
  Gatt.prototype.onAclStreamData = function (cid, data) {
    const waitingForMtu = this._currentCommand && this._currentCommand.buffer[0] === 0x02;
    if (cid === 0x0004 && data && data[0] === 0x03 && !waitingForMtu) return; // unsolicited MTU response
    return original.call(this, cid, data);
  };
  Gatt.prototype.__ledblePatched = true;
}

/** HCI Disconnection Complete event as the controller would send it (status 0). */
function disconnectEvent(handle, reason) {
  return Buffer.from([HCI_EVENT_PKT, EVT_DISCONN_COMPLETE, 4, 0x00, handle & 0xff, handle >> 8, reason]);
}

function linkHandle(peripheral) {
  const b = noble && noble._bindings;
  const handle = b && b._handles && peripheral ? b._handles[peripheral.id] : undefined;
  return typeof handle === 'number' ? handle : null;
}

/** Make noble drop a link the controller no longer has, through its normal disconnect path. */
function forgetLink(peripheral) {
  const handle = linkHandle(peripheral);
  if (handle === null) return false;
  noble._bindings._hci.onSocketData(disconnectEvent(handle, REASON_CONNECTION_TIMEOUT));
  return true;
}

/** True while packets written on the link have not been reported as sent by the controller. */
function hasUnsentPackets(peripheral) {
  const handle = linkHandle(peripheral);
  if (handle === null) return false;
  const hci = noble._bindings._hci;
  const conn = hci._aclConnections && hci._aclConnections.get(handle);
  return !!(conn && conn.pending > 0) || (hci._aclQueue || []).some((a) => a.handle === handle);
}

// links to drop when the adapter is reset; noble fires 'reset' for its own resets too, but it only
// resets before connecting while it has no links at all, so a link that is up was not reset by us
const links = new Set();
let adapterWatched = false;
function watchAdapter() {
  const hci = noble && noble._bindings && noble._bindings._hci;
  if (adapterWatched || !hci) return;
  adapterWatched = true;
  hci.on('reset', () => {
    for (const link of links) if (link.connected) link.drop('the Bluetooth adapter was reset by another program');
  });
}

// one radio: scan and connect one device at a time
let bleChain = Promise.resolve();
function bleLock(fn) {
  const run = bleChain.then(fn, fn);
  bleChain = run.catch(() => {});
  return run;
}

class LedBleLink {
  constructor(log, mac, name) {
    this.log = log;
    this.mac = mac;
    this.name = name;
    this.peripheral = null;
    this.char = null;
    this.lastWrite = 0;
    this.onLost = null;
    this.dead = false;
    this.ackTimer = null;
    links.add(this);
  }

  get connected() {
    return !!(this.peripheral && this.peripheral.state === 'connected' && this.char);
  }

  async ensure() {
    if (this.connected) return;
    await bleLock(async () => { if (!this.connected) await this.connect(); });
  }

  async find(nb, ms) {
    let found = null;
    const onDiscover = (p) => { if (!found && (p.address || '').toLowerCase() === this.mac) found = p; };
    nb.on('discover', onDiscover);
    try {
      await nb.startScanningAsync([], true);
      const t0 = Date.now();
      while (!found && Date.now() - t0 < ms) await sleep(50);
    } finally {
      nb.removeListener('discover', onDiscover);
      await withTimeout(nb.stopScanningAsync(), 3000, 'stop scanning').catch(() => {});
    }
    return found;
  }

  async connect() {
    const nb = getNoble();
    await nb.waitForPoweredOnAsync(15000);
    watchAdapter();
    if (!this.peripheral) {
      this.peripheral = await this.find(nb, 20000);
      if (!this.peripheral) throw new Error('not advertising (no power, out of range, or connected to the phone app)');
    }
    const p = this.peripheral;
    p.removeAllListeners('disconnect');
    if (p.state === 'connected') {
      // the kernel makes the connection and keeps trying after an attempt timed out here, so the
      // link can come up later on its own; noble would refuse a new attempt ("already connected")
      this.log.debug(`[${this.name}] taking over a connection that completed after its attempt timed out`);
    } else {
      try {
        await withTimeout(p.connectAsync(CONN_PARAMS), 12000, 'connect');
      } catch (e) {
        try { p.cancelConnect(); } catch (_) { /* ignore */ }
        throw e;
      }
    }
    try {
      const { characteristics } = await withTimeout(
        p.discoverSomeServicesAndCharacteristicsAsync([SERVICE_UUID], [CHAR_UUID]), 15000, 'discover');
      const c = characteristics.find((x) => x.uuid === CHAR_UUID);
      if (!c) throw new Error('characteristic FFE1 not found');
      this.char = c;
    } catch (e) {
      await withTimeout(p.disconnectAsync(), 5000, 'disconnect').catch(() => {});
      throw e;
    }
    p.once('disconnect', (reason) => {
      this.char = null;
      clearTimeout(this.ackTimer);
      this.log.debug(`[${this.name}] disconnected (${reason})`);
      // a frame written while the link was already fading may never have arrived; on a dead link
      // nothing written since it died has
      const maybeLost = this.dead || Date.now() - this.lastWrite < SUPERVISION_MS + 1000;
      this.dead = false;
      if (this.onLost) this.onLost(maybeLost);
    });
    this.log.debug(`[${this.name}] connected, RSSI ${p.rssi} dBm`);
  }

  async write(buf) {
    if (!this.connected) throw new Error('not connected');
    const wait = this.lastWrite + FRAME_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      await withTimeout(this.char.writeAsync(buf, true), WRITE_TIMEOUT_MS, 'write');
    } catch (e) {
      // noble sends a write without response at once unless an earlier request is still waiting for
      // its answer. On a link that has died that answer never comes and every later write waits behind
      // it, while the link still looks connected: drop it so the next attempt reconnects.
      this.drop('a write did not go out');
      throw e;
    }
    this.lastWrite = Date.now();
    clearTimeout(this.ackTimer);
    this.ackTimer = setTimeout(() => {
      if (this.connected && hasUnsentPackets(this.peripheral)) this.drop('the Bluetooth link stopped sending');
    }, ACK_TIMEOUT_MS);
  }

  /** The link is dead but nothing knows it: make the kernel and noble drop it, then 'disconnect' fires. */
  drop(why) {
    if (!this.connected || this.dead) return;
    this.log.info(`[${this.name}] ${why}, reconnecting`);
    this.dead = true;
    // The kernel keeps its own record of the link, and noble's HCI socket connects through kernel
    // L2CAP sockets, which reuse that record: every reconnect would "succeed" on the dead link without
    // reaching the radio. HCI Disconnect makes the kernel drop it (the controller rejects the unknown
    // handle). A link that is in fact alive is closed for real and reports Disconnection Complete itself.
    const handle = linkHandle(this.peripheral);
    if (handle !== null) noble._bindings._hci.disconnect(handle);
    setTimeout(() => {
      if (!this.dead) return; // the real disconnect arrived
      if (!forgetLink(this.peripheral)) {
        this.dead = false;
        this.char = null;
        if (this.onLost) this.onLost(true);
      }
    }, DROP_GRACE_MS);
  }

  async close() {
    clearTimeout(this.ackTimer);
    links.delete(this);
    if (this.peripheral && this.peripheral.state === 'connected') {
      await withTimeout(this.peripheral.disconnectAsync(), 5000, 'disconnect').catch(() => {});
    }
  }
}

class LedBleAccessory {
  constructor(platform, accessory, config) {
    this.log = platform.log;
    this.api = platform.api;
    this.accessory = accessory;
    this.name = config.name || accessory.displayName;
    this.mac = config.mac.toLowerCase();
    this.keepConnected = config.keepConnected !== false;
    this.link = new LedBleLink(this.log, this.mac, this.name);
    this.link.onLost = (recentWrite) => {
      if (recentWrite) this.sent = {}; // the last frame may be lost: resend the full state
      this.kick();
    };
    this.state = Object.assign({ on: false, hue: 0, sat: 0, bri: 100 }, accessory.context.state || {});
    // the controller cannot report its state: assume it matches the last known one and only send changes,
    // so a Homebridge restart never switches the strip on or off by itself
    this.sent = Object.assign({}, this.state);
    this.failingSince = 0;
    this.pendingSince = 0;
    this.stopped = false;
    this.wake = null;

    const { Service, Characteristic } = this.api.hap;
    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'LEDBLE')
      .setCharacteristic(Characteristic.Model, 'LEDBLE-01 (LED LAMP app)')
      .setCharacteristic(Characteristic.SerialNumber, this.mac.toUpperCase());
    const svc = accessory.getService(Service.Lightbulb) || accessory.addService(Service.Lightbulb, this.name);
    svc.getCharacteristic(Characteristic.On)
      .onGet(() => this.get('on'))
      .onSet((v) => this.set({ on: !!v }));
    svc.getCharacteristic(Characteristic.Brightness)
      .onGet(() => this.get('bri'))
      .onSet((v) => this.set({ bri: Math.max(1, Math.min(100, Math.round(v))) }));
    svc.getCharacteristic(Characteristic.Hue)
      .onGet(() => this.get('hue'))
      .onSet((v) => this.set({ hue: v }));
    svc.getCharacteristic(Characteristic.Saturation)
      .onGet(() => this.get('sat'))
      .onSet((v) => this.set({ sat: v }));

    this.loop();
  }

  get(key) {
    if (this.failingSince && Date.now() - this.failingSince > UNREACHABLE_AFTER_MS) {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return this.state[key];
  }

  set(patch) {
    Object.assign(this.state, patch);
    this.accessory.context.state = this.state;
    if (!this.pendingSince && this.dirty()) this.pendingSince = Date.now();
    this.kick();
  }

  dirty() {
    const s = this.state;
    const p = this.sent;
    if (s.on !== p.on) return true;
    return s.on && (s.hue !== p.hue || s.sat !== p.sat || s.bri !== p.bri);
  }

  kick() {
    if (this.wake) this.wake();
  }

  async idle(ms) {
    await new Promise((resolve) => {
      this.wake = resolve;
      setTimeout(resolve, ms);
    });
    this.wake = null;
  }

  async sendDiff() {
    const s = this.state;
    const p = this.sent;
    // A frame whose write fails or times out may still reach the strip. Until a write is confirmed the
    // strip's state is unknown, so the next wish is sent even when it equals the last confirmed one
    // (switching on, a stuck write, then off again must still send "off").
    if (s.on !== p.on) {
      p.on = undefined;
      await this.link.write(s.on ? cmd.on() : cmd.off());
      p.on = s.on;
      if (s.on) p.hue = p.sat = p.bri = undefined; // after power-on always restore colour and brightness
      this.log.info(`[${this.name}] ${s.on ? 'on' : 'off'}`);
    }
    if (!s.on) return;
    if (s.hue !== p.hue || s.sat !== p.sat) {
      const [r, g, b] = hsvToRgb(s.hue, s.sat);
      p.hue = p.sat = undefined;
      await this.link.write(cmd.color(r, g, b));
      p.hue = s.hue;
      p.sat = s.sat;
      this.log.debug(`[${this.name}] colour ${r},${g},${b}`);
    }
    if (s.bri !== p.bri) {
      p.bri = undefined;
      await this.link.write(cmd.brightness(s.bri));
      p.bri = s.bri;
      this.log.debug(`[${this.name}] brightness ${s.bri}`);
    }
  }

  // single loop per device: keeps the link up and pushes state changes, retrying with backoff
  async loop() {
    let backoff = 1000;
    let lastError = '';
    while (!this.stopped) {
      const work = this.dirty() || (this.keepConnected && !this.link.connected);
      if (!work) {
        this.pendingSince = 0;
        await this.idle(30000);
        continue;
      }
      try {
        await sleep(60); // HomeKit sends hue and saturation separately; let both arrive
        await this.link.ensure();
        if (this.dirty()) await this.sendDiff();
        if (this.pendingSince && !this.dirty()) {
          const waited = Date.now() - this.pendingSince;
          if (waited > SLOW_COMMAND_MS) {
            this.log.info(`[${this.name}] applied ${Math.round(waited / 1000)} s late, after waiting for the Bluetooth connection`);
          }
          this.pendingSince = 0;
        }
        if (this.failingSince) this.log.info(`[${this.name}] reachable again`);
        this.failingSince = 0;
        backoff = 1000;
        lastError = '';
      } catch (e) {
        if (!this.failingSince) this.failingSince = Date.now();
        // single failed attempts are normal with these radios; warn only when it keeps failing
        const persistent = Date.now() - this.failingSince > 30000;
        if (persistent && e.message !== lastError) {
          this.log.warn(`[${this.name}] ${e.message}, retrying`);
          lastError = e.message;
        } else {
          this.log.debug(`[${this.name}] ${e.message}, retrying`);
        }
        await this.idle(backoff);
        backoff = Math.min(backoff * 2, 30000);
      }
    }
  }

  async stop() {
    this.stopped = true;
    this.kick();
    await this.link.close();
  }
}

class LedBlePlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cached = new Map();
    this.devices = [];
    api.on('didFinishLaunching', () => this.start());
    api.on('shutdown', () => { this.devices.forEach((d) => { d.stop(); }); });
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  start() {
    const list = Array.isArray(this.config.devices) ? this.config.devices : [];
    const keep = new Set();
    for (const config of list) {
      if (!config || !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(config.mac || '')) {
        this.log.warn('Skipping a device without a valid MAC address');
        continue;
      }
      const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${config.mac.toLowerCase()}`);
      keep.add(uuid);
      let accessory = this.cached.get(uuid);
      if (!accessory) {
        accessory = new this.api.platformAccessory(config.name || 'LED strip', uuid);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
      this.devices.push(new LedBleAccessory(this, accessory, config));
    }
    const stale = [...this.cached.values()].filter((a) => !keep.has(a.UUID));
    if (stale.length) this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
  }
}

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, LedBlePlatform);
};
module.exports.hsvToRgb = hsvToRgb;
module.exports.cmd = cmd;
module.exports.disconnectEvent = disconnectEvent;
// for tests only
module.exports._internals = { getNoble, watchAdapter, hasUnsentPackets, LedBleLink, LedBleAccessory };
