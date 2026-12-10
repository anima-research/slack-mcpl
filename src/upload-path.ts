import { constants, openSync, closeSync, fstatSync, realpathSync } from 'node:fs';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { MAX_ATTACHMENT_BYTES, SLACK_MAX_FILE_BYTES } from './content.js';

/** The operator's configuration: `maxBytes` defaults to MAX_ATTACHMENT_BYTES,
 *  and without `python` the interpreter is looked for in PYTHON_PATH's fixed
 *  locations. Restricted directories are the only mode. */
export type PathUploadConfig = { mode: 'restricted'; directories: readonly string[]; maxBytes?: number; python?: string };
/** A validated policy, with its byte limit always present. */
export type PathUploadPolicy = PathUploadConfig & { maxBytes: number };

/** A refusal whose constant message is safe to show the operator as it is:
 *  it names no configured value. */
export class PathUploadRefusal extends Error {}

/** Unrestricted mode was removed: on a Slack connector, whoever can put text
 *  in front of the agent could have it upload any file the connector's
 *  account can read, the connector's own tokens included. Refused by name,
 *  never read as inline-only or as another mode. */
export const UNRESTRICTED_REMOVED = 'Path upload mode "unrestricted" is no longer supported: it let anyone who can ' +
  "address the agent in Slack upload any file the connector's account can read, the connector's own Slack tokens " +
  'included. Configure {"mode":"restricted","directories":[...]} with only the directories to share, ' +
  'or remove the path upload policy for inline-only uploads';
/** A root at / or in /proc holds the connector's own environment, its Slack
 *  tokens among it, under /proc/<pid>/environ. */
export const ROOT_REFUSED = 'Path upload directories cannot be / or under /proc: those hold the connector\'s own ' +
  'environment, its Slack tokens included. Configure only the directories to share';
/** A root at or above the connector's working or home directory: under an
 *  MCPL host the working directory is the host's, where its `.env` and server
 *  config usually live. A directory below either still passes (R2-1). */
export const WORKSPACE_ROOT_REFUSED = "Path upload directories cannot be or contain the connector's working or home " +
  'directory, where env files and keys usually live. Configure a directory made for the files to share';

/** The real paths of the connector's working and home directories, each
 *  left out if it can't be resolved. */
function workspaceDirectories(): string[] {
  const found: string[] = [];
  for (const read of [() => process.cwd(), () => homedir()]) {
    try { const path = read(); if (path) found.push(realpathSync(path)); } catch { /* unresolvable: nothing to protect */ }
  }
  return found;
}

/** `bytes` in MiB, for messages and the tool's description. */
export function mebibytes(bytes: number): string {
  const mib = Math.round((bytes / (1024 * 1024)) * 100) / 100;
  return `${mib || 'under 0.01'} MiB`;
}

/** Configuration is explicit, copied and frozen; an empty restriction must not
 * accidentally enable access to the whole filesystem. `mode` must be
 * `restricted`; `unrestricted`, which earlier versions of this change took,
 * is refused with UNRESTRICTED_REMOVED. `maxBytes` is optional: a whole number
 * of bytes from 1 to SLACK_MAX_FILE_BYTES, Slack's own per-file limit,
 * MAX_ATTACHMENT_BYTES when absent. `python` is optional: an absolute path to
 * the interpreter to use instead of the fixed locations. Any other key is
 * refused. */
