/*
 * capture-supervisor.js
 *
 * Keeps one audio capture running while a broadcast wants audio. sox can exit
 * on its own mid-broadcast (CoreAudio overruns, or a bare "Done." EOF); the
 * supervisor restarts it with bounded exponential backoff and only reports a
 * failure once the retries are used up.
 *
 *   start(spawnCapture)  spawnCapture() returns { process, stream(), stderr, stop() }
 *   stop()               intentional stop: cancels any pending restart
 *
 * Single-capture safety stays with capture-guard: every spawn is preceded by a
 * sweep and tagged with a generation, so events from an old capture are ignored.
 *
 * A capture that hangs without exiting is not detected here.
 */

const STDERR_TAIL_CHARS = 4096;
// How much of the stderr tail goes into each restart log line.
const LOG_TAIL_CHARS = 500;

function appendTail(tail, chunk, max = STDERR_TAIL_CHARS) {
  return (tail + String(chunk)).slice(-max);
}

function createCaptureSupervisor({
  guard,
  onData,
  onSpawn = () => {},
  onGiveUp,
  log = () => {},
  // 500ms, 1s, 2s, 4s, then 5s × 4: about 27s of trying before giving up.
  initialDelayMs = 500,
  maxDelayMs = 5000,
  maxRetries = 8,
  // A capture that delivered audio for this long earns a fresh retry budget.
  stableMs = 30000,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let active = false;
  let spawnCapture = null;
  let capture = null;
  let timer = null;
  let attempts = 0;

  function launch() {
    timer = null;
    // Kill any capture that leaked from a previous cycle BEFORE spawning the
    // new one, so two sox can never coexist.
    guard.sweep(null);
    const gen = guard.nextGen();
    const startedAt = now();
    let bytesReceived = 0;
    let stderr = '';
    let failed = false;

    function fail(error) {
      // Stale (stopped or replaced) captures must not touch the live one, and
      // one dying capture can report through several events.
      if (failed || !active || !guard.isCurrent(gen)) return;
      failed = true;
      const msSinceStart = now() - startedAt;
      if (capture) {
        guard.forceKill(capture.process); // a stream error can leave sox alive
        capture = null;
      }
      if (bytesReceived > 0 && msSinceStart >= stableMs) attempts = 0;

      const reason = error?.message ?? String(error);
      if (attempts >= maxRetries) {
        active = false;
        onGiveUp({ error, msSinceStart, bytesReceived, stderr, attempts });
        return;
      }
      const delay = Math.min(maxDelayMs, initialDelayMs * 2 ** attempts);
      attempts += 1;
      log(`[Agent] Capture failed after ${msSinceStart}ms, ${bytesReceived} bytes — restart ${attempts}/${maxRetries} in ${delay}ms: ${reason.slice(-LOG_TAIL_CHARS)}`);
      timer = setTimer(launch, delay);
    }

    try {
      capture = spawnCapture();
      const child = capture.process;
      guard.register(child);
      capture.stderr?.on('data', (chunk) => { stderr = appendTail(stderr, chunk); });
      capture.stream()
        .on('data', (chunk) => {
          if (!active || !guard.isCurrent(gen)) return;
          bytesReceived += chunk.length;
          onData(chunk);
        })
        // node-record-lpcm16 emits a plain string here.
        .on('error', (err) => fail(typeof err === 'string' ? new Error(err) : err));
      child.on('error', (err) => fail(err)); // spawn failure, e.g. ENOENT
      // 'close' rather than 'exit' so the last stderr lines have arrived.
      child.on('close', (code, signal) => {
        fail(new Error(stderr.trim() || `sox exited (code=${code} signal=${signal})`));
      });
      onSpawn();
    } catch (err) {
      fail(err);
    }
  }

  function start(spawnFn) {
    if (active) return;
    active = true;
    attempts = 0;
    spawnCapture = spawnFn;
    launch();
  }

  function stop() {
    active = false;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    // Invalidate the in-flight capture so its late events are ignored.
    guard.nextGen();
    if (capture) {
      try { capture.stop(); } catch { /* already gone */ }
      capture = null;
    }
    guard.sweep(null);
  }

  return {
    start,
    stop,
    get active() { return active; },
  };
}

module.exports = { createCaptureSupervisor, appendTail, STDERR_TAIL_CHARS };
