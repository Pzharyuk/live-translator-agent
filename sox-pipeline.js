/*
 * sox-pipeline.js
 *
 * Direct coreaudio capture as two sox processes joined by a FIFO:
 *
 *   Stage A (coreaudio)  device -> .sox stream, large buffer so it never overruns
 *   Stage B (downmix)    .sox stream -> 16 kHz mono PCM, small buffer so it
 *                        delivers steadily
 *
 * sox-args.js explains why one process can't do both. This module only does the
 * plumbing; capture-supervisor.js decides when a capture has failed, and kills
 * both stages through the guard.
 *
 * Why a FIFO and not `a.stdout.pipe(b.stdin)`: node's stdio "pipes" are Unix
 * sockets. SoX 14.4.2 decides whether its input is a regular file with
 * `st_mode & S_IFREG` (lsx_filelength), which is also true for a socket, and
 * then trusts st_size. For a socket on macOS that is the number of bytes queued
 * right now, so Stage B would take a few milliseconds of audio for the whole
 * recording and exit. `--ignore-length` doesn't help: sox falls back to the same
 * st_size. A FIFO doesn't match S_IFREG, so sox reads until end-of-input.
 *
 * The FIFO also keeps the audio out of this process, so a busy event loop can't
 * stall Stage A, and lets the OS end one stage when the other dies.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CAPTURE_STAGE = 'Stage A (coreaudio)';
const DOWNMIX_STAGE = 'Stage B (downmix)';

// Node can't create a FIFO itself. This blocks for a few milliseconds, but only
// when a capture starts, so there is no audio to hold up.
function makeFifo(fifoPath) {
  execFileSync('/usr/bin/mkfifo', [fifoPath], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 2000 });
}

/** Open both ends of an anonymous FIFO. The caller must close both. */
function openFifo(mkfifo = makeFifo) {
  const { O_RDONLY, O_WRONLY, O_NONBLOCK } = fs.constants;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-translator-agent-'));
  const fifoPath = path.join(dir, 'audio');
  const opened = [];
  const open = (flags) => {
    const fd = fs.openSync(fifoPath, flags);
    opened.push(fd);
    return fd;
  };
  try {
    mkfifo(fifoPath);
    // Opening one end blocks until the other is open, so start with a
    // non-blocking reader. Stage B must not inherit that one: sox would see
    // "no data yet" as an error.
    const placeholder = open(O_RDONLY | O_NONBLOCK);
    const writeFd = open(O_WRONLY);
    const readFd = open(O_RDONLY);
    fs.closeSync(placeholder);
    return { readFd, writeFd };
  } catch (err) {
    for (const fd of opened) fs.closeSync(fd);
    throw err;
  } finally {
    // Open descriptors keep working once the name is gone.
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* only a stray temp dir */ }
  }
}

function createSoxPipeline({ spawn, soxBin, captureArgs, downmixArgs, guard, mkfifo }) {
  const { readFd, writeFd } = openFifo(mkfifo);
  const started = [];
  const start = (args, stdio) => {
    const child = spawn(soxBin, args, { stdio });
    started.push(child);
    // Out of descriptors, node returns a child with no stdio and only emits
    // 'error' later.
    if (!child.stderr) throw new Error('could not start sox: too many open files');
    return child;
  };

  let a;
  let b;
  try {
    a = start(captureArgs, ['ignore', writeFd, 'pipe']);
    b = start(downmixArgs, [readFd, 'pipe', 'pipe']);
  } catch (err) {
    // The caller never sees these processes, so nobody else can clean them up.
    for (const child of started) {
      child.on('error', () => {});
      child.kill('SIGKILL');
    }
    throw err;
  } finally {
    // While this process holds either end, one stage dying goes unnoticed by
    // the other: no SIGPIPE for Stage A, no end-of-input for Stage B.
    fs.closeSync(readFd);
    fs.closeSync(writeFd);
  }

  return {
    stages: [
      { name: CAPTURE_STAGE, process: a, stderr: a.stderr },
      { name: DOWNMIX_STAGE, process: b, stderr: b.stderr },
    ],
    stream: () => b.stdout,
    stop() {
      guard.forceKill(a);
      guard.forceKill(b);
    },
  };
}

module.exports = { createSoxPipeline, openFifo, CAPTURE_STAGE, DOWNMIX_STAGE };
