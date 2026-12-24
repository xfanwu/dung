'use strict';

/**
 * The parts of agent support that need no app: the MCP protocol, where an
 * agent may save, and adding Dung to other apps' settings.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { UPDATING, address, createLink, readLines } = require('../src/agent/link');
const { createProtocol } = require('../src/agent/protocol');
const { TOOLS } = require('../src/agent/tools');
const { createConnector } = require('../src/main/agent-connect');
const { resolveFolder, tidyName } = require('../src/main/agent-folder');
const { createAgentServer } = require('../src/main/agent-server');
const { limitFor } = require('../src/main/aria2');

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

test('names are only names', () => {
  assert.equal(tidyName('/../.zshenv'), 'zshenv');
  assert.equal(tidyName('..\\..\\a.txt'), 'a.txt');
  assert.equal(tidyName('a.txt:hidden'), 'a.txthidden');
  assert.equal(tidyName('a\nb\u0000.txt'), 'ab.txt');
  assert.equal(tidyName('thesis.docx.aria2'), 'thesis.docx');
  assert.equal(tidyName('.aria2'), 'aria2');
  assert.equal(tidyName('NUL'), '_NUL');
  assert.equal(tidyName('com1.txt'), '_com1.txt');
  assert.equal(tidyName('console.log'), 'console.log');
  assert.equal(tidyName('a.txt. .'), 'a.txt');
  assert.equal(tidyName('模型 v1.2.bin'), '模型 v1.2.bin');
  assert.equal(tidyName(`${'x'.repeat(400)}.tar.gz`), `${'x'.repeat(197)}.gz`);
});

test('speed limits the downloader takes', () => {
  assert.deepEqual(['5M', '500k', '1G', '1024', '0', '', undefined, 'x', '1.5M', '999999999G'].map(limitFor), ['5M', '500K', '1024M', '1024', '0', '0', '0', '0', '0', '0']);
});

/* ---------- the line to Dung ---------- */

const call = (link) => link.request('list_downloads', {}, { signal: new AbortController().signal, progress: () => {} });
const serverFor = (profile, extra) => createAgentServer({ profile, run: async (tool) => ({ tool }), leaving: () => false, log: () => {}, ...extra });

test('an agent and Dung find each other', async () => {
  const profile = temp();
  const server = serverFor(profile);
  const link = createLink({ profile, launch: () => server.listen() });
  assert.deepEqual(await call(link), { tool: 'list_downloads' });
  server.close();
});

test('someone else at Dung’s address learns nothing', async () => {
  const profile = temp();
  fs.writeFileSync(address(profile).key, 'k'.repeat(64));
  const heard = [];
  const answers = ['{"ready":true,"nonce":"n","proof":"' + '0'.repeat(64) + '"}', 'hello?', '{"nonce":"n"}', '{"ready":true}', 'null'];
  const imposter = net.createServer((socket) => {
    socket.on('error', () => {});
    readLines(socket, (line) => heard.push(line));
    socket.write(`${answers[imposter.count++ % answers.length]}\n`);
  });
  imposter.count = 0;
  await new Promise((resolve) => imposter.listen(address(profile).socket, resolve));
  const link = createLink({ profile, launch: () => {} });
  const waiting = call(link).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.ok(imposter.count >= answers.length);
  assert.ok(heard.length && heard.every((line) => /^\{"hello":"[0-9a-f]{32}"\}$/.test(line)), heard.join());

  // The real Dung comes back.
  await new Promise((resolve) => imposter.close(resolve));
  const server = serverFor(profile);
  server.listen();
  await waiting;
  assert.deepEqual(await call(link), { tool: 'list_downloads' });
  server.close();
});

test('Dung isn’t started while it is being updated', async () => {
  const profile = temp();
  fs.writeFileSync(path.join(profile, UPDATING), String(Date.now()));
  let launches = 0;
  const server = serverFor(profile);
  const link = createLink({ profile, launch: () => { launches += 1; } });
  setTimeout(() => server.listen(), 700); // the new one
  await call(link);
  assert.equal(launches, 0);
  server.close();
});

test('no agent line is no reason for Dung not to start', () => {
  const file = path.join(temp(), 'file');
  fs.writeFileSync(file, '');
  const said = [];
  const server = serverFor(path.join(file, 'profile'), { log: (line) => said.push(line) });
  server.listen();
  server.close();
  assert.match(said.join(), /not available/);
});

/* ---------- connecting ---------- */

