/*
 * Tests for sox buffer arg building, config normalization, and stdout
 * chunk-gap stats. Run: node test/sox-args.test.js
 * No test framework (agent has none); plain asserts + a tiny runner.
 */
const assert = require('assert');
const { execFileSync } = require('child_process');
const {
  normalizeSetting,
  resolveSoxBufferConfig,
  soxHelpSupportsInputBuffer,
  probeSoxInputBuffer,
  buildCaptureStageArgs,
  buildDownmixStageArgs,
  chunkStatsRequested,
  createChunkGapTracker,
  formatChunkGapStats,
  percentileNearestRank,
} = require('../sox-args');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('Stage A: large ring, native format, .sox pipe on stdout, no remix or resample', () => {
  const { inputRingBytes } = resolveSoxBufferConfig({});
  assert.deepStrictEqual(buildCaptureStageArgs({ deviceName: 'AudioBox 1818 VSL', inputRingBytes }), [
    '-q', '--buffer', '131072',
    '-t', 'coreaudio', 'AudioBox 1818 VSL',
    '-t', 'sox', '-',
  ]);
});

test('Stage B: small buffer, .sox pipe on stdin, 16 kHz 16-bit mono raw on stdout', () => {
  const cfg = resolveSoxBufferConfig({});
  assert.deepStrictEqual(buildDownmixStageArgs(cfg), [
    '-q', '--buffer', '4096',
    '-t', 'sox', '-',
    '-r', '16000', '-c', '1', '-b', '16', '-e', 'signed-integer', '-t', 'raw', '-',
  ]);
});

test('remix is a Stage B effect placed after the output spec', () => {
  for (const spec of ['1', '1-8', '1,3,5']) {
    const args = buildDownmixStageArgs({ channelSpec: spec, outputBufferBytes: 4096 });
    assert.deepStrictEqual(args.slice(-5), ['-t', 'raw', '-', 'remix', spec]);
  }
});

test('Stage A ring: soxInputRingBytes wins, even below a legacy soxBufferBytes', () => {
  const ring = (config) => resolveSoxBufferConfig(config).inputRingBytes;
  assert.strictEqual(ring({ soxInputRingBytes: 262144 }), 262144);
  assert.strictEqual(ring({ soxInputRingBytes: 32768, soxBufferBytes: 131072 }), 32768);
});

test('Stage A ring: legacy soxBufferBytes can raise it but never shrink it', () => {
  const ring = (config) => resolveSoxBufferConfig(config).inputRingBytes;
  assert.strictEqual(ring({ soxBufferBytes: 8192 }), 131072);
  assert.strictEqual(ring({ soxBufferBytes: 32768 }), 131072);
  assert.strictEqual(ring({ soxBufferBytes: 131072 }), 131072);
  assert.strictEqual(ring({ soxBufferBytes: 262144 }), 262144);
});

test('Stage A ring scales with the channel count, so few channels are not bursty', () => {
  const ring = (channels, config = {}) => resolveSoxBufferConfig(config, { channels }).inputRingBytes;
  assert.deepStrictEqual([1, 2, 8, 16, 18, 32].map((n) => ring(n)), [8192, 16384, 65536, 131072, 131072, 131072]);
  for (const unknown of [undefined, null, 0, NaN]) assert.strictEqual(ring(unknown), 131072);
  // Flush interval and ring time at 44.1 kHz, 32-bit, for up to 18 channels.
  for (let n = 1; n <= 18; n++) {
    const flushMs = (ring(n) / (n * 4 * 44100)) * 1000;
    assert.ok(flushMs > 40 && flushMs < 50, `${n} ch flushes every ${flushMs}ms`);
    assert.ok(flushMs * 4 >= 160, `${n} ch ring holds ${flushMs * 4}ms`);
  }
  // Configured values behave as they do for a wide device.
  assert.strictEqual(ring(1, { soxInputRingBytes: 131072 }), 131072);
  assert.strictEqual(ring(18, { soxInputRingBytes: 8192 }), 8192);
  assert.strictEqual(ring(1, { soxBufferBytes: 32768 }), 32768);
  assert.strictEqual(ring(18, { soxBufferBytes: 32768 }), 131072);
  assert.strictEqual(ring(1, { soxBufferBytes: 0 }), 0);
});

