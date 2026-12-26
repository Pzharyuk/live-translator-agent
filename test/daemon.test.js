/*
 * Wiring tests: loads the real daemon.js with a fake socket and fake sox, and
 * checks that stop / device switch / disconnect never leave a restart behind.
 * Run: node test/daemon.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { EventEmitter } = require('events');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lta-daemon-test-'));
fs.mkdirSync(path.join(home, '.config', 'live-translator-agent'), { recursive: true });
fs.writeFileSync(
  path.join(home, '.config', 'live-translator-agent', 'config.json'),
  JSON.stringify({ serverUrl: 'http://test.invalid', agentPsk: 'test' }),
);
os.homedir = () => home;
// The direct coreaudio path is macOS-only; exercise it on any test host.
Object.defineProperty(process, 'platform', { value: 'darwin' });

const socket = new EventEmitter();
const sent = [];
const serverSend = socket.emit.bind(socket);
socket.emit = (event, payload) => { sent.push([event, payload]); return true; };
socket.disconnect = () => {};

const children = [];
function fakeSpawn(bin, args) {
  const child = new EventEmitter();
  child.args = args;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.die = (code, signal = null) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  };
  child.kill = (sig) => { child.die(null, sig); return true; };
  children.push(child);
  return child;
}

const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'socket.io-client') return { io: () => socket };
  if (request === 'child_process') {
    return {
      spawn: fakeSpawn,
      spawnSync: () => ({ stdout: '--input-buffer BYTES\n', stderr: '' }),
      execFileSync: () => '{}',
    };
  }
  if (request === './scripts/parse-audio-devices') {
    return { parseAudioDevices: () => [{ id: 'a', name: 'Box A' }, { id: 'b', name: 'Box B' }] };
  }
  return realLoad.call(this, request, ...rest);
};

console.log = () => {};
console.warn = () => {};
console.error = () => {};
const out = (line) => process.stdout.write(`${line}\n`);

// The supervisor picks up setTimeout when daemon.js loads; this lets one test
// shrink the backoff so it can exhaust every retry.
const realSetTimeout = global.setTimeout;
let timeScale = 1;
global.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms * timeScale, ...args);

require('../daemon');

const wait = (ms) => new Promise((r) => realSetTimeout(r, ms));
const alive = () => children.filter((c) => c.exitCode === null && c.signalCode === null);
const errorsSent = () => sent.filter(([e]) => e === 'audio_stream_error');
const onAir = () => serverSend('broadcast_status', { active: true, source: 'remote' });
const offAir = () => serverSend('broadcast_status', { active: false });
// Longer than the first backoff delay (500ms).
const pastRestart = () => wait(700);
// New broadcast, so each test starts with a fresh backoff.
const freshBroadcast = () => { offAir(); onAir(); sent.length = 0; };

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('sox exiting mid-broadcast is restarted on the same device with no stream error', async () => {
  serverSend('select_device', { id: 'a' });
  onAir();
  alive()[0].die(0);
  onAir(); // status re-broadcast during the wait must not double-start
  assert.strictEqual(alive().length, 0);
  await pastRestart();
  assert.strictEqual(alive().length, 1);
  assert.ok(alive()[0].args.includes('Box A'));
  assert.strictEqual(errorsSent().length, 0);
});

test('audio is forwarded from the restarted capture without the dead one\'s partial chunk', async () => {
  freshBroadcast();
  alive()[0].stdout.emit('data', Buffer.alloc(3, 1));
  alive()[0].die(0);
  await pastRestart();
  sent.length = 0;
  alive()[0].stdout.emit('data', Buffer.alloc(8192, 2));
  assert.deepStrictEqual(sent.map(([e]) => e), ['audio_chunk']);
  assert.deepStrictEqual(Buffer.from(sent[0][1].audio, 'base64'), Buffer.alloc(8192, 2));
});

test('broadcast stop during backoff cancels the restart', async () => {
  freshBroadcast();
  alive()[0].die(0);
  const before = children.length;
  offAir();
  await pastRestart();
  assert.strictEqual(children.length, before);
});

test('socket disconnect during backoff cancels the restart', async () => {
  freshBroadcast();
  alive()[0].die(0);
  const before = children.length;
  serverSend('disconnect', 'transport close');
  await pastRestart();
  assert.strictEqual(children.length, before);
});

test('device switch during backoff leaves exactly one capture, on the new device', async () => {
  freshBroadcast();
  alive()[0].die(0);
  const before = children.length;
  serverSend('select_device', { id: 'b' });
  await pastRestart();
  assert.strictEqual(children.length, before + 1);
  assert.strictEqual(alive().length, 1);
  assert.ok(alive()[0].args.includes('Box B'));
});

test('device switch while streaming does not trigger a restart of the old capture', async () => {
  freshBroadcast();
  const before = children.length;
  serverSend('select_device', { id: 'a' });
  await pastRestart();
  assert.strictEqual(children.length, before + 1);
  assert.strictEqual(alive().length, 1);
  assert.strictEqual(errorsSent().length, 0);
  offAir();
});

test('after giving up, one error is sent and the next broadcast_status starts a fresh capture', async () => {
  freshBroadcast();
  timeScale = 0.001;
  for (let i = 0; i < 9; i++) {
    alive()[0].die(2);
    await wait(30);
  }
  timeScale = 1;
  assert.strictEqual(alive().length, 0);
  assert.strictEqual(errorsSent().length, 1);
  assert.match(errorsSent()[0][1].message, /gave up after 8 restart attempts/);
  const before = children.length;
  onAir(); // no "off" in between
  assert.strictEqual(children.length, before + 1);
  alive()[0].die(0); // and it has a full retry budget again
  await pastRestart();
  assert.strictEqual(alive().length, 1);
  offAir();
});

(async () => {
  let pass = 0;
  let fail = 0;
  for (const [name, fn] of tests) {
    try { await fn(); out(`ok   - ${name}`); pass++; } catch (e) { out(`FAIL - ${name}\n       ${e.message}`); fail++; }
  }
  out(`\n${pass} passed, ${fail} failed`);
  fs.rmSync(home, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})();