export function validatePathUploadPolicy(value: unknown): PathUploadPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid path upload policy');
  const config = value as Record<string, unknown>;
  if (config.mode === 'unrestricted') throw new PathUploadRefusal(UNRESTRICTED_REMOVED);
  const keys = Reflect.ownKeys(config);
  const allowed = ['mode', 'directories', 'maxBytes', 'python'];
  const absolute = (path: unknown) => typeof path === 'string' && isAbsolute(path) && !path.includes('\0');
  if (config.mode !== 'restricted' || !keys.includes('directories')
      || !Array.isArray(config.directories) || config.directories.length === 0
      || !config.directories.every(absolute)) {
    throw new Error('Path uploads require restricted mode with nonempty absolute directories');
  }
  if (!keys.every((key) => typeof key === 'string' && allowed.includes(key))) {
    throw new Error(`A path upload policy takes no key but ${allowed.join(', ')}`);
  }
  if (keys.includes('python') && !absolute(config.python)) {
    throw new Error('Path upload python must be an absolute path to a Python 3.9+ interpreter');
  }
  let maxBytes = MAX_ATTACHMENT_BYTES;
  if (keys.includes('maxBytes')) {
    const limit = config.maxBytes;
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > SLACK_MAX_FILE_BYTES) {
      throw new Error(`Path upload maxBytes must be a whole number of bytes from 1 to ${SLACK_MAX_FILE_BYTES} ` +
        "(1 GiB, Slack's per-file limit)");
    }
    maxBytes = limit;
  }
  const directories = [...config.directories as string[]];
  Object.freeze(directories);
  return Object.freeze({ mode: 'restricted', directories, maxBytes,
    ...(keys.includes('python') ? { python: config.python as string } : {}) });
}

// Each refusal says whether calling again can help. What the agent can't
// change is the connector's: it is told to ask whoever runs it, never which
// directories are configured or what path was refused.
const ASK = 'ask whoever runs this connector';
const SAME_PATH = "Calling again with the same path won't help";
/** On the connector's side and maybe brief, such as a process limit. */
const HOST_FAULT = "this is on the connector's side, not the path's. Calling again may work if it was brief; " +
  `if it keeps failing, ${ASK}`;

/** A path upload refused for its size, naming the configured limit. */
function tooLarge(limit: number): Error {
  return new Error(`File exceeds the path upload limit of ${limit} bytes (${mebibytes(limit)}). ` +
    `${SAME_PATH}: give a smaller file, such as this one split into parts, or ${ASK} to raise the limit`);
}

const REQUEST_LIMIT = 64 * 1024;
const STDERR_LIMIT = 1024;
/** How long a path read has, and each Python probe at startup. */
const READ_TIMEOUT_MS = 5000;
/** A read not finished within READ_TIMEOUT_MS. */
const TIMED_OUT = `Restricted upload read timed out: the read didn't finish within its ${READ_TIMEOUT_MS / 1000} s limit. ` +
  `Calling again may work if the filesystem was only briefly slow; if it keeps timing out, ${ASK} ` +
  'to check the filesystem the file is on';
const NOT_ABSOLUTE = `Upload path must be absolute without NUL. ${SAME_PATH}: give the file's full path, starting with /`;
const CLOSED = `Path upload reader is closed: the connector is closing or closed. Calling again won't help until whoever runs it starts it again`;
const COULD_NOT_START = `Could not start restricted upload reader: ${HOST_FAULT}`;
const READER_FAILED = `Restricted upload reader failed: ${HOST_FAULT}`;
const NOT_REGULAR = `Upload path must name a regular file. ${SAME_PATH}: give a regular file, not a directory, device, FIFO or socket`;
const PYTHON_PATH = '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin';

/** Where the reader looks for Python, in order: only the policy's `python`
 *  when it names one, and otherwise python3 in each fixed install location.
 *  Never the connector's own PATH: whichever interpreter passes the probe
 *  produces every read's bytes, so it is one the operator chose or a system
 *  location, not whatever a writable PATH directory holds. */
function pythonCandidates(python?: string): string[] {
  return python === undefined ? PYTHON_PATH.split(':').map((dir) => join(dir, 'python3')) : [python];
}
const WORKER_ERRORS: Record<string, string> = {
  // The parent sends only paths the worker takes; one it refuses is the
  // connector's fault, not the agent's.
  INVALID: `Invalid restricted upload request: ${HOST_FAULT}`,
  ROOT_CHANGED: "Configured upload root was replaced or moved: this is on the connector's side, not the path's. " +
    `Calling again won't help while it stays so: ${ASK} to put the directory back or restart the connector`,
  OUTSIDE: 'Opened upload file is outside the pinned root or no longer linked: it, or a directory on its path, ' +
    'may have been moved or removed while it was read. Calling again may work once it has stopped changing; ' +
    `otherwise give another file, or ${ASK}`,
  NOT_REGULAR,
  // Out of descriptors or memory: the worker's own fault, not the path's.
  RESOURCE: READER_FAILED,
  UNREADABLE: 'Upload path is unreadable, unverifiable or contains a symlink: check that the file exists and that ' +
    `no part of its path below the configured directory is a symlink. ${SAME_PATH} unless that changes; ` +
    `if it exists without one, ${ASK} to make it readable to the connector`,
};

