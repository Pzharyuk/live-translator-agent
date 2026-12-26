'use strict';

// SoX arguments and buffer config for the direct coreaudio capture path.
//
// In SoX 14.4.2 `--buffer` sizes two unrelated things: the coreaudio ring
// (coreaudio.c: 4 x bufsiz) and the stdout block (setvbuf in formats.c). One
// process therefore cannot have a deep ring AND small, steady output:
//   8192    smooth stdout, but overruns on an 18-channel interface
//   131072  no overruns, but stdout arrives in ~4 s bursts
//   32768   ~1 s bursts, and still overran
// An overrun is usually fatal: it leaves a partial frame in the ring, which sox
// reads as end-of-file, so it exits with code 0.
//
// So capture is two sox processes joined by a pipe (see sox-pipeline.js):
//   Stage A  coreaudio -> native-format .sox pipe, large --buffer (the ring)
//   Stage B  .sox pipe -> remix/resample -> 16 kHz 16-bit mono, small --buffer
// Stage A writes to the pipe in --buffer sized blocks too, so its buffer scales
// with the device's channel count to keep those ~45 ms apart; the ring is always
// four of them.
//
// The .sox header carries channels, rate and depth, so Stage B needs no format
// flags. Its length field is "unspecified" for a live stream, so Stage B reads to
// EOF, provided its input is a real FIFO (see sox-pipeline.js).
//
// `-q` turns off the progress meter, which otherwise floods stderr. Warnings
// and errors are governed by -V and still print.

const { spawnSync } = require('child_process');

// At 18 ch / 44.1 kHz / 32-bit: a block every ~41 ms and a ~165 ms ring. This is
// the largest size that has been run on hardware, so it is also the default's
// ceiling, and the fallback when the channel count is unknown.
const DEFAULT_SOX_INPUT_RING_BYTES = 131072;
// 2048 frames of 32-bit samples: ~46 ms at 44.1 kHz, with a ~186 ms ring.
const RING_BYTES_PER_CHANNEL = 8192;
// ~128 ms of 16 kHz 16-bit mono per stdout write.
const DEFAULT_SOX_OUTPUT_BUFFER_BYTES = 4096;
// Sox itself rejects a buffer <= 16.
const MIN_SOX_BUFFER_BYTES = 1024;
const MIN_SOX_INPUT_BUFFER_BYTES = 16384;

/**
 * A non-negative config number: 0 is kept (it means "off"), anything else is
 * raised to `floor`. Values that aren't numbers use the fallback; in particular
 * '' and false must not turn into 0.
 */
function normalizeSetting(value, fallback, floor) {
  const isNumeric = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '');
  const n = isNumeric ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0) return fallback;
  if (n === 0) return 0;
  return Math.max(floor, Math.floor(n));
}

function defaultRingBytes(channels) {
  if (!(channels > 0)) return DEFAULT_SOX_INPUT_RING_BYTES;
  return Math.min(channels * RING_BYTES_PER_CHANNEL, DEFAULT_SOX_INPUT_RING_BYTES);
}

/**
 * Stage A ring:   soxInputRingBytes if valid, else the larger of soxBufferBytes
 *                 and the default for the device's channel count.
 * Stage B output: soxOutputBufferBytes if valid, else 4096.
 *
 * soxBufferBytes predates the split, when a small value was the only way to get
 * smooth stdout. Installs still carry 8192 or 32768 for that reason; applying
 * those to the ring would bring the overruns back, so the legacy key can only
 * raise it. It never reaches Stage B, where 131072 would bring the bursts back.
 *
 * 0 always means "omit the flag" (sox then uses 8192), legacy key included.
 */
function resolveSoxBufferConfig(config = {}, { channels } = {}) {
  const src = config || {};
  const defaultRing = defaultRingBytes(channels);
  const legacy = normalizeSetting(src.soxBufferBytes, defaultRing, MIN_SOX_BUFFER_BYTES);
  const ringFallback = legacy === 0 ? 0 : Math.max(legacy, defaultRing);
  return {
    inputRingBytes: normalizeSetting(src.soxInputRingBytes, ringFallback, MIN_SOX_BUFFER_BYTES),
    outputBufferBytes: normalizeSetting(
      src.soxOutputBufferBytes, DEFAULT_SOX_OUTPUT_BUFFER_BYTES, MIN_SOX_BUFFER_BYTES,
    ),
    // Off by default: it only batches Stage B's pipe reads, and a pipe read
    // returns whatever is there, so it adds neither safety nor smoothness.
    inputBufferBytes: normalizeSetting(
      src.soxInputBufferBytes, 0, MIN_SOX_INPUT_BUFFER_BYTES,
    ),
  };
}

function soxHelpSupportsInputBuffer(helpText) {
  return /(?:^|\s)--input-buffer\b/.test(String(helpText || ''));
}

