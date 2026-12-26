/*
 * Tests for capture-supervisor.js — bounded auto-restart of sox after an
 * unexpected exit. Run: node test/capture-supervisor.test.js
 */
const assert = require('assert');
const { EventEmitter } = require('events');
const { createCaptureGuard } = require('../capture-guard');
const { createCaptureSupervisor, appendTail } = require('../capture-supervisor');

function fakeCapture() {
  const proc = new EventEmitter();
  proc.exitCode = null;
  proc.signalCode = null;
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const die = (code = 0, signal = null) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    proc.exitCode = code;
    proc.signalCode = signal;
    proc.emit('exit', code, signal);
    proc.emit('close', code, signal);
  };
  proc.kill = (sig) => { die(null, sig); return true; };
  return { process: proc, stream: () => stdout, stderr, stdout, die, stop: () => proc.kill('SIGTERM') };
}

// Manual clock so backoff is tested without sleeping.
function fakeClock() {
  let t = 0;
  let seq = 0;
  const pending = new Map();
  return {
    now: () => t,
    setTimer: (fn, ms) => { pending.set(++seq, { fn, at: t + ms, ms }); return seq; },
    clearTimer: (id) => pending.delete(id),
    pendingDelays: () => [...pending.values()].map((p) => p.ms),
    advance(ms) {
      t += ms;
      for (const [id, p] of [...pending]) {
        if (p.at <= t) { pending.delete(id); p.fn(); }
      }
    },
  };
}

function setup(opts = {}) {
  const clock = fakeClock();
  const spawned = [];
  const data = [];
  const gaveUp = [];
  let starts = 0;
  const sup = createCaptureSupervisor({
    guard: createCaptureGuard(),
    onData: (chunk) => data.push(chunk),
    onSpawn: () => { starts += 1; },
    onGiveUp: (info) => gaveUp.push(info),
    log: () => {},
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...opts,
  });
  const spawnCapture = () => { const c = fakeCapture(); spawned.push(c); return c; };
  const last = () => spawned[spawned.length - 1];
  const alive = () => spawned.filter((c) => c.process.exitCode === null && c.process.signalCode === null);
  return { sup, clock, spawned, data, gaveUp, spawnCapture, last, alive, starts: () => starts };
}

