import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { constants, closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_ATTACHMENT_BYTES, SLACK_MAX_FILE_BYTES } from '../src/content.js';
import { PathUploadReader, validatePathUploadPolicy, RESTRICTED_UPLOAD_WORKER_SOURCE } from '../src/upload-path.js';

function fixture(t: any) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'slack-upload-reader-')));
  const root = join(base, 'root'), outside = join(base, 'root-other');
  mkdirSync(root); mkdirSync(outside); mkdirSync(join(root, 'nested'));
  writeFileSync(join(root, 'file'), 'safe'); writeFileSync(join(root, 'nested', 'file'), 'nested');
  writeFileSync(join(outside, 'file'), 'outside');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, root, outside };
}
// Refusals as the agent reads them: each says whether calling again can help,
// and what only the connector's operator can change says to ask them.
const SAME = "Calling again with the same path won't help";
const ASK = 'ask whoever runs this connector';
const HOST = "this is on the connector's side, not the path's. Calling again may work if it was brief; " +
  `if it keeps failing, ${ASK}`;
const tooLarge = (limit: number, mib: string) => `File exceeds the path upload limit of ${limit} bytes (${mib}). ` +
  `${SAME}: give a smaller file, such as this one split into parts, or ${ASK} to raise the limit`;
const timedOut = (what: string) => `${what} timed out: the read didn't finish within its 5 s limit. Calling again may ` +
  `work if the filesystem was only briefly slow; if it keeps timing out, ${ASK} to check the filesystem the file is on`;
const CLOSED = "Path upload reader is closed: the connector is closing or closed. Calling again won't help until " +
  'whoever runs it starts it again';
const COULD_NOT_START = `Could not start restricted upload reader: ${HOST}`;
const ROOT_CHANGED = "Configured upload root was replaced or moved: this is on the connector's side, not the path's. " +
  `Calling again won't help while it stays so: ${ASK} to put the directory back or restart the connector`;

function reader(t: any, root: string) {
  const value = new PathUploadReader({ mode: 'restricted', directories: [root] });
  t.after(() => value.close());
  return value;
}

for (const policy of [null, {}, [], true, { mode: 'unknown' }, { mode: 'unrestricted', directories: undefined },
  { mode: 'unrestricted', extra: true }, { mode: 'restricted', directories: [] },
  { mode: 'restricted', directories: ['relative'] }, { mode: 'restricted', directories: ['/a\0b'] },
  { mode: 'restricted', directories: ['/a', 1] }, { mode: 'restricted', directories: ['/a'], extra: false }]) {
  test(`invalid policy fails closed: ${JSON.stringify(policy)}`, () => {
    assert.throws(() => validatePathUploadPolicy(policy));
    assert.throws(() => new PathUploadReader(policy as any));
  });
}

test('policy is a copied frozen value, including directories and nonenumerable unknown keys', () => {
  const source = { mode: 'restricted' as const, directories: ['/one'] };
  const result = validatePathUploadPolicy(source);
  source.directories.push('/two');
  assert.deepEqual(result, { mode: 'restricted', directories: ['/one'], maxBytes: MAX_ATTACHMENT_BYTES });
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen((result as any).directories), true);
  assert.throws(() => validatePathUploadPolicy(Object.defineProperty({ mode: 'unrestricted' }, 'other', { value: 1 })));
});

test('maxBytes is optional in both modes, defaults to the inline cap and may reach Slack\'s 1 GiB limit', () => {
  assert.equal(SLACK_MAX_FILE_BYTES, 1073741824);
  assert.deepEqual(validatePathUploadPolicy({ mode: 'unrestricted' }), { mode: 'unrestricted', maxBytes: MAX_ATTACHMENT_BYTES });
  assert.deepEqual(validatePathUploadPolicy({ mode: 'unrestricted', maxBytes: 8 * 1024 * 1024 }),
    { mode: 'unrestricted', maxBytes: 8 * 1024 * 1024 });
  assert.deepEqual(validatePathUploadPolicy({ mode: 'restricted', directories: ['/one'], maxBytes: SLACK_MAX_FILE_BYTES }),
    { mode: 'restricted', directories: ['/one'], maxBytes: SLACK_MAX_FILE_BYTES });
  assert.deepEqual(validatePathUploadPolicy({ mode: 'restricted', directories: ['/one'], maxBytes: 1 }),
    { mode: 'restricted', directories: ['/one'], maxBytes: 1 });
});

for (const maxBytes of [0, -1, 1.5, SLACK_MAX_FILE_BYTES + 1, '8388608', null, true, NaN, Infinity, undefined, Number.MAX_SAFE_INTEGER + 2]) {
  for (const mode of ['restricted', 'unrestricted'] as const) {
    test(`${mode} policy refuses maxBytes ${String(typeof maxBytes === 'string' ? JSON.stringify(maxBytes) : maxBytes)}`, () => {
      const policy = mode === 'restricted' ? { mode, directories: ['/one'], maxBytes } : { mode, maxBytes };
      assert.throws(() => validatePathUploadPolicy(policy),
        { message: "Path upload maxBytes must be a whole number of bytes from 1 to 1073741824 (1 GiB, Slack's per-file limit)" });
      assert.throws(() => new PathUploadReader(policy as any));
    });
  }
}

