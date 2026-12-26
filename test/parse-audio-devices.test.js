/*
 * Tests for scripts/parse-audio-devices.js. A list that can't be trusted must
 * throw: returning [] would look like every device was unplugged.
 * Run: node test/parse-audio-devices.test.js
 */
const assert = require('assert');
const { parseAudioDevices } = require('../scripts/parse-audio-devices');

const report = (items) => JSON.stringify({ SPAudioDataType: [{ _name: 'coreaudio_device', _items: items }] });

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('returns input devices with their channel count and skips outputs', () => {
  assert.deepStrictEqual(parseAudioDevices(report([
    { _name: 'AudioBox 1818 VSL', coreaudio_device_input: 18, coreaudio_device_output: 18 },
    { _name: 'Mac mini Speakers', coreaudio_device_output: 2 },
    { _name: 'USB Mic', coreaudio_device_id: 77, coreaudio_device_input: 1 },
  ])), [
    { id: 'AudioBox 1818 VSL', name: 'AudioBox 1818 VSL', channels: 18 },
    { id: '77', name: 'USB Mic', channels: 1 },
  ]);
});

test('a valid report with no inputs is an empty list', () => {
  assert.deepStrictEqual(parseAudioDevices(report([{ _name: 'Speakers', coreaudio_device_output: 2 }])), []);
  assert.deepStrictEqual(parseAudioDevices(report([])), []);
});

test('unusable output throws', () => {
  const full = report([{ _name: 'Mic', coreaudio_device_input: 1 }]);
  for (const bad of ['', full.slice(0, -20), 'null', '{}', '[]', '{"SPAudioDataType":null}', '{"SPAudioDataType":[]}', '{"SPAudioDataType":[{"_name":"x"}]}']) {
    assert.throws(() => parseAudioDevices(bad), Error, JSON.stringify(bad));
  }
});

let pass = 0;
let fail = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log(`ok   - ${name}`); pass++; } catch (e) { console.log(`FAIL - ${name}\n       ${e.message}`); fail++; }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
