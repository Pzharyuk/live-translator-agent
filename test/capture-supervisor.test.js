/*
 * Tests for capture-supervisor.js — bounded auto-restart of sox after an
 * unexpected exit. Run: node test/capture-supervisor.test.js
 */
const assert = require('assert');
const { EventEmitter } = require('events');
const { createCaptureGuard } = require('../capture-guard');
const { createCaptureSupervisor, appendTail, describeStderr } = require('../capture-supervisor');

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

// Two stages, as sox-pipeline.js returns. 'exit' and 'close' are separate steps
// because in real life stderr can still arrive between them.
function fakeTwoStage() {
  const make = (name) => {
    const process = new EventEmitter();
    Object.assign(process, { exitCode: null, signalCode: null, signals: [] });
    const stage = { name, process, stderr: new EventEmitter() };
    stage.exit = (code, signal = null) => {
      if (process.exitCode !== null || process.signalCode !== null) return;
      Object.assign(process, { exitCode: code, signalCode: signal });
      process.emit('exit', code, signal);
    };
    stage.close = () => process.emit('close', process.exitCode, process.signalCode);
    stage.die = (code, signal) => { stage.exit(code, signal); stage.close(); };
    process.kill = (sig) => { process.signals.push(sig); stage.die(null, sig); return true; };
    return stage;
  };
  const stdout = new EventEmitter();
  const cap = { stages: [make('stage A'), make('stage B')], stream: () => stdout, stdout, stops: 0 };
  cap.stop = () => { cap.stops += 1; };
  [cap.a, cap.b] = cap.stages;
  return cap;
}

function setupTwoStage(opts = {}) {
  const logs = [];
  const guard = createCaptureGuard();
  const s = setup({ guard, log: (line) => logs.push(line), ...opts });
  const caps = [];
  s.sup.start(() => { const c = fakeTwoStage(); caps.push(c); return c; });
  return { ...s, guard, logs, caps, lastCap: () => caps[caps.length - 1] };
}
const isDead = (stage) => stage.process.exitCode !== null || stage.process.signalCode !== null;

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

for (const [dies, survives] of [['a', 'b'], ['b', 'a']]) {
  test(`two-stage: stage ${dies.toUpperCase()} exiting kills the sibling at once and schedules one restart`, () => {
    const s = setupTwoStage();
    const cap = s.lastCap();
    assert.strictEqual(s.guard.size, 2, 'both stages registered with the guard');
    cap[dies].exit(0);
    assert.ok(isDead(cap[survives]), 'sibling killed on exit, before close');
    assert.ok(cap.stops > 0, 'inter-stage pipe torn down');
    cap[dies].close();
    assert.deepStrictEqual(s.clock.pendingDelays(), [500], 'one failure, one restart');
    assert.strictEqual(s.guard.size, 0);
    s.clock.advance(500);
    assert.strictEqual(s.caps.length, 2);
    assert.match(s.logs[0], /restart 1\/8/);
    assert.strictEqual(s.logs.length, 1);
  });
}

test('two-stage: a stage that fails to spawn takes its sibling down, one restart', () => {
  const s = setupTwoStage();
  const { a, b } = s.lastCap();
  a.process.emit('error', new Error('spawn ENOENT'));
  a.process.emit('close', -2, null);
  assert.ok(isDead(b));
  assert.deepStrictEqual(s.clock.pendingDelays(), [500]);
  assert.match(s.logs[0], /stage A: spawn ENOENT/);
});

test('two-stage: stop() kills both stages and never restarts', () => {
  const s = setupTwoStage();
  const { a, b } = s.lastCap();
  s.sup.stop();
  assert.ok(isDead(a) && isDead(b));
  assert.deepStrictEqual(s.clock.pendingDelays(), []);
});

test('two-stage: stop() between a stage exiting and closing cancels the restart', () => {
  const s = setupTwoStage();
  const { a } = s.lastCap();
  a.exit(0);
  s.sup.stop();
  a.close();
  assert.deepStrictEqual(s.clock.pendingDelays(), []);
  assert.strictEqual(s.logs.length, 0);
});

test('two-stage: overruns are counted and pinned on the stage that failed', () => {
  const s = setupTwoStage();
  const { a, b } = s.lastCap();
  const line = 'sox WARN coreaudio: coreaudio: unhandled buffer overrun.  Data discarded.\n';
  a.stderr.emit('data', Buffer.from(line + line.slice(0, 30)));
  a.stderr.emit('data', Buffer.from(line.slice(30)));
  a.exit(0);
  a.stderr.emit('data', Buffer.from(line)); // stderr can trail the exit
  b.stderr.emit('data', Buffer.from("sox FAIL formats: can't read input")); // fallout, not the cause
  a.close();
  assert.match(s.logs[0], /stage A exited \(code=0 signal=null\): coreaudio: unhandled buffer overrun x3$/);
});

