#!/usr/bin/env node
'use strict';

const { io } = require('socket.io-client');
const recorder = require('node-record-lpcm16');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, execFileSync, spawnSync, spawn } = require('child_process');
const { parseAudioDevices } = require('./scripts/parse-audio-devices');
const { createCaptureGuard } = require('./capture-guard');
const { createCaptureSupervisor } = require('./capture-supervisor');
const { createSoxPipeline, CAPTURE_STAGE } = require('./sox-pipeline');
const {
  normalizeSetting,
  resolveSoxBufferConfig,
  buildCaptureStageArgs,
  buildDownmixStageArgs,
  probeSoxInputBuffer,
  chunkStatsRequested,
  createChunkGapTracker,
  formatChunkGapStats,
} = require('./sox-args');

// ---------------------------------------------------------------------------
// CLI subcommands — these short-circuit the daemon and exit
// ---------------------------------------------------------------------------

const SOX_BIN = '/opt/homebrew/bin/sox';

/**
 * macOS-specific helper. Opens System Settings → Privacy & Security →
 * Microphone and prints exact steps to grant the sox binary permission.
 * Then runs sox once interactively so macOS files Terminal's grant in
 * TCC (helps if the user adds sox manually but Terminal isn't already
 * authorised either).
 *
 * Background: launchd-spawned processes don't get the standard mic
 * permission prompt — macOS silently kills sox the moment it tries to
 * open coreaudio. The fix is a manual entry in Privacy & Security for
 * the sox binary itself, which this helper makes discoverable.
 */
function grantMicCommand() {
  if (process.platform !== 'darwin') {
    console.log('This helper is macOS-only. On Linux/Windows mic permissions are managed differently.');
    process.exit(0);
  }
  console.log('=== live-translator-agent: macOS mic permission helper ===');
  console.log();
  console.log('Opening System Settings → Privacy & Security → Microphone...');
  spawnSync('open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone']);
  console.log();
  console.log('In that panel:');
  console.log('  1. Click the "+" button below the list (unlock with TouchID/password if needed)');
  console.log('  2. Press  Cmd+Shift+G  in the file picker');
  console.log(`  3. Paste:  ${SOX_BIN}`);
  console.log('  4. Click Open, then toggle the new "sox" entry ON');
  console.log();
  console.log('Then restart the agent:');
  console.log('  brew services restart live-translator-agent');
  console.log();
  console.log('Why this is needed: launchd-spawned processes don\'t trigger the standard');
  console.log('macOS mic permission prompt. Terminal-context sox works (Terminal has its own');
  console.log('grant), but the brew service runs under launchd which silently kills sox until');
  console.log('the sox binary itself is in the Microphone list.');
  process.exit(0);
}

if (process.argv[2] === '--grant-mic' || process.argv[2] === '--mic-permission') {
  grantMicCommand();
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const STATE_PATH = path.join(
  os.homedir(),
  '.config',
  'live-translator-agent',
  'state.json',
);

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const CONFIG_PATH = path.join(
  os.homedir(),
  '.config',
  'live-translator-agent',
  'config.json'
);

let config;
try {
  config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
} catch (err) {
  console.error(`[Agent] Cannot read config at ${CONFIG_PATH}: ${err.message}`);
  console.error('[Agent] Run ./install.sh first, or create the config manually.');
  process.exit(1);
}

const { serverUrl, label = 'Mac Daemon' } = config;
if (!serverUrl) {
  console.error('[Agent] Config is missing "serverUrl". Edit ' + CONFIG_PATH);
  process.exit(1);
}

// Optional input-channel selector for multi-channel coreaudio devices.
// Sox's default downmix AVERAGES all channels (divides each by N), so a
// single mic on ch 1 of an 18-channel device arrives ~24 dB down and
// reaches the server as silence. The `channel` config setting selects
// which input channels feed the mono output via sox's `remix` effect:
//
//   number 1          → just channel 1
//   string "1-8"      → sum channels 1 through 8 (sox range shorthand)
//   string "1,3,5"    → sum channels 1, 3, and 5
//   array [1,3,5]     → same as "1,3,5"
//
// `remix` SUMS (does not average), so silent channels contribute 0 and
// any active channel passes through at full amplitude. Use a range when
// audio can arrive on any of several inputs (e.g. a mixer feeding the
// AudioBox on different channels per song).
function normalizeChannelSpec(value) {
  if (value == null || value === '' || value === 0) return '';
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return String(value);
  }
  if (Array.isArray(value)) {
    const ints = value.filter((n) => Number.isInteger(n) && n > 0);
    return ints.length ? ints.join(',') : '';
  }
  if (typeof value === 'string') {
    const cleaned = value.replace(/\s+/g, '');
    if (/^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/.test(cleaned)) return cleaned;
    console.warn(`[Agent] Ignoring invalid channel spec "${value}" — expected number, "1-8", "1,3,5", or array.`);
  }
  return '';
}