test('a policy key other than mode, directories and maxBytes is still refused', () => {
  assert.throws(() => validatePathUploadPolicy({ mode: 'unrestricted', maxBytes: 10, max: 10 }),
    { message: 'In unrestricted mode, a path upload policy takes no key but mode, maxBytes' });
  assert.throws(() => validatePathUploadPolicy({ mode: 'restricted', directories: ['/one'], maxBytes: 10, limit: 10 }),
    { message: 'In restricted mode, a path upload policy takes no key but mode, directories, maxBytes' });
});

for (const mode of ['unrestricted', 'restricted'] as const) {
  test(`${mode}: a 6 MiB file is refused at the default limit and read whole under maxBytes 8 MiB`,
    async (t) => {
      const h = fixture(t), path = join(h.root, 'six');
      writeFileSync(path, Buffer.alloc(6 * 1024 * 1024, 7));
      const open = (maxBytes?: number) => {
        const config = mode === 'restricted' ? { mode, directories: [h.root] } : { mode };
        const r = new PathUploadReader(maxBytes === undefined ? config : { ...config, maxBytes });
        t.after(() => r.close());
        return r;
      };
      await assert.rejects(open().read(path), { message: tooLarge(5242880, '5 MiB') });
      const data = await open(8 * 1024 * 1024).read(path);
      assert.equal(data.length, 6 * 1024 * 1024);
      assert.ok(data.every((byte) => byte === 7));
      await assert.rejects(open(6 * 1024 * 1024 - 1).read(path),
        { message: tooLarge(6291455, '6 MiB') });
    });
}

test('restricted reader accepts configured/canonical aliases and nested regular files without changing cwd', async (t) => {
  const h = fixture(t), initialCwd = process.cwd();
  const alias = join(h.base, 'alias'); symlinkSync(h.root, alias);
  const r = reader(t, alias);
  assert.deepEqual(await r.read(join(alias, 'file')), Buffer.from('safe'));
  assert.deepEqual(await r.read(join(h.root, 'nested', 'file')), Buffer.from('nested'));
  assert.equal(process.cwd(), initialCwd);
  rmSync(alias); symlinkSync(h.outside, alias);
  assert.deepEqual(await r.read(join(alias, 'file')), Buffer.from('safe')); // alias is pinned at construction
});

test('restricted paths reject siblings, traversal, NULs, relative paths, roots and every inner symlink', async (t) => {
  const h = fixture(t), r = reader(t, h.root);
  symlinkSync(join(h.root, 'file'), join(h.root, 'internal-link'));
  symlinkSync(join(h.outside, 'file'), join(h.root, 'external-link'));
  symlinkSync(join(h.root, 'nested'), join(h.root, 'internal-dir'));
  symlinkSync(h.outside, join(h.root, 'external-dir'));
  for (const path of [join(h.outside, 'file'), `${h.root}/../root-other/file`, `${h.root}/f\0ile`, 'relative', h.root,
    join(h.root, 'internal-link'), join(h.root, 'external-link'), join(h.root, 'internal-dir', 'file'), join(h.root, 'external-dir', 'file')]) {
    await assert.rejects(r.read(path));
  }
});

test('configured root replacement fails rather than admitting its new tree', async (t) => {
  const h = fixture(t), r = reader(t, h.root);
  renameSync(h.root, join(h.base, 'moved'));
  mkdirSync(h.root); writeFileSync(join(h.root, 'file'), 'replacement');
  await assert.rejects(r.read(join(h.root, 'file')), /root.*replaced|root.*moved/);
});

test('overlapping roots choose the most specific pinned root', async (t) => {
  const h = fixture(t), nested = join(h.root, 'nested');
  const r = new PathUploadReader({ mode: 'restricted', directories: [h.root, nested] });
  t.after(() => r.close());
  assert.deepEqual(await r.read(join(nested, 'file')), Buffer.from('nested'));
  renameSync(nested, join(h.root, 'moved')); mkdirSync(nested); writeFileSync(join(nested, 'file'), 'replacement');
  await assert.rejects(r.read(join(nested, 'file')), /root.*replaced|root.*moved/);
});

test('both readers reject nonregular files and accept exact cap/empty regular files', async (t) => {
  const h = fixture(t);
  childProcess.execFileSync('mkfifo', [join(h.root, 'pipe')]);
  const unrestricted = new PathUploadReader({ mode: 'unrestricted' }); t.after(() => unrestricted.close());
  for (const r of [reader(t, h.root), unrestricted]) {
    await assert.rejects(r.read(join(h.root, 'nested')), /regular file/);
    await assert.rejects(r.read(join(h.root, 'pipe')), /regular file/);
    writeFileSync(join(h.root, 'bytes'), Buffer.alloc(MAX_ATTACHMENT_BYTES + 1));
    await assert.rejects(r.read(join(h.root, 'bytes')), /5 MiB/);
    writeFileSync(join(h.root, 'bytes'), Buffer.alloc(MAX_ATTACHMENT_BYTES, 3));
    assert.equal((await r.read(join(h.root, 'bytes'))).length, MAX_ATTACHMENT_BYTES);
    writeFileSync(join(h.root, 'bytes'), '');
    assert.equal((await r.read(join(h.root, 'bytes'))).length, 0);
  }
});

