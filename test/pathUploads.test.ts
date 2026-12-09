import test from 'node:test';
import assert from 'node:assert/strict';
import fs, {mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import fsPromises, {open, readFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {SlackAdapter} from '../src/slack-adapter.js';
import {SlackMcplServer} from '../src/server.js';
import {MAX_ATTACHMENT_BYTES, SLACK_MAX_FILE_BYTES} from '../src/content.js';
import {PathUploadRefusal, UNRESTRICTED_REMOVED, type PathUploadConfig} from '../src/upload-path.js';
import {connectHost, initialize, uploadEndpoint} from './harness.js';

/** Counts opens and whole-file reads of `path`, through node:fs and
 *  node:fs/promises, for the rest of the test; other paths go through. */
function watchOpens(t: {after(fn: () => unknown): void; mock: any}, path: string): () => number {
  let count = 0;
  for (const [module, name] of [[fs, 'open'], [fs, 'openSync'], [fs, 'readFile'], [fs, 'readFileSync'],
    [fs, 'createReadStream'], [fsPromises, 'open'], [fsPromises, 'readFile']] as const) {
    const original = (module as any)[name];
    const mock = t.mock.method(module, name, function (this: unknown, target: unknown, ...rest: unknown[]) {
      if (String(target) === path) count++;
      return original.call(this, target, ...rest);
    });
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  }
  syncBuiltinESMExports();
  return () => count;
}

async function fixture(t: {after(fn: () => unknown): void}, mode?: 'restricted',
  options: {sendChannels?: string[]; disableDms?: boolean; maxBytes?: number} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'path-tool-'));
  const path = join(directory, 'report.txt'); writeFileSync(path, 'synthetic report');
  // Slack's three upload steps: each started upload is in `started`, and each
  // shared one in `uploads`, with the bytes its upload URL was sent.
  const endpoint = await uploadEndpoint();
  const started: any[] = [];
  const uploads: any[] = [];
  const prefix = `F${Math.random().toString(36).slice(2).toUpperCase()}`;
  const slack = new SlackAdapter({
    files: {
      async getUploadURLExternal(args: any) {
        started.push(args);
        const id = `${prefix}${started.length}`;
        return {upload_url: `${endpoint.url}/${id}`, file_id: id};
      },
      async completeUploadExternal(args: any) {
        const id = args.files[0].id;
        uploads.push({...args, filename: started.at(-1).filename, length: started.at(-1).length, file: endpoint.bytes.get(id)});
        return {files: [{id}]};
      },
    },
    conversations: {async info() {return {channel: {is_im: true}};}},
  } as any, {on() {}} as any, 'UBOT', 'test', undefined, options.sendChannels, options.disableDms);
  const limit = options.maxBytes === undefined ? {} : {maxBytes: options.maxBytes};
  const pathUploads: PathUploadConfig | undefined = mode === 'restricted' ? {mode, directories: [directory], ...limit} : undefined;
  const server = new SlackMcplServer(slack, {pathUploads});
  const h = connectHost(server);
  t.after(async () => {
    await h.close(); server.close(); rmSync(directory, {recursive: true, force: true});
    for (let n = 1; n <= started.length; n++) {
      endpoint.bytes.delete(`${prefix}${n}`); endpoint.posts.delete(`${prefix}${n}`);
    }
  });
  await initialize(h, false);
  return {...h, server, slack, directory, path, uploads, started,
    call: (args: Record<string, unknown>) => h.host.sendRequest('tools/call', {name: 'upload_file',
      arguments: {channelId: 'CDEST', ...args}}) as Promise<any>};
}

test('inline-only default retains schema/classes and, as upstream main does, takes no notice of a path argument', async t => {
  const h = await fixture(t);
  const {tools} = await h.host.sendRequest('tools/list', {}) as any;
  const upload = tools.find((tool: any) => tool.name === 'upload_file');
  assert.equal(upload.inputSchema.properties.path, undefined);
  assert.deepEqual(upload.inputSchema.required, ['channelId', 'filename']);
  assert.deepEqual(upload._meta['mcpl/class'], ['comms']);
  // The inline schema doesn't forbid other properties, and main's handler
  // never reads path: the inline bytes go, as text or base64, whatever path
  // holds, and the file path names is never opened.
  const opened = watchOpens(t, h.path);
  const base64 = Buffer.from('inline').toString('base64');
  for (const path of [h.path, 42]) {
    for (const source of [{content: 'inline'}, {contentBase64: base64}]) {
      const result = await h.call({filename: 'inline.txt', ...source, path});
      assert.equal(result.isError, undefined);
    }
  }
  assert.deepEqual(h.uploads.map((upload: any) => upload.file.toString()), ['inline', 'inline', 'inline', 'inline']);
  // Without inline content the call fails as it does on main, for its missing
  // filename, and nothing is read or started.
  const refused = await h.call({path: h.path});
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /filename/);
  assert.doesNotMatch(refused.content[0].text, /synthetic report/);
  assert.equal(h.started.length, 4);
  assert.equal(opened(), 0);
  // The watch itself sees each way of reading the path.
  for (const read of [() => readFileSync(h.path), () => readFile(h.path), async () => (await open(h.path)).close()]) {
    const before = opened();
    await read();
    assert.ok(opened() > before);
  }
});