const channelSpec = normalizeChannelSpec(config.channel);

// `--input-buffer` is only passed when configured. An unknown global option
// makes sox exit, so check the binary first. Skipped off macOS, where SOX_BIN
// doesn't exist and the direct path is never taken.
if (process.platform === 'darwin' && resolveSoxBufferConfig(config).inputBufferBytes > 0
    && !probeSoxInputBuffer(SOX_BIN).supported) {
  console.warn('[Agent] sox does not advertise --input-buffer; ignoring soxInputBufferBytes.');
  config.soxInputBufferBytes = 0;
}
// How long a capture may deliver nothing before it is restarted. 0 disables.
const captureStallTimeoutMs = normalizeSetting(config.captureStallTimeoutMs, 5000, 1000);
// Off unless config soxChunkStats or env SOX_CHUNK_STATS is set. Logs p50/p95/max
// inter-arrival of sox stdout reads once a minute.
const soxChunkStats = chunkStatsRequested(config, process.env);

// Pre-shared key — required by servers that enforce agent auth. Falls back
// to the AGENT_PSK env var so the launchd plist or shell can override the
// on-disk value without rewriting config.json.
const agentPsk = (process.env.AGENT_PSK || config.agentPsk || '').trim();
if (!agentPsk) {
  console.warn('[Agent] No agentPsk in config and AGENT_PSK env unset — server may reject the registration.');
}

function loadOrCreateAgentId() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    if (typeof state.agentId === 'string' && state.agentId.length > 0) {
      return state.agentId;
    }
  } catch {
    // state.json missing or malformed — generate a fresh id below
  }
  const agentId = crypto.randomUUID();
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify({ agentId }, null, 2) + '\n');
  console.log(`[Agent] Generated new agentId ${agentId} (stored in ${STATE_PATH})`);
  return agentId;
}

const agentId = loadOrCreateAgentId();

const DEVICE_QUERY = ['system_profiler', ['SPAudioDataType', '-json'], {
  encoding: 'utf8',
  timeout: 5000,
  // SIGTERM can be ignored, and then the refresh would stay in flight forever.
  killSignal: 'SIGKILL',
}];

function parseDevices(raw) {
  const found = parseAudioDevices(raw);
  console.log(`[Agent] Enumerated ${found.length} input device(s)`);
  return found;
}

/**
 * Startup only: nothing is streaming yet, and registration needs the list.
 * Returns null when the list could not be read, as opposed to being empty.
 */
function enumerateDevicesSync() {
  try {
    return parseDevices(execFileSync(...DEVICE_QUERY));
  } catch (err) {
    console.error(`[Agent] Device enumeration failed: ${err.message}`);
    return null;
  }
}

/**
 * Safe while streaming: system_profiler can take seconds. Rejects when it fails or
 * its output is unusable.
 */
