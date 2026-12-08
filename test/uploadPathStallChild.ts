/**
 * Child of uploadPath.test.ts: stalls real unrestricted path reads and prints
 * what the reader did with them as JSON.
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
/** Gives each blocked open its writer; a FIFO with no reader left is skipped. */
const release = () => {
  for (const fifo of fifos) {
    try { closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)); } catch { /* no reader */ }
  }
};
let blockers: Promise<FileHandle>[] = [];
try {
  const file = join(dir, 'file');
  writeFileSync(file, 'safe');
  execFileSync('mkfifo', fifos);
  blockers = fifos.map((fifo) => open(fifo, 'r'));
  const r = new PathUploadReader({ mode: 'unrestricted' });
  const outstanding = () => (r as any).readsOutstanding as number;
  const settled = [false, false, false, false];
  const four = [0, 1, 2, 3].map((i) => outcome(r.read(file)).finally(() => { settled[i] = true; }));
  const started = await Promise.all([four[2]!, four[3]!]);
  await sleep(500);
  const pendingWhileStalled = [!settled[0], !settled[1]];
  const afterTimeout = await Promise.all([four[0]!, four[1]!]);
  const refusedAfterTimeout = await outcome(r.read(file));
  const outstandingBeforeRelease = outstanding();
  release();
  for (const handle of await Promise.all(blockers)) await handle.close();
  blockers = [];
  for (let i = 0; i < 200 && outstanding() > 0; i++) await sleep(10);
  const outstandingAfterRelease = outstanding();
  const afterRelease = await outcome(r.read(file));
  r.close();
  process.stdout.write(JSON.stringify({
    started, pendingWhileStalled, afterTimeout, refusedAfterTimeout,
    outstandingBeforeRelease, outstandingAfterRelease, afterRelease,
  }));
} finally {
  release();
  for (const handle of await Promise.allSettled(blockers)) if (handle.status === 'fulfilled') await handle.value.close();
  rmSync(dir, { recursive: true, force: true });
}