const PYTHON_COMMON = String.raw`
import os, sys, stat, json, errno
if sys.version_info < (3, 9) or sys.platform not in ('linux', 'darwin'):
    raise RuntimeError('unsupported platform')
if os.open not in os.supports_dir_fd or not all(hasattr(os, key) for key in ('O_DIRECTORY', 'O_NOFOLLOW', 'O_NONBLOCK')):
    raise RuntimeError('missing directory descriptor support')
if sys.platform == 'darwin':
    import fcntl
    if not hasattr(fcntl, 'F_GETPATH'): raise RuntimeError('missing descriptor path support')
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
class Refused(Exception): pass
def refuse(code): raise Refused(code)
def same(a, b): return a.st_dev == b.st_dev and a.st_ino == b.st_ino
def valid(part): return isinstance(part, str) and part not in ('', '.', '..') and '/' not in part and '\0' not in part
def fd_path(fd):
    if os.fstat(fd).st_nlink == 0: refuse('OUTSIDE')
    if sys.platform == 'linux':
        path = os.readlink('/proc/self/fd/' + str(fd))
        # Linux's deleted suffix can survive when another hardlink exists.
        # Its ambiguity is rejected conservatively, including literal names.
        if path.endswith(' (deleted)'): refuse('OUTSIDE')
    else:
        raw = fcntl.fcntl(fd, fcntl.F_GETPATH, b'\0' * 1024)
        if b'\0' not in raw: refuse('UNREADABLE')
        path = os.fsdecode(raw.split(b'\0', 1)[0])
    if not os.path.isabs(path) or '\0' in path: refuse('UNREADABLE')
    # This is the kernel's descriptor path. Do not realpath it: that would
    # resolve a separately mutable pathname instead of describing this FD.
    return path
`;

/** Optional restricted backend: Python 3.9+ stdlib, isolated from user imports.
 * Exported only so tests can derive programs with deterministic race schedules;
 * production has no hook, test environment switch or user-controlled code.
 * Root/leaf descriptor paths are admission observations before and after reads,
 * not a sandbox against same-user code, hardlinks, mounts or later mutations. */
