/*
 * Tests for sox-pipeline.js. No sox needed: real child processes (small node
 * scripts) stand in for the two stages, because the behavior under test — EPIPE,
 * blocked writers, orphans — belongs to the OS and can't be faked usefully.
 * Run: node test/sox-pipeline.test.js
 */
const assert = require('assert');
const childProcess = require('child_process');
const { once } = require('events');
const { createCaptureGuard } = require('../capture-guard');
const { createCaptureSupervisor } = require('../capture-supervisor');
const { createSoxPipeline } = require('../sox-pipeline');

// Stand-ins. Stage A writes as fast as the pipe allows, like a busy device.
const FLOOD = `
  const b = Buffer.alloc(65536, 7);
  const go = () => { while (process.stdout.write(b)); process.stdout.once('drain', go); };
  process.stdout.on('error', () => process.exit(0));
  go();`;
const FLOOD_IGNORING_SIGTERM = `process.on('SIGTERM', () => {}); setInterval(() => {}, 1e3); process.stdout.on('error', () => {}); process.stdout.write('x');`;
const COPY = 'process.stdin.pipe(process.stdout);';
const NEVER_READ = 'setInterval(() => {}, 1000);';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, what, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await wait(5);
  }
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function pipelineOf(scriptA, scriptB, guard = createCaptureGuard({ killDelayMs: 100 })) {
  const calls = [];
  const capture = createSoxPipeline({
    guard,
    soxBin: '/fake/sox',
    captureArgs: ['A-ARGS'],
    downmixArgs: ['B-ARGS'],
    spawn: (bin, args, options) => {
      calls.push({ bin, args });
      const script = args[0] === 'A-ARGS' ? scriptA : scriptB;
      return childProcess.spawn(process.execPath, ['-e', script], options);
    },
  });
  const [a, b] = capture.stages.map((s) => s.process);
  return { capture, calls, a, b, guard };
}