test('unrestricted mode needs no Python, permits symlinks and retains OS access limits', async (t) => {
  const h = fixture(t);
  const mock = t.mock.method(childProcess, 'spawnSync', () => { throw new Error('must not probe Python'); });
  syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const r = new PathUploadReader({ mode: 'unrestricted' }); t.after(() => r.close());
  symlinkSync(join(h.outside, 'file'), join(h.root, 'link'));
  assert.deepEqual(await r.read(join(h.root, 'link')), Buffer.from('outside'));
  await assert.rejects(r.read(join(h.base, 'missing')), { message: `Upload path is unreadable: check that the file exists. ${SAME} ` +
    `unless that changes; if it exists, ${ASK} to make it readable to the connector's account` });
});

test('restricted mode fails closed when optional Python capability probing fails', (t) => {
  const h = fixture(t);
  const mock = t.mock.method(childProcess, 'spawnSync', () => ({ status: 1, stderr: 'untrusted secret text', stdout: '' }));
  syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  assert.throws(() => new PathUploadReader({ mode: 'restricted', directories: [h.root] }), (error: any) => {
    assert.match(error.message, /Python 3.9/); assert.ok(!error.message.includes('secret')); return true;
  });
});

test('constructor failure closes previously pinned roots and close is idempotent', (t) => {
  const h = fixture(t), fds: number[] = [], original = fs.openSync;
  const mock = t.mock.method(fs, 'openSync', (...args: any[]) => { const fd = (original as any)(...args); fds.push(fd); return fd; });
  syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  assert.throws(() => new PathUploadReader({ mode: 'restricted', directories: [h.root, join(h.base, 'missing')] }));
  // The first root's pin, and the startup opens of its ancestors.
  assert.ok(fds.length > 1);
  for (const fd of fds) assert.throws(() => fstatSync(fd), /bad file descriptor|EBADF/);
  const r = reader(t, h.root); r.close(); r.close();
  assert.throws(() => fstatSync(fds.at(-1)!), /bad file descriptor|EBADF/);
});

test('unrestricted reader caps growth despite stale size and closes the same descriptor', async (t) => {
  let closed = 0, capacity = 0;
  const mock = t.mock.method(fsPromises, 'open', async () => ({
    stat: async () => ({ isFile: () => true, size: 1 }),
    read: async (_data: Buffer, _offset: number, length: number) => { capacity += length; return { bytesRead: length }; },
    close: async () => { closed++; },
  }));
  syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const r = new PathUploadReader({ mode: 'unrestricted' }); t.after(() => r.close());
  await assert.rejects(r.read(join(fixture(t).root, 'growing')), /5 MiB/);
  assert.equal(closed, 1); assert.equal(capacity, MAX_ATTACHMENT_BYTES + 1);
});

test('unrestricted reader allocates from the file\'s size and stops a file growing past maxBytes', async (t) => {
  const maxBytes = 8 * 1024 * 1024, sizes: number[] = [];
  let capacity = 0;
  const mock = t.mock.method(fsPromises, 'open', async () => ({
    stat: async () => ({ isFile: () => true, size: 3 }),
    read: async (data: Buffer, _offset: number, length: number) => {
      sizes.push(data.length); capacity += length; return { bytesRead: length };
    },
    close: async () => {},
  }));
  syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const r = new PathUploadReader({ mode: 'unrestricted', maxBytes }); t.after(() => r.close());
  await assert.rejects(r.read(join(fixture(t).root, 'growing')), { message: tooLarge(8388608, '8 MiB') });
  assert.equal(capacity, maxBytes + 1);
  assert.equal(sizes[0], 4); // the size fstat gave, and one byte more
  assert.ok(sizes.every((size) => size <= 64 * 1024));
});

test('unrestricted reader refuses a file fstat says is past maxBytes before reading it', async (t) => {
  let reads = 0;
  const mock = t.mock.method(fsPromises, 'open', async () => ({
    stat: async () => ({ isFile: () => true, size: SLACK_MAX_FILE_BYTES }),
    read: async () => { reads++; return { bytesRead: 0 }; },
    close: async () => {},
  }));
  syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const r = new PathUploadReader({ mode: 'unrestricted', maxBytes: 1000 }); t.after(() => r.close());
  await assert.rejects(r.read(join(fixture(t).root, 'huge')), { message: tooLarge(1000, 'under 0.01 MiB') });
  assert.equal(reads, 0);
});

