'use strict';

/**
 * The parts of agent support that need no app: the MCP protocol, where an
 * agent may save, and adding Dung to other apps' settings.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createProtocol } = require('../src/agent/protocol');
const { TOOLS } = require('../src/agent/tools');
const { resolveFolder, tidyName } = require('../src/main/agent-folder');

const WINDOWS = process.platform === 'win32';
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dung-agent-')));

/* ---------- protocol ---------- */

const settle = () => new Promise((resolve) => setImmediate(resolve));

function talk(call = async () => ({})) {
  const out = [];
  const server = createProtocol({ version: '9.9.9', call, write: (message) => out.push(message) });
  const send = async (message) => {
    out.length = 0;
    server.receive(typeof message === 'string' ? message : JSON.stringify({ jsonrpc: '2.0', ...message }));
    await settle();
    return out[0];
  };
  return { out, send, server };
}

const meta = (version = '2026-07-28') => ({
  'io.modelcontextprotocol/protocolVersion': version,
  'io.modelcontextprotocol/clientCapabilities': {},
});

test('handshake: known versions are kept, others get the newest handshake version', async () => {
  const { send } = talk();
  for (const [asked, given] of [['2024-11-05', '2024-11-05'], ['2025-06-18', '2025-06-18'], ['2099-01-01', '2025-11-25'], [undefined, '2025-11-25']]) {
    const { result } = await send({ id: 1, method: 'initialize', params: { protocolVersion: asked } });
    assert.equal(result.protocolVersion, given);
    assert.deepEqual(result.capabilities, { tools: {} });
    assert.equal(result.serverInfo.version, '9.9.9');
    assert.equal(result.resultType, undefined);
  }
  assert.equal(await send({ method: 'notifications/initialized' }), undefined);
  assert.deepEqual(await send({ id: 'p', method: 'ping' }), { jsonrpc: '2.0', id: 'p', result: {} });
});

test('2026-07-28: discover, version check, required fields, cache hints', async () => {
  const { send } = talk();
  const found = (await send({ id: 1, method: 'server/discover', params: { _meta: meta() } })).result;
  assert.equal(found.resultType, 'complete');
  assert.ok(found.supportedVersions.includes('2026-07-28') && found.supportedVersions.includes('2025-11-25'));
  assert.equal(found._meta['io.modelcontextprotocol/serverInfo'].name, 'dung');

  const { error } = await send({ id: 2, method: 'tools/list', params: { _meta: meta('1900-01-01') } });
  assert.equal(error.code, -32022);
  assert.equal(error.data.requested, '1900-01-01');
  assert.ok(error.data.supported.includes('2026-07-28'));

  const half = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
  assert.equal((await send({ id: 3, method: 'tools/list', params: { _meta: half } })).error.code, -32602);
  assert.equal((await send({ id: 4, method: 'server/discover' })).error.code, -32602);

  const list = (await send({ id: 5, method: 'tools/list', params: { _meta: meta() } })).result;
  assert.equal(list.tools.length, TOOLS.length);
  assert.ok(list.ttlMs > 0 && list.cacheScope === 'public');
});

test('tools: results, failures, unknown names', async () => {
  const { send } = talk(async (name, args) => {
    if (args.boom) throw new Error('No such file');
    return { name, args };
  });
  const ok = (await send({ id: 1, method: 'tools/call', params: { name: 'download', arguments: { links: ['x'] } } })).result;
  assert.equal(ok.isError, false);
  assert.deepEqual(JSON.parse(ok.content[0].text), { name: 'download', args: { links: ['x'] } });
  const bad = (await send({ id: 2, method: 'tools/call', params: { name: 'download', arguments: { boom: 1 } } })).result;
  assert.deepEqual(bad, { content: [{ type: 'text', text: 'No such file' }], isError: true });
  assert.equal((await send({ id: 3, method: 'tools/call', params: { name: 'format_disk' } })).error.code, -32602);
  assert.equal((await send({ id: 4, method: 'tools/call', params: { name: 'download', arguments: [] } })).error.code, -32602);
  assert.equal((await send({ id: 5, method: 'resources/list' })).error.code, -32601);
});

test('a cancelled call is stopped and never answered', async () => {
  let stopped = false;
  const { out, send } = talk((_name, _args, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      stopped = true;
      reject(new Error('stopped'));
    });
  }));
  await send({ id: 7, method: 'tools/call', params: { name: 'wait_for_downloads' } });
  await send({ method: 'notifications/cancelled', params: { requestId: 7 } });
  await settle();
  assert.equal(stopped, true);
  assert.deepEqual(out, []);
});

test('progress is sent only when asked for, and not too often', async () => {
  const { out, send } = talk(async (_name, _args, { progress }) => {
    progress({ message: '40%' });
    progress({ message: '41%' });
    return {};
  });
  await send({ id: 1, method: 'tools/call', params: { name: 'wait_for_downloads' } });
  assert.equal(out.length, 1);
  await send({ id: 2, method: 'tools/call', params: { name: 'wait_for_downloads', _meta: { progressToken: 'p' } } });
  assert.equal(out.length, 2);
  assert.deepEqual(out[0].params, { progressToken: 'p', progress: 1, message: '40%' });
});

