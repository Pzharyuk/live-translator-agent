/*
 * Tests for sox-pipeline.js. No sox needed: ordinary programs stand in for the
 * two stages, because the behavior under test — FIFOs, SIGPIPE, EOF, orphans —
 * belongs to the OS and can't be faked usefully.
 * Run: node test/sox-pipeline.test.js
 */
const assert = require('assert');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter, once } = require('events');
const { createCaptureGuard } = require('../capture-guard');
const { createCaptureSupervisor } = require('../capture-supervisor');
const { createSoxPipeline } = require('../sox-pipeline');

// A private temp root, so a leftover FIFO or directory is easy to spot.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lta-pipeline-test-'));
process.env.TMPDIR = tmpRoot;

// Stand-ins. cat keeps the default SIGPIPE behavior, as sox does; node doesn't.
const node = (script, ...args) => [process.execPath, '-e', script, ...args];
const FLOOD = ['/bin/cat', '/dev/zero'];
const COPY = ['/bin/cat'];
const NEVER_READ = node('setInterval(() => {}, 1000);');

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFIFO = 0o010000;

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
function openFifoCount() {
  return fs.readdirSync('/dev/fd').filter((fd) => {
    try { return (fs.fstatSync(Number(fd)).mode & S_IFMT) === S_IFIFO; } catch { return false; }
  }).length;
}
const fifosAtStart = openFifoCount();
function assertNothingLeaked() {
  assert.strictEqual(openFifoCount(), fifosAtStart, 'the parent holds no end of the FIFO');
  assert.deepStrictEqual(fs.readdirSync(tmpRoot), [], 'no temp files left');
}

function pipelineOf(cmdA, cmdB, guard = createCaptureGuard({ killDelayMs: 100 }), options = {}) {
  const calls = [];
  const capture = createSoxPipeline({
    guard,
    soxBin: '/fake/sox',
    captureArgs: ['A-ARGS'],
    downmixArgs: ['B-ARGS'],
    spawn: (bin, args, opts) => {
      calls.push({ bin, args });
      const [cmd, ...rest] = args[0] === 'A-ARGS' ? cmdA : cmdB;
      return childProcess.spawn(cmd, rest, opts);
    },
    ...options,
  });
  const [a, b] = capture.stages.map((s) => s.process);
  return { capture, calls, a, b, guard };
}

// Pipelines under a real supervisor. Restarts are recorded, not run, unless
// the test calls restart().
function supervised(spawnCapture) {
  const guard = createCaptureGuard({ killDelayMs: 100 });
  const restarts = [];
  const logs = [];
  const runs = [];
  let bytes = 0;
  let launch;
  const supervisor = createCaptureSupervisor({
    guard,
    onData: (chunk) => { bytes += chunk.length; },
    onGiveUp: () => {},
    log: (line) => logs.push(line),
    setTimer: (fn, ms) => { restarts.push(ms); launch = fn; return 1; },
    clearTimer: () => {},
  });
  supervisor.start(() => { const p = spawnCapture(guard); runs.push(p); return p.capture; });
  return {
    guard, supervisor, restarts, logs, runs, bytes: () => bytes, restart: () => launch(), ...runs[0],
  };
}
const supervisedPair = (cmdA, cmdB) => supervised((guard) => pipelineOf(cmdA, cmdB, guard));