test('Stage B buffer follows soxOutputBufferBytes only, never soxBufferBytes', () => {
  const out = (config) => resolveSoxBufferConfig(config).outputBufferBytes;
  assert.strictEqual(out({ soxBufferBytes: 131072 }), 4096);
  assert.strictEqual(out({ soxInputRingBytes: 262144 }), 4096);
  assert.strictEqual(out({ soxOutputBufferBytes: 8192 }), 8192);
});

test('0 omits --buffer on the stage that key controls', () => {
  const flags = (config) => {
    const cfg = resolveSoxBufferConfig(config);
    return [
      buildCaptureStageArgs({ deviceName: 'Mic', ...cfg }).includes('--buffer'),
      buildDownmixStageArgs(cfg).includes('--buffer'),
    ];
  };
  assert.deepStrictEqual(flags({ soxInputRingBytes: 0 }), [false, true]);
  assert.deepStrictEqual(flags({ soxOutputBufferBytes: 0 }), [true, false]);
  assert.deepStrictEqual(flags({ soxBufferBytes: 0 }), [false, true], 'legacy opt-out still honored');
  assert.deepStrictEqual(flags({ soxBufferBytes: 0, soxInputRingBytes: 65536 }), [true, true]);
});

test('invalid and null values fall back to the defaults; tiny values are clamped up', () => {
  const defaults = { inputRingBytes: 131072, outputBufferBytes: 4096, inputBufferBytes: 0 };
  assert.deepStrictEqual(resolveSoxBufferConfig(null), defaults);
  for (const bad of [null, 'nope', -1, '', '  ', false, true, [], {}, NaN]) {
    assert.deepStrictEqual(resolveSoxBufferConfig({
      soxBufferBytes: bad, soxInputRingBytes: bad, soxOutputBufferBytes: bad, soxInputBufferBytes: bad,
    }), defaults, JSON.stringify(bad));
  }
  // An unusable new key must not mask a usable legacy one.
  assert.strictEqual(resolveSoxBufferConfig({ soxInputRingBytes: 'nope', soxBufferBytes: 262144 }).inputRingBytes, 262144);
  const tiny = resolveSoxBufferConfig({ soxInputRingBytes: 17, soxOutputBufferBytes: 17, soxInputBufferBytes: 100 });
  assert.deepStrictEqual(tiny, { inputRingBytes: 1024, outputBufferBytes: 1024, inputBufferBytes: 16384 });
  assert.strictEqual(normalizeSetting(8192.9, 8192, 1024), 8192);
  assert.strictEqual(normalizeSetting('8192', 1, 1024), 8192, 'numeric strings are fine');
});

test('--input-buffer is opt-in and only ever reaches Stage B', () => {
  assert.ok(!buildDownmixStageArgs(resolveSoxBufferConfig({})).includes('--input-buffer'));
  const cfg = resolveSoxBufferConfig({ soxInputBufferBytes: 65536 });
  assert.deepStrictEqual(
    buildDownmixStageArgs(cfg).slice(0, 5),
    ['-q', '--input-buffer', '65536', '--buffer', '4096'],
  );
  assert.ok(!buildCaptureStageArgs({ deviceName: 'Mic', ...cfg }).includes('--input-buffer'));
});

test('sox -h parser recognizes --input-buffer and ignores unrelated text', () => {
  const help = [
    '--buffer BYTES           Set the size of all processing buffers (default 8192)',
    '--input-buffer BYTES     Override the input buffer size (default: as --buffer)',
  ].join('\n');
  assert.strictEqual(soxHelpSupportsInputBuffer(help), true);
  assert.strictEqual(soxHelpSupportsInputBuffer('--buffer BYTES only\n'), false);
  assert.strictEqual(soxHelpSupportsInputBuffer(''), false);
});

test('probe reads sox -h and reports support from the help text', () => {
  const help = '--input-buffer BYTES     Override the input buffer size\n';
  const yes = probeSoxInputBuffer('/opt/homebrew/bin/sox', () => ({ stdout: help, stderr: '' }));
  assert.strictEqual(yes.supported, true);
  const no = probeSoxInputBuffer('/usr/bin/sox', () => ({ stdout: '--buffer BYTES\n', stderr: '', error: null }));
  assert.strictEqual(no.supported, false);
  const missing = probeSoxInputBuffer('/missing/sox', () => ({ stdout: '', stderr: '', error: new Error('spawn ENOENT') }));
  assert.strictEqual(missing.supported, false);
});

