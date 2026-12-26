/*
 * capture-supervisor.js
 *
 * Keeps one audio capture running while a broadcast wants audio. sox can exit
 * on its own mid-broadcast (CoreAudio overruns, or a bare "Done." EOF); the
 * supervisor restarts it with bounded exponential backoff and only reports a
 * failure once the retries are used up.
 *
 *   start(spawnCapture)  spawnCapture() returns a capture (below)
 *   stop()               intentional stop: cancels any pending restart
 *
 * A capture is { stream(), stop() } plus either
 *   process, stderr                       one process (default recorder), or
 *   stages: [{ name, process, stderr }]   several, piped together (sox-pipeline.js)
 * Stages live and die together: the first one to exit is the cause, its
 * siblings are killed at once, and the whole capture counts as one failure.
 *
 * Single-capture safety stays with capture-guard: every spawn is preceded by a
 * sweep and tagged with a generation, so events from an old capture are ignored.
 *
 * A capture that hangs without exiting is not detected here.
 */

const STDERR_TAIL_CHARS = 4096;
// How much of a stage's stderr goes into a restart log line or error event.
const LOG_TAIL_CHARS = 500;

function appendTail(tail, chunk, max = STDERR_TAIL_CHARS) {
  return (tail + String(chunk)).slice(-max);
}

/**
 * One-line stderr summary. Overruns repeat, and are the first thing to look for
 * when capture dies, so they are counted and put first where the length limit
 * can't cut them.
 */
function describeStderr(text) {
  const lines = String(text).split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
  const rest = lines.filter((l) => !/unhandled buffer overrun/i.test(l));
  const overruns = lines.length - rest.length;
  const parts = rest.length ? [rest.join(' | ').slice(-LOG_TAIL_CHARS)] : [];
  if (overruns) parts.unshift(`coreaudio: unhandled buffer overrun x${overruns}`);
  return parts.join(' | ');
}

function stagesOf(capture) {
  return capture.stages ?? [{ name: null, process: capture.process, stderr: capture.stderr }];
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

  /** Kill every process of a capture and close the pipe between them. */
  function teardown(target) {
    try { target.stop(); } catch { /* already gone */ }
    for (const { process: child } of stagesOf(target)) guard.forceKill(child);
  }

  function launch() {
    timer = null;
    // Kill any capture that leaked from a previous cycle BEFORE spawning the
    // new one, so two captures can never coexist.
    guard.sweep(null);
    const gen = guard.nextGen();
    const startedAt = now();
    let bytesReceived = 0;
    let stages = [];
    let culprit = null; // the stage that went down first
    let failed = false;
    // Stale (stopped or replaced) captures must not touch the live one.
    const isStale = () => !active || !guard.isCurrent(gen);

    function fail(error, stage = culprit) {
      // One dying capture can report through several events.
      if (failed || isStale()) return;
      failed = true;
      const msSinceStart = now() - startedAt;
      if (capture) {
        teardown(capture); // a stream error can leave sox alive
        capture = null;
      }
      if (bytesReceived > 0 && msSinceStart >= stableMs) attempts = 0;

      const reason = error?.message ?? String(error);
      if (attempts >= maxRetries) {
        active = false;
        onGiveUp({
          error, msSinceStart, bytesReceived, attempts,
          stage: stage?.name ?? null,
          stderr: (stage ?? stages[0])?.tail ?? '',
        });
        return;
      }
      const delay = Math.min(maxDelayMs, initialDelayMs * 2 ** attempts);
      attempts += 1;
      log(`[Agent] Capture failed after ${msSinceStart}ms, ${bytesReceived} bytes — restart ${attempts}/${maxRetries} in ${delay}ms: ${reason}`);
      timer = setTimer(launch, delay);
    }

    function describeExit(stage, code, signal) {
      const detail = describeStderr(stage.tail);
      const status = `exited (code=${code} signal=${signal})`;
      if (!stage.name) return detail || `sox ${status}`;
      const siblings = stages
        .filter((s) => s !== stage && s.tail.trim())
        .map((s) => `; ${s.name}: ${describeStderr(s.tail)}`);
      return `${stage.name} ${status}${detail && `: ${detail}`}${siblings.join('')}`;
    }

    function watch(stage) {
      const { name, process: child } = stage;
      guard.register(child);
      stage.stderr?.on('data', (chunk) => {
        // Once a stage is down, its siblings only complain about the teardown.
        if (culprit && culprit !== stage) return;
        stage.tail = appendTail(stage.tail, chunk);
      });
      child.on('error', (err) => { // spawn failure, e.g. ENOENT
        culprit ??= stage;
        fail(name ? new Error(`${name}: ${err.message}`) : err, stage);
      });
      child.on('exit', () => {
        if (culprit || isStale()) return;
        culprit = stage;
        if (stages.length > 1) teardown(capture);
      });
      // Report on 'close' rather than 'exit' so the last stderr lines are in.
      child.on('close', (code, signal) => {
        if (culprit && culprit !== stage) return;
        fail(new Error(describeExit(stage, code, signal)), stage);
      });
    }

    try {
      capture = spawnCapture();
      stages = stagesOf(capture).map((stage) => ({ ...stage, tail: '' }));
      stages.forEach(watch);
      capture.stream()
        .on('data', (chunk) => {
          if (isStale()) return;
          bytesReceived += chunk.length;
          onData(chunk);
        })
        // node-record-lpcm16 emits a plain string here.
        .on('error', (err) => fail(typeof err === 'string' ? new Error(err) : err));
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
      teardown(capture);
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

module.exports = { createCaptureSupervisor, appendTail, describeStderr };
