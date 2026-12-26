/*
 * Wiring tests: loads the real daemon.js with a fake socket and fake sox, and
 * checks that stop / device switch / disconnect never leave a restart behind,
 * and that refreshing the device list never interrupts capture.
 * Run: node test/daemon.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lta-daemon-test-'));
fs.mkdirSync(path.join(home, '.config', 'live-translator-agent'), { recursive: true });
fs.writeFileSync(
  path.join(home, '.config', 'live-translator-agent', 'config.json'),
  // A small legacy soxBufferBytes, as older installs have.
  JSON.stringify({ serverUrl: 'http://test.invalid', agentPsk: 'test', channel: '1-8', captureStallTimeoutMs: 1000, soxBufferBytes: 8192 }),
);
os.homedir = () => home;
// The direct coreaudio path is macOS-only; exercise it on any test host.
Object.defineProperty(process, 'platform', { value: 'darwin' });

const socket = new EventEmitter();
const sent = [];
const serverSend = socket.emit.bind(socket);
socket.emit = (event, payload) => { sent.push([event, payload]); return true; };
socket.disconnect = () => {};
socket.connected = true;

const children = [];
function fakeSpawn(bin, args) {
  const child = new EventEmitter();
  child.bin = bin;
  child.args = args;
  child.exitCode = null;
  child.signalCode = null;
  child.signals = [];
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new EventEmitter();
  child.die = (code, signal = null) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  };
  child.kill = (sig) => { child.signals.push(sig); child.die(null, sig); return true; };
  children.push(child);
  return child;
}

let inputDevices = [{ id: 'a', name: 'Box A' }, { id: 'b', name: 'Box B' }];
// What system_profiler prints for inputDevices.
const report = () => JSON.stringify({
  SPAudioDataType: [{
    _items: inputDevices.map((d) => ({
      _name: d.name, coreaudio_device_id: d.id, coreaudio_device_input: d.channels ?? 18,
    })),
  }],
});
let syncEnumerations = 0;
let startupEnumerationFails = false;
// refresh_devices calls waiting for system_profiler to answer.
const refreshes = [];

const realChildProcess = require('child_process');
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'socket.io-client') return { io: () => socket };
  if (request === 'child_process') {
    return {
      spawn: fakeSpawn,
      spawnSync: () => ({ stdout: '--input-buffer BYTES\n', stderr: '' }),
      execFileSync: (cmd, ...rest) => {
        if (cmd.endsWith('mkfifo')) return realChildProcess.execFileSync(cmd, ...rest);
        syncEnumerations += 1;
        if (startupEnumerationFails) throw new Error('spawnSync system_profiler ETIMEDOUT');
        return report();
      },
      execFile: (cmd, args, options, cb) => { refreshes.push({ cmd, options, cb }); },
    };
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
// One capture is two processes: Stage A (coreaudio) and Stage B (downmix).
const stageA = () => alive().find((c) => c.args.includes('coreaudio'));
const stageB = () => alive().find((c) => c.args.includes('raw'));
const errorsSent = () => sent.filter(([e]) => e === 'audio_stream_error');
const onAir = () => serverSend('broadcast_status', { active: true, source: 'remote' });
const offAir = () => serverSend('broadcast_status', { active: false });
// Longer than the first backoff delay (500ms).
const pastRestart = () => wait(700);
// New broadcast, so each test starts with a fresh backoff.
const freshBroadcast = () => { offAir(); onAir(); sent.length = 0; };

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('with no device selected, the default recorder still runs as one process and restarts', async () => {
  onAir();
  assert.strictEqual(alive().length, 1);
  const [rec] = alive();
  assert.strictEqual(rec.bin, 'sox', 'node-record-lpcm16, not the direct coreaudio path');
  assert.ok(!rec.args.includes('coreaudio'));
  rec.stdout.emit('data', Buffer.alloc(4096));
  assert.deepStrictEqual(sent.map(([e]) => e), ['audio_chunk']);
  rec.die(1);
  await pastRestart();
  assert.strictEqual(alive().length, 1);
  assert.strictEqual(errorsSent().length, 0);
  offAir();
  assert.strictEqual(alive().length, 0);
});

test('sox exiting mid-broadcast is restarted on the same device with no stream error', async () => {
  serverSend('select_device', { id: 'a' });
  onAir();
  stageA().die(0);
  onAir(); // status re-broadcast during the wait must not double-start
  assert.strictEqual(alive().length, 0);
  await pastRestart();
  assert.strictEqual(alive().length, 2);
  assert.ok(stageA().args.includes('Box A'));
  assert.strictEqual(errorsSent().length, 0);
});

test('audio is forwarded from the restarted capture without the dead one\'s partial chunk', async () => {
  freshBroadcast();
  stageB().stdout.emit('data', Buffer.alloc(3, 1));
  stageA().die(0);
  await pastRestart();
  sent.length = 0;
  stageB().stdout.emit('data', Buffer.alloc(4096, 2));
  assert.deepStrictEqual(sent.map(([e]) => e), ['audio_chunk']);
  assert.deepStrictEqual(Buffer.from(sent[0][1].audio, 'base64'), Buffer.alloc(4096, 2));
});

test('capture runs as two stages: large ring despite a small legacy buffer, remix in Stage B', async () => {
  freshBroadcast();
  assert.strictEqual(alive().length, 2);
  assert.deepStrictEqual(stageA().args, [
    '-q', '--buffer', '131072', '-t', 'coreaudio', 'Box A', '-t', 'sox', '-',
  ]);
  assert.deepStrictEqual(stageB().args.slice(0, 3), ['-q', '--buffer', '4096']);
  assert.deepStrictEqual(stageB().args.slice(-2), ['remix', '1-8']);
});

test('audio is emitted in 4096-byte chunks, in order, keeping the remainder', async () => {
  freshBroadcast();
  const pcm = Buffer.from(Array.from({ length: 12288 }, (_, i) => i % 251));
  stageB().stdout.emit('data', pcm.subarray(0, 10000));
  assert.deepStrictEqual(sent.map(([e]) => e), ['audio_chunk', 'audio_chunk']);
  stageB().stdout.emit('data', pcm.subarray(10000));
  const chunks = sent.map(([, p]) => Buffer.from(p.audio, 'base64'));
  assert.deepStrictEqual(chunks.map((c) => c.length), [4096, 4096, 4096]);
  assert.deepStrictEqual(Buffer.concat(chunks), pcm);
});

test('Stage B dying takes Stage A with it and restarts one pair', async () => {
  freshBroadcast();
  const before = children.length;
  const a = stageA();
  stageB().die(1);
  assert.deepStrictEqual(a.signals, ['SIGTERM']);
  assert.strictEqual(alive().length, 0);
  await pastRestart();
  assert.strictEqual(children.length, before + 2);
  assert.strictEqual(alive().length, 2);
});

test('broadcast stop during backoff cancels the restart', async () => {
  freshBroadcast();
  stageA().die(0);
  const before = children.length;
  offAir();
  await pastRestart();
  assert.strictEqual(children.length, before);
});

test('socket disconnect during backoff cancels the restart', async () => {
  freshBroadcast();
  stageA().die(0);
  const before = children.length;
  serverSend('disconnect', 'transport close');
  await pastRestart();
  assert.strictEqual(children.length, before);
});

test('device switch during backoff leaves exactly one capture, on the new device', async () => {
  freshBroadcast();
  stageA().die(0);
  const before = children.length;
  serverSend('select_device', { id: 'b' });
  await pastRestart();
  assert.strictEqual(children.length, before + 2);
  assert.strictEqual(alive().length, 2);
  assert.ok(stageA().args.includes('Box B'));
});

test('device switch while streaming does not trigger a restart of the old capture', async () => {
  freshBroadcast();
  const before = children.length;
  serverSend('select_device', { id: 'a' });
  await pastRestart();
  assert.strictEqual(children.length, before + 2);
  assert.strictEqual(alive().length, 2);
  assert.strictEqual(errorsSent().length, 0);
  offAir();
});

test('after giving up, one error is sent and the next broadcast_status starts a fresh capture', async () => {
  freshBroadcast();
  timeScale = 0.001;
  for (let i = 0; i < 9; i++) {
    stageA().die(2);
    await wait(30);
  }
  timeScale = 1;
  assert.strictEqual(alive().length, 0);
  assert.strictEqual(errorsSent().length, 1);
  assert.match(errorsSent()[0][1].message, /gave up after 8 restart attempts/);
  const before = children.length;
  onAir(); // no "off" in between
  assert.strictEqual(children.length, before + 2);
  stageA().die(0); // and it has a full retry budget again
  await pastRestart();
  assert.strictEqual(alive().length, 2);
  offAir();
});

test('an instant failure with a stderr reason is reported as that, not as a mic permission problem', async () => {
  freshBroadcast();
  timeScale = 0.001;
  for (let i = 0; i < 9; i++) {
    stageA().stderr.emit('data', Buffer.from('sox FAIL formats: no such device\n'));
    stageA().die(2);
    await wait(30);
  }
  timeScale = 1;
  const { message } = errorsSent()[0][1];
  assert.match(message, /Stage A \(coreaudio\) exited \(code=2 signal=null\): sox FAIL formats: no such device/);
  assert.doesNotMatch(message, /permission/i);
  offAir();
});

test('refresh_devices is async: audio flows while it is pending and a second request is ignored', async () => {
  freshBroadcast();
  const running = alive();
  const syncBefore = syncEnumerations;
  serverSend('refresh_devices');
  serverSend('refresh_devices');
  assert.strictEqual(refreshes.length, 1);
  assert.strictEqual(refreshes[0].cmd, 'system_profiler');
  assert.strictEqual(refreshes[0].options.timeout, 5000);
  assert.strictEqual(refreshes[0].options.killSignal, 'SIGKILL', 'a stuck process cannot outlast the timeout');
  assert.strictEqual(syncEnumerations, syncBefore, 'no blocking enumeration');
  stageB().stdout.emit('data', Buffer.alloc(4096));
  assert.deepStrictEqual(sent.map(([e]) => e), ['audio_chunk'], 'audio out, not registered yet');

  sent.length = 0;
  inputDevices = [...inputDevices, { id: 'c', name: 'Box C' }];
  refreshes.shift().cb(null, report());
  await wait(5);
  const [event, payload] = sent[0];
  assert.strictEqual(event, 'register_audio_source');
  assert.deepStrictEqual(payload.devices[2], { id: 'c', name: 'Box C' }, 'wire format unchanged');
  assert.deepStrictEqual(payload.devices.map((d) => d.id), ['a', 'b', 'c']);
  assert.strictEqual(payload.selectedDevice, 'a');
  assert.deepStrictEqual(alive(), running, 'capture untouched');
});

test('a failed refresh keeps the device list and the capture, and allows another refresh', async () => {
  freshBroadcast();
  const running = alive();
  serverSend('refresh_devices');
  refreshes.shift().cb(new Error('timed out'), '');
  await wait(5);
  const [event, payload] = sent[0];
  assert.strictEqual(event, 'register_audio_source', 'the server still gets an answer');
  assert.deepStrictEqual(payload.devices.map((d) => d.id), ['a', 'b', 'c']);
  assert.strictEqual(payload.selectedDevice, 'a');
  assert.deepStrictEqual(alive(), running);
  serverSend('refresh_devices');
  assert.strictEqual(refreshes.length, 1, 'in-flight guard was released');
  refreshes.shift().cb(null, report());
  await wait(5);
});

test('a refresh with unusable output is a failed refresh: list, selection and capture stay', async () => {
  freshBroadcast();
  const running = alive();
  for (const output of ['', report().slice(0, -30), '{}', '{"SPAudioDataType":[]}']) {
    sent.length = 0;
    serverSend('refresh_devices');
    refreshes.shift().cb(null, output);
    await wait(5);
    const [event, payload] = sent[0];
    assert.strictEqual(event, 'register_audio_source');
    assert.deepStrictEqual(payload.devices.map((d) => d.id), ['a', 'b', 'c'], JSON.stringify(output));
    assert.strictEqual(payload.selectedDevice, 'a');
  }
  assert.deepStrictEqual(alive(), running);
});

test('a device picked while a refresh is pending is what gets registered', async () => {
  freshBroadcast();
  serverSend('refresh_devices');
  serverSend('select_device', { id: 'b' });
  refreshes.shift().cb(null, report());
  await wait(5);
  assert.strictEqual(sent.find(([e]) => e === 'register_audio_source')[1].selectedDevice, 'b');
  assert.ok(stageA().args.includes('Box B'));
});

test('a refresh that finishes while disconnected leaves registration to the reconnect', async () => {
  serverSend('refresh_devices');
  serverSend('disconnect', 'transport close');
  socket.connected = false;
  sent.length = 0;
  inputDevices = inputDevices.filter((d) => d.id !== 'c');
  refreshes.shift().cb(null, report());
  await wait(5);
  assert.deepStrictEqual(sent, []);
  socket.connected = true;
  serverSend('connect');
  assert.strictEqual(sent.length, 1);
  assert.deepStrictEqual(sent[0][1].devices.map((d) => d.id), ['a', 'b']);
});

test('a refresh that finds the selected device gone stops both stages and clears the selection', async () => {
  freshBroadcast();
  assert.ok(stageA().args.includes('Box B'));
  const before = children.length;
  serverSend('refresh_devices');
  inputDevices = inputDevices.filter((d) => d.id !== 'b');
  refreshes.shift().cb(null, report());
  await pastRestart();
  assert.strictEqual(alive().length, 0);
  assert.strictEqual(children.length, before, 'no restart');
  const registered = sent.find(([e]) => e === 'register_audio_source')[1];
  assert.strictEqual(registered.selectedDevice, null);
  assert.deepStrictEqual(registered.devices.map((d) => d.id), ['a']);
  assert.strictEqual(errorsSent().length, 1);
  assert.strictEqual(errorsSent()[0][1].deviceId, 'b');
  assert.match(errorsSent()[0][1].message, /Box B.*no longer available/);
});

test('after the selected device is lost, broadcasts do not fall back to the default device', async () => {
  // Still on air from the previous test; the server repeats the status after
  // every registration.
  const before = children.length;
  sent.length = 0;
  onAir();
  onAir();
  assert.strictEqual(errorsSent().length, 0, 'already reported for this broadcast');
  offAir();
  onAir();
  onAir();
  assert.strictEqual(children.length, before, 'nothing captured');
  assert.strictEqual(errorsSent().length, 1, 'reported once per broadcast');
  assert.match(errorsSent()[0][1].message, /Box B.*select/i);
});

test('selecting a device after a loss starts capture on it at once, mid-broadcast', async () => {
  serverSend('select_device', { id: 'a' });
  assert.strictEqual(alive().length, 2);
  assert.ok(stageA().args.includes('Box A'));
  offAir();
  assert.strictEqual(alive().length, 0);
});

test('selecting a device while off air does not start capture', async () => {
  inputDevices = [{ id: 'a', name: 'Box A' }, { id: 'usb', name: 'USB Mic', channels: 1 }];
  serverSend('refresh_devices');
  refreshes.shift().cb(null, report());
  await wait(5);
  serverSend('select_device', { id: 'usb' });
  assert.strictEqual(alive().length, 0);
});

test('a mono device gets a small ring', async () => {
  freshBroadcast();
  assert.deepStrictEqual(stageA().args.slice(0, 6), ['-q', '--buffer', '8192', '-t', 'coreaudio', 'USB Mic']);
  offAir();
});

test('a capture that goes silent is restarted on the same device', async () => {
  freshBroadcast();
  const first = alive();
  stageB().stdout.emit('data', Buffer.alloc(4096));
  // captureStallTimeoutMs is 1000 in this config.
  await wait(1900);
  assert.ok(first.every((c) => c.signalCode));
  assert.strictEqual(alive().length, 2);
  assert.ok(stageA().args.includes('USB Mic'));
  assert.strictEqual(errorsSent().length, 0);
  offAir();
});

test('process exit SIGKILLs a stage that is ignoring SIGTERM', async () => {
  serverSend('select_device', { id: 'a' });
  freshBroadcast();
  const a = stageA();
  const kill = a.kill;
  a.kill = (sig) => (sig === 'SIGKILL' ? kill(sig) : true);
  offAir();
  assert.deepStrictEqual(alive(), [a]);
  process.emit('exit', 0); // what process.exit() does, without leaving the test
  assert.strictEqual(alive().length, 0);
});

test('a second device loss in the same broadcast is reported too', async () => {
  inputDevices = [{ id: 'a', name: 'Box A' }, { id: 'b', name: 'Box B' }];
  const refresh = async () => {
    serverSend('refresh_devices');
    refreshes.shift().cb(null, report());
    await wait(5);
  };
  await refresh();
  serverSend('select_device', { id: 'a' });
  freshBroadcast();
  inputDevices = [{ id: 'b', name: 'Box B' }];
  await refresh();
  serverSend('select_device', { id: 'b' });
  assert.strictEqual(alive().length, 2);
  inputDevices = [{ id: 'c', name: 'Box C' }];
  await refresh();
  assert.strictEqual(alive().length, 0);
  assert.deepStrictEqual(errorsSent().map(([, p]) => p.deviceId), ['a', 'b']);
  serverSend('select_device', { id: 'c' });
  offAir();
});

async function giveUp() {
  timeScale = 0.001;
  while (alive().length) {
    alive()[0].die(2);
    await wait(30);
  }
  timeScale = 1;
}

test('selecting the same device again after giving up restarts capture', async () => {
  freshBroadcast();
  await giveUp();
  assert.match(errorsSent()[0][1].message, /refresh the device list or select the device again/i);
  serverSend('select_device', { id: 'c' });
  assert.strictEqual(alive().length, 2);
  assert.ok(stageA().args.includes('Box C'));
  const running = alive();
  serverSend('select_device', { id: 'c' });
  assert.deepStrictEqual(alive(), running, 'no effect on a running capture');
  offAir();
  serverSend('select_device', { id: 'c' });
  assert.strictEqual(alive().length, 0, 'no effect off air');
});

// --- startup. Each of these replaces the running agent with a new one.
function startAgent({ platform = 'darwin' } = {}) {
  offAir();
  socket.removeAllListeners();
  refreshes.length = 0;
  sent.length = 0;
  inputDevices = [{ id: 'a', name: 'Box A' }];
  Object.defineProperty(process, 'platform', { value: platform });
  startupEnumerationFails = true;
  timeScale = 0.01; // retries after 10ms, 20ms, ...
  delete require.cache[require.resolve('../daemon')];
  require('../daemon');
  startupEnumerationFails = false;
  serverSend('connect');
}
const registrations = () => sent.filter(([e]) => e === 'register_audio_source').map(([, p]) => p);

test('a failed startup enumeration is retried in the background, then registered', async () => {
  startAgent();
  onAir();
  assert.deepStrictEqual(registrations().map((r) => r.devices), [[]]);
  assert.strictEqual(refreshes.length, 0, 'not retried synchronously');
  await wait(40);
  assert.strictEqual(refreshes.length, 1);
  refreshes.shift().cb(new Error('timed out'), '');
  await wait(60);
  assert.strictEqual(refreshes.length, 1, 'retried after another failure');
  assert.strictEqual(registrations().length, 1, 'nothing new to register yet');
  refreshes.shift().cb(null, report());
  await wait(60);
  assert.deepStrictEqual(registrations()[1].devices, [{ id: 'a', name: 'Box A' }]);
  assert.strictEqual(refreshes.length, 0, 'no more retries');
  // The server answers with the device it has saved for this agent.
  serverSend('select_device', { id: 'a' });
  assert.ok(stageA().args.includes('Box A'));
  assert.strictEqual(alive().length, 2, 'the default recorder was replaced');
  offAir();
});

test('a manual refresh that succeeds ends the startup retries', async () => {
  startAgent();
  serverSend('refresh_devices');
  refreshes.shift().cb(null, report());
  await wait(60);
  assert.strictEqual(refreshes.length, 0);
  assert.strictEqual(registrations().length, 2);
});

test('off macOS there is no system_profiler to retry; the default device is used', async () => {
  startAgent({ platform: 'linux' });
  onAir();
  await wait(60);
  assert.strictEqual(refreshes.length, 0);
  assert.strictEqual(alive().length, 1);
  offAir();
});

test('a default recorder failure with a stderr reason is not reported as a mic permission problem', async () => {
  startAgent();
  onAir();
  timeScale = 0.001;
  for (let i = 0; i < 9; i++) {
    const [rec] = alive();
    rec.stderr.emit('data', Buffer.from('sox FAIL formats: no such device\n'));
    rec.die(2);
    await wait(30);
  }
  const { message } = errorsSent()[0][1];
  assert.match(message, /no such device/);
  assert.doesNotMatch(message, /permission/i);

  // Silent failures still get the hint.
  sent.length = 0;
  onAir();
  await giveUp();
  assert.match(errorsSent()[0][1].message, /permission/i);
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