export const RESTRICTED_UPLOAD_WORKER_SOURCE = PYTHON_COMMON + String.raw`
MAX_LIMIT = ${SLACK_MAX_FILE_BYTES}
REQUEST_LIMIT = ${REQUEST_LIMIT}
fds = {3}
def opened(path, flags, parent=None):
    fd = os.open(path, flags, dir_fd=parent)
    fds.add(fd)
    return fd
def beneath(file, pinned):
    if fd_path(3) != pinned: refuse('ROOT_CHANGED')
    actual = fd_path(file)
    if actual == pinned or os.path.commonpath((pinned, actual)) != pinned: refuse('OUTSIDE')
try:
    raw = sys.stdin.buffer.read(REQUEST_LIMIT + 1)
    if len(raw) > REQUEST_LIMIT: refuse('INVALID')
    request = json.loads(raw)
    canonical, pinned, parts, LIMIT = request['root'], request['pinned'], request['parts'], request['limit']
    alias = request.get('alias')
    if type(LIMIT) is not int or LIMIT < 1 or LIMIT > MAX_LIMIT: refuse('INVALID')
    if not all(isinstance(path, str) and path.startswith('/') and '\0' not in path for path in (canonical, pinned)):
        refuse('INVALID')
    if alias is not None and not (isinstance(alias, str) and alias.startswith('/') and '\0' not in alias): refuse('INVALID')
    root_parts = [part for part in canonical.split('/') if part]
    if not all(valid(part) for part in root_parts) or not isinstance(parts, list) or not parts or not all(valid(part) for part in parts):
        refuse('INVALID')
    # The path was given through a configured alias, resolved once at startup.
    # If the alias now leads elsewhere, the path names another file than the
    # one below the pinned root: refuse, rather than send the old target's.
    # A staleness check, not containment: the walk below is what contains.
    if alias is not None and os.path.realpath(alias) != canonical: refuse('ROOT_CHANGED')
    current = opened('/', DIR_FLAGS)
    for part in root_parts:
        try: current = opened(part, DIR_FLAGS, current)
        except OSError as error:
            # The root's own path no longer leads to a directory without a
            # symlink: the root, or a directory above it, was moved, removed
            # or replaced since it was pinned. None of that is the path's.
            if error.errno in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP): refuse('ROOT_CHANGED')
            raise
    if not same(os.fstat(current), os.fstat(3)): refuse('ROOT_CHANGED')
    # pinned is the root's descriptor path as the kernel spelled it when the
    # root was pinned, not as it is now: a root moved after the walk above
    # still matches it by inode, but no longer by descriptor path. The kernel's
    # spelling, not the configured one, since a case- or normalization-
    # insensitive volume (macOS) reports the on-disk name.
    for part in parts[:-1]:
        current = opened(part, DIR_FLAGS, current)
    file = opened(parts[-1], os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, current)
    info = os.fstat(file)
    if not stat.S_ISREG(info.st_mode): refuse('NOT_REGULAR')
    if info.st_size > LIMIT: refuse('TOO_LARGE')
    beneath(file, pinned)
    # First byte read happens only after the actual opened FD is admitted.
    chunks, size = [], 0
    while size <= LIMIT:
        chunk = os.read(file, min(65536, LIMIT + 1 - size))
        if not chunk: break
        chunks.append(chunk)
        size += len(chunk)
    if size > LIMIT: refuse('TOO_LARGE')
    beneath(file, pinned)
    # Never emit partial data before both descriptor-path checks succeed.
    sys.stdout.buffer.write(b''.join(chunks))
    sys.stdout.buffer.flush()
except Exception as error:
    code = str(error) if isinstance(error, Refused) else 'UNREADABLE'
    if code not in ('INVALID', 'ROOT_CHANGED', 'OUTSIDE', 'NOT_REGULAR', 'TOO_LARGE'): code = 'UNREADABLE'
    if isinstance(error, MemoryError) or (isinstance(error, OSError) and error.errno in (errno.EMFILE, errno.ENFILE, errno.ENOMEM)):
        code = 'RESOURCE'
    sys.stderr.write(code)
    sys.exit(1)
finally:
    for fd in fds:
        try: os.close(fd)
        except OSError: pass
`;

/** `kernel` is the root's descriptor path as the kernel spelled it at pin
 *  time; each read's worker checks the root and file against it. */
interface Root { alias: string; canonical: string; kernel: string; fd: number }

/** Once, when a root is pinned: walk from / along its canonical path without
 *  following symlinks, check that the walk finds the pinned directory (fd 3),
 *  then print that directory's descriptor path. */
const ROOT_PROBE = PYTHON_COMMON + String.raw`
canonical = json.loads(sys.stdin.read())
parts = [part for part in canonical.split('/') if part]
if not canonical.startswith('/') or not all(valid(part) for part in parts): raise RuntimeError('invalid root')
current = os.open('/', DIR_FLAGS)
try:
    for part in parts:
        parent, current = current, os.open(part, DIR_FLAGS, dir_fd=current)
        os.close(parent)
    if not same(os.fstat(current), os.fstat(3)): raise RuntimeError('root changed')
finally:
    os.close(current)
print(json.dumps(fd_path(3)))
`;

/** A JSON string the probe printed that is an absolute path without NUL. */
function probedPath(stdout: string): string | undefined {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return undefined; }
  return typeof value === 'string' && isAbsolute(value) && !value.includes('\0') ? value : undefined;
}

/** The interpreter `command` runs, when it is a supported Python with
 *  descriptor-path support; -I -S prevents startup/import injection. */
function probePython(command: string): string | undefined {
  const probe = spawnSync(command, ['-I', '-S', '-c', PYTHON_COMMON + "\nfd = os.open('/', DIR_FLAGS)\ntry:\n    assert fd_path(fd) == '/'\n    print(json.dumps(sys.executable))\nfinally:\n    os.close(fd)\n"], {
    cwd: '/', shell: false, env: { PATH: PYTHON_PATH }, encoding: 'utf8', maxBuffer: 4096, timeout: READ_TIMEOUT_MS,
  });
  if (probe.error || probe.status !== 0 || probe.stderr) return undefined;
  return probedPath(probe.stdout);
}