async function settled(s) {
  await until(() => s.restarts.length > 0, 'a restart is scheduled');
  await until(() => s.guard.size === 0, 'both stages are gone');
  await wait(50);
  assert.deepStrictEqual(s.restarts, [500], 'one failure, one restart');
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('spawns both stages with their own args and carries Stage A output through Stage B', async () => {
  const { capture, calls, b } = pipelineOf(['/bin/echo', 'hello'], COPY);
  assert.deepStrictEqual(calls, [
    { bin: '/fake/sox', args: ['A-ARGS'] },
    { bin: '/fake/sox', args: ['B-ARGS'] },
  ]);
  let out = '';
  capture.stream().on('data', (d) => { out += d; });
  await once(b, 'close');
  assert.strictEqual(out, 'hello\n');
});

test('the stages are joined by a FIFO, which sox does not mistake for a regular file', async () => {
  // sox: length = (st_mode & S_IFREG) ? st_size : unknown. Node's own stdio
  // pipes are sockets, whose mode includes the S_IFREG bit.
  const report = (fd, out) => node(`process.${out}.write(String(require('fs').fstatSync(${fd}).mode))`);
  const { capture, a, b } = pipelineOf(report(1, 'stderr'), report(0, 'stdout'));
  const modes = { a: '', b: '' };
  capture.stages[0].stderr.on('data', (d) => { modes.a += d; });
  capture.stream().on('data', (d) => { modes.b += d; });
  await Promise.all([once(a, 'close'), once(b, 'close')]);
  for (const [stage, mode] of Object.entries(modes)) {
    assert.strictEqual(Number(mode) & S_IFMT, S_IFIFO, `stage ${stage} mode ${Number(mode).toString(8)}`);
    assert.strictEqual(Number(mode) & S_IFREG, 0);
  }
});

test('the parent keeps no FIFO descriptor or temp file, across restarts too', async () => {
  const s = supervisedPair(FLOOD, COPY);
  assertNothingLeaked();
  for (let i = 0; i < 3; i++) {
    const seen = s.restarts.length;
    s.runs[i].b.kill('SIGKILL');
    await until(() => s.restarts.length > seen, 'a restart is scheduled');
    s.restart();
    assertNothingLeaked();
  }
  s.supervisor.stop();
  await until(() => s.guard.size === 0, 'everything is gone');
  assertNothingLeaked();
});

test('Stage A dies by itself when Stage B does (no supervisor)', async () => {
  const { a, b, capture } = pipelineOf(FLOOD, COPY);
  capture.stream().resume();
  b.kill('SIGKILL');
  const [, signal] = await once(a, 'exit');
  assert.strictEqual(signal, 'SIGPIPE');
});

test('Stage B sees end-of-input when Stage A dies (no supervisor)', async () => {
  const { a, b, capture } = pipelineOf(FLOOD, COPY);
  capture.stream().resume();
  a.kill('SIGKILL');
  const [code] = await once(b, 'exit');
  assert.strictEqual(code, 0);
});

test('audio moves between the stages even while this process is blocked', async () => {
  const result = path.join(tmpRoot, 'count');
  const { a, b } = pipelineOf(['/usr/bin/head', '-c', '5000000', '/dev/zero'], ['/bin/sh', '-c', `wc -c > '${result}.tmp'; mv '${result}.tmp' '${result}'`]);
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(result) && Date.now() < deadline) childProcess.spawnSync('/bin/sleep', ['0.02']);
  assert.strictEqual(Number(fs.readFileSync(result, 'utf8')), 5000000);
  fs.rmSync(result);
  await Promise.all([a, b].map((c) => (c.exitCode === null ? once(c, 'exit') : null)));
});

test('Stage B killed mid-stream: Stage A gone, one restart, Stage B blamed', async () => {
  const s = supervisedPair(FLOOD, COPY);
  await until(() => s.bytes() > 1e6, 'audio flows');
  s.b.kill('SIGKILL');
  await settled(s);
  assert.ok(!pidAlive(s.a.pid) && !pidAlive(s.b.pid));
  assert.match(s.logs[0], /Stage B \(downmix\) exited \(code=null signal=SIGKILL\)/);
});

test('Stage A killed mid-stream: Stage B gone, one restart, Stage A blamed', async () => {
  const s = supervisedPair(FLOOD, COPY);
  await until(() => s.bytes() > 1e6, 'audio flows');
  s.a.kill('SIGKILL');
  await settled(s);
  assert.match(s.logs[0], /Stage A \(coreaudio\) exited \(code=null signal=SIGKILL\)/);
});

test('Stage A dying while Stage B is stuck still ends in one restart', async () => {
  const s = supervisedPair(FLOOD, NEVER_READ);
  await wait(200);
  s.a.kill('SIGKILL');
  await settled(s);
});

test('Stage B closing its input without exiting is treated as a Stage B failure', async () => {
  const s = supervisedPair(FLOOD, node("require('fs').closeSync(0); setInterval(() => {}, 1000);"));
  await settled(s);
  assert.match(s.logs[0], /Stage B/);
});

