/*
 * sox-pipeline.js
 *
 * Direct coreaudio capture as two sox processes joined by a pipe:
 *
 *   Stage A (coreaudio)  device -> .sox stream, large buffer so it never overruns
 *   Stage B (downmix)    .sox stream -> 16 kHz mono PCM, small buffer so it
 *                        delivers steadily
 *
 * sox-args.js explains why one process can't do both. This module only does the
 * plumbing; capture-supervisor.js decides when a capture has failed, and kills
 * both stages through the guard.
 *
 * Stage A's audio passes through this process (~3 MB/s at 18 ch / 44.1 kHz), so
 * blocking the event loop for longer than the coreaudio ring (~165 ms) can cause
 * an overrun. Don't add synchronous work to the daemon while it is streaming.
 */

const CAPTURE_STAGE = 'Stage A (coreaudio)';
const DOWNMIX_STAGE = 'Stage B (downmix)';

function createSoxPipeline({ spawn, soxBin, captureArgs, downmixArgs, guard }) {
  const a = spawn(soxBin, captureArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  let b;
  try {
    b = spawn(soxBin, downmixArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
    // If a stage dies, writes to it fail with EPIPE before its exit is reported.
    // Killing the broken side turns any pipe error into an ordinary exit, which
    // the supervisor already handles.
    b.stdin.on('error', () => guard.forceKill(b));
    a.stdout.on('error', () => guard.forceKill(a));
    a.stdout.pipe(b.stdin);
  } catch (err) {
    // The caller never sees these processes, so nobody else can clean them up.
    for (const child of [a, b]) {
      if (!child) continue;
      child.on('error', () => {});
      child.kill('SIGKILL');
    }
    throw err;
  }

  return {
    stages: [
      { name: CAPTURE_STAGE, process: a, stderr: a.stderr },
      { name: DOWNMIX_STAGE, process: b, stderr: b.stderr },
    ],
    stream: () => b.stdout,
    stop() {
      // Closing the pipe matters as much as the signals: a Stage A blocked
      // writing to a full pipe can't act on SIGTERM, and unread data left in it
      // would hold back Stage A's 'close' event.
      a.stdout.unpipe(b.stdin);
      a.stdout.destroy();
      b.stdin.destroy();
      guard.forceKill(a);
      guard.forceKill(b);
    },
  };
}

module.exports = { createSoxPipeline, CAPTURE_STAGE, DOWNMIX_STAGE };