const EXE = '/Applications/Dung.app/Contents/MacOS/Dung';
const SCRIPT = '/Applications/Dung.app/Contents/Resources/app.asar/src/agent/stdio.js';
const ENTRY = { type: 'stdio', command: EXE, args: [SCRIPT], env: { ELECTRON_RUN_AS_NODE: '1' } };

function computer({ exe = EXE, script = SCRIPT, platform = 'darwin', env = {} } = {}) {
  const home = temp();
  // Its own PATH, so a real claude on this machine is never the one that runs.
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const connector = createConnector({ exe, script, home, platform, env: { PATH: bin, HOME: home, ...env } });
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(home, name)), { recursive: true });
    fs.writeFileSync(path.join(home, name), text);
  };
  const readBack = (name) => fs.readFileSync(path.join(home, name), 'utf8');
  return { home, connector, write, readBack };
}

const DESKTOP = 'Library/Application Support/Claude/claude_desktop_config.json';

if (!WINDOWS) {
  test('nothing installed, nothing listed', () => {
    // Tools in /usr/local/bin and the like belong to this machine, not the test.
    const ids = computer().connector.list().map((agent) => agent.id);
    assert.ok(!ids.includes('claude-desktop') && !ids.includes('cursor'));
  });

  test('Cursor and Claude Desktop: added, kept apart, removed', async () => {
    const { connector, home, write, readBack } = computer();
    write(DESKTOP, '{\n\t"globalShortcut": "",\n\t"mcpServers": {\n\t\t"other": { "command": "x" }\n\t}\n}\n');
    fs.mkdirSync(path.join(home, '.cursor')); // no mcp.json yet
    const before = readBack(DESKTOP);

    for (const id of ['claude-desktop', 'cursor']) {
      assert.equal(connector.list().find((agent) => agent.id === id).connected, false);
      assert.equal((await connector.connect(id)).connected, true);
      assert.equal((await connector.connect(id)).connected, true); // twice is fine
    }
    assert.deepEqual(JSON.parse(readBack(DESKTOP)), { globalShortcut: '', mcpServers: { other: { command: 'x' }, dung: ENTRY } });
    assert.match(readBack(DESKTOP), /^\t"globalShortcut"/m); // its own indentation
    assert.deepEqual(JSON.parse(readBack('.cursor/mcp.json')), { mcpServers: { dung: ENTRY } });

    assert.equal((await connector.disconnect('claude-desktop')).connected, false);
    assert.deepEqual(JSON.parse(readBack(DESKTOP)), JSON.parse(before));
    assert.deepEqual(fs.readdirSync(path.dirname(path.join(home, DESKTOP))), ['claude_desktop_config.json']);
  });

  test('a settings file Dung can’t read is left alone', async () => {
    for (const text of ['{ // mine\n "mcpServers": {} }', '[]', '{"mcpServers": []}', '{"a": 1,}']) {
      const { connector, write, readBack } = computer();
      write('.cursor/mcp.json', text);
      await assert.rejects(connector.connect('cursor'), /left it alone/);
      assert.equal(readBack('.cursor/mcp.json'), text);
    }
  });

  test('empty files, a BOM, symlinks and file rights', async () => {
    const { connector, home, write, readBack } = computer();
    write('.cursor/mcp.json', '');
    await connector.connect('cursor');
    write('dotfiles/mcp.json', '\ufeff{"mcpServers":{"a":{}}}');
    fs.chmodSync(path.join(home, 'dotfiles/mcp.json'), 0o640);
    fs.rmSync(path.join(home, '.cursor/mcp.json'));
    fs.symlinkSync(path.join(home, 'dotfiles/mcp.json'), path.join(home, '.cursor/mcp.json'));
    await connector.connect('cursor');
    assert.ok(fs.lstatSync(path.join(home, '.cursor/mcp.json')).isSymbolicLink());
    assert.deepEqual(Object.keys(JSON.parse(readBack('dotfiles/mcp.json')).mcpServers), ['a', 'dung']);
    assert.equal(fs.statSync(path.join(home, 'dotfiles/mcp.json')).mode & 0o777, 0o640);
  });

  // Stand-ins that note how they were called and do what the real ones do.
  const TOOL = (body) => `#!/usr/bin/env node
const fs = require('fs'), path = require('path'); const args = process.argv.slice(2);
fs.appendFileSync(path.join(process.env.HOME, 'calls'), JSON.stringify(args) + '\\n');
${body}`;
  const CLAUDE = TOOL(`const file = path.join(process.env.HOME, '.claude.json'); const data = JSON.parse(fs.readFileSync(file, 'utf8')); data.mcpServers ??= {};
if (args[1] === 'remove') { if (!data.mcpServers.dung) { console.error('No MCP server named "dung" in user scope'); process.exit(1); } delete data.mcpServers.dung; }
else { if (data.mcpServers.dung) { console.error('MCP server dung already exists in user config'); process.exit(1); }
const [command, ...rest] = args.slice(args.indexOf('--') + 1); data.mcpServers.dung = { type: 'stdio', command, args: rest, env: { ELECTRON_RUN_AS_NODE: '1' } }; }
fs.writeFileSync(file, JSON.stringify(data));`);

  test('Claude Code: through its own command, also when Dung has moved', async () => {
    const { connector, home, write, readBack } = computer();
    write('.claude.json', '{"projects":{},"mcpServers":{"dung":{"command":"/old/Dung","args":["/old/stdio.js"]}}}');
    write('bin/claude', CLAUDE);
    fs.chmodSync(path.join(home, 'bin/claude'), 0o755);
    fs.symlinkSync(process.execPath, path.join(home, 'bin/node'));
    assert.deepEqual(connector.list().find((agent) => agent.id === 'claude-code'), {
      id: 'claude-code', name: 'Claude Code', next: 'New sessions can use Dung.', command: '', connected: false,
    });
    assert.equal((await connector.connect('claude-code')).connected, true);
    const calls = readBack('calls').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(calls, [
      ['mcp', 'remove', '--scope', 'user', 'dung'],
      ['mcp', 'add', '--env', 'ELECTRON_RUN_AS_NODE=1', '--transport', 'stdio', '--scope', 'user', 'dung', '--', EXE, SCRIPT],
    ]);
    assert.equal((await connector.disconnect('claude-code')).connected, false);
    await assert.rejects(connector.disconnect('claude-code'), /No MCP server named/); // its own words
  });

  test('Codex: reads the TOML it writes', () => {
    const at = (toml, options) => {
      const { connector, write } = computer(options);
      write('.codex/config.toml', toml);
      return connector.list().find((agent) => agent.id === 'codex').connected;
    };
    const block = `[mcp_servers.dung]\ncommand = "${EXE}"\nargs = ["${SCRIPT}"]\n\n[mcp_servers.dung.env]\nELECTRON_RUN_AS_NODE = "1"\n`;
    assert.equal(at(`model = "x"\n\n${block}\n[other]\na = 1\n`), true);
    assert.equal(at(block.replaceAll('/Applications', '/old')), false);
    assert.equal(at(`[mcp_servers.dung]\ncommand = "/old"\n\n[mcp_servers.b]\ncommand = "${EXE}"\nargs = ["${SCRIPT}"]\n`), false);
    assert.equal(at(''), false);
    const windows = { exe: 'C:\\Dung\\Dung.exe', script: 'C:\\Dung\\stdio.js' };
    assert.equal(at('[mcp_servers.dung]\ncommand = "C:\\\\Dung\\\\Dung.exe"\nargs = ["C:\\\\Dung\\\\stdio.js"]\n', windows), true);
    assert.equal(at("[mcp_servers.dung]\ncommand = 'C:\\Dung\\Dung.exe'\nargs = ['C:\\Dung\\stdio.js']\n", windows), true);
  });
}