// Derivative programs run only in this test runner. Production's static worker
// does not inspect a test flag, request hook, environment code or arbitrary script.
async function runWorker(t: any, root: string, parts: string[], source: string, limit = MAX_ATTACHMENT_BYTES) {
  const r = reader(t, root), python: string = (r as any).python;
  const fd = openSync(realpathSync(root), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const child = childProcess.spawn(python, ['-I', '-S', '-c', source], { cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'pipe', fd] });
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  child.stdout!.on('data', (data) => stdout.push(data)); child.stderr!.on('data', (data) => stderr.push(data));
  const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
  child.stdin!.end(JSON.stringify({ root: realpathSync(root), pinned: realpathSync(root), parts, limit }));
  try {
    const code = await new Promise<number | null>((done, reject) => { child.on('close', done); child.on('error', reject); });
    return { code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString() };
  } finally { clearTimeout(timeout); closeSync(fd); }
}
const py = (text: string) => JSON.stringify(text);
/** `source` with its first `anchor` replaced. A worker change that drops the
 *  anchor fails the test here, rather than leaving the injection uninstalled
 *  and the property it exercises untested. */
function inject(source: string, anchor: string, replacement: string): string {
  assert.ok(source.includes(anchor), `worker source no longer contains ${JSON.stringify(anchor)}`);
  return source.replace(anchor, replacement);
}
function observeReads(source: string, marker: string) {
  return inject(source, '\nMAX_LIMIT = ', `\noriginal_read = os.read\ndef observed_read(fd, size):\n    with open(${py(marker)}, 'w') as marker: marker.write('read')\n    return original_read(fd, size)\nos.read = observed_read\nMAX_LIMIT = `);
}

for (const schedule of ['file-before-admission', 'parent-before-leaf', 'file-after-read', 'root-before-admission', 'unlinked-file'] as const) {
  test(`actual descriptor checks reject deterministic mutation: ${schedule}`, async (t) => {
    const h = fixture(t), marker = join(h.base, 'read-marker');
    let source = observeReads(RESTRICTED_UPLOAD_WORKER_SOURCE, marker);
    if (schedule === 'file-before-admission') source = inject(source, '    info = os.fstat(file)', `    os.rename(${py(join(h.root, 'nested', 'file'))}, ${py(join(h.outside, 'moved'))})\n    info = os.fstat(file)`);
    if (schedule === 'parent-before-leaf') source = inject(source, '    file = opened(parts[-1]', `    os.rename(${py(join(h.root, 'nested'))}, ${py(join(h.outside, 'moved-parent'))})\n    file = opened(parts[-1]`);
    if (schedule === 'file-after-read') source = inject(source, "    if size > LIMIT: refuse('TOO_LARGE')\n    beneath(file, pinned)", `    if size > LIMIT: refuse('TOO_LARGE')\n    os.rename(${py(join(h.root, 'nested', 'file'))}, ${py(join(h.outside, 'moved'))})\n    beneath(file, pinned)`);
    if (schedule === 'root-before-admission') source = inject(source, '    info = os.fstat(file)', `    os.rename(${py(h.root)}, ${py(join(h.outside, 'moved-root'))})\n    info = os.fstat(file)`);
    if (schedule === 'unlinked-file') source = inject(source, '    info = os.fstat(file)', `    os.unlink(${py(join(h.root, 'nested', 'file'))})\n    info = os.fstat(file)`);
    const result = await runWorker(t, h.root, ['nested', 'file'], source);
    assert.equal(result.code, 1); assert.equal(result.stdout.length, 0);
    assert.equal(result.stderr, schedule === 'root-before-admission' ? 'ROOT_CHANGED' : 'OUTSIDE');
    assert.equal(existsSync(marker), schedule === 'file-after-read');
  });
}

test('dirfd traversal does not follow an ancestor swapped to an outside symlink', async (t) => {
  const h = fixture(t);
  const source = inject(RESTRICTED_UPLOAD_WORKER_SOURCE, '    file = opened(parts[-1]', `    os.rename(${py(join(h.root, 'nested'))}, ${py(join(h.root, 'moved-nested'))})\n    os.symlink(${py(h.outside)}, ${py(join(h.root, 'nested'))})\n    file = opened(parts[-1]`);
  const result = await runWorker(t, h.root, ['nested', 'file'], source);
  assert.equal(result.code, 0); assert.deepEqual(result.stdout, Buffer.from('nested'));
});

test('restricted worker caps bytes if the file grows after fstat', async (t) => {
  const h = fixture(t);
  const source = inject(RESTRICTED_UPLOAD_WORKER_SOURCE, '    beneath(file, pinned)', `    with open(${py(join(h.root, 'nested', 'file'))}, 'wb') as growing: growing.truncate(LIMIT + 1)\n    beneath(file, pinned)`);
  const result = await runWorker(t, h.root, ['nested', 'file'], source);
  assert.equal(result.code, 1); assert.equal(result.stderr, 'TOO_LARGE'); assert.equal(result.stdout.length, 0);
});