test('two-stage: overruns on a surviving capture stage are reported when stage B fails', () => {
  const s = setupTwoStage();
  const { a, b } = s.lastCap();
  a.stderr.emit('data', Buffer.from('sox WARN coreaudio: coreaudio: unhandled buffer overrun.  Data discarded.\n'));
  b.stderr.emit('data', Buffer.from('sox FAIL rate: broken\n'));
  b.die(2);
  assert.match(s.logs[0], /stage B exited \(code=2 signal=null\): sox FAIL rate: broken; stage A: coreaudio: unhandled buffer overrun x1$/);
});

test('two-stage: stderr is capped per stage, so a noisy stage cannot evict the other', () => {
  const s = setupTwoStage({ maxRetries: 0 });
  const { a, b } = s.lastCap();
  a.stderr.emit('data', Buffer.from('sox FAIL the real error'));
  for (let i = 0; i < 2000; i++) b.stderr.emit('data', Buffer.from('noise noise noise '));
  a.die(2);
  const [info] = s.gaveUp;
  assert.strictEqual(info.stage, 'stage A');
  assert.strictEqual(info.stderr, 'sox FAIL the real error', 'only the failed stage\'s stderr');
  assert.match(info.error.message, /the real error/);
  assert.ok(info.error.message.length < 1500, `message ${info.error.message.length}`);
});

test('single process: overruns surface even when newer stderr would push them out of the log line', () => {
  const logs = [];
  const s = setup({ log: (line) => logs.push(line) });
  s.sup.start(s.spawnCapture);
  s.last().stderr.emit('data', Buffer.from(`sox WARN coreaudio: unhandled buffer overrun\n${'x'.repeat(1000)}`));
  s.last().die(2);
  assert.match(logs[0], /unhandled buffer overrun x1/);
});

test('two-stage: Stage A dying of SIGPIPE is blamed on stage B, with its real exit status', () => {
  const s = setupTwoStage();
  const { a, b } = s.lastCap();
  b.process.kill = () => true; // already dead, just not reported yet
  b.stderr.emit('data', Buffer.from('sox FAIL rate: broken'));
  a.die(null, 'SIGPIPE'); // the OS may report this one first
  b.die(2);
  assert.strictEqual(s.logs.length, 1);
  assert.match(s.logs[0], /stage B exited \(code=2 signal=null\): sox FAIL rate: broken$/);
  assert.deepStrictEqual(s.clock.pendingDelays(), [500]);
});

test('a read error on a stage\'s stderr is not fatal', () => {
  const s = setupTwoStage();
  for (const stage of s.lastCap().stages) stage.stderr.emit('error', new Error('EIO'));
  assert.deepStrictEqual(s.clock.pendingDelays(), []);
});

test('a leftover sox from an earlier capture is killed before a new one is spawned', () => {
  const s = setupTwoStage();
  s.sup.stop();
  const leftover = fakeTwoStage().a;
  s.guard.register(leftover.process);
  let deadAtSpawn;
  s.sup.start(() => { deadAtSpawn = isDead(leftover); return fakeTwoStage(); });
  assert.strictEqual(deadAtSpawn, true);
});

test('default recorder: its generic error is reported together with sox\'s own message', () => {
  const s = setup({ maxRetries: 0 });
  s.sup.start(s.spawnCapture);
  s.last().stderr.emit('data', Buffer.from('sox FAIL formats: no such device\n'));
  // What node-record-lpcm16 emits, just before our own 'close' handler runs.
  s.last().stdout.emit('error', 'sox has exited with error code 2.\n\nEnable debugging with the environment variable DEBUG=record.');
  assert.strictEqual(
    s.gaveUp[0].error.message,
    'sox has exited with error code 2.: sox FAIL formats: no such device',
  );
});

// --- stall watchdog. The fake clock runs due timers once per advance().
const audio = (cap) => cap.stdout.emit('data', Buffer.alloc(16));

