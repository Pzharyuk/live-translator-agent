/*
 * The two-stage pipeline with real sox: does Stage B read a live .sox stream to
 * its end? Skipped when sox isn't installed. Coreaudio itself is not exercised;
 * other sources stand in for the device.
 * Run: node test/sox-real.test.js
 */
const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const { once } = require('events');
const { createCaptureGuard } = require('../capture-guard');
const { createSoxPipeline } = require('../sox-pipeline');
const { buildDownmixStageArgs } = require('../sox-args');

const SOX = ['sox', '/opt/homebrew/bin/sox'].find((bin) => !spawnSync(bin, ['--version']).error);

const CHANNELS = 18;
const RATE = 44100;
const SECONDS = 2;
const EXPECTED_BYTES = SECONDS * 16000 * 2;

// Runs the pipeline and returns everything Stage B wrote.
async function capture(captureArgs, spawnStage = spawn) {
  const guard = createCaptureGuard();
  const { stages, stream } = createSoxPipeline({
    spawn: spawnStage,
    soxBin: SOX,
    captureArgs,
    downmixArgs: buildDownmixStageArgs({ channelSpec: '1-2' }),
    guard,
  });
  const out = [];
  let stderr = '';
  stream().on('data', (d) => out.push(d));
  for (const s of stages) {
    guard.register(s.process);
    s.stderr.on('data', (d) => { stderr += `${s.name}: ${d}`; });
  }
  const timer = setTimeout(() => guard.killAllNow(), 15000);
  await Promise.all(stages.map((s) => once(s.process, 'close')));
  clearTimeout(timer);
  return { pcm: Buffer.concat(out), stderr };
}

function assertWholeRecording({ pcm, stderr }) {
  const off = Math.abs(pcm.length - EXPECTED_BYTES);
  assert.ok(off < EXPECTED_BYTES * 0.01, `got ${pcm.length} bytes, expected about ${EXPECTED_BYTES}. ${stderr}`);
  assert.ok(pcm.some((byte) => byte !== 0), 'output is not silent');
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('sox to sox: an 18-channel .sox stream comes out whole as 16 kHz mono', async () => {
  assertWholeRecording(await capture([
    '-q', '--buffer', '131072', '-n', '-r', String(RATE), '-c', String(CHANNELS), '-b', '32',
    '-t', 'sox', '-', 'synth', String(SECONDS), 'sine', '440',
  ]));
});

test('live source: a paced stream of unspecified length is not cut short', async () => {
  // Stage A here is node, writing what sox writes for a coreaudio input: a
  // header with length 0, flushed together with the first 41 ms block, then one
  // block at a time in real time. Stage B therefore opens its input with a single
  // block queued, as it does on air.
  const source = `
    const [channels, rate, seconds] = process.argv.slice(1).map(Number);
    const header = Buffer.alloc(32);
    header.write('.SoX', 0, 'latin1');
    header.writeUInt32LE(28, 4);        // header bytes after the magic
    header.writeBigUInt64LE(0n, 8);     // samples: unspecified
    header.writeDoubleLE(rate, 16);
    header.writeUInt32LE(channels, 24);
    header.writeUInt32LE(0, 28);        // comment bytes
    let pending = header;
    const total = rate * seconds;
    const start = Date.now();
    let sent = 0;
    const timer = setInterval(() => {
      while (sent < total && sent / rate * 1000 <= Date.now() - start) {
        const frames = Math.min(1820, total - sent);
        const block = Buffer.alloc(frames * channels * 4);
        for (let f = 0; f < frames; f++) {
          block.writeInt32LE(Math.round(5e8 * Math.sin((sent + f) * 2 * Math.PI * 440 / rate)), f * channels * 4);
        }
        process.stdout.write(Buffer.concat([pending, block]));
        pending = Buffer.alloc(0);
        sent += frames;
      }
      if (sent >= total) clearInterval(timer);
    }, 5);`;
  const spawnStage = (bin, args, options) => (args[0] === 'SOURCE'
    ? spawn(process.execPath, ['-e', source, String(CHANNELS), String(RATE), String(SECONDS)], options)
    : spawn(bin, args, options));
  assertWholeRecording(await capture(['SOURCE'], spawnStage));
});

(async () => {
  if (!SOX) {
    for (const [name] of tests) console.log(`skip - ${name}`);
    console.log(`\n0 passed, 0 failed, ${tests.length} skipped (sox is not installed)`);
    return;
  }
  let pass = 0;
  let fail = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   - ${name}`); pass++; } catch (e) { console.log(`FAIL - ${name}\n       ${e.message}`); fail++; }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