test('restricted worker takes its limit from the request, and caps growth past it', async (t) => {
  const h = fixture(t), limit = 8 * 1024 * 1024;
  writeFileSync(join(h.root, 'nested', 'file'), Buffer.alloc(6 * 1024 * 1024, 1));
  const whole = await runWorker(t, h.root, ['nested', 'file'], RESTRICTED_UPLOAD_WORKER_SOURCE, limit);
  assert.equal(whole.code, 0); assert.equal(whole.stdout.length, 6 * 1024 * 1024);
  const capped = await runWorker(t, h.root, ['nested', 'file'], RESTRICTED_UPLOAD_WORKER_SOURCE);
  assert.equal(capped.code, 1); assert.equal(capped.stderr, 'TOO_LARGE'); assert.equal(capped.stdout.length, 0);
  const source = inject(RESTRICTED_UPLOAD_WORKER_SOURCE, '    beneath(file, pinned)', `    with open(${py(join(h.root, 'nested', 'file'))}, 'wb') as growing: growing.truncate(LIMIT + 1)\n    beneath(file, pinned)`);
  const grown = await runWorker(t, h.root, ['nested', 'file'], source, limit);
  assert.equal(grown.code, 1); assert.equal(grown.stderr, 'TOO_LARGE'); assert.equal(grown.stdout.length, 0);
  for (const bad of [0, SLACK_MAX_FILE_BYTES + 1, 1.5, '10', true]) {
    const refused = await runWorker(t, h.root, ['nested', 'file'], RESTRICTED_UPLOAD_WORKER_SOURCE, bad as any);
    assert.equal(refused.code, 1); assert.equal(refused.stderr, 'INVALID'); assert.equal(refused.stdout.length, 0);
  }
});

test('restricted worker never realpaths a mutable descriptor-path string', async (t) => {
  const h = fixture(t);
  const source = inject(RESTRICTED_UPLOAD_WORKER_SOURCE, '    beneath(file, pinned)', "    os.path.realpath = lambda *args: (_ for _ in ()).throw(RuntimeError('unexpected pathname resolution'))\n    beneath(file, pinned)");
  const result = await runWorker(t, h.root, ['nested', 'file'], source);
  assert.equal(result.code, 0); assert.deepEqual(result.stdout, Buffer.from('nested'));
});