/** The pinned root's descriptor path, as ROOT_PROBE reads it. */
function kernelRootPath(python: string, canonical: string, fd: number): string {
  const probe = spawnSync(python, ['-I', '-S', '-c', ROOT_PROBE], {
    cwd: '/', shell: false, env: { PATH: PYTHON_PATH }, encoding: 'utf8', maxBuffer: REQUEST_LIMIT, timeout: READ_TIMEOUT_MS,
    input: JSON.stringify(canonical), stdio: ['pipe', 'pipe', 'pipe', fd],
  });
  const path = probe.error || probe.status !== 0 || probe.stderr ? undefined : probedPath(probe.stdout);
  if (path === undefined) throw new Error('Could not read the pinned root\'s descriptor path');
  return path;
}

export class PathUploadReader {
  readonly policy: PathUploadPolicy;
  private roots: Root[] = [];
  private python?: string;
  private children = new Map<ChildProcess, () => void>();
  private closed = false;

  constructor(policy: PathUploadConfig) {
    this.policy = validatePathUploadPolicy(policy);
    if (!['linux', 'darwin'].includes(process.platform)
        || ![constants.O_DIRECTORY, constants.O_NOFOLLOW, constants.O_NONBLOCK].every((flag) => typeof flag === 'number' && flag !== 0)) {
      throw new Error('Path uploads require supported POSIX directory and no-follow flags');
    }
    try {
      // Each candidate in turn, never the working directory, until a
      // python3 passes the probe: one too old earlier on the list doesn't
      // hide a supported one later.
      for (const candidate of pythonCandidates(this.policy.python)) {
        this.python = probePython(candidate);
        if (this.python) break;
      }
      if (!this.python) throw new Error('Restricted uploads require Python 3.9+ and descriptor-path support');
      const workspaces = workspaceDirectories();
      for (const directory of this.policy.directories) {
        const alias = resolve(directory);
        const canonical = realpathSync(alias);
        // A root of / reaches /proc/<pid>/environ: a plain directory, not a
        // symlink as /proc/self is, so the walk below the root takes it.
        if (canonical === '/' || canonical === '/proc' || canonical.startsWith('/proc/')) throw new PathUploadRefusal(ROOT_REFUSED);
        if (workspaces.some((path) => path === canonical || path.startsWith(`${canonical}${sep}`))) {
          throw new PathUploadRefusal(WORKSPACE_ROOT_REFUSED);
        }
        // The worker opens every directory from / down to the root for
        // reading, so each must open that way, not only be searchable.
        for (let ancestor = dirname(canonical); ; ancestor = dirname(ancestor)) {
          closeSync(openSync(ancestor, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW));
          if (ancestor === '/') break;
        }
        const fd = openSync(canonical, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        const root = { alias, canonical, kernel: '', fd };
        this.roots.push(root);
        if (!fstatSync(fd).isDirectory()) throw new Error('Upload root must be a directory');
        root.kernel = kernelRootPath(this.python, canonical, fd);
      }
    } catch (error) {
      this.close();
      if (error instanceof PathUploadRefusal) throw error;
      throw new Error('Restricted uploads require Python 3.9+, descriptor-path support and readable directory roots');
    }
  }

  async read(absolutePath: string): Promise<Buffer> {
    if (this.closed) throw new Error(CLOSED);
    if (typeof absolutePath !== 'string' || !isAbsolute(absolutePath) || absolutePath.includes('\0')) {
      throw new Error(NOT_ABSOLUTE);
    }
    if (absolutePath.split(sep).includes('..')) {
      throw new Error(`Restricted upload paths cannot contain parent traversal. ${SAME_PATH}: give it without '..' parts`);
    }
    const normalized = resolve(absolutePath);
    const matches = this.roots.flatMap((root) => [...new Set([root.alias, root.canonical])].map((prefix) => ({ root, prefix, suffix: relative(prefix, normalized) })))
      .filter(({ suffix }) => suffix !== '' && suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix))
      .sort((a, b) => b.prefix.length - a.prefix.length);
    const match = matches[0];
    if (!match) {
      throw new Error(`Upload path is outside the configured directories or names a directory. ${SAME_PATH}: ` +
        `give a file inside those directories. This tool doesn't list them: ${ASK} which directories it may read`);
    }
    // Through an alias the worker checks that it still resolves to the
    // pinned root, since the filesystem, and the agent's other tools, would
    // read that path from wherever it now leads.
    const alias = match.prefix === match.root.alias && match.root.alias !== match.root.canonical ? match.root.alias : undefined;
    return this.readRestricted(match.root, match.suffix.split(sep), alias);
  }