test('installed sox advertises --input-buffer when sox is on PATH', () => {
  let text = '';
  try {
    text = execFileSync('sox', ['-h'], { encoding: 'utf8' });
  } catch (err) {
    if (err.code === 'ENOENT') {
      console.log('       skip - sox not installed');
      return;
    }
    text = `${err.stdout || ''}\n${err.stderr || ''}`;
  }
  assert.strictEqual(soxHelpSupportsInputBuffer(text), true, 'sox -h should list --input-buffer');
});

test('percentile nearest-rank', () => {
  assert.strictEqual(percentileNearestRank([], 0.5), null);
  assert.strictEqual(percentileNearestRank([42], 0.95), 42);
  assert.strictEqual(percentileNearestRank([10, 20, 30, 40], 0.5), 20);
  assert.strictEqual(percentileNearestRank([10, 20, 30, 40], 0.95), 40);
});

test('chunk stats off by default; env overrides config', () => {
  assert.strictEqual(chunkStatsRequested({}, {}), false);
  assert.strictEqual(chunkStatsRequested({ soxChunkStats: true }, {}), true);
  assert.strictEqual(chunkStatsRequested({ soxChunkStats: true }, { SOX_CHUNK_STATS: '0' }), false);
  assert.strictEqual(chunkStatsRequested({ soxChunkStats: false }, { SOX_CHUNK_STATS: '1' }), true);
  assert.strictEqual(chunkStatsRequested({}, { SOX_CHUNK_STATS: 'true' }), true);
  assert.strictEqual(chunkStatsRequested({}, { SOX_CHUNK_STATS: '' }), false);
  assert.strictEqual(chunkStatsRequested({ soxChunkStats: 'yes' }, {}), true);
});

test('gap tracker reports p50/p95/max per window and stays quiet when disabled', () => {
  let timers = 0;
  const disabled = createChunkGapTracker({
    enabled: false,
    timer: () => { timers += 1; return { unref() {} }; },
  });
  disabled.note(8192);
  disabled.note(8192);
  assert.strictEqual(timers, 0);
  assert.strictEqual(disabled.report(), null);

  const reports = [];
  let scheduled;
  let cleared = false;
  let t = 1000;
  const tracker = createChunkGapTracker({
    enabled: true,
    intervalMs: 60000,
    now: () => t,
    timer: (fn) => { scheduled = fn; return { unref() {} }; },
    clearTimer: () => { cleared = true; },
    onReport: (stats) => reports.push(stats),
  });
  tracker.note(8192);
  t += 200;
  tracker.note(8192);
  t += 256;
  tracker.note(8192);
  t += 400;
  tracker.note(16384);
  scheduled();
  assert.strictEqual(reports.length, 1);
  assert.strictEqual(reports[0].n, 3);
  assert.strictEqual(reports[0].p50, 256);
  assert.strictEqual(reports[0].p95, 400);
  assert.strictEqual(reports[0].max, 400);
  assert.strictEqual(reports[0].bytesP50, 8192);
  assert.match(formatChunkGapStats(reports[0]), /p50=256ms/);
  assert.match(formatChunkGapStats(reports[0]), /p95=400ms/);
  assert.match(formatChunkGapStats(reports[0]), /max=400ms/);
  assert.match(formatChunkGapStats(reports[0]), /bytesP50=8192/);

  scheduled();
  assert.strictEqual(reports.length, 1, 'empty window does not log');

  t += 256;
  tracker.note(8192);
  const again = tracker.report();
  assert.strictEqual(again.n, 1);
  assert.strictEqual(again.p50, 256);
  tracker.stop();
  assert.strictEqual(cleared, true);
});

(async () => {
  let pass = 0;
  let fail = 0;
  for (const [name, fn] of tests) {
    try {
      if (fn.length === 1) await new Promise((res, rej) => { try { fn(res); } catch (e) { rej(e); } });
      else fn();
      console.log(`ok   - ${name}`);
      pass += 1;
    } catch (e) {
      console.log(`FAIL - ${name}\n       ${e.message}`);
      fail += 1;
    }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