test('garbage in: an error or silence, never a crash', async () => {
  const { send } = talk();
  assert.equal((await send('{nope')).error.code, -32700);
  assert.equal((await send('[]')).error.code, -32600);
  assert.equal((await send('null')).error.code, -32600);
  assert.equal(await send('   '), undefined);
  assert.equal(await send({ id: 1, result: {} }), undefined);
});

test('every tool has a valid name and a closed schema', () => {
  for (const tool of TOOLS) {
    assert.match(tool.name, /^[a-z_]{1,64}$/);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(tool.description.length > 20);
  }
});

/* ---------- folders ---------- */

if (!WINDOWS) {
  test('folders an agent may use', () => {
    const home = temp();
    const downloads = path.join(home, 'Downloads');
    fs.mkdirSync(downloads);
    fs.mkdirSync(path.join(home, 'code'));
    fs.symlinkSync('/etc', path.join(home, 'code', 'etc'));
    fs.symlinkSync(path.join(home, '.ssh'), path.join(home, 'code', 'later')); // leads nowhere yet
    fs.writeFileSync(path.join(home, 'code', 'file.txt'), '');
    const at = (input) => resolveFolder(input, { home, downloads, platform: 'linux' });

    assert.equal(at('~/Downloads/models'), path.join(downloads, 'models'));
    assert.equal(at(`${home}/code/app/weights/`), path.join(home, 'code', 'app', 'weights'));
    assert.equal(at(downloads), downloads);
    assert.equal(at('/mnt/disk/films'), '/mnt/disk/films');
    for (const no of [
      '~', '~/', home, '~/.ssh', '~/code/.git/hooks', '~/Downloads/.hidden', '~/Library/LaunchAgents', '~/library/x',
      '~/Downloads/../.config', '/etc', '/', '/tmp/x', '/mnt', '~/code/etc/cron.d', '~/code/later',
    ]) assert.throws(() => at(no), /can’t save there/, no);
    for (const no of ['', 'models', './x', 'file:///x', 'C:\\x']) assert.throws(() => at(no), /full path/, no);
    assert.throws(() => at('~/code/file.txt'), /is a file/);
  });

  test('an unusual download folder', () => {
    const outside = temp();
    const at = (downloads, input) => resolveFolder(input, { home: '/home/nobody-here', downloads, platform: 'linux' });
    assert.equal(at(outside, path.join(outside, 'a')), path.join(outside, 'a'));
    assert.throws(() => at(outside, path.join(outside, '..')), /can’t save there/);
    // The home folder as download folder opens that folder, not all of it.
    assert.equal(at('/home/nobody-here', '~'), '/home/nobody-here');
    assert.throws(() => at('/home/nobody-here', '~/Library/LaunchAgents'), /can’t save there/);
    assert.throws(() => at('/home/nobody-here', '~/.ssh'), /can’t save there/);
  });

  test('drives on a Mac', () => {
    const at = (input) => resolveFolder(input, { home: '/Users/nobody-here', downloads: '/Users/nobody-here/Downloads', platform: 'darwin' });
    assert.equal(at('/Volumes/NoSuchDisk/films'), '/Volumes/NoSuchDisk/films');
    assert.throws(() => at('/Volumes'), /can’t save there/);
    assert.throws(() => at('/Applications'), /can’t save there/);
  });
}

test('Windows paths', () => {
  const home = 'C:\\Users\\nobody-here';
  const at = (input) => resolveFolder(input, { home, downloads: `${home}\\Downloads`, platform: 'win32', systemDrive: 'C:' });
  assert.equal(at('~/Downloads/x'), `${home}\\Downloads\\x`);
  assert.equal(at('C:/Users/nobody-here/models'), `${home}\\models`);
  assert.equal(at('Q:\\models'), 'Q:\\models');
  for (const no of ['C:\\Windows', 'C:\\', home, `${home}\\AppData\\Roaming`, `${home}\\.ssh`, 'C:\\Users\\other\\x']) {
    assert.throws(() => at(no), /can’t save there/, no);
  }
  for (const no of ['\\\\server\\share', '\\Windows', 'C:x', `${home}\\a:b`, '\\\\?\\C:\\x']) assert.throws(() => at(no), /full path/, no);
});

test('names never start with a dot', () => {
  assert.equal(tidyName('.npmrc'), 'npmrc');
  assert.equal(tidyName('..'), 'download');
  assert.equal(tidyName(' .env'), 'env');
  assert.equal(tidyName('a.zip'), 'a.zip');
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`PASS ${name}`);
    } catch (err) {
      failed += 1;
      console.log(`FAIL ${name}\n${err.stack}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