test('an overrun warning from Stage A reaches the restart log', async () => {
  const warn = 'sox WARN coreaudio: coreaudio: unhandled buffer overrun.  Data discarded.\\n';
  const s = supervisedPair(node(`process.stderr.write('${warn}'.repeat(3));`), COPY);
  await settled(s);
  assert.match(s.logs[0], /Stage A \(coreaudio\).*: coreaudio: unhandled buffer overrun x3$/);
});

test('stop() ends both stages, escalating when Stage A ignores SIGTERM, with no restart', async () => {
  const s = supervisedPair(node("process.on('SIGTERM', () => {}); setInterval(() => {}, 1e3); process.stdout.write('x');"), COPY);
  await until(() => s.bytes() > 0, 'audio flows');
  s.supervisor.stop();
  await until(() => s.guard.size === 0, 'both stages are gone');
  await wait(50);
  assert.ok(!pidAlive(s.a.pid) && !pidAlive(s.b.pid));
  assert.strictEqual(s.a.signalCode, 'SIGKILL');
  assert.deepStrictEqual(s.restarts, []);
});

test('missing sox binary: both spawn errors are handled, one restart, nothing leaked', async () => {
  const s = supervised((guard) => ({
    capture: createSoxPipeline({
      guard, soxBin: '/nonexistent/sox', captureArgs: [], downmixArgs: [], spawn: childProcess.spawn,
    }),
  }));
  await settled(s);
  assert.match(s.logs[0], /Stage A \(coreaudio\): spawn .*ENOENT/);
  assertNothingLeaked();
});

test('a FIFO that cannot be created is one ordinary failure, with nothing spawned or leaked', async () => {
  let spawns = 0;
  const s = supervised((guard) => ({
    capture: createSoxPipeline({
      guard,
      soxBin: 'sox',
      captureArgs: [],
      downmixArgs: [],
      spawn: () => { spawns += 1; },
      mkfifo: () => { throw new Error('mkfifo: no space left'); },
    }),
  }));
  await settled(s);
  assert.strictEqual(spawns, 0);
  assert.match(s.logs[0], /mkfifo: no space left/);
  assertNothingLeaked();
});

test('a failure between opening the FIFO ends closes the ones already open', () => {
  assert.throws(() => pipelineOf(FLOOD, COPY, undefined, {
    // The read end opens; the write end is refused.
    mkfifo: (p) => { childProcess.execFileSync('/usr/bin/mkfifo', ['-m', '400', p]); },
  }), /EACCES/);
  assertNothingLeaked();
});

test('Stage B failing to spawn does not leak Stage A or the FIFO', async () => {
  let a;
  assert.throws(() => pipelineOf(null, null, undefined, {
    spawn: (bin, [which], options) => {
      if (which === 'B-ARGS') throw new Error('spawn EPERM');
      a = childProcess.spawn(NEVER_READ[0], NEVER_READ.slice(1), options);
      return a;
    },
  }), /EPERM/);
  assertNothingLeaked();
  await once(a, 'exit');
  assert.ok(!pidAlive(a.pid));
});

test('running out of descriptors is reported as that', async () => {
  // What node really does on EMFILE: no throw, no stdio, a later 'error' event.
  const child = Object.assign(new EventEmitter(), { stdout: undefined, stderr: undefined, kill: () => false });
  assert.throws(
    () => pipelineOf(null, null, undefined, { spawn: () => child }),
    /could not start sox: too many open files/i,
  );
  child.emit('error', new Error('spawn EMFILE')); // must have a listener
  assertNothingLeaked();
});

(async () => {
  let pass = 0;
  let fail = 0;
  for (const [name, fn] of tests) {
    const timedOut = wait(8000).then(() => { throw new Error('test timed out'); });
    timedOut.catch(() => {}); // it still fires after a test that finished in time
    try { await Promise.race([fn(), timedOut]); console.log(`ok   - ${name}`); pass++; } catch (e) { console.log(`FAIL - ${name}\n       ${e.message}`); fail++; }
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
