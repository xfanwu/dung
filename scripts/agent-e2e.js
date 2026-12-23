'use strict';

/**
 * Dung driven by an AI agent, for real: the MCP connector is started the way
 * an agent starts it, and it starts Dung. Its own profile; no window needed.
 *
 *   npm run test:agent        (Linux: under xvfb-run)
 *
 * ARIA2C picks the downloader (default: vendor/bin). DUNG_APP is the program of
 * a packaged Dung to test instead of the source, for example
 * dist/mac-arm64/Dung.app/Contents/MacOS/Dung. Names of parts (see the end)
 * run only those.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { _electron: electron } = require('playwright');
const { address } = require('../src/agent/link');
const { ARGS: SOURCE_ARGS, ELECTRON: SOURCE, ROOT, SMALL, check, finish, sleep, startServer } = require('./lib/app-harness');

const WINDOWS = process.platform === 'win32';
const PACKAGED = process.env.DUNG_APP && path.resolve(process.env.DUNG_APP);
const RESOURCES = PACKAGED && path.join(path.dirname(PACKAGED), ...(process.platform === 'darwin' ? ['..', 'Resources'] : ['resources']));
const APP = PACKAGED ? path.join(RESOURCES, 'app.asar') : ROOT;
const ELECTRON = PACKAGED || SOURCE;
const ARGS = SOURCE_ARGS.filter((arg) => !PACKAGED || arg !== ROOT);
const STDIO = path.join(APP, 'src', 'agent', 'stdio.js');
const ARIA2 = process.env.ARIA2C || path.join(ROOT, 'vendor', 'bin', WINDOWS ? 'aria2c.exe' : 'aria2c');

// Windows keeps temporary files in AppData, where agents may not make folders.
const TEMP = WINDOWS ? path.join(ROOT, 'dist') : os.tmpdir();

function profile() {
  fs.mkdirSync(TEMP, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(TEMP, 'dung-mcp-')));
  const dir = path.join(root, 'profile');
  const downloads = path.join(root, 'Downloads');
  fs.mkdirSync(dir);
  fs.mkdirSync(downloads);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ dir: downloads, aria2Path: ARIA2, connections: 1, split: 1, verifyDmg: false }));
  return { dir, downloads };
}

const envFor = (dir, extra) => ({
  ...process.env,
  DUNG_PROFILE: dir,
  DUNG_QUIT_AFTER_MS: '1500',
  ...(process.platform === 'linux' ? { ELECTRON_DISABLE_SANDBOX: '1' } : {}),
  ...extra,
});

/** An agent: starts the connector and calls tools. */
function agent(dir) {
  const child = spawn(ELECTRON, [STDIO], { env: envFor(dir, { ELECTRON_RUN_AS_NODE: '1' }), stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  const notes = [];
  let rest = '';
  let id = 0;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      const message = JSON.parse(line); // anything else on stdout is a bug
      if (pending.has(message.id)) pending.get(message.id)(message);
      else notes.push(message);
    }
  });
  const ask = (method, params) =>
    new Promise((resolve) => {
      id += 1;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  return {
    child,
    notes,
    ask,
    hello: () => ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
    /** The tool's answer, or { failed } with the message an agent would read. */
    async use(name, args, meta) {
      const { result, error } = await ask('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
      if (error) return { failed: error.message };
      return result.isError ? { failed: result.content[0].text } : JSON.parse(result.content[0].text);
    },
    leave: () => new Promise((resolve) => {
      child.once('exit', resolve);
      child.stdin.end();
    }),
  };
}

const exists = (dir, name) => fs.existsSync(path.join(dir, name));
const log = (dir) => {
  try {
    return fs.readFileSync(path.join(dir, 'engine.log'), 'utf8');
  } catch {
    return '';
  }
};
const starts = (dir) => (log(dir).match(/\[app\] started/g) || []).length;

const isUp = (dir) =>
  new Promise((resolve) => {
    const socket = net.connect(address(dir).socket);
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
async function gone(dir, ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (!(await isUp(dir))) return true;
  return false;
}

async function withoutWindow(base) {
  const { dir, downloads } = profile();
  const a = agent(dir);

  const hello = await a.hello();
  const { tools } = (await a.ask('tools/list')).result;
  check('connecting an agent lists the tools', hello.result.serverInfo.name === 'dung' && tools.length === 8);
  check('...without starting Dung', starts(dir) === 0 && !(await isUp(dir)));

  const began = Date.now();
  const first = await a.use('download', { links: [`${base}/slow/big.bin`] });
  const big = first.downloads && first.downloads[0];
  check('the first download starts Dung', Boolean(big && big.id && big.status === 'downloading'), `${Date.now() - began} ms ${JSON.stringify(first)}`);
  check('...with no window', /started without a window/.test(log(dir)));
  if (!WINDOWS) {
    const mode = (name) => (fs.statSync(name).mode & 0o777).toString(8);
    check('...on a line only this user can use', mode(address(dir).socket) === '600' && mode(address(dir).key) === '600');
  }
  const intruder = await new Promise((resolve) => {
    const socket = net.connect(address(dir).socket, () => socket.write(`{"hello":"${'0'.repeat(64)}"}\n{"id":1,"tool":"list_downloads"}\n`));
    let got = '';
    socket.on('data', (chunk) => { got += chunk; });
    socket.on('error', () => {});
    socket.on('close', () => resolve(got));
  });
  check('...and a wrong key gets nothing', intruder === '');

  const short = await a.use('wait_for_downloads', { ids: [big.id], timeout_seconds: 1 }, { progressToken: 'w' });
  check('a short wait comes back unfinished', short.done === false && short.downloads[0].status === 'downloading', JSON.stringify(short));
  check('...with progress on the way', a.notes.some((n) => n.method === 'notifications/progress' && n.params.progressToken === 'w'));

  const paused = await a.use('pause_download', { ids: [big.id] });
  check('pause', paused.downloads[0].status === 'paused' && Object.keys(paused.downloads[0]).every((key) => /^[a-z_]+$/.test(key)), JSON.stringify(paused));
  const stopped = await a.use('wait_for_downloads', { ids: [big.id] });
  check('waiting for a paused download returns at once', stopped.done && stopped.downloads[0].status === 'paused');

  // Only a paused download left: Dung goes, and comes back for the next call.
  check('an idle Dung quits by itself', await gone(dir));
  const resumed = await a.use('resume_download', { ids: [big.id] });
  check('...and the next call starts it again, same id', starts(dir) === 2 && ['downloading', 'queued'].includes(resumed.downloads && resumed.downloads[0].status), JSON.stringify(resumed));
  const done = await a.use('wait_for_downloads', {});
  check('waiting for everything gives the file', done.done && done.downloads[0].id === big.id && done.downloads[0].path === path.join(downloads, 'big.bin') && exists(downloads, 'big.bin'), JSON.stringify(done));

  await a.leave();
  check('after the agent has left, Dung quits too', await gone(dir));

  // Another agent, later.
  const b = agent(dir);
  const later = await b.use('wait_for_downloads', { ids: [big.id] });
  check('the id still leads to the file in a later session', later.done && later.downloads[0].status === 'finished', JSON.stringify(later));
  await b.leave();
  await gone(dir);
}

async function names(base) {
  const { dir, downloads } = profile();
  const mine = path.join(downloads, 'report.bin');
  fs.writeFileSync(mine, 'mine');
  const [a, b] = [agent(dir), agent(dir)];

  // Two agents at the same moment, Dung not running.
  const [one, two] = await Promise.all([
    a.use('download', { links: [`${base}/small/report.bin`, `${base}/small/.npmrc`, `${base}/page/article`, 'ftp:/', 'what?', `${base}/missing/none.zip`] }),
    b.use('download', { links: [`${base}/small/second.bin`] }),
  ]);
  check('two agents at once share one Dung', starts(dir) >= 1 && two.downloads[0].id && one.downloads.length === 6 && (log(dir).match(/without a window/g) || []).length === 1, JSON.stringify(two));
  const by = (part) => one.downloads.find((item) => item.link.includes(part)) || {};
  check('a web page is refused with a way forward', by('article').status === 'failed' && /web page/.test(by('article').error));
  check('something that is no link is refused', by('what?').status === 'failed' && /https:/.test(by('what?').error));

  const ids = [by('report').id, by('.npmrc').id, by('none').id].filter(Boolean);
  const end = await a.use('wait_for_downloads', { ids });
  const file = (part) => end.downloads.find((item) => (item.link || '').includes(part)) || {};
  check('a taken name gets a second copy, under the same id', fs.readFileSync(mine, 'utf8') === 'mine' && file('report').path === path.join(downloads, 'report (1).bin') && fs.statSync(path.join(downloads, 'report (1).bin')).size === SMALL.length, JSON.stringify(end));
  check('no hidden files', !exists(downloads, '.npmrc') && exists(downloads, 'npmrc'));
  check('a missing file says why', file('none').status === 'failed' && Boolean(file('none').error), file('none').error);

  const same = await a.use('download', { links: [`${base}/small/second.bin`] });
  check('a file that is already there is pointed to', same.downloads[0].status === 'finished' && same.downloads[0].path === path.join(downloads, 'second.bin') && /again/.test(same.downloads[0].note), JSON.stringify(same));
  const models = path.join(downloads, 'models', 'deep');
  const again = await a.use('download', { links: [`${base}/small/second.bin`], again: true, folder: models });
  await a.use('wait_for_downloads', { ids: [again.downloads[0].id] });
  check('...and copied into another folder when asked', exists(models, 'second.bin'), JSON.stringify(again));
  const nowhere = await a.use('download', { links: [`${base}/small/x.bin`], folder: WINDOWS ? 'C:\\Windows\\Temp' : '/etc' });
  check('system folders are off limits', /can’t save there/.test(nowhere.failed || ''), JSON.stringify(nowhere));

  await a.leave();
  await b.leave();
  await gone(dir);
}

async function control(base, server) {
  const { dir, downloads } = profile();
  const a = agent(dir);

  const slow = (await a.use('download', { links: [`${base}/slow/stop.bin`] })).downloads[0];
  const twice = (await a.use('download', { links: [`${base}/slow/stop.bin`] })).downloads[0];
  check('the same link twice is one download', twice.id === slow.id && /already/.test(twice.note), JSON.stringify(twice));
  const cancelled = await a.use('cancel_download', { ids: [slow.id, 'nonsense'] });
  check('cancel', cancelled.downloads[0].status === 'cancelled' && cancelled.downloads[1].status === 'unknown', JSON.stringify(cancelled));

  server.flakyDown = true;
  const flaky = (await a.use('download', { links: [`${base}/flaky/later.bin`] })).downloads[0];
  const failed = (await a.use('wait_for_downloads', { ids: [flaky.id] })).downloads[0];
  server.flakyDown = false;
  await a.use('retry_download', { ids: [flaky.id] });
  const ok = (await a.use('wait_for_downloads', { ids: [flaky.id] })).downloads[0];
  check('retry keeps the id', failed.status === 'failed' && ok.status === 'finished' && ok.id === flaky.id && exists(downloads, 'later.bin'), JSON.stringify([failed, ok]));
  const kept = await a.use('cancel_download', { ids: [flaky.id] });
  check('cancelling a finished file keeps it', /kept/.test(kept.downloads[0].note) && exists(downloads, 'later.bin'), JSON.stringify(kept));

  const limit = await a.use('set_speed_limit', { limit: '1.5M' });
  const list = await a.use('list_downloads', {});
  check('speed limit', limit.speed_limit === '1536K' && limit.previous === '0' && list.speed_limit === '1536K', JSON.stringify(limit));
  check('...and nonsense is refused', /per second/.test((await a.use('set_speed_limit', { limit: 'fast' })).failed || ''));
  check('the list has the finished file', list.finished.some((item) => item.name === 'later.bin' && item.path && item.id), JSON.stringify(list));

  await a.leave();
  await gone(dir);
}

// Someone opens the window while Dung works for an agent, closes it again, and quits.
async function withWindow(base) {
  const { dir, downloads } = profile();
  const app = await electron.launch({ executablePath: ELECTRON, args: [...ARGS, '--background'], env: envFor(dir) });
  const a = agent(dir);
  const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()));

  fs.writeFileSync(path.join(downloads, 'taken.bin'), 'mine');
  const big = (await a.use('download', { links: [`${base}/slow/shared.bin`] })).downloads[0];
  check('working for an agent: no window at all', (await windows()).length === 0);

  const opening = app.waitForEvent('window');
  spawn(ELECTRON, ARGS, { env: envFor(dir), stdio: 'ignore' });
  const win = await opening;
  await win.waitForFunction(() => /shared\.bin/.test(document.body.textContent), null, { timeout: 10000 }).catch(() => {});
  check('opening Dung shows the agent’s download', /shared\.bin/.test(await win.evaluate(() => document.body.textContent)) && (await windows())[0] === true);

  await a.use('set_speed_limit', { limit: '900K' });
  await win.evaluate(() => document.querySelector('#settings-btn').click());
  check('a limit set by the agent shows in Settings', (await win.evaluate(() => document.querySelector('#set-limit').value)) === '900 KB/s');
  const taken = (await a.use('download', { links: [`${base}/small/taken.bin`] })).downloads[0];
  await a.use('wait_for_downloads', { ids: [taken.id] });
  check('...and it never opens a question there', (await win.evaluate(() => document.querySelector('#conflict-modal').hidden)) && exists(downloads, 'taken (1).bin'));

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await sleep(300);
  check('closing it hides it and the download goes on', (await windows())[0] === false && (await a.use('wait_for_downloads', { ids: [big.id] })).downloads[0].status === 'finished');

  // The user quits Dung while the agent is waiting, then the agent goes on.
  const slow = (await a.use('download', { links: [`${base}/slow/rest.bin`] })).downloads[0];
  const waiting = a.use('wait_for_downloads', { ids: [slow.id] });
  await sleep(700);
  await app.evaluate(({ app: dung }) => dung.quit()).catch(() => {});
  const next = a.use('download', { links: [`${base}/small/late.bin`] }); // while the old one is still closing
  check('quitting Dung ends a wait with the reason', /quit while working/.test((await waiting).failed || ''));
  const late = (await next).downloads;
  const rest = (await a.use('wait_for_downloads', { ids: [slow.id, late && late[0].id] })).downloads;
  check('...the next request starts it again and everything continues', rest && rest.every((item) => item.status === 'finished') && exists(downloads, 'late.bin') && exists(downloads, 'rest.bin') && !exists(downloads, 'rest (1).bin'), JSON.stringify(rest));
  await a.leave();
  await gone(dir);
}

async function videos() {
  if (WINDOWS) return; // the stand-in is a script
  const { dir, downloads } = profile();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ ...saved, ytdlpPath: path.join(ROOT, 'scripts', 'fixtures', 'fake-yt-dlp.js') }));
  const folder = path.join(downloads, 'videos');
  fs.mkdirSync(folder);
  const a = agent(dir);
  const pin = (id) => `https://www.pinterest.com/pin/${id}/`;
  const [video, empty] = (await a.use('download', { links: [pin('555222'), pin('555000')], folder })).downloads;
  const pause = await a.use('pause_download', { ids: [video.id] });
  check('a video can’t be paused, and says so', /can’t be paused/.test(pause.downloads[0].note), JSON.stringify(pause));
  const done = (await a.use('wait_for_downloads', { ids: [video.id, empty.id] })).downloads;
  check('a video is saved in the folder asked for', done[0].status === 'finished' && done[0].path === path.join(folder, 'Fake%User-555222.webm') && fs.existsSync(done[0].path), JSON.stringify(done));
  check('a page without a video fails with a reason', done[1].status === 'failed' && Boolean(done[1].error));
  await gone(dir);
  const later = (await a.use('wait_for_downloads', { ids: [video.id] })).downloads[0];
  check('a video’s id outlives Dung too', later.path === done[0].path, JSON.stringify(later));
  await a.leave();
  await gone(dir);
}

(async () => {
  const server = await startServer();
  const base = `http://127.0.0.1:${server.address().port}`;
  const parts = { withoutWindow, names, control, withWindow, videos };
  const wanted = process.argv.slice(2);
  if (wanted.some((name) => !parts[name])) throw new Error(`Parts are: ${Object.keys(parts).join(', ')}`);
  // Separate profiles, so they can run side by side.
  await Promise.all(Object.entries(parts).filter(([name]) => !wanted.length || wanted.includes(name)).map(([, part]) => part(base, server)));
  server.close();
  finish();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
