'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { cmd, hsvToRgb } = require('..');

const hex = (b) => b.toString('hex');

test('power frames', () => {
  assert.strictEqual(hex(cmd.on()), '7eff0401ffffffffef');
  assert.strictEqual(hex(cmd.off()), '7eff0400ffffffffef');
});

test('colour frame carries RGB in order', () => {
  assert.strictEqual(hex(cmd.color(255, 0, 0)), '7eff0503ff0000ffef');
  assert.strictEqual(hex(cmd.color(0x12, 0x34, 0x56)), '7eff0503123456ffef');
});

test('brightness frame uses 0-100', () => {
  assert.strictEqual(hex(cmd.brightness(100)), '7eff016400ffffffef');
  assert.strictEqual(hex(cmd.brightness(1)), '7eff010100ffffffef');
});

test('every frame is 9 bytes, starts with 7e ff and ends with ef', () => {
  for (const b of [cmd.on(), cmd.off(), cmd.color(1, 2, 3), cmd.brightness(50)]) {
    assert.strictEqual(b.length, 9);
    assert.strictEqual(b[0], 0x7e);
    assert.strictEqual(b[1], 0xff);
    assert.strictEqual(b[8], 0xef);
  }
});

test('HomeKit hue/saturation to RGB', () => {
  assert.deepStrictEqual(hsvToRgb(0, 100), [255, 0, 0]);
  assert.deepStrictEqual(hsvToRgb(120, 100), [0, 255, 0]);
  assert.deepStrictEqual(hsvToRgb(240, 100), [0, 0, 255]);
  assert.deepStrictEqual(hsvToRgb(60, 100), [255, 255, 0]);
  assert.deepStrictEqual(hsvToRgb(0, 0), [255, 255, 255]);
  assert.deepStrictEqual(hsvToRgb(360, 100), [255, 0, 0]);
});

test('synthetic Disconnection Complete matches the HCI layout noble parses', () => {
  const { disconnectEvent } = require('..');
  const e = disconnectEvent(0x0123, 0x08);
  assert.strictEqual(hex(e), '04050400230108');
  assert.strictEqual(e.readUInt8(0), 0x04); // HCI event packet
  assert.strictEqual(e.readUInt8(1), 0x05); // Disconnection Complete
  assert.strictEqual(e.readUInt16LE(4), 0x0123); // noble: data.readUInt16LE(4)
  assert.strictEqual(e.readUInt8(6), 0x08); // noble: data.readUInt8(6)
});

test('a write that fails leaves the strip state unknown, so switching back is still sent', async () => {
  const { LedBleAccessory } = require('..')._internals;
  const frames = [];
  let fail = true;
  const dev = {
    name: 'test',
    log: { info() {}, debug() {} },
    state: { on: false, hue: 0, sat: 0, bri: 100 },
    sent: { on: false, hue: 0, sat: 0, bri: 100 },
    link: {
      async write(buf) {
        frames.push(hex(buf)); // the frame may reach the strip even when the write is not confirmed
        if (fail) throw new Error('timeout: write');
      },
    },
  };
  const sendDiff = () => LedBleAccessory.prototype.sendDiff.call(dev);
  const dirty = () => LedBleAccessory.prototype.dirty.call(dev);

  dev.state.on = true;
  await assert.rejects(sendDiff(), /timeout: write/);
  dev.state.on = false; // the user switches it off again in the Home app
  assert.strictEqual(dirty(), true);
  fail = false;
  await sendDiff();
  assert.deepStrictEqual(frames, [hex(cmd.on()), hex(cmd.off())]);
  assert.strictEqual(dirty(), false);
});

test('a write that never goes out drops the link so the next attempt reconnects', async (t) => {
  const { LedBleLink } = require('..')._internals;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const link = new LedBleLink({ info() {}, debug() {} }, 'c0:00:00:00:00:01', 'test');
  link.peripheral = { state: 'connected', disconnectAsync: async () => {} };
  link.char = { writeAsync: () => new Promise(() => {}) }; // stuck behind a request that never gets its answer
  let dropped = null;
  link.drop = (why) => { dropped = why; };
  const pending = link.write(cmd.off());
  t.mock.timers.tick(5000);
  await assert.rejects(pending, /timeout: write/);
  assert.match(dropped, /write did not go out/);
  await link.close();
});