  /** Refuse pending restricted reads and kill their workers; release every
   *  pinned root FD once no worker is left. */
  close(): void {
    this.closed = true;
    for (const cancel of this.children.values()) cancel();
    this.releaseRoots();
  }

  private releaseRoots(): void {
    if (!this.closed || this.children.size) return;
    const roots = this.roots;
    this.roots = [];
    for (const root of roots) { try { closeSync(root.fd); } catch {} }
  }

  private readRestricted(root: Root, parts: string[], alias?: string): Promise<Buffer> {
    const limit = this.policy.maxBytes;
    const input = JSON.stringify({ root: root.canonical, pinned: root.kernel, parts, limit, ...(alias === undefined ? {} : { alias }) });
    if (Buffer.byteLength(input) > REQUEST_LIMIT) {
      return Promise.reject(new Error(`Upload path is too long. ${SAME_PATH}: give a shorter path to the file`));
    }
    return new Promise((resolveRead, reject) => {
      let child: ChildProcess;
      // spawn throws, rather than emitting 'error', for an errno other than
      // the few it reports as events, such as ENOMEM: no child is left then.
      try {
        child = spawn(this.python!, ['-I', '-S', '-c', RESTRICTED_UPLOAD_WORKER_SOURCE], {
          cwd: '/', shell: false, env: { PATH: PYTHON_PATH }, stdio: ['pipe', 'pipe', 'pipe', root.fd],
        });
      } catch {
        reject(new Error(COULD_NOT_START));
        return;
      }
      const chunks: Buffer[] = []; let size = 0, stderr = '', stderrSize = 0, settled = false;
      // The caller's answer comes at the first failure, the timer, or the
      // worker's clean exit, whichever is first. A worker killed in I/O that
      // SIGKILL can't interrupt exits only once that I/O returns: it stays in
      // children until it closes, and the reader's roots stay open until then.
      const settle = (answer: () => void) => { if (!settled) { settled = true; clearTimeout(timeout); answer(); } };
      const fail = (error: Error) => { settle(() => reject(error)); child.kill('SIGKILL'); };
      const timeout = setTimeout(() => fail(new Error(TIMED_OUT)), READ_TIMEOUT_MS);
      this.children.set(child, () => fail(new Error(CLOSED)));
      // Attached first: on EMFILE or ENFILE, spawn returns before it sets the
      // child's stdio, then emits 'error' and 'close'.
      child.on('error', () => fail(new Error(COULD_NOT_START)));
      child.on('close', (code) => {
        this.children.delete(child);
        this.releaseRoots();
        if (code !== 0 || stderrSize !== 0) {
          settle(() => reject(stderr === 'TOO_LARGE' ? tooLarge(limit)
            : new Error(Object.hasOwn(WORKER_ERRORS, stderr) ? WORKER_ERRORS[stderr] : READER_FAILED)));
        }
        else settle(() => resolveRead(Buffer.concat(chunks, size)));
      });
      if (!child.stdin || !child.stdout || !child.stderr) {
        fail(new Error(COULD_NOT_START));
        return;
      }
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) { chunks.length = 0; fail(tooLarge(limit)); }
        else if (!settled) chunks.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrSize += chunk.length;
        if (stderrSize > STDERR_LIMIT) fail(new Error(READER_FAILED));
        else stderr += chunk.toString('utf8');
      });
      child.stdin.on('error', () => fail(new Error(`Could not send restricted upload request: ${HOST_FAULT}`)));
      child.stdin.end(input);
    });
  }
}