function enumerateDevices() {
  return new Promise((resolve, reject) => {
    execFile(...DEVICE_QUERY, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  }).then(parseDevices);
}

const startupDevices = enumerateDevicesSync();
let devices = startupDevices ?? [];
let deviceListKnown = startupDevices !== null;
let refreshInFlight = false;
let selectedDevice = null;
// The selected device ({ id, name }) after it disappeared, until another one is
// selected. Without a selection the agent normally records the default device;
// after a loss that would put the wrong mic on air.
let lostDevice = null;
let lostDeviceReported = false;
// Whether the server currently wants audio from us, streaming or not.
let remoteBroadcastActive = false;

// Without a device list the server can't restore the device it has saved for this
// agent, so broadcasts would stay on the default mic. macOS only: elsewhere there
// is no system_profiler, and the default device is the intended one.
if (!deviceListKnown && process.platform === 'darwin') retryStartupEnumeration();

function retryStartupEnumeration(delayMs = 1000) {
  setTimeout(async () => {
    if (!deviceListKnown && !refreshInFlight && await updateDevices()) {
      // The server replies with the saved device, or registration waits for 'connect'.
      if (socket.connected) registerAudioSource();
    }
    if (!deviceListKnown) retryStartupEnumeration(Math.min(delayMs * 2, 60000));
  }, delayMs);
}

const DEVICE_ID = 'mac-daemon-mic';
// 2048 int16 samples × 2 bytes = 4096 bytes = 128 ms at 16 kHz. Matches Stage B's
// default output buffer, so each sox write goes out as one chunk.
const CHUNK_SIZE = 4096;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let isStreaming = false;
let audioBuffer = Buffer.alloc(0);
let chunkGapTracker = null;

function stopChunkGapTracker() {
  if (!chunkGapTracker) return;
  chunkGapTracker.stop();
  chunkGapTracker = null;
}

function describeSoxBuffers({ inputRingBytes, outputBufferBytes, inputBufferBytes }) {
  const size = (bytes) => (bytes > 0 ? `${bytes}B` : 'sox default');
  return `ring buffer ${size(inputRingBytes)}, output buffer ${size(outputBufferBytes)}`
    + (inputBufferBytes > 0 ? `, input-buffer ${inputBufferBytes}B` : '');
}

// Guarantees a single audio capture at a time. Tracks spawned sox processes and
// force-kills leftovers so a restart/source-toggle can't leave two captures
// feeding the socket (which doubled audio into Scribe → duplicate transcripts).
// See capture-guard.js.
const captureGuard = createCaptureGuard();

// Restarts sox when it exits on its own. See capture-supervisor.js.
let captureLogLine = '';
const captureSupervisor = createCaptureSupervisor({
  guard: captureGuard,
  onData: onAudioData,
  onSpawn: () => {
    // A partial chunk from a dead capture could end mid-sample.
    audioBuffer = Buffer.alloc(0);
    console.log(captureLogLine);
  },
  onGiveUp: emitStreamError,
  stallTimeoutMs: captureStallTimeoutMs,
  log: (line) => console.warn(line),
});

// ---------------------------------------------------------------------------
// Socket.io connection
// ---------------------------------------------------------------------------

console.log(`[Agent] Connecting to ${serverUrl}`);

const socket = io(serverUrl, {
  transports: ['websocket'],
  reconnection: true,
  reconnectionDelay: 2000,
  reconnectionDelayMax: 10000,
  auth: { agentPsk },
});

socket.on('agent_auth_error', (err) => {
  console.error(`[Agent] Server rejected registration: ${err?.message || 'invalid PSK'}`);
  console.error(`[Agent] Fix the agentPsk in ${CONFIG_PATH} (or AGENT_PSK env var) and restart.`);
});

function registerAudioSource() {
  socket.emit('register_audio_source', {
    agentId,
    label,
    deviceId: DEVICE_ID,
    devices: devices.map(({ id, name }) => ({ id, name })),
    selectedDevice,
  });
}

socket.on('connect', () => {
  console.log(`[Agent] Connected (${socket.id})`);
  registerAudioSource();
  console.log(`[Agent] Registered as audio source: "${label}" (${devices.length} device(s), selected=${selectedDevice ?? 'none'})`);
});

socket.on('disconnect', (reason) => {
  console.log(`[Agent] Disconnected: ${reason}`);
  remoteBroadcastActive = false; // the server sends the status again on reconnect
  lostDeviceReported = false;
  stopStreaming();
});

socket.on('connect_error', (err) => {
  console.error(`[Agent] Connection error: ${err.message}`);
});

// The backend broadcasts broadcast_status to ALL connected sockets whenever
// the broadcast state changes. active:true + source:'remote' means we should
// be the one streaming. Any other state means stop.
socket.on('broadcast_status', (data) => {
  const shouldStream = data.active && data.source === 'remote';
  remoteBroadcastActive = shouldStream;
  if (!shouldStream) lostDeviceReported = false;

  if (shouldStream && !isStreaming) {
    console.log('[Agent] Broadcast started (remote) — starting mic stream');
    startStreaming();
  } else if (!shouldStream && isStreaming) {
    const reason = !data.active ? 'broadcast stopped' : `source changed to "${data.source}"`;
    console.log(`[Agent] ${reason} — stopping mic stream`);
    stopStreaming();
  }
});

socket.on('select_device', (data) => {
  // Socket.io dispatches events sequentially — stopStreaming()/startStreaming()
  // below cannot be reentered by another select_device or refresh_devices.
  const id = data?.id;
  if (!id) return;
  if (!devices.some((d) => d.id === id)) {
    socket.emit('audio_stream_error', { deviceId: id, message: 'device not available on this agent' });
    return;
  }
  // Selecting the current device again is a retry if its capture has given up.
  if (id === selectedDevice && (isStreaming || !remoteBroadcastActive)) return;

  console.log(`[Agent] Switching selected device ${selectedDevice ?? 'none'} → ${id}`);
  stopStreaming();
  selectedDevice = id;
  lostDevice = null;
  lostDeviceReported = false;
  // Not just when we were streaming: after a loss, this is what the broadcast
  // has been waiting for.
  if (remoteBroadcastActive) startStreaming();
});

/**
 * Re-read the device list without blocking, and stop capture if the selected
 * device is gone. Resolves to false, changing nothing, if the list can't be read.
 */
async function updateDevices() {
  refreshInFlight = true;
  try {
    const previous = devices;
    devices = await enumerateDevices();
    deviceListKnown = true;
    // Everything below sees the state as of now, not as of the request: the
    // device and the stream can both have changed meanwhile.
    if (selectedDevice && !devices.some((d) => d.id === selectedDevice)) {
      console.log(`[Agent] Previously selected device ${selectedDevice} is gone — clearing selection`);
      lostDevice = previous.find((d) => d.id === selectedDevice) ?? { id: selectedDevice, name: selectedDevice };
      selectedDevice = null;
      stopStreaming();
      if (remoteBroadcastActive) reportLostDevice();
    }
    return true;
  } catch (err) {
    // This says nothing about the devices, so it must not end a broadcast.
    console.error(`[Agent] Device enumeration failed, keeping the previous list: ${err.message}`);
    return false;
  } finally {
    refreshInFlight = false;
  }
}

socket.on('refresh_devices', async () => {
  if (refreshInFlight) {
    console.log('[Agent] refresh_devices already in flight — ignoring');
    return;
  }
  console.log('[Agent] Re-enumerating devices on admin request');
  await updateDevices();
  // Even after a failure, so the admin gets an answer. When disconnected, the
  // 'connect' handler registers with the new list; emitting here would queue a
  // duplicate.
  if (socket.connected) registerAudioSource();
});

// ---------------------------------------------------------------------------
// Audio capture
// ---------------------------------------------------------------------------

/**
 * Translate an empty/cryptic stream error into a clear actionable
 * message. Two known sox failure modes look identical at the JS layer
 * (fast exit, no stderr, zero bytes): (a) macOS TCC mic-permission
 * denial, (b) sox's stderr leaking the "no default audio device"
 * message that means the device-name path is broken. We distinguish
 * by inspecting the captured stderr string when we have one.
 *
 * `stage` is the failed stage of the two-stage capture, or null for the
 * single-process default recorder.
 */
function diagnoseStreamError(err, msSinceStart, bytesReceived, stderrBuf, stage) {
  const rawMsg = err?.message ?? '';
  const stderr = (stderrBuf ?? '').toString();
  // sox's "no default audio device configured" fires when we set
  // AUDIODEV to a named device on macOS (node-record-lpcm16's path).
  if (/no default audio device/i.test(stderr)) {
    return 'sox could not open the selected device by name. The agent will fall back to direct coreaudio spawn on next start.';
  }
  // sox's "Permission denied" stderr is the cleanest TCC signal.
  if (/permission denied|operation not permitted/i.test(stderr)) {
    return [
      'macOS Microphone permission denied for sox.',
      `Add ${SOX_BIN} to System Settings → Privacy & Security → Microphone.`,
      'Run "live-translator-agent --grant-mic" for step-by-step instructions.',
    ].join(' ');
  }
  // Fall back to the heuristic: fast empty-stderr exit on macOS most
  // often means TCC (the silent-kill pattern). If sox said why it failed,
  // believe it. Of the two stages, only Stage A opens the device.
  const couldBeTcc = !stderr.trim() && (!stage || stage === CAPTURE_STAGE);
  const looksLikeTccDenial =
    process.platform === 'darwin' &&
    couldBeTcc &&
    bytesReceived === 0 &&
    msSinceStart < 800 &&
    (!rawMsg || rawMsg.trim() === '' || /exited|killed|signal/i.test(rawMsg));
  if (looksLikeTccDenial) {
    return [
      'sox died fast with no output. Most likely macOS Microphone permission denial for the launchd-spawned process.',
      `Add ${SOX_BIN} to System Settings → Privacy & Security → Microphone (run "live-translator-agent --grant-mic" for steps).`,
      'If permission is already granted, the device may not be physically producing audio — check cable/gain on the audio interface.',
    ].join(' ');
  }
  return rawMsg || stderr.trim() || 'Unknown audio stream error (sox died with no message)';
}

/**
 * macOS-specific direct sox capture. Skips node-record-lpcm16 because
 * its AUDIODEV-env-var device selection is treated by sox as an output
 * type name (not a coreaudio device name), causing "no default audio
 * device configured" errors when a named device is selected.
 *
 * Uses sox's `-t coreaudio "Device Name"`, the documented way to pick a specific
 * coreaudio input device, as the first of two piped stages. The result streams
 * 16 kHz / 16-bit / mono signed PCM. See sox-pipeline.js.
 */
function startSoxCoreaudio(deviceName, soxBuffers) {
  return createSoxPipeline({
    spawn,
    soxBin: SOX_BIN,
    captureArgs: buildCaptureStageArgs({ deviceName, ...soxBuffers }),
    downmixArgs: buildDownmixStageArgs({ channelSpec, ...soxBuffers }),
    guard: captureGuard,
  });
}

/** node-record-lpcm16 capture of the default device, as a single process. */
function startDefaultRecorder() {
  const rec = recorder.record({
    sampleRate: 16000,
    channels: 1,
    audioType: 'raw',
    encoding: 'signed-integer',
    bits: 16,
  });
  return {
    process: rec.process,
    stream: () => rec.stream(),
    stderr: rec.process.stderr,
    stop: () => rec.stop(),
  };
}

/** Once per broadcast: the server repeats broadcast_status freely. */
function reportLostDevice() {
  if (lostDeviceReported) return;
  lostDeviceReported = true;
  const message = `Selected device "${lostDevice.name}" is no longer available. Reconnect it and refresh, or select another device.`;
  console.error(`[Agent] Not capturing: ${message}`);
  socket.emit('audio_stream_error', { deviceId: lostDevice.id, message });
}

function startStreaming() {
  if (isStreaming) return;
  if (lostDevice) {
    reportLostDevice();
    return;
  }
  isStreaming = true;
  stopChunkGapTracker();
  chunkGapTracker = createChunkGapTracker({
    enabled: soxChunkStats,
    onReport: (stats) => console.log(formatChunkGapStats(stats)),
  });
  audioBuffer = Buffer.alloc(0);

  // Resolved once, so a restart never silently falls back to another device.
  const device = devices.find((d) => d.id === selectedDevice);
  const deviceName = device?.name;

  // macOS-specific: when a named device is selected, spawn sox directly
  // with `-t coreaudio "Name"` because node-record-lpcm16's AUDIODEV
  // approach doesn't translate to coreaudio device names. Default
  // device + Linux all stay on the library's normal path.
  const useDirectSox = process.platform === 'darwin' && deviceName;

  const soxBuffers = resolveSoxBufferConfig(config, { channels: device?.channels });

  captureLogLine = useDirectSox
    ? `[Agent] Mic capture running (16 kHz, 16-bit mono PCM) on ${deviceName} [direct coreaudio${channelSpec ? `, remix ${channelSpec}` : ''}, ${describeSoxBuffers(soxBuffers)}]`
    : '[Agent] Mic capture running (16 kHz, 16-bit mono PCM) on default device';

  captureSupervisor.start(useDirectSox ? () => startSoxCoreaudio(deviceName, soxBuffers) : startDefaultRecorder);
}

function onAudioData(chunk) {
  if (chunkGapTracker) chunkGapTracker.note(chunk.length);
  audioBuffer = Buffer.concat([audioBuffer, chunk]);
  while (audioBuffer.length >= CHUNK_SIZE) {
    const slice = audioBuffer.subarray(0, CHUNK_SIZE);
    audioBuffer = audioBuffer.subarray(CHUNK_SIZE);
    socket.emit('audio_chunk', { audio: slice.toString('base64') });
  }
}

/** Called once restarts are exhausted. */
function emitStreamError({ error, msSinceStart, bytesReceived, stderr, attempts, stage }) {
  stopChunkGapTracker();
  isStreaming = false;
  const diagnosis = diagnoseStreamError(error, msSinceStart, bytesReceived, stderr, stage);
  const message = `${diagnosis} (gave up after ${attempts} restart attempts; to try again, refresh the device list or select the device again)`;
  console.error(`[Agent] Audio stream error: ${message} (stderr="${stderr.slice(-200).trim()}", bytes=${bytesReceived}, ms=${msSinceStart})`);
  socket.emit('audio_stream_error', {
    deviceId: selectedDevice ?? '',
    message,
  });
}

function stopStreaming() {
  if (!isStreaming) return;
  isStreaming = false;
  audioBuffer = Buffer.alloc(0);
  stopChunkGapTracker();
  captureSupervisor.stop();
  console.log('[Agent] Mic capture stopped');
}

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

function shutdown(signal) {
  console.log(`[Agent] ${signal} — shutting down`);
  stopStreaming();
  socket.disconnect();
  process.exit(0);
}

// process.exit() cancels the guard's SIGTERM → SIGKILL escalation, so a sox stuck
// in coreaudio would outlive the agent and keep the device open.
process.on('exit', () => captureGuard.killAllNow());
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
