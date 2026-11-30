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