function probeSoxInputBuffer(soxBin, spawnSyncImpl = spawnSync) {
  let result;
  try {
    result = spawnSyncImpl(soxBin, ['-h'], { encoding: 'utf8', timeout: 5000 });
  } catch (err) {
    return { supported: false, helpText: '', error: err };
  }
  if (!result) return { supported: false, helpText: '', error: new Error('sox -h produced no result') };
  const helpText = `${result.stdout || ''}\n${result.stderr || ''}`;
  return {
    supported: soxHelpSupportsInputBuffer(helpText),
    helpText,
    error: result.error || null,
  };
}

/** Stage A: coreaudio device -> .sox pipe, untouched channels/rate/depth. */
function buildCaptureStageArgs({ deviceName, inputRingBytes = DEFAULT_SOX_INPUT_RING_BYTES }) {
  const args = ['-q'];
  if (inputRingBytes > 0) args.push('--buffer', String(inputRingBytes));
  args.push('-t', 'coreaudio', deviceName, '-t', 'sox', '-');
  return args;
}

/** Stage B: .sox pipe -> 16 kHz 16-bit mono raw. Global options come first. */
function buildDownmixStageArgs({
  channelSpec = '',
  outputBufferBytes = DEFAULT_SOX_OUTPUT_BUFFER_BYTES,
  inputBufferBytes = 0,
} = {}) {
  const args = ['-q'];
  if (inputBufferBytes > 0) args.push('--input-buffer', String(inputBufferBytes));
  if (outputBufferBytes > 0) args.push('--buffer', String(outputBufferBytes));
  args.push(
    '-t', 'sox', '-',
    '-r', '16000',
    '-c', '1',
    '-b', '16',
    '-e', 'signed-integer',
    '-t', 'raw',
    '-',
  );
  // `remix` is a sox effect, so it goes after the output spec. A single
  // channel isolates that input; a range/list (e.g. "1-8") sums those
  // channels into the mono output, with no 1/N attenuation.
  if (channelSpec) args.push('remix', String(channelSpec));
  return args;
}

function chunkStatsRequested(config = {}, env = process.env) {
  const src = config || {};
  const hasEnv = env && Object.prototype.hasOwnProperty.call(env, 'SOX_CHUNK_STATS');
  const raw = hasEnv ? env.SOX_CHUNK_STATS : undefined;
  if (raw != null && String(raw).trim() !== '') return flagOn(raw);
  return flagOn(src.soxChunkStats);
}

function flagOn(value) {
  if (value === true || value === 1) return true;
  if (value == null || value === false || value === 0) return false;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

// Nearest-rank percentile. `sorted` must be ascending. p is in [0, 1].
function percentileNearestRank(sorted, p) {
  if (!sorted || sorted.length === 0) return null;
  if (p <= 0) return sorted[0];
  if (p >= 1) return sorted[sorted.length - 1];
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function summarizeGaps(gaps, sizes) {
  if (!gaps.length) return null;
  const g = gaps.slice().sort((a, b) => a - b);
  const s = sizes.slice().sort((a, b) => a - b);
  return {
    n: g.length,
    p50: percentileNearestRank(g, 0.5),
    p95: percentileNearestRank(g, 0.95),
    max: g[g.length - 1],
    bytesP50: s.length ? percentileNearestRank(s, 0.5) : null,
  };
}

function formatChunkGapStats(stats) {
  const ms = (n) => String(Math.round(n));
  const bytes = stats.bytesP50 == null ? '' : ` bytesP50=${Math.round(stats.bytesP50)}`;
  return `[Agent] sox stdout chunk gaps: n=${stats.n} p50=${ms(stats.p50)}ms p95=${ms(stats.p95)}ms max=${ms(stats.max)}ms${bytes}`;
}

/**
 * Records inter-arrival times of sox stdout reads. Off unless `enabled`.
 * Reports once per `intervalMs` (default 60s). The timer is unref'd so it
 * does not keep the process alive by itself.
 */
function createChunkGapTracker({
  enabled = false,
  intervalMs = 60000,
  now = Date.now,
  onReport = () => {},
  timer = setInterval,
  clearTimer = clearInterval,
} = {}) {
  const gaps = [];
  const sizes = [];
  let lastAt = null;
  let handle = null;

  function report() {
    if (!enabled || gaps.length === 0) return null;
    const stats = summarizeGaps(gaps, sizes);
    gaps.length = 0;
    sizes.length = 0;
    onReport(stats);
    return stats;
  }

  if (enabled && intervalMs > 0) {
    handle = timer(() => { report(); }, intervalMs);
    if (handle && typeof handle.unref === 'function') handle.unref();
  }

  return {
    note(byteLength, at = now()) {
      if (!enabled) return;
      if (lastAt != null) gaps.push(at - lastAt);
      sizes.push(byteLength);
      lastAt = at;
    },
    report,
    stop() {
      if (handle != null) clearTimer(handle);
      handle = null;
    },
  };
}

module.exports = {
  normalizeSetting,
  resolveSoxBufferConfig,
  soxHelpSupportsInputBuffer,
  probeSoxInputBuffer,
  buildCaptureStageArgs,
  buildDownmixStageArgs,
  chunkStatsRequested,
  percentileNearestRank,
  summarizeGaps,
  formatChunkGapStats,
  createChunkGapTracker,
};