// Kill the current capture and run the pending restart; returns the delay used.
function failAndRestart(s) {
  s.last().die(0);
  const [delay] = s.clock.pendingDelays();
  if (delay !== undefined) s.clock.advance(delay);
  return delay;
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('unexpected exit (even code 0) restarts capture after 500ms, without reporting an error', () => {
  const s = setup();
  s.sup.start(s.spawnCapture);
  s.last().die(0);
  assert.strictEqual(s.spawned.length, 1, 'restart is delayed, not immediate');
  assert.deepStrictEqual(s.clock.pendingDelays(), [500]);
  s.clock.advance(500);
  assert.strictEqual(s.spawned.length, 2);
  assert.strictEqual(s.alive().length, 1);
  assert.strictEqual(s.starts(), 2, 'onSpawn runs for each capture');
  assert.strictEqual(s.gaveUp.length, 0);
  assert.strictEqual(s.sup.active, true);
});

test('audio from the restarted capture flows; late data from the dead one is dropped', () => {
  const s = setup();
  s.sup.start(s.spawnCapture);
  const first = s.last();
  failAndRestart(s);
  first.stdout.emit('data', Buffer.from('old'));
  s.last().stdout.emit('data', Buffer.from('new'));
  assert.deepStrictEqual(s.data.map(String), ['new']);
});

test('backoff doubles up to the cap, then gives up exactly once', () => {
  const s = setup();
  s.sup.start(s.spawnCapture);
  const delays = [];
  for (let i = 0; i < 8; i++) delays.push(failAndRestart(s));
  assert.deepStrictEqual(delays, [500, 1000, 2000, 4000, 5000, 5000, 5000, 5000]);
  assert.strictEqual(s.gaveUp.length, 0);
  s.last().stderr.emit('data', Buffer.from('sox FAIL formats: no such device'));
  s.last().die(2);
  assert.strictEqual(s.gaveUp.length, 1);
  assert.strictEqual(s.gaveUp[0].attempts, 8);
  assert.match(s.gaveUp[0].error.message, /no such device/);
  assert.strictEqual(s.sup.active, false);
  assert.deepStrictEqual(s.clock.pendingDelays(), []);
  assert.strictEqual(s.spawned.length, 9);
});

test('backoff resets after a capture streamed audio for the stable period', () => {
  const s = setup();
  s.sup.start(s.spawnCapture);
  failAndRestart(s);
  failAndRestart(s);
  s.last().stdout.emit('data', Buffer.alloc(16));
  s.clock.advance(30000);
  assert.strictEqual(failAndRestart(s), 500);
});

test('a long-lived capture that produced no audio does not reset backoff', () => {
  const s = setup();
  s.sup.start(s.spawnCapture);
  failAndRestart(s);
  s.clock.advance(30000);
  assert.strictEqual(failAndRestart(s), 1000);
});

test('stop() kills the capture and never restarts it', () => {
  const s = setup();
  s.sup.start(s.spawnCapture);
  s.sup.stop();
  assert.strictEqual(s.alive().length, 0);
  assert.deepStrictEqual(s.clock.pendingDelays(), []);
  s.clock.advance(60000);
  assert.strictEqual(s.spawned.length, 1);
  assert.strictEqual(s.gaveUp.length, 0);
});

test('stop() during the backoff wait cancels the pending restart', () => {
  const s = setup();
  s.sup.start(s.spawnCapture);
  s.last().die(0);
  s.sup.stop();
  assert.deepStrictEqual(s.clock.pendingDelays(), []);
  s.clock.advance(60000);
  assert.strictEqual(s.spawned.length, 1);
});

test('stop + start (device switch) during backoff leaves one capture and fresh backoff', () => {
  const s = setup();
  s.sup.start(s.spawnCapture);
  failAndRestart(s);
  s.last().die(0);
  s.sup.stop();
  s.sup.start(s.spawnCapture);
  s.clock.advance(60000);
  assert.strictEqual(s.spawned.length, 3);
  assert.strictEqual(s.alive().length, 1);
  assert.strictEqual(failAndRestart(s), 500);
});

test('start() while already active does not spawn a second capture', () => {
  const s = setup();
  s.sup.start(s.spawnCapture);
  s.sup.start(s.spawnCapture);
  assert.strictEqual(s.spawned.length, 1);
});

test('stream error on a live capture kills it and schedules a single restart', () => {
  const s = setup();
  s.sup.start(s.spawnCapture);
  s.last().stdout.emit('error', new Error('EPIPE'));
  assert.strictEqual(s.alive().length, 0);
  assert.deepStrictEqual(s.clock.pendingDelays(), [500]);
});

test('process error (spawn failure) is handled and retried once', () => {
  const s = setup();
  s.sup.start(s.spawnCapture);
  s.last().process.emit('error', new Error('spawn ENOENT'));
  s.last().process.emit('close', -2, null);
  assert.deepStrictEqual(s.clock.pendingDelays(), [500]);
});

test('spawn that throws synchronously is retried, not propagated', () => {
  const s = setup();
  s.sup.start(() => { throw new Error('boom'); });
  assert.deepStrictEqual(s.clock.pendingDelays(), [500]);
});

test('stderr in the give-up report is bounded and keeps the newest text', () => {
  const s = setup({ maxRetries: 0 });
  s.sup.start(s.spawnCapture);
  for (let i = 0; i < 2000; i++) s.last().stderr.emit('data', Buffer.from('\rIn:0.00% 00:00:00.00 [00:00:00.00] '));
  s.last().stderr.emit('data', Buffer.from('sox FAIL the real error'));
  s.last().die(2);
  const [info] = s.gaveUp;
  assert.ok(info.stderr.length <= 4096, `stderr ${info.stderr.length}`);
  assert.ok(info.error.message.length <= 4096);
  assert.ok(info.stderr.endsWith('sox FAIL the real error'));
});

test('a sox that outlives a stream error cannot touch its replacement', () => {
  const s = setup({ maxRetries: 1 });
  s.sup.start(() => {
    const c = s.spawnCapture();
    c.process.kill = () => true; // ignores the kill: exit arrives much later
    return c;
  });
  const old = s.last();
  old.stdout.emit('error', new Error('EPIPE'));
  s.clock.advance(500);
  assert.strictEqual(s.spawned.length, 2);
  old.stderr.emit('data', Buffer.from('stale noise'));
  old.stdout.emit('data', Buffer.from('stale audio'));
  old.stdout.emit('error', new Error('stale'));
  old.die(2);
  assert.deepStrictEqual(s.clock.pendingDelays(), [], 'no extra restart');
  assert.strictEqual(s.gaveUp.length, 0, 'stale events did not use up the budget');
  assert.deepStrictEqual(s.data, []);
  s.last().stderr.emit('data', Buffer.from('new error'));
  s.last().die(2);
  assert.strictEqual(s.gaveUp[0].stderr, 'new error');
});

test('appendTail caps a single oversized chunk', () => {
  assert.strictEqual(appendTail('ab', 'cdefgh', 4), 'efgh');
  assert.strictEqual(appendTail('ab', 'c', 4), 'abc');
});

let pass = 0;
let fail = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log(`ok   - ${name}`); pass++; } catch (e) { console.log(`FAIL - ${name}\n       ${e.message}`); fail++; }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
