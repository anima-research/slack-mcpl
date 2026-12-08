/**
 * Child of uploadPath.test.ts: stalls real unrestricted path reads on two
 * readers in one process and prints what the readers did with them as JSON.
 *
 * libuv runs file I/O on its thread pool, first come first served. Opening a
 * FIFO for reading blocks until a writer opens it, so one such open per thread
 * (UV_THREADPOOL_SIZE, set to 4 by the parent) leaves the reader's own opens
 * waiting in libuv's queue until the FIFOs are opened for writing: real
 * outstanding I/O that Node can't cancel, as on an unresponsive filesystem.
 */
import { closeSync, constants, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PathUploadReader } from '../src/upload-path.js';

const threads = Number(process.env.UV_THREADPOOL_SIZE);
if (!Number.isInteger(threads) || threads < 1) throw new Error('UV_THREADPOOL_SIZE must be set');
const dir = mkdtempSync(join(tmpdir(), 'slack-upload-stall-'));
const fifos = Array.from({ length: threads }, (_, i) => join(dir, `fifo-${i}`));
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const outcome = (read: Promise<Buffer>) => read.then((data) => ({ read: data.toString() }), (error: Error) => ({ refused: error.message }));
/** Well inside the parent's 30 s: a wait that runs out reports what it saw
 *  rather than leaving the parent to kill a test that may be correct. */
const deadline = Date.now() + 20000;
/** FIFOs given a writer. A writer's nonblocking open fails until the FIFO's
 *  blocking open for reading is in the kernel, so each is retried until it
 *  goes: a blocking open still queued in libuv is never skipped. */
const released = new Set<string>();
const release = async () => {
  while (released.size < fifos.length && Date.now() < deadline) {
    for (const fifo of fifos) {
      if (released.has(fifo)) continue;
      try { closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)); released.add(fifo); } catch { /* no reader yet */ }
    }
    if (released.size < fifos.length) await sleep(10);
  }
};
let blockers: Promise<FileHandle>[] = [];
try {
  const file = join(dir, 'file');
  writeFileSync(file, 'safe');
  execFileSync('mkfifo', fifos);
  blockers = fifos.map((fifo) => open(fifo, 'r'));
  // Separate readers, as separate servers in one thread would have: the slots
  // are the thread's (per JS isolate), so the second reader's reads find none free.
  const first = new PathUploadReader({ mode: 'unrestricted' });
  const second = new PathUploadReader({ mode: 'unrestricted' });
  const settled = [false, false, false, false];
  const four = [first, first, second, second].map((r, i) => outcome(r.read(file)).finally(() => { settled[i] = true; }));
  const started = await Promise.all([four[2]!, four[3]!]);
  await sleep(500);
  const pendingWhileStalled = [!settled[0], !settled[1]];
  const afterTimeout = await Promise.all([four[0]!, four[1]!]);
  const third = new PathUploadReader({ mode: 'unrestricted' });
  const refusedAfterTimeout = await Promise.all([first, second, third].map((r) => outcome(r.read(file))));
  await release();
  for (const handle of await Promise.all(blockers)) await handle.close();
  blockers = [];
  // Both slots are back once two reads started together, one on each of two
  // readers, both go through. Until the abandoned reads' I/O returns, at
  // least one is refused at once, so this asks again until both go or the
  // deadline passes.
  let bothAfterRelease: Awaited<ReturnType<typeof outcome>>[];
  for (;;) {
    bothAfterRelease = await Promise.all([second, third].map((r) => outcome(r.read(file))));
    if (bothAfterRelease.every((result) => 'read' in result) || Date.now() >= deadline) break;
    await sleep(10);
  }
  for (const r of [first, second, third]) r.close();
  process.stdout.write(JSON.stringify({
    started, pendingWhileStalled, afterTimeout, refusedAfterTimeout, bothAfterRelease,
  }));
} finally {
  await release();
  for (const handle of await Promise.allSettled(blockers)) if (handle.status === 'fulfilled') await handle.value.close();
  rmSync(dir, { recursive: true, force: true });
}