// The pipeline under a real supervisor, with the restart held back.
function supervised(scriptA, scriptB) {
  const guard = createCaptureGuard({ killDelayMs: 100 });
  const restarts = [];
  const logs = [];
  const runs = [];
  let bytes = 0;
  const supervisor = createCaptureSupervisor({
    guard,
    onData: (chunk) => { bytes += chunk.length; },
    onGiveUp: () => {},
    log: (line) => logs.push(line),
    setTimer: (fn, ms) => { restarts.push(ms); return 1; },
    clearTimer: () => {},
  });
  supervisor.start(() => {
    const p = pipelineOf(scriptA, scriptB, guard);
    runs.push(p);
    return p.capture;
  });
  return { guard, supervisor, restarts, logs, bytes: () => bytes, ...runs[0] };
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('spawns both stages with their own args and carries Stage A output through Stage B', async () => {
  const { capture, calls } = pipelineOf(
    "process.stdout.write('hello '); setTimeout(() => process.stdout.write('world'), 20);",
    COPY,
  );
  assert.deepStrictEqual(calls, [
    { bin: '/fake/sox', args: ['A-ARGS'] },
    { bin: '/fake/sox', args: ['B-ARGS'] },
  ]);
  let out = '';
  capture.stream().on('data', (d) => { out += d; });
  await once(capture.stages[1].process, 'close');
  assert.strictEqual(out, 'hello world');
});

test('Stage B killed mid-stream: no crash on EPIPE, Stage A gone, one restart', async () => {
  const s = supervised(FLOOD, COPY);
  await until(() => s.bytes() > 1e6, 'audio flows');
  s.b.kill('SIGKILL');
  await until(() => s.guard.size === 0, 'both stages are gone');
  await until(() => s.restarts.length > 0, 'a restart is scheduled');
  await wait(50);
  assert.deepStrictEqual(s.restarts, [500]);
  assert.ok(!pidAlive(s.a.pid) && !pidAlive(s.b.pid));
  assert.match(s.logs[0], /Stage B \(downmix\) exited \(code=null signal=SIGKILL\)/);
});

test('Stage A killed mid-stream: Stage B gone, one restart, Stage A blamed', async () => {
  const s = supervised(FLOOD, COPY);
  await until(() => s.bytes() > 1e6, 'audio flows');
  s.a.kill('SIGKILL');
  await until(() => s.restarts.length > 0, 'a restart is scheduled');
  await until(() => s.guard.size === 0, 'both stages are gone');
  await wait(50);
  assert.deepStrictEqual(s.restarts, [500]);
  assert.match(s.logs[0], /Stage A \(coreaudio\) exited \(code=null signal=SIGKILL\)/);
});

test('Stage A dying while Stage B is stuck still ends in a restart', async () => {
  // Unread data in the pipe would otherwise hold back Stage A's close event.
  const s = supervised(FLOOD, NEVER_READ);
  await wait(300);
  s.a.kill('SIGKILL');
  await until(() => s.restarts.length > 0, 'a restart is scheduled');
  await until(() => s.guard.size === 0, 'both stages are gone');
  assert.deepStrictEqual(s.restarts, [500]);
});

test('Stage B closing its stdin without exiting is treated as a failure', async () => {
  const s = supervised(FLOOD, "require('fs').closeSync(0); setInterval(() => {}, 1000);");
  await until(() => s.restarts.length > 0, 'a restart is scheduled');
  await until(() => s.guard.size === 0, 'both stages are gone');
  assert.deepStrictEqual(s.restarts, [500]);
});

test('an overrun warning from Stage A reaches the restart log', async () => {
  const warn = 'sox WARN coreaudio: coreaudio: unhandled buffer overrun.  Data discarded.\\n';
  const s = supervised(`process.stderr.write('${warn}'.repeat(3)); process.exitCode = 0;`, COPY);
  await until(() => s.logs.length > 0, 'the failure is logged');
  assert.match(s.logs[0], /Stage A \(coreaudio\) exited \(code=0 signal=null\): coreaudio: unhandled buffer overrun x3$/);
});

test('stop() ends both stages, escalating when Stage A ignores SIGTERM, with no restart', async () => {
  const s = supervised(FLOOD_IGNORING_SIGTERM, COPY);
  await until(() => s.bytes() > 0, 'audio flows');
  s.supervisor.stop();
  await until(() => s.guard.size === 0, 'both stages are gone');
  await wait(50);
  assert.ok(!pidAlive(s.a.pid) && !pidAlive(s.b.pid));
  assert.strictEqual(s.a.signalCode, 'SIGKILL');
  assert.deepStrictEqual(s.restarts, []);
});

test('missing sox binary: both spawn errors are handled, one restart', async () => {
  const guard = createCaptureGuard();
  const restarts = [];
  const logs = [];
  createCaptureSupervisor({
    guard,
    onData: () => {},
    onGiveUp: () => {},
    log: (line) => logs.push(line),
    setTimer: (fn, ms) => { restarts.push(ms); return 1; },
  }).start(() => createSoxPipeline({
    guard, soxBin: '/nonexistent/sox', captureArgs: [], downmixArgs: [], spawn: childProcess.spawn,
  }));
  await until(() => restarts.length > 0, 'a restart is scheduled');
  await until(() => guard.size === 0, 'nothing is tracked');
  await wait(50);
  assert.deepStrictEqual(restarts, [500]);
  assert.match(logs[0], /Stage A \(coreaudio\): spawn .*ENOENT/);
});

test('Stage B failing to spawn synchronously does not leak Stage A', async () => {
  let a;
  assert.throws(() => createSoxPipeline({
    guard: createCaptureGuard(),
    soxBin: 'sox',
    captureArgs: ['A'],
    downmixArgs: ['B'],
    spawn: (bin, [which], options) => {
      if (which === 'B') throw new Error('spawn EMFILE');
      a = childProcess.spawn(process.execPath, ['-e', NEVER_READ], options);
      return a;
    },
  }), /EMFILE/);
  await once(a, 'exit');
  assert.ok(!pidAlive(a.pid));
});

(async () => {
  let pass = 0;
  let fail = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   - ${name}`); pass++; } catch (e) { console.log(`FAIL - ${name}\n       ${e.message}`); fail++; }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