test('path capability is explicit, classed files+comms, states its limits and sends only bounded bytes', async t => {
  const h = await fixture(t, 'restricted');
  const {tools} = await h.host.sendRequest('tools/list', {}) as any;
  const upload = tools.find((tool: any) => tool.name === 'upload_file');
  assert.ok(upload.inputSchema.properties.path);
  assert.deepEqual(upload.inputSchema.required, ['channelId']);
  assert.deepEqual(upload._meta['mcpl/class'], ['comms', 'files']);
  assert.match(upload.description, /path files up to 5 MiB \(5242880 bytes\), the operator's limit, and the bytes must reach Slack within 10 s, so a large file may time out below that limit\. /);
  assert.match(upload.description, /Only configured directories on the connector filesystem are admitted; symlinks below roots are refused\.$/);
  assert.equal((await h.call({path: h.path, messageId: '1.0', comment: 'report'})).isError, undefined);
  const effect = h.uploads[0];
  assert.ok(Buffer.isBuffer(effect.file));
  assert.equal(effect.file.toString(), 'synthetic report');
  assert.equal(effect.filename, 'report.txt');
  assert.equal(effect.thread_ts, '1.0');
  assert.equal(effect.initial_comment, 'report');
  assert.equal(effect.path, undefined);
});

test('an embedded server given the removed unrestricted mode refuses to start, rather than serving without paths', () => {
  const slack = new SlackAdapter({} as any, {on() {}} as any, 'UBOT', 'test');
  assert.throws(() => new SlackMcplServer(slack, {pathUploads: {mode: 'unrestricted'} as any}),
    (error: Error) => error instanceof PathUploadRefusal && error.message === UNRESTRICTED_REMOVED);
});

test('restricted mode refuses absolute parent spellings, even ones that resolve inside a root', async t => {
  const h = await fixture(t, 'restricted');
  mkdirSync(join(h.directory, 'sub'));
  const result = await h.call({path: `${h.directory}/sub/../report.txt`});
  assert.equal(result.isError, true);
  assert.equal(h.uploads.length, 0);
});

test('path cardinality, metadata and empty-file failures have no Slack effect', async t => {
  const h = await fixture(t, 'restricted');
  const cardinality = 'Nothing was uploaded: pass exactly one of path, content or contentBase64';
  for (const [args, refusal] of [[{path: h.path, content: 'inline'}, cardinality],
    [{path: h.path, contentBase64: ''}, cardinality],
    [{path: h.path, contentBase64: Buffer.from('inline').toString('base64')}, cardinality],
    [{path: h.path, filename: ''}, /^Nothing was done: filename must be a non-empty string, and this call passed an empty string/],
    [{path: 42}, 'Nothing was uploaded: path must be a string'], [{path: ''}, cardinality]] as const) {
    const result = await h.call(args);
    assert.equal(result.isError, true);
    if (typeof refusal === 'string') assert.equal(result.content[0].text, refusal);
    else assert.match(result.content[0].text, refusal);
  }
  // Empty messageId, title and comment count as not given.
  assert.equal((await h.call({path: h.path, messageId: '', title: '', comment: ''})).isError, undefined);
  assert.equal(h.uploads[0].thread_ts, undefined);
  assert.equal(h.started.length, 1);
  writeFileSync(h.path, '');
  const empty = await h.call({path: h.path});
  assert.equal(empty.isError, true);
  assert.match(empty.content[0].text, /empty/i);
  assert.equal(h.started.length, 1);
});

test('an empty path counts as not given: inline content goes as on main, and alone it is no source', async t => {
  const h = await fixture(t, 'restricted');
  assert.equal((await h.call({path: '', filename: 'inline.txt', content: 'inline'})).isError, undefined);
  assert.equal((await h.call({path: '', filename: 'inline.bin', contentBase64: 'aW5saW5l'})).isError, undefined);
  assert.deepEqual(h.uploads.map((upload: any) => [upload.filename, upload.file.toString()]),
    [['inline.txt', 'inline'], ['inline.bin', 'inline']]);
  // With nothing else given, an empty path is refused as no source at all,
  // as a call without path is, not as a path that isn't absolute.
  for (const args of [{path: ''}, {}, {path: '', filename: 'f'}, {filename: 'f'}, {path: null}]) {
    const refused = await h.call(args);
    assert.equal(refused.content[0].text, 'Nothing was uploaded: pass exactly one of path, content or contentBase64',
      JSON.stringify(args));
  }
  // An empty inline source still counts as given, and is refused as empty.
  const emptyInline = await h.call({path: '', filename: 'f', content: ''});
  assert.equal(emptyInline.content[0].text, "Nothing was uploaded: content is empty: give the file's content, at least one byte");
  assert.equal(h.started.length, 2);
});

for (const options of [{sendChannels: ['COTHER']}, {disableDms: true}]) {
  test(`${options.disableDms ? 'DM' : 'destination'} guard runs before local reads`, async t => {
    const h = await fixture(t, 'restricted', options);
    let reads = 0;
    t.mock.method((h.server as any).pathReader, 'read', async () => {reads++; return Buffer.from('must not read');});
    const result = await h.call({path: h.path, channelId: options.disableDms ? 'DPEER' : 'CDEST'});
    assert.equal(result.isError, true);
    assert.equal(reads, 0);
    assert.equal(h.started.length, 0);
  });
}

test('destination is revalidated after the file read before upload effects', async t => {
  const sendChannels = ['CDEST'];
  const h = await fixture(t, 'restricted', {sendChannels});
  const reader = (h.server as any).pathReader;
  const read = reader.read.bind(reader);
  let reads = 0;
  t.mock.method(reader, 'read', async (path: string) => {reads++; const data = await read(path); sendChannels[0] = 'COTHER'; return data;});
  const result = await h.call({path: h.path});
  // The first check passed and the file was read; the refusal is the second
  // check's, against the list as it is after the read.
  assert.equal(result.isError, true);
  assert.equal(reads, 1);
  assert.match(result.content[0].text, /^Nothing was uploaded: this bot may write only to COTHER, and CDEST isn't one of them/);
  assert.equal(h.started.length, 0);
});

test('adapter never hands an unchecked path or oversized data to the Slack SDK', async t => {
  const h = await fixture(t, 'restricted');
  await assert.rejects(h.slack.uploadFile('CDEST', {filename: 'bad', data: h.path as any}), /bounded Buffer/);
  // Past Slack's own per-file limit, without allocating it.
  const large = Object.defineProperty(Buffer.alloc(1), 'byteLength', {value: SLACK_MAX_FILE_BYTES + 1});
  await assert.rejects(h.slack.uploadFile('CDEST', {filename: 'large', data: large}), /bounded Buffer/);
  assert.equal(h.started.length, 0);
});

test('maxBytes raises the path cap only, and the three steps get every byte', async t => {
  const six = 6 * 1024 * 1024;
  const capped = await fixture(t, 'restricted');
  writeFileSync(join(capped.directory, 'six.bin'), Buffer.alloc(six, 9));
  const refused = await capped.call({path: join(capped.directory, 'six.bin')});
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /File exceeds the path upload limit of 5242880 bytes \(5 MiB\)/);
  assert.equal(capped.started.length, 0);

  const h = await fixture(t, 'restricted', {maxBytes: 8 * 1024 * 1024});
  const {tools} = await h.host.sendRequest('tools/list', {}) as any;
  assert.match(tools.find((tool: any) => tool.name === 'upload_file').description,
    /Inline content is capped at 5 MiB .* path files up to 8 MiB \(8388608 bytes\)/);
  writeFileSync(join(h.directory, 'six.bin'), Buffer.alloc(six, 9));
  assert.equal((await h.call({path: join(h.directory, 'six.bin')})).isError, undefined);
  assert.equal(h.started[0].length, six);
  assert.equal(h.uploads[0].file.length, six);
  assert.ok(h.uploads[0].file.every((byte: number) => byte === 9));
  assert.equal(h.uploads[0].filename, 'six.bin');
  // Inline content keeps its 5 MiB cap.
  const inline = await h.call({filename: 'big.txt', contentBase64: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1).toString('base64')});
  assert.equal(inline.isError, true);
  assert.match(inline.content[0].text, /inline file too large/);
  assert.equal(h.started.length, 1);
});

test('restricted path refusals state that nothing was uploaded and do not echo outside paths', async t => {
  const h = await fixture(t, 'restricted');
  const outside = mkdtempSync(join(tmpdir(), 'outside-upload-'));
  t.after(() => rmSync(outside, {recursive: true, force: true}));
  const file = join(outside, 'private-file'); writeFileSync(file, 'outside');
  for (const [path, remedy] of [
    [file, /won't help: give a file inside those directories\. This tool doesn't list them: ask whoever runs this connector which directories it may read$/],
    [`${h.directory}/../private-file`, /won't help: give it without '\.\.' parts$/],
    [join(h.directory, 'missing'), /won't help unless that changes; if it exists without one, ask whoever runs this connector to make it readable to the connector$/],
  ] as const) {
    const result = await h.call({path});
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /^Nothing was uploaded:/);
    assert.match(result.content[0].text, remedy);
    assert.ok(!result.content[0].text.includes(outside));
    assert.ok(!result.content[0].text.includes('private-file'));
    assert.ok(!result.content[0].text.includes(h.directory));
  }
  assert.equal(h.started.length, 0);
});