function fakeChild() {
  const child: any = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kills = 0; child.kill = () => { child.kills++; return true; };
  return child;
}
function replaceSpawn(t: any, replacement: (...args: any[]) => any) {
  const mock = t.mock.method(childProcess, 'spawn', replacement);
  syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

test('helper uses isolated Python, fixed environment, fd3 and sanitized failures without partial output', async (t) => {
  const h = fixture(t), r = reader(t, h.root), child = fakeChild();
  replaceSpawn(t, (_executable, args, opts) => {
    assert.deepEqual(args.slice(0, 3), ['-I', '-S', '-c']);
    assert.deepEqual(Object.keys(opts.env), ['PATH']);
    assert.ok(!opts.env.PATH.includes('.:')); assert.equal(opts.shell, false); assert.equal(opts.cwd, '/');
    assert.equal(fstatSync(opts.stdio[3]).isDirectory(), true);
    queueMicrotask(() => { child.stdout.emit('data', Buffer.from('partial data')); child.stderr.emit('data', Buffer.from('untrusted token-shaped test value')); child.emit('close', 1); });
    return child;
  });
  await assert.rejects(r.read(join(h.root, 'file')), (error: any) => { assert.equal(error.message, `Restricted upload reader failed: ${HOST}`); return true; });
});

for (const stream of ['stdout', 'stderr']) {
  test(`parent bounds ${stream} and kills the helper`, async (t) => {
    const h = fixture(t), r = reader(t, h.root), child = fakeChild();
    replaceSpawn(t, () => {
      queueMicrotask(() => { child[stream].emit('data', Buffer.alloc(stream === 'stdout' ? MAX_ATTACHMENT_BYTES + 1 : 1025)); child.emit('close', 0); });
      return child;
    });
    await assert.rejects(r.read(join(h.root, 'file'))); assert.equal(child.kills, 1);
  });
}

test('timeout kills helper and close retains pinned FD until child closure then releases it', async (t) => {
  const h = fixture(t), r = reader(t, h.root), child = fakeChild(); let rootFd = -1;
  replaceSpawn(t, (_exe, _args, opts) => { rootFd = opts.stdio[3]; return child; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = r.read(join(h.root, 'file')), rejected = assert.rejects(pending, /timed out/);
  t.mock.timers.tick(5000); assert.equal(child.kills, 1);
  r.close(); assert.equal(fstatSync(rootFd).isDirectory(), true);
  child.emit('close', null); await rejected;
  assert.throws(() => fstatSync(rootFd), /bad file descriptor|EBADF/);
  await assert.rejects(r.read(join(h.root, 'file')), /closed/);
});


test('a parent returned under root cannot authorize its file FD moved elsewhere', async (t) => {
  const h = fixture(t), marker = join(h.base, 'read-marker'), moved = join(h.outside, 'moved-parent');
  let source = observeReads(RESTRICTED_UPLOAD_WORKER_SOURCE, marker);
  source = inject(source, '    file = opened(parts[-1]', `    os.rename(${py(join(h.root, 'nested'))}, ${py(moved)})\n    file = opened(parts[-1]`);
  source = inject(source, '    info = os.fstat(file)', `    os.rename(${py(join(moved, 'file'))}, ${py(join(h.outside, 'held-file'))})\n    os.rename(${py(moved)}, ${py(join(h.root, 'nested'))})\n    info = os.fstat(file)`);
  const result = await runWorker(t, h.root, ['nested', 'file'], source);
  assert.equal(result.code, 1); assert.equal(result.stderr, 'OUTSIDE');
  assert.equal(result.stdout.length, 0); assert.equal(existsSync(marker), false);
});

test('Linux rejects an unlinked opened dentry even with another hardlink', { skip: process.platform !== 'linux' }, async (t) => {
  const h = fixture(t);
  const source = inject(RESTRICTED_UPLOAD_WORKER_SOURCE, '    info = os.fstat(file)', `    os.link(${py(join(h.root, 'nested', 'file'))}, ${py(join(h.root, 'other-link'))})\n    os.unlink(${py(join(h.root, 'nested', 'file'))})\n    info = os.fstat(file)`);
  const result = await runWorker(t, h.root, ['nested', 'file'], source);
  assert.equal(result.code, 1); assert.equal(result.stderr, 'OUTSIDE'); assert.equal(result.stdout.length, 0);
});

test('asynchronous helper startup errors are sanitized', async (t) => {
  const h = fixture(t), r = reader(t, h.root), child = fakeChild();
  replaceSpawn(t, () => { queueMicrotask(() => { child.emit('error', new Error('private diagnostic')); child.emit('close', -1); }); return child; });
  await assert.rejects(r.read(join(h.root, 'file')), (error: any) => {
    assert.equal(error.message, COULD_NOT_START); return true;
  });
});

test('restricted read admits a root whose descriptor path the kernel spells differently from its configuration', async (t) => {
  // A case- or normalization-insensitive volume (macOS) reports a pinned root
  // and its files under the on-disk spelling, which a valid configured
  // spelling need not match byte for byte. Simulated here in every Python
  // program the reader runs: the pin-time probe and the worker.
  const h = fixture(t), kernel = join(h.base, 'ROOT'), anchor = '    return path\n';
  const spelling = `${anchor}kernel_fd_path = fd_path\ndef fd_path(fd):\n    path = kernel_fd_path(fd)\n    return ${py(kernel)} + path[len(${py(h.root)}):] if path == ${py(h.root)} or path.startswith(${py(h.root + '/')}) else path\n`;
  const simulate = (args: string[]) => args.map((arg) => arg.replace(anchor, spelling));
  const originalSync = childProcess.spawnSync, original = childProcess.spawn;
  let probes = 0, workers = 0;
  const mock = t.mock.method(childProcess, 'spawnSync', (command: string, args: string[], opts: any) => {
    if (opts.stdio) probes++;
    return (originalSync as any)(command, simulate(args), opts);
  });
  syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  replaceSpawn(t, (command: string, args: string[], opts: any) => { workers++; return original(command, simulate(args), opts); });
  const r = reader(t, h.root);
  assert.equal((r as any).roots[0].kernel, kernel);
  assert.deepEqual(await r.read(join(h.root, 'nested', 'file')), Buffer.from('nested'));
  assert.equal(probes, 1); assert.equal(workers, 1);
});

test('the Python probe passes over an unsupported python3 to a supported one later in the fixed locations', (t) => {
  const h = fixture(t), probed = reader(t, h.root), python: string = (probed as any).python;
  const original = childProcess.spawnSync, commands: string[] = [];
  const mock = t.mock.method(childProcess, 'spawnSync', (command: string, ...rest: any[]) => {
    commands.push(command);
    // The first interpreter found is too old: the probe's version check fails.
    if (commands.length === 1) return { status: 1, stderr: 'RuntimeError: unsupported platform', stdout: '' };
    return (original as any)(python, ...rest);
  });
  syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const r = reader(t, h.root);
  assert.equal((r as any).python, python);
  assert.ok(commands.length >= 2); assert.notEqual(commands[0], commands[1]);
});

test('after the fixed locations, python3 is looked for in each absolute PATH directory not yet tried, in order', (t) => {
  const h = fixture(t), python: string = (reader(t, h.root) as any).python, bin = join(h.base, 'bin'), other = join(h.base, 'other');
  const fixed = ['/usr/bin/python3', '/bin/python3', '/usr/local/bin/python3', '/opt/homebrew/bin/python3'];
  const saved = process.env.PATH;
  // Empty and relative entries would name the working directory, so they are
  // passed over, and so is a directory already tried, however it is spelled.
  process.env.PATH = ['', 'relative/bin', '.', '/usr/bin', `${bin}/`, other, bin].join(':');
  t.after(() => { process.env.PATH = saved; });
  const original = childProcess.spawnSync;
  let commands: string[] = [], supported = '';
  const mock = t.mock.method(childProcess, 'spawnSync', (command: string, args: string[], opts: any) => {
    // The pin-time root probe (given the root as fd 3) runs the Python found.
    if (opts.stdio) return (original as any)(command, args, opts);
    commands.push(command);
    // Every candidate is checked as a fixed one is: only the one taken here works.
    if (command !== supported) return { status: 1, stderr: 'RuntimeError: unsupported platform', stdout: '' };
    return (original as any)(python, args, opts);
  });
  syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  supported = join(other, 'python3');
  assert.equal((reader(t, h.root) as any).python, python);
  assert.deepEqual(commands, [...fixed, join(bin, 'python3'), join(other, 'python3')]);
  commands = []; supported = 'none';
  assert.throws(() => new PathUploadReader({ mode: 'restricted', directories: [h.root] }),
    { message: 'Restricted uploads require Python 3.9+, descriptor-path support and readable directory roots' });
  assert.deepEqual(commands, [...fixed, join(bin, 'python3'), join(other, 'python3')]);
});

test('restricted startup refuses a root whose ancestor is searchable but cannot be opened for reading', (t) => {
  const h = fixture(t), ancestor = join(h.base, 'search-only'), root = join(ancestor, 'reports');
  mkdirSync(root, { recursive: true }); writeFileSync(join(root, 'file'), 'report');
  fs.chmodSync(ancestor, 0o311);
  try {
    // An account that bypasses file permissions (root, CAP_DAC_OVERRIDE or
    // CAP_DAC_READ_SEARCH) opens it all the same: the mode can't test it there.
    let opens = true;
    try { closeSync(openSync(ancestor, constants.O_RDONLY | constants.O_DIRECTORY)); } catch { opens = false; }
    if (opens) { t.skip('this account opens directories whatever their mode, as root does'); return; }
    assert.throws(() => new PathUploadReader({ mode: 'restricted', directories: [root] }),
      { message: 'Restricted uploads require Python 3.9+, descriptor-path support and readable directory roots' });
  } finally { fs.chmodSync(ancestor, 0o755); }
});

test('a helper spawned without stdio, as on descriptor exhaustion, is refused, and its root released once reader and child have closed', async (t) => {
  const h = fixture(t), r = reader(t, h.root), child = fakeChild(); let rootFd = -1;
  // Node's spawn returns early on EMFILE/ENFILE, before it sets the child's
  // stdio, and then emits 'error' and 'close'.
  child.stdin = undefined; child.stdout = undefined; child.stderr = undefined;
  replaceSpawn(t, (_exe, _args, opts) => {
    rootFd = opts.stdio[3];
    process.nextTick(() => { child.emit('error', Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' })); child.emit('close', -24); });
    return child;
  });
  const closed = new Promise((done) => child.once('close', done));
  await assert.rejects(r.read(join(h.root, 'file')), { message: COULD_NOT_START });
  // The root is released once the reader is closed and the child has closed.
  r.close(); await closed;
  assert.throws(() => fstatSync(rootFd), /bad file descriptor|EBADF/);
});

test('a spawn that throws, as Node does for ENOMEM, is refused as a reader that cannot start, and the root stays usable', async (t) => {
  const h = fixture(t), r = reader(t, h.root);
  // Node throws from spawn() itself for an errno other than the few it
  // reports as events; UV_ENOMEM is one. Injected at the native handle, so
  // the throw is Node's own.
  // ChildProcess.prototype.spawn is Node's own, not in its types.
  const prototype: any = childProcess.ChildProcess.prototype, original = prototype.spawn;
  let injected = 0;
  const mock = t.mock.method(prototype, 'spawn', function (this: any, options: unknown) {
    injected++;
    this._handle.spawn = () => -12;
    return original.call(this, options);
  });
  await assert.rejects(r.read(join(h.root, 'file')), { message: COULD_NOT_START });
  assert.equal(injected, 1);
  assert.equal((r as any).children.size, 0);
  mock.mock.restore();
  assert.deepEqual(await r.read(join(h.root, 'file')), Buffer.from('safe'));
});

for (const stall of ['open', 'read'] as const) {
  test(`an unrestricted ${stall} that does not return is refused when its time is up, and its file closed when it does`, async (t) => {
    let finish!: () => void, closed = 0, reads = 0;
    const stalled = new Promise<void>((done) => { finish = done; });
    const handle = {
      stat: async () => ({ isFile: () => true, size: 4 }),
      read: async (_data: Buffer, _offset: number, length: number) => {
        reads++;
        if (stall === 'read') await stalled;
        return { bytesRead: reads === 1 ? Math.min(length, 4) : 0 };
      },
      close: async () => { closed++; },
    };
    const mock = t.mock.method(fsPromises, 'open', async () => { if (stall === 'open') await stalled; return handle; });
    syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const r = new PathUploadReader({ mode: 'unrestricted' }); t.after(() => r.close());
    let outcome: unknown = 'pending';
    const pending = r.read('/mnt/unresponsive/report').then(() => 'resolved', (error: Error) => error.message);
    void pending.then((value) => { outcome = value; });
    await new Promise((done) => setImmediate(done));
    t.mock.timers.tick(5000);
    await new Promise((done) => setImmediate(done));
    assert.equal(outcome, timedOut('Upload path read'));
    finish();
    await new Promise((done) => setImmediate(done));
    assert.equal(closed, 1); assert.equal(reads, stall === 'read' ? 1 : 0);
  });
}

test('a root moved once the walk has found it is refused, not taken as its own expected path', async (t) => {
  // The worker's walk from / finds the pinned root at its canonical path; a
  // rename just after it leaves the descriptors matching by inode, so only
  // a descriptor path recorded when the root was pinned tells them apart.
  const h = fixture(t), r = reader(t, h.root), moved = join(h.base, 'moved-root');
  const anchor = "    if not same(os.fstat(current), os.fstat(3)): refuse('ROOT_CHANGED')\n";
  const original = childProcess.spawn;
  let injected = 0;
  replaceSpawn(t, (executable: string, args: string[], opts: any) => {
    const source = args[3].replace(anchor, `${anchor}    os.rename(${py(h.root)}, ${py(moved)})\n`);
    if (source !== args[3]) injected++;
    return original(executable, [...args.slice(0, 3), source], opts);
  });
  await assert.rejects(r.read(join(h.root, 'nested', 'file')), { message: ROOT_CHANGED });
  assert.equal(injected, 1);
  assert.equal(existsSync(join(moved, 'nested', 'file')), true);
});

for (const end of ['timer', 'reader close'] as const) {
  test(`a restricted read is refused at its ${end}, while its killed worker has yet to close, and the root stays pinned until it does`, async (t) => {
    // A worker in I/O that SIGKILL can't interrupt closes only once that I/O
    // returns; the caller's answer doesn't wait for it.
    const h = fixture(t), r = reader(t, h.root), child = fakeChild(); let rootFd = -1;
    replaceSpawn(t, (_exe: string, _args: string[], opts: any) => { rootFd = opts.stdio[3]; return child; });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let outcome: unknown = 'pending';
    void r.read(join(h.root, 'file')).then(() => 'resolved', (error: Error) => error.message).then((value) => { outcome = value; });
    if (end === 'timer') t.mock.timers.tick(5000); else r.close();
    await new Promise((done) => setImmediate(done));
    assert.equal(child.kills, 1);
    assert.equal(outcome, end === 'timer' ? timedOut('Restricted upload read') : CLOSED);
    r.close();
    assert.equal(fstatSync(rootFd).isDirectory(), true);
    child.emit('close', null);
    assert.throws(() => fstatSync(rootFd), /bad file descriptor|EBADF/);
  });
}

for (const [name, stdout] of [['empty', ''], ['malformed', 'not json'], ['relative', '"python3"'], ['non-string', '3']] as const) {
  test(`a python3 whose probe exits cleanly with ${name} output is passed over, not fatal`, (t) => {
    const h = fixture(t), python: string = (reader(t, h.root) as any).python;
    const original = childProcess.spawnSync, commands: string[] = [];
    const mock = t.mock.method(childProcess, 'spawnSync', (command: string, ...rest: any[]) => {
      commands.push(command);
      if (commands.length === 1) return { status: 0, stderr: '', stdout };
      return (original as any)(python, ...rest);
    });
    syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    assert.equal((reader(t, h.root) as any).python, python);
    assert.notEqual(commands[0], commands[1]);
  });
}

test('path refusals say whether calling again helps and whom to ask, without naming a root or the path', async (t) => {
  const h = fixture(t), r = reader(t, h.root);
  mkdirSync(join(h.root, 'dir')); symlinkSync(join(h.root, 'file'), join(h.root, 'link'));
  const refusals: [string, string][] = [
    [join(h.outside, 'file'), `Upload path is outside the configured directories or names a directory. ${SAME}: give a ` +
      `file inside those directories. This tool doesn't list them: ${ASK} which directories it may read`],
    [`${h.root}/dir/../file`, `Restricted upload paths cannot contain parent traversal. ${SAME}: give it without '..' parts`],
    ['relative/file', `Upload path must be absolute without NUL. ${SAME}: give the file's full path, starting with /`],
    [join(h.root, 'dir'), `Upload path must name a regular file. ${SAME}: give a regular file, not a directory, device, FIFO or socket`],
    [`${h.root}/${'x'.repeat(70000)}`, `Upload path is too long. ${SAME}: give a shorter path to the file`],
  ];
  const unreadable = 'Upload path is unreadable, unverifiable or contains a symlink: check that the file exists and ' +
    `that no part of its path below the configured directory is a symlink. ${SAME} unless that changes; if it exists ` +
    `without one, ${ASK} to make it readable to the connector`;
  for (const name of ['missing', 'link']) refusals.push([join(h.root, name), unreadable]);
  for (const [path, message] of refusals) {
    await assert.rejects(r.read(path), (error: Error) => {
      assert.equal(error.message, message);
      assert.ok(!error.message.includes(h.base) && !error.message.includes('/tmp'));
      return true;
    });
  }
  r.close();
  await assert.rejects(r.read(join(h.root, 'file')), { message: CLOSED });
});

for (const [code, message] of [
  ['OUTSIDE', 'Opened upload file is outside the pinned root or no longer linked: it, or a directory on its path, may ' +
    'have been moved or removed while it was read. Calling again may work once it has stopped changing; otherwise ' +
    `give another file, or ${ASK}`],
  ['INVALID', `Invalid restricted upload request: ${HOST}`],
] as const) {
  test(`the worker's ${code} refusal says whether calling again helps and whom to ask`, async (t) => {
    const h = fixture(t), r = reader(t, h.root), child = fakeChild();
    replaceSpawn(t, () => { queueMicrotask(() => { child.stderr.emit('data', Buffer.from(code)); child.emit('close', 1); }); return child; });
    await assert.rejects(r.read(join(h.root, 'file')), { message });
  });
}
