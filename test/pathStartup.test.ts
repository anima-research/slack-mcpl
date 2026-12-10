import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, mkdirSync, writeFileSync, rmSync, fstatSync, realpathSync, symlinkSync } from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startupSettings } from '../src/config.js';

const tokens = { SLACK_BOT_TOKEN: 'fixture-bot', SLACK_APP_TOKEN: 'fixture-app' };
const start = (raw?: string) => startupSettings(['--stdio'], {
  ...tokens, ...(raw === undefined ? {} : { SLACK_PATH_UPLOADS: raw }),
});
function fixture(t: { after(fn: () => void): void }) {
  const base = mkdtempSync(join(tmpdir(), 'path-startup-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}
function refused(result: ReturnType<typeof start>) {
  assert.ok('refusal' in result);
  assert.match(result.refusal, /^SLACK_PATH_UPLOADS /);
  assert.doesNotMatch(result.refusal, /private|fixture-bot|fixture-app|\n|Error:| at /);
}

test('startup leaves path access absent unless explicitly configured', () => {
  const result = start();
  assert.ok('settings' in result);
  assert.equal(result.settings.pathUploads, undefined);
});

for (const [name, raw] of Object.entries({
  empty: '', whitespace: ' ', malformed: 'private-not-json', boolean: 'true', null: 'null', array: '[]',
  missingMode: '{}', unknownMode: '{"mode":"private-mode"}',
  emptyRoots: '{"mode":"restricted","directories":[]}',
  relativeRoot: '{"mode":"restricted","directories":["private-relative"]}',
  nulRoot: JSON.stringify({ mode: 'restricted', directories: ['/private\0root'] }),
  unknownKey: '{"mode":"restricted","directories":["/private-root"],"private-key":true}',
  missingRoots: '{"mode":"restricted"}',
  zeroCap: '{"mode":"restricted","directories":["/private-root"],"maxBytes":0}',
  fractionalCap: '{"mode":"restricted","directories":["/private-root"],"maxBytes":1.5}',
  stringCap: '{"mode":"restricted","directories":["/private-root"],"maxBytes":"private"}',
  largeCap: '{"mode":"restricted","directories":["/private-root"],"maxBytes":1073741825}',
  relativePython: '{"mode":"restricted","directories":["/private-root"],"python":"private-python3"}',
})) {
  test(`startup refuses path policy: ${name}, without echoing input`, () => refused(start(raw)));
}

const UNRESTRICTED_REFUSAL = 'SLACK_PATH_UPLOADS mode "unrestricted" is no longer supported: it let anyone who can ' +
  "address the agent in Slack upload any file the connector's account can read, the connector's own Slack tokens " +
  'included. Set {"mode":"restricted","directories":[...]} with only the directories to share, or unset ' +
  'SLACK_PATH_UPLOADS for inline-only uploads';
for (const raw of ['{"mode":"unrestricted"}', '{"mode":"unrestricted","maxBytes":1}',
  '{"mode":"unrestricted","directories":["/private-root"]}', '{"mode":"unrestricted","private-key":true}']) {
  test(`startup stops on the removed unrestricted mode, saying so, and never falls back: ${raw}`, t => {
    const mock = t.mock.method(childProcess, 'spawnSync', () => { throw new Error('must not probe Python'); });
    syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    const result = start(raw);
    assert.ok('refusal' in result && !('settings' in result));
    assert.equal(result.refusal, UNRESTRICTED_REFUSAL);
    refused(result);
  });
}

test('startup refuses a root of / or under /proc by name', { skip: process.platform !== 'linux' }, t => {
  const base = fixture(t), alias = join(base, 'private-everything');
  symlinkSync('/', alias);
  for (const directories of [['/'], ['/proc'], [alias], [base, '/proc/self']]) {
    const result = start(JSON.stringify({ mode: 'restricted', directories }));
    assert.ok('refusal' in result);
    assert.equal(result.refusal, "SLACK_PATH_UPLOADS directories cannot be / or under /proc: those hold the connector's " +
      'own environment, its Slack tokens included. Configure only the directories to share');
    refused(result);
  }
});

test("startup refuses a root that contains the connector's working directory by name", t => {
  const base = realpathSync(fixture(t)), host = join(base, 'private-host');
  mkdirSync(join(host, 'reports'), { recursive: true });
  const before = process.cwd(); process.chdir(host); t.after(() => process.chdir(before));
  for (const directories of [[host], [join(host, 'reports'), base]]) {
    const result = start(JSON.stringify({ mode: 'restricted', directories }));
    assert.ok('refusal' in result);
    assert.equal(result.refusal, "SLACK_PATH_UPLOADS directories cannot be or contain the connector's working or home " +
      'directory, where env files and keys usually live. Configure a directory made for the files to share');
    refused(result);
  }
  const allowed = start(JSON.stringify({ mode: 'restricted', directories: [join(host, 'reports')] }));
  assert.ok('settings' in allowed);
});

test('startup checks existing directory roots and releases all probe descriptors', t => {
  const base = fixture(t), root = join(base, 'root'), file = join(base, 'private-file');
  mkdirSync(root); writeFileSync(file, 'private contents');
  const opened: number[] = [], original = fs.openSync;
  const mock = t.mock.method(fs, 'openSync', (...args: any[]) => {
    const fd = (original as any)(...args); opened.push(fd); return fd;
  });
  syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  for (const invalid of [file, join(base, 'private-missing')]) {
    const result = start(JSON.stringify({ mode: 'restricted', directories: [root, invalid] }));
    refused(result);
    assert.ok('refusal' in result && !result.refusal.includes(base));
  }
  const result = start(JSON.stringify({ mode: 'restricted', directories: [root], maxBytes: 12 }));
  assert.ok('settings' in result);
  assert.deepEqual(result.settings.pathUploads, { mode: 'restricted', directories: [root], maxBytes: 12 });
  // Each pinned root, and the directories above it that startup opens as the
  // worker will: twice for the first run (root, then the file's ancestors),
  // once for each later one.
  const ancestors = realpathSync(root).split('/').length - 1;
  assert.equal(opened.length, 3 + 4 * ancestors);
  for (const fd of opened) assert.throws(() => fstatSync(fd), /EBADF/);
});

test('startup refuses missing Python/capability without leaking diagnostics', t => {
  const root = fixture(t), saved = process.env.PATH;
  process.env.PATH = '/usr/bin:/opt/local/bin:relative';
  t.after(() => { process.env.PATH = saved; });
  const mock = t.mock.method(childProcess, 'spawnSync', () => ({ status: 1, stdout: '', stderr: 'private diagnostic' }));
  syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  refused(start(JSON.stringify({ mode: 'restricted', directories: [root] })));
  // One probe for each fixed install location, none for PATH.
  assert.equal(mock.mock.callCount(), 4);
  refused(start(JSON.stringify({ mode: 'restricted', directories: [root], python: '/private/python3' })));
  // The policy's python only.
  assert.equal(mock.mock.callCount(), 5);
});

test('startup refuses path uploads on Windows without affecting inline-only', t => {
  const root = fixture(t), platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    refused(start(JSON.stringify({ mode: 'restricted', directories: [root] })));
    assert.ok('settings' in start());
  } finally { Object.defineProperty(process, 'platform', platform); }
});

test('CLI path refusals are one sanitized line before any network contact', t => {
  const base = fixture(t), guard = join(base, 'deny-network.cjs');
  // Any attempt to authenticate or open Socket Mode fails the assertion, not
  // merely a request with invalid credentials. Keep the outer loopback guard.
  writeFileSync(guard, `const net = require('node:net');
const original = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  // tsx may connect to its local IPC pipe; that is not Slack/network access.
  if (options && typeof options === 'object' && typeof options.path === 'string') return original.apply(this, args);
  process.stderr.write('NETWORK_CONTACT\\n'); process.exit(91);
};
`);
  for (const raw of ['private-not-json', '{"mode":"restricted","directories":["/private-root"],"maxBytes":0}', '{"mode":"unrestricted"}',
    JSON.stringify({ mode: 'restricted', directories: [join(base, 'private-missing')] }),
    JSON.stringify({ mode: 'restricted', directories: [guard] })]) {
    const run = childProcess.spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', '--stdio'], {
      env: { PATH: process.env.PATH, NO_UPDATE_NOTIFIER: '1', npm_config_update_notifier: 'false',
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require=${guard}`, ...tokens, SLACK_PATH_UPLOADS: raw },
      input: '', encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(run.status, 1, run.stderr);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /^SLACK_PATH_UPLOADS [^\n]+\n$/);
    assert.doesNotMatch(run.stderr, /private|NETWORK_CONTACT|Fatal error|fixture-bot|fixture-app/);
  }
});