test('no fixed place, no connecting', () => {
  const at = (options) => computer(options).connector.blocked();
  assert.equal(at(), '');
  assert.match(at({ exe: '/Volumes/Dung 1.9.0/Dung.app/Contents/MacOS/Dung' }), /Applications/);
  assert.match(at({ exe: '/private/var/folders/x/AppTranslocation/1/d/Dung.app/Contents/MacOS/Dung' }), /Applications/);
  assert.match(at({ platform: 'win32', env: { PORTABLE_EXECUTABLE_FILE: 'D:\\Dung.exe' } }), /setup file/);
});

test('the Windows Store Claude has its settings elsewhere', async () => {
  const { home } = computer();
  const env = { PATH: '', LOCALAPPDATA: path.join(home, 'Local'), APPDATA: path.join(home, 'Roaming') };
  const store = path.join(home, 'Local', 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming', 'Claude');
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(path.join(home, 'Roaming', 'Claude'), { recursive: true });
  const connector = createConnector({ exe: 'C:\\Dung.exe', script: 'C:\\s.js', home, env, platform: 'win32' });
  await connector.connect('claude-desktop');
  assert.deepEqual(fs.readdirSync(store), ['claude_desktop_config.json']);
  assert.deepEqual(fs.readdirSync(path.join(home, 'Roaming', 'Claude')), []);
});

test('the setup to paste is what the buttons write', () => {
  assert.deepEqual(JSON.parse(computer().connector.snippet()), { mcpServers: { dung: ENTRY } });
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