test('stall: a capture that delivers nothing is torn down and restarted once', () => {
  const s = setupTwoStage({ stallTimeoutMs: 5000 });
  const { a, b } = s.lastCap();
  a.stderr.emit('data', Buffer.from('sox WARN coreaudio: unhandled buffer overrun\n'));
  s.clock.advance(4999);
  assert.ok(!isDead(a) && !isDead(b));
  s.clock.advance(1);
  assert.ok(isDead(a) && isDead(b));
  assert.deepStrictEqual(s.clock.pendingDelays(), [500], 'only the restart is pending');
  assert.strictEqual(s.logs.length, 1);
  assert.match(s.logs[0], /no audio for 5000ms.*stage A: coreaudio: unhandled buffer overrun x1$/);
  s.clock.advance(500);
  assert.strictEqual(s.caps.length, 2);
});

test('stall: the timeout runs from the last audio, not from the start', () => {
  const s = setupTwoStage({ stallTimeoutMs: 5000 });
  const cap = s.lastCap();
  for (let i = 0; i < 10; i++) { s.clock.advance(3000); audio(cap); }
  assert.ok(!isDead(cap.a));
  // The pending check can be up to one period old, so step through it.
  s.clock.advance(3000);
  s.clock.advance(1999);
  assert.ok(!isDead(cap.a), 'not before 5s of silence');
  s.clock.advance(1);
  assert.ok(isDead(cap.a));
});

test('stall: stop() cancels the watchdog', () => {
  const s = setupTwoStage({ stallTimeoutMs: 5000 });
  s.sup.stop();
  assert.deepStrictEqual(s.clock.pendingDelays(), []);
  s.clock.advance(60000);
  assert.strictEqual(s.logs.length, 0);
  assert.strictEqual(s.caps.length, 1);
});

test('stall: an ordinary failure cancels the watchdog of the dead capture', () => {
  const s = setupTwoStage({ stallTimeoutMs: 5000 });
  s.lastCap().a.die(0);
  assert.deepStrictEqual(s.clock.pendingDelays(), [500]);
});

test('stall: 0 disables the watchdog', () => {
  const s = setupTwoStage({ stallTimeoutMs: 0 });
  assert.deepStrictEqual(s.clock.pendingDelays(), []);
});

test('stall: a device that never comes back uses up the retries and gives up', () => {
  // Longer than stableMs, with one buffer of audio each time: waiting in
  // silence must not count as 30s of clean audio.
  const s = setupTwoStage({ stallTimeoutMs: 40000, maxRetries: 2 });
  for (let i = 0; i < 3; i++) {
    audio(s.lastCap());
    s.clock.advance(40000);
    s.clock.advance(5000);
  }
  assert.strictEqual(s.gaveUp.length, 1);
  assert.strictEqual(s.gaveUp[0].attempts, 2);
  assert.match(s.gaveUp[0].error.message, /no audio for/);
  assert.strictEqual(s.sup.active, false);
});

test('stall: a wall-clock jump (NTP, manual change) is not a stall', () => {
  const realNow = Date.now;
  let jumpMs = 0;
  Date.now = () => realNow() + jumpMs; // in place before the supervisor looks
  try {
    const checks = [];
    const s = setupTwoStage({
      stallTimeoutMs: 5000,
      now: undefined, // the default clock
      setTimer: (fn) => { checks.push(fn); return checks.length; },
    });
    jumpMs = 3600000;
    checks[0]();
    assert.strictEqual(s.logs.length, 0);
    assert.ok(!isDead(s.lastCap().a));
    assert.strictEqual(checks.length, 2, 'just checks again later');
  } finally {
    Date.now = realNow;
  }
});

test('the default clock reports whole milliseconds', () => {
  const s = setupTwoStage({ now: undefined });
  s.lastCap().a.die(0);
  assert.match(s.logs[0], /failed after \d+ms,/);
});

test('stall: a timeout beyond the setTimeout limit is capped, not turned into 1ms', () => {
  const s = setupTwoStage({ stallTimeoutMs: 1e12 });
  assert.deepStrictEqual(s.clock.pendingDelays(), [2 ** 31 - 1]);
});

test('stall: also covers the single-process recorder', () => {
  const s = setup({ stallTimeoutMs: 5000 });
  s.sup.start(s.spawnCapture);
  s.clock.advance(5000);
  assert.strictEqual(s.alive().length, 0);
  assert.deepStrictEqual(s.clock.pendingDelays(), [500]);
});

test('describeStderr collapses overruns and bounds the rest', () => {
  assert.strictEqual(describeStderr(''), '');
  assert.strictEqual(describeStderr('sox FAIL a\n\nsox FAIL b\n'), 'sox FAIL a | sox FAIL b');
  assert.ok(describeStderr('y'.repeat(4096)).length <= 500);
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
