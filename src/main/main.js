'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, clipboard } = require('electron');

// Chrome developer tools: available in development (npm start) and when a
// release is launched with DUNG_DEVTOOLS=1; disabled for everyone else.
// DUNG_DEVTOOLS=0 forces them off in development (to test the release setup).
const DEVTOOLS =
  process.env.DUNG_DEVTOOLS === '1' ? true : process.env.DUNG_DEVTOOLS === '0' ? false : !app.isPackaged;
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const Aria2 = require('./aria2');
const { limitFor } = Aria2;
const { findAria2 } = Aria2;
const { installAria2 } = require('./installer');
const { resolveX, isXUrl } = require('./resolvers/x');
const { checkForUpdates, pickAsset, downloadFile } = require('./updater');
const { prepareUpdate, launchDetached } = require('./self-update');
const { loadTrackers } = require('./trackers');
const { isExtractorUrl, findYtDlp, findFfmpeg, downloadUrl: ytdlpDownloadUrl, probe, startDownload, safeName } = require('./ytdlp');
const { classify, directLink } = require('./routing');
const { lastSegment, peek } = require('./peek');
const { createBackground } = require('./background');
const { createActions } = require('./agent-actions');
const { UPDATING } = require('../agent/link');
const { createAgentServer } = require('./agent-server');
const { createConnector } = require('./agent-connect');
const { tidyName } = require('./agent-folder');

const pkg = require('../../package.json');
app.setName(pkg.productName || pkg.name);

if (process.env.DUNG_PROFILE) app.setPath('userData', process.env.DUNG_PROFILE); // tests

// Started for an AI agent (src/agent/stdio.js): work without a window or a Dock
// icon until someone opens Dung.
const BACKGROUND = process.argv.includes('--background');
if (BACKGROUND && app.dock) app.dock.hide();

// One Dung per profile. A second copy would resume the same unfinished
// downloads and write into the same files, so show the open window instead.
if (!app.requestSingleInstanceLock()) app.exit(0);
app.on('second-instance', (_event, argv) => {
  if (!argv.includes('--background')) showWindow();
});

const DEFAULTS = {
  dir: '',
  connections: 4,
  split: 4,
  globalLimit: '0',
  verifyDmg: true,
  aria2Path: '',
  ytdlpPath: '',
  suggestClipboard: true,
  publicTrackers: false,
  closeExplained: false,
};

let settings = { ...DEFAULTS };
let history = [];
let aria = null;
let win = null;
let quitting = false;
let leaving = false; // the app is on its way out, so windows may really close
let engineRestarts = 0;
let lastStatus = { ok: false, error: 'engine not started', info: { running: false } };

const verified = new Set();
const verifying = new Set();

const file = (name) => path.join(app.getPath('userData'), name);

function readJson(target, fallback) {
  try {
    return JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(target, data) {
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(data, null, 2));
  } catch (err) {
    console.error(`[state] failed to save ${target}:`, err.message);
  }
}

function writeLog(line) {
  try {
    fs.appendFileSync(file('engine.log'), `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* logging must never break the app */
  }
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function buildMenu() {
  const isMac = process.platform === 'darwin';

  const settingsItem = {
    label: 'Settings…',
    accelerator: 'CmdOrCtrl+,',
    click: () => send('ui:open-settings'),
  };

  const template = [
    ...(isMac
      ? [
          {
            label: app.getName(),
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              settingsItem,
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: isMac
        ? [{ role: 'close' }]
        : [settingsItem, { type: 'separator' }, { role: 'quit' }],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Home', accelerator: 'CmdOrCtrl+1', click: () => send('ui:view', 'home') },
        {
          label: 'History',
          accelerator: 'CmdOrCtrl+2',
          click: () => send('ui:view', 'history'),
        },
        // Developer tools and Reload only in development (npm start), or in a
        // release launched with DUNG_DEVTOOLS=1 for troubleshooting.
        ...(DEVTOOLS ? [{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }] : []),
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: isMac
        ? [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }]
        : [{ role: 'minimize' }, { role: 'close' }],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 900,
    minHeight: 620,
    show: false,
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 18 } }
      : {}),
    backgroundColor: '#f1f6fb',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      // Off in released builds: no inspector, and its shortcuts do nothing.
      devTools: DEVTOOLS,
    },
  });

  win.on('focus', () => setTimeout(checkClipboard, 150));
  win.webContents.once('did-finish-load', () => setTimeout(checkClipboard, 1200));

  win.webContents.on('console-message', (_event, level, message) => {
    writeLog(`[renderer:${level}] ${message}`);
  });

  // The window only ever shows Dung: a file or link dropped in the wrong spot
  // must not replace the app with that page.
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  win.webContents.on('render-process-gone', (_event, details) => {
    writeLog(`[renderer] gone: ${JSON.stringify(details)}`);
  });

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());

  // The engine usually boots before the renderer subscribes, so replay the
  // current status once the page is live, and any question asked before that.
  win.webContents.on('did-finish-load', () => {
    send('engine:status', lastStatus);
    for (const info of conflicts.values()) send('download:conflict', info);
    broadcast(true);
  });
  watchUpdates();

  // Closing the window doesn't stop a download (background.js).
  win.on('close', (event) => {
    if (leaving || !background.busy()) return;
    event.preventDefault();
    background.enter(win, { firstTime: !settings.closeExplained });
    if (!settings.closeExplained) {
      settings.closeExplained = true;
      writeJson(file('settings.json'), settings);
    }
  });
  // Windows is shutting down or signing out: don't stand in the way.
  win.on('session-end', () => {
    leaving = true;
  });

  win.on('closed', () => {
    win = null;
  });

  if (process.env.SMOKE_TEST) {
    win.webContents.on('preload-error', (_event, preloadPath, error) => {
      console.log(`[smoke] PRELOAD ERROR ${preloadPath}: ${error.message}`);
    });
    win.on('focus', () => setTimeout(checkClipboard, 150));
  win.webContents.once('did-finish-load', () => setTimeout(checkClipboard, 1200));

  win.webContents.on('console-message', (_event, level, message) => {
      console.log(`[smoke] renderer(${level}): ${message}`);
    });

    win.webContents.once('did-finish-load', async () => {
      console.log('[smoke] window loaded');
      try {
        if (process.env.SMOKE_DOWNLOAD) await runSmokeDownload();
        if (process.env.SMOKE_SHOWCASE) await runShowcase();
        if (process.env.SMOKE_INSTALL) await runSmokeInstall();
        if (process.env.SMOKE_UPDATE) await runSmokeUpdate();
        if (process.env.SMOKE_UNSUPPORTED) await runSmokeUnsupported();
        if (process.env.SMOKE_PROBE) await runSmokeProbe();
        const probe = await win.webContents.executeJavaScript(`(() => ({
          rows: document.querySelectorAll('.item').length,
          complete: document.querySelectorAll('.item[data-status="complete"]').length,
          name: (document.querySelector('.item .name') || {}).textContent || null,
          badges: [...document.querySelectorAll('.item .badge')].map((b) => b.textContent),
          threads: document.querySelector('#threads-count').textContent,
          engine: document.querySelector('#engine-label').textContent,
          dot: document.querySelector('#status-dot').dataset.state,
          api: typeof window.api,
          engineLog: (document.querySelector('#log') || {}).textContent?.slice(-900) || '',
        }))()`);
        console.log(`[smoke] probe ${JSON.stringify(probe)}`);
        if (process.env.SMOKE_SHOT) {
          const shot = await win.webContents.capturePage();
          fs.writeFileSync(process.env.SMOKE_SHOT, shot.toPNG());
          console.log(`[smoke] screenshot ${process.env.SMOKE_SHOT}`);
        }
        const settingsProbe = await win.webContents.executeJavaScript(`(() => {
          document.querySelector('#settings-btn').click();
          const p = document.querySelector('#settings-modal');
          const opened = {
            visible: !p.hidden && getComputedStyle(p).display !== 'none',
            dir: document.querySelector('#set-dir').value,
            connections: document.querySelector('#set-conn').value,
            split: document.querySelector('#set-split').value,
            verify: document.querySelector('#set-verify').checked,
          };
          document.querySelector('#close-settings').click();
          document.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true }));
          opened.shortcut = !p.hidden;
          return opened;
        })()`);
        console.log(`[smoke] settings ${JSON.stringify(settingsProbe)}`);
        if (process.env.SMOKE_SHOT2) {
          const second = await win.webContents.capturePage();
          fs.writeFileSync(process.env.SMOKE_SHOT2, second.toPNG());
          console.log(`[smoke] screenshot ${process.env.SMOKE_SHOT2}`);
        }
        const nav = await win.webContents.executeJavaScript(`(() => {
          document.querySelector('#close-settings').click();
          document.querySelector('#history-btn').click();
          return {
            historyVisible: !document.querySelector('#history-view').hidden,
            homeHidden: document.querySelector('#main-view').hidden,
            current: document.querySelector('#history-btn').getAttribute('aria-current'),
          };
        })()`);
        console.log(`[smoke] nav ${JSON.stringify(nav)}`);
        if (process.env.SMOKE_SHOT3) {
          const third = await win.webContents.capturePage();
          fs.writeFileSync(process.env.SMOKE_SHOT3, third.toPNG());
          console.log(`[smoke] screenshot ${process.env.SMOKE_SHOT3}`);
        }
        console.log('[smoke] OK');
        app.quit();
      } catch (err) {
        console.log(`[smoke] FAIL ${err.message}`);
        try {
          if (aria) await aria.shutdown();
        } catch {
          /* best effort */
        }
        app.exit(1);
      }
    });
  }
}

const background = createBackground({
  items: () => [...(lastPayload.items || []), ...externalItems()],
  needsUser: () => conflicts.size > 0,
  agentWaiting: () => Boolean(agentServer && agentServer.active()),
  show: () => showWindow(),
  log: writeLog,
});

let reopening = false;

function showWindow() {
  // An unseen Dung on its way out: come back as a normal one.
  if (leaving && !win) {
    if (!reopening) app.relaunch({ args: process.argv.slice(1).filter((arg) => arg !== '--background') });
    reopening = true;
    return;
  }
  background.leave();
  if (app.dock && !app.dock.isVisible()) app.dock.show();
  if (!win || win.isDestroyed()) {
    if (app.isReady()) createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function probeRenderer(script) {
  return win.webContents.executeJavaScript(script);
}

async function runSmokeInstall() {
  const before = await probeRenderer(`(() => ({
    installHidden: document.querySelector('#install-btn').hidden,
    text: document.querySelector('#error-text').textContent,
    addDisabled: document.querySelector('#add-btn').disabled,
  }))()`);
  console.log(`[smoke] offline state ${JSON.stringify(before)}`);

  await probeRenderer(`document.querySelector('#install-btn').click()`);

  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const state = await probeRenderer(`document.querySelector('#status-dot').dataset.state`);
    if (state === 'ready') {
      console.log('[smoke] install recovered engine');
      return;
    }
  }
  throw new Error('install did not bring the engine back');
}


async function runSmokeProbe() {
  const target = process.env.SMOKE_PROBE_URL || 'https://vimeo.com/76979871';
  await probeRenderer(`(() => {
    document.querySelector('#url-input').value = ${JSON.stringify(target)};
    document.querySelector('#add-btn').click();
  })()`);

  // The row must exist before probing finishes.
  await new Promise((resolve) => setTimeout(resolve, 150));
  const during = await probeRenderer(`(() => {
    const row = document.querySelector('.item');
    return row ? { status: row.dataset.status, badge: (row.querySelector('.badge') || {}).textContent } : null;
  })()`);
  console.log(`[smoke] probing ${JSON.stringify(during)}`);
  if (!during || during.status !== 'probing') throw new Error('no immediate waiting state');

  const readRow = () =>
    probeRenderer(`(() => {
      const row = document.querySelector('.item');
      return row ? { status: row.dataset.status, text: row.textContent.trim().slice(0, 160) } : null;
    })()`);

  // The 12s mark is where the row should admit the source is slow.
  await new Promise((resolve) => setTimeout(resolve, 13000));
  const slow = await readRow();
  console.log(`[smoke] after-12s ${JSON.stringify(slow)}`);

  const deadline = Date.now() + 200000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const after = await readRow();
    if (after && (after.status === 'error' || after.status === 'complete')) {
      console.log(`[smoke] probe-result ${JSON.stringify(after).slice(0, 220)}`);
      return;
    }
  }
  throw new Error('probe never settled');
}

async function runSmokeUnsupported() {
  await probeRenderer(`(() => {
    document.querySelector('#url-input').value = 'https://www.youtube.com/watch?v=vDmjw-c_R2k';
    document.querySelector('#add-btn').click();
  })()`);

  await new Promise((resolve) => setTimeout(resolve, 800));

  const state = await probeRenderer(`(() => ({
    hidden: document.querySelector('#modal').hidden,
    heading: document.querySelector('#modal h3').textContent,
    text: document.querySelector('#modal-text').textContent,
    rows: document.querySelectorAll('.item').length,
  }))()`);

  console.log(`[smoke] unsupported ${JSON.stringify(state)}`);
  if (state.hidden) throw new Error('modal did not appear for a YouTube link');
  if (state.rows !== 0) throw new Error('YouTube link was queued anyway');
}

async function runSmokeUpdate() {
  await probeRenderer(`document.querySelector('#settings-btn').click()`);
  await probeRenderer(`document.querySelector('#check-updates').click()`);

  const deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const state = await probeRenderer(`(() => ({
      note: document.querySelector('#update-note').textContent,
      banner: !document.querySelector('#update-banner').hidden,
      text: document.querySelector('#update-text').textContent,
      button: document.querySelector('#update-download').textContent,
    }))()`);
    if (state.note && !/Checking/.test(state.note)) {
      console.log(`[smoke] update ${JSON.stringify(state)}`);
      if (state.banner && process.env.SMOKE_UPDATE_DOWNLOAD === '1') {
        await runSmokeUpdateDownload();
      }
      return;
    }
  }
  throw new Error('update check did not finish');
}

async function runSmokeUpdateDownload() {
  await probeRenderer(`document.querySelector('#update-download').click()`);

  const deadline = Date.now() + 240000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const state = await probeRenderer(`(() => ({
      button: document.querySelector('#update-download').textContent,
      note: document.querySelector('#update-note').textContent,
    }))()`);
    if (state.button === 'Open installer') {
      console.log(`[smoke] update downloaded ${JSON.stringify(state)}`);
      return;
    }
  }
  throw new Error('update download did not finish');
}

async function runShowcase() {
  const scripts = [
    {
      url: 'https://nodejs.org/dist/v22.11.0/node-v22.11.0-darwin-arm64.tar.gz',
      out: 'node-v22.11.0-darwin-arm64.tar.gz',
    },
    {
      url: 'https://nodejs.org/dist/v22.11.0/node-v22.11.0-headers.tar.gz',
      out: 'node-v22.11.0-headers.tar.gz',
    },
  ];

  for (const item of scripts) {
    await probeRenderer(
      `window.api.add([${JSON.stringify(item.url)}], ${JSON.stringify({ out: item.out })})`
    );
  }

  // Wait until at least one transfer is actually moving, then let the UI settle.
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const moving = await probeRenderer(
      `(() => [...document.querySelectorAll('.item[data-status="active"]')].length)()`
    );
    if (moving > 0) break;
  }

  await new Promise((resolve) => setTimeout(resolve, 3500));
}

async function runSmokeDownload() {
  const dir = path.join(app.getPath('temp'), 'aria2-ui-smoke');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const url = process.env.SMOKE_URL || 'https://raw.githubusercontent.com/nodejs/node/main/LICENSE';
  const options = process.env.SMOKE_URL ? { dir } : { dir, out: `smoke-${Date.now()}.txt` };

  const gid = await probeRenderer(
    `window.api.add([${JSON.stringify(url)}], ${JSON.stringify(options)})`
  );
  console.log(`[smoke] queued via ipc -> ${gid}`);

  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const state = await probeRenderer(`(() => {
      const item = document.querySelector('.item');
      const live = document.querySelector('.item .badge.accent');
      return { status: item ? item.dataset.status : 'none', live: Boolean(live) };
    })()`);
    if (state.status === 'complete' && state.live) {
      console.log('[smoke] row rendered as complete');
      return;
    }
    if (state.status === 'error') throw new Error('row rendered as error');
  }
  throw new Error('download did not reach complete in time');
}

/* ---------- yt-dlp jobs ---------- */

const jobs = new Map();
const conflicts = new Map();
const hiddenResults = new Set();
const continues = new Map(); // aria2 gid -> the "sniffing" row it took over from

// A download can change its id: a slow link becomes a real download, a magnet
// becomes its files, a taken name or a retry starts it anew. An AI agent keeps
// the id it was given, so remember where each one went (also after a restart).
let replaced = new Map(); // id -> the id that took over
let forAgent = new Set(); // aria2 gids an agent asked for

function saveIds() {
  writeJson(file('ids.json'), { next: [...replaced].slice(-2000), agent: [...forAgent].slice(-2000) });
}

function replace(from, to) {
  if (from === to || replaced.get(from) === to) return;
  replaced.set(from, to);
  if (forAgent.has(from)) forAgent.add(to);
  saveIds();
}

function markForAgent(gid) {
  forAgent.add(gid);
  saveIds();
}

function currentId(id) {
  let now = id;
  for (let i = 0; i < 20 && replaced.has(now); i += 1) now = replaced.get(now);
  return now;
}

let jobSeq = 0;
let conflictSeq = 0;
let lastPayload = { items: [], global: { downloadSpeed: 0, numActive: 0, numWaiting: 0, numStopped: 0 } };
let lastBroadcast = 0;

const FILE_EXISTS = /exists, but a control file\s*\(\*\.aria2\) does not exist/i;

// aria2 reports "file exists but its *.aria2 control file is gone" as a failed
// download. That is a conflict the user should resolve, not an error to show
// and forget: they can cancel, overwrite, or download alongside the file.
function detectConflicts(items) {
  const present = new Set(items.map((item) => item.gid));

  for (const gid of hiddenResults) {
    if (!present.has(gid)) hiddenResults.delete(gid);
  }
  for (const [id, info] of conflicts) {
    if (info.gid && !present.has(info.gid)) conflicts.delete(id);
  }

  for (const item of items) {
    if (conflicts.has(item.gid) || hiddenResults.has(item.gid)) continue;
    if (Number(item.errorCode) !== 13 || !FILE_EXISTS.test(item.errorMessage || '')) continue;

    const dir = item.dir || settings.dir;
    const target = item.path || (item.name ? path.join(dir, item.name) : '');
    if (!target) continue;

    // The "existing file" is another download still writing it. Never offer
    // Overwrite here. Same link: a true duplicate, drop it quietly. Different
    // link that happens to share the file name: download it alongside.
    // Nor for an agent's download: it was promised that nothing is overwritten.
    const writer = busyWriter(target, item.gid);
    if (writer || forAgent.has(item.gid)) {
      hiddenResults.add(item.gid);
      if (aria) aria.clearResult(item.gid);
      if (item.url && !(writer && item.url === writer.url) && aria) {
        const place = besides({ dir, name: path.basename(target), torrent: item.torrent });
        aria.add([item.url], { ...place, ...(forAgent.has(item.gid) ? asIs(item.torrent) : {}) })
          .then((gid) => replace(item.gid, gid), (err) => writeLog(`[rename] ${err.message}`));
        writeLog(`[rename] ${path.basename(target)} is taken; downloading ${item.url} as ${place.out || place.dir}`);
      } else {
        if (writer) replace(item.gid, writer.gid);
        writeLog(`[duplicate] ${path.basename(target)} is already downloading; dropped ${item.gid}`);
      }
      continue;
    }

    const info = {
      id: item.gid,
      gid: item.gid,
      url: item.url || '',
      name: item.name || path.basename(target),
      path: target,
      dir,
      torrent: Boolean(item.torrent),
    };

    conflicts.set(item.gid, info);
    writeLog(`[conflict] ${info.name} exists at ${target}`);
    send('download:conflict', info);
  }
}

function conflictFromError(message, url, target) {
  const match = String(message || '').match(/File (.+?) exists, but a control file\s*\(\*\.aria2\) does not exist/i);
  if (!match) return null;

  const targetPath = match[1];
  const id = `c:${(conflictSeq += 1)}`;
  const info = {
    id,
    gid: '',
    url,
    name: path.basename(targetPath),
    path: targetPath,
    dir: path.dirname(targetPath) || target.dir || settings.dir,
  };

  conflicts.set(id, info);
  return info;
}

/* Names given to a download that aria2 hasn't started yet: several links of the
   same name can arrive at once, and each needs its own. */
const RESERVED_MS = 30000;
const reserved = new Map(); // path -> since when

const samePath = (target) => (process.platform === 'linux' ? target : target.toLowerCase());

function isTaken(target) {
  // lstat: a link that leads nowhere is taken too, or the file would land there.
  const present = (one) => Boolean(fs.lstatSync(one, { throwIfNoEntry: false }));
  return Date.now() - (reserved.get(samePath(target)) || 0) < RESERVED_MS || present(target) || present(`${target}.aria2`) || isBusyPath(target);
}

/** `name` if it is free in `dir`, else "name (1)" and so on. Kept for the caller. */
function freeName(dir, name, first = 0) {
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let free = `${stem} (${Date.now()})${ext}`;
  for (let i = first; i < 10000; i += 1) {
    const candidate = i ? `${stem} (${i})${ext}` : name;
    if (isTaken(path.join(dir, candidate))) continue;
    free = candidate;
    break;
  }
  for (const [target, at] of reserved) if (Date.now() - at >= RESERVED_MS) reserved.delete(target);
  reserved.set(samePath(path.join(dir, free)), Date.now());
  return free;
}

/** Where a second copy goes. A torrent names its files itself, so it gets a folder. */
function besides({ dir, name, torrent }) {
  const free = freeName(dir, name, 1);
  return torrent ? { dir: path.join(dir, free) } : { dir, out: free };
}

/* For an agent a link is what it looked like when Dung checked it. A server that
   then sends a torrent or a list of links instead gets it saved as a file, and
   doesn't choose more files, or their names. */
const asIs = (torrent) => ({ 'follow-metalink': 'false', ...(torrent ? {} : { 'follow-torrent': 'false' }) });

const STATUS_FOR_ROW = {
  probing: 'probing',
  active: 'active',
  complete: 'complete',
  error: 'error',
};

function externalItems() {
  return [...jobs.values()].map((job) => ({
    gid: job.id,
    status: STATUS_FOR_ROW[job.status] || job.status,
    totalLength: job.total,
    completedLength: Math.round((job.total * job.percent) / 100) || 0,
    downloadSpeed: job.speed,
    connections: 0,
    split: 0,
    maxConnectionPerServer: 0,
    errorCode: job.status === 'error' ? 1 : 0,
    errorMessage: job.error || '',
    dir: job.dir,
    path: job.path || '',
    url: job.url,
    name: job.name,
    extractor: 'yt-dlp',
    slow: Boolean(job.slow),
  }));
}

/* Files can be moved or deleted in Finder/Explorer at any time. Finished
   downloads and history entries carry `missing` so the UI can say so and
   offer Download again instead of an Open button that silently does
   nothing. Results are cached for 2s: broadcasts run every 400ms. */
const existsCache = new Map(); // path -> { at, exists }

function fileExists(target) {
  if (!target) return false;
  const now = Date.now();
  const hit = existsCache.get(target);
  if (hit && now - hit.at < 2000) return hit.exists;
  const exists = fs.existsSync(target);
  existsCache.set(target, { at: now, exists });
  if (existsCache.size > 5000) existsCache.delete(existsCache.keys().next().value);
  return exists;
}

function withPresence(item) {
  if (item.status !== 'complete' || !item.path) return item;
  return { ...item, missing: !fileExists(item.path), ...timingFor(item.gid, item.totalLength) };
}

/* Move to Trash with Undo. Nothing can reliably restore a file from the
   Trash (the OS may rename it there), so Dung hides the item at once and
   only moves the file after TRASH_DELAY; Undo just cancels that. Quitting
   finishes any pending moves first. */
const TRASH_DELAY = 7000;
const pendingTrash = new Map(); // token -> { target, timer }
const hiddenPaths = new Set();
let trashSeq = 0;

async function trashPaths(paths) {
  for (const target of paths) {
    if (target && fs.existsSync(target)) await shell.trashItem(target);
  }
}

async function commitTrash(token) {
  const pending = pendingTrash.get(token);
  if (!pending) return;
  pendingTrash.delete(token);
  clearTimeout(pending.timer);
  const { target } = pending;
  try {
    // aria2's own progress file goes too, if one is left.
    await trashPaths([target, `${target}.aria2`]);
    history = history.filter((entry) => entry.path !== target);
    writeJson(file('history.json'), history);
    for (const item of lastPayload.items || []) {
      if (item.path === target && aria) await aria.clearResult(item.gid);
    }
    writeLog(`[trash] moved ${target} to the Trash`);
  } catch (err) {
    writeLog(`[trash] failed for ${target}: ${err.message}`);
    send('file:trash-failed', { path: target, error: err.message });
  } finally {
    hiddenPaths.delete(target);
    existsCache.delete(target);
    broadcast(true);
  }
}

ipcMain.handle('file:trash', (_event, target) => {
  if (typeof target !== 'string' || !target) return { ok: false };
  const token = `t${(trashSeq += 1)}`;
  hiddenPaths.add(target);
  pendingTrash.set(token, { target, timer: setTimeout(() => commitTrash(token), TRASH_DELAY) });
  broadcast(true);
  return { ok: true, token, delay: TRASH_DELAY };
});

ipcMain.handle('file:untrash', (_event, token) => {
  const pending = pendingTrash.get(token);
  if (!pending) return { ok: false };
  clearTimeout(pending.timer);
  pendingTrash.delete(token);
  hiddenPaths.delete(pending.target);
  broadcast(true);
  return { ok: true };
});

/* Cancelling an unfinished download moves what it left behind to the Trash:
   the partial file and aria2's .aria2 progress file. Only when that progress
   file exists, i.e. Dung really made the partial — a file of the user's that
   merely shares the name (a conflict) is never touched. */
async function trashPartials(item, files) {
  if (!item || !item.path) return;
  const control = `${item.path}.aria2`;
  // Give aria2 a moment to close the file after removing the download.
  await new Promise((resolve) => setTimeout(resolve, 600));
  if (!fs.existsSync(control)) return;
  try {
    // A torrent can share its folder with files that were there before.
    const own = new Set(files.map(samePath));
    const whole = !item.torrent || !hasOthers(item.path, own);
    await trashPaths([...(whole ? [item.path] : files), control]);
    if (!whole) removeEmpty(files.map((one) => path.dirname(one)), item.dir);
    if (madeFolders.has(item.dir)) removeEmpty([item.dir], path.dirname(item.dir));
    writeLog(`[cancel] moved the partial ${path.basename(item.path)} to the Trash`);
  } catch (err) {
    writeLog(`[cancel] could not trash the partial ${item.path}: ${err.message}`);
  }
}

const madeFolders = new Set(); // Dung made them, one for each torrent of an agent

/** Is there anything in `target` that isn't one of `own`? */
function hasOthers(target, own) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isDirectory()) return fs.readdirSync(target).some((name) => hasOthers(path.join(target, name), own));
  return !own.has(samePath(target)) && !/^(?:\.DS_Store|desktop\.ini|Thumbs\.db)$/i.test(path.basename(target));
}

/** Removes `folders` and what is above them, up to `top`, as far as they are empty. */
function removeEmpty(folders, top) {
  for (let folder of new Set(folders)) {
    try {
      for (; folder.length > top.length; folder = path.dirname(folder)) fs.rmdirSync(folder);
    } catch {
      /* not empty, or already gone */
    }
  }
}

// Every download as the window shows it (and an agent sees it).
const isVisible = (item) => !conflicts.has(item.gid) && !hiddenResults.has(item.gid) && !hiddenPaths.has(item.path);
const dressed = (item) => withPresence(continues.has(item.gid) ? { ...item, from: continues.get(item.gid) } : item);
const visibleItems = () => [...(lastPayload.items || []), ...externalItems()].filter(isVisible).map(dressed);

// The window draws a row for each, so it gets what someone could look through.
function rowsToShow() {
  const items = visibleItems();
  const newest = new Set(items.filter((item) => item.status === 'complete' || item.status === 'error').slice(-SHOWN));
  let unfinished = 0;
  return items.filter((item) => newest.has(item) || (item.status !== 'complete' && item.status !== 'error' && (unfinished += 1) <= SHOWN));
}

function broadcast(force = false) {
  const now = Date.now();
  if (!force && now - lastBroadcast < 400) return;
  lastBroadcast = now;

  send('engine:update', {
    items: rowsToShow(),
    global: lastPayload.global,
    history: history
      .filter((entry) => !hiddenPaths.has(entry.path))
      .slice(0, HISTORY_SHOWN)
      .map((entry) => ({ ...entry, missing: !fileExists(entry.path) })),
  });
}

/* Copied links. Only when Dung's window gets focus (never in the background),
   only links that look like downloads (magnet, a file extension, a video
   site Dung handles), each offered once, and not ones already downloading
   or already on disk. Settings can turn it off. */
const offeredLinks = new Set();

function linkName(url) {
  if (/^magnet:/i.test(url)) {
    return torrentLabel(url) || 'a torrent';
  }
  return nameFromUrl(url);
}

/** What a magnet link or the address of a .torrent file calls itself, or ''. */
function torrentLabel(url) {
  if (!/^magnet:/i.test(url)) return lastSegment(url).replace(/\.torrent$/i, '');
  const dn = /[?&]dn=([^&]+)/i.exec(url);
  try {
    return dn ? decodeURIComponent(dn[1].replace(/\+/g, ' ')) : '';
  } catch {
    return '';
  }
}

function checkClipboard() {
  if (settings.suggestClipboard === false || !win || win.isDestroyed()) return;
  let text = '';
  try {
    text = directLink(clipboard.readText());
  } catch {
    return;
  }
  if (!text || text.length > 4096 || /\s/.test(text)) return;
  if (!/^(https?:\/\/|magnet:\?)/i.test(text)) return;
  if (!['direct', 'x', 'extractor'].includes(classify(text))) return;
  const key = sourceKey(text);
  if (offeredLinks.has(key)) return;
  offeredLinks.add(key);
  if (isBusyUrl(text) || alreadyHave(text)) return;
  send('clipboard:link', { url: text, name: linkName(text) });
}

function nameFromUrl(url) {
  try {
    const parsed = new URL(url);
    const last = parsed.pathname.split('/').filter(Boolean).pop();
    return decodeURIComponent(last || parsed.hostname).slice(0, 80);
  } catch {
    return 'download';
  }
}

/**
 * A row appears immediately as "detecting", because probing a URL can take up
 * to twelve seconds and silence would look like a broken button.
 */
function createProbeJob(url, dir = settings.dir) {
  const job = {
    // Unique across launches: finished ones are looked up in History by it.
    id: `yt:${Date.now().toString(36)}-${(jobSeq += 1)}`,
    url,
    name: nameFromUrl(url),
    dir,
    status: 'probing',
    slow: false,
    percent: 0,
    speed: 0,
    total: 0,
    path: '',
    error: '',
    child: null,
    cancelled: false,
  };

  return job;
}

function showJob(job) {
  if (job.cancelled || jobs.has(job.id)) return;
  jobs.set(job.id, job);
  broadcast(true);
}

function ffmpegPath() {
  return findFfmpeg(file('bin'));
}

async function runExtractorJob(job) {
  let binary = findYtDlp(settings.ytdlpPath, file('bin'));
  if (!binary) {
    // First video link: fetch yt-dlp (free, one-time) instead of failing.
    send('engine:log', '[yt-dlp] not installed yet, fetching it once');
    try {
      binary = await installYtDlp();
    } catch (err) {
      throw new Error(`Could not add video support: ${err.message}`);
    }
    if (job.cancelled) return;
  }

  send('engine:log', `[yt-dlp] probing ${job.url}`);

  // Twelve seconds is the point where the UI admits this is taking a while.
  const slowTimer = setTimeout(() => {
    if (job.status !== 'probing') return;
    job.slow = true;
    broadcast(true);
  }, 12000);

  let info;
  try {
    info = await probe(binary, job.url, { ffmpeg: ffmpegPath() });
  } finally {
    clearTimeout(slowTimer);
  }

  if (job.cancelled) return;

  // yt-dlp's generic extractor happily "handles" any URL by treating it as a
  // direct file. That path belongs to aria2, which resumes and is faster.
  if (String(info.extractor || '').toLowerCase() === 'generic') {
    throw new Error('GENERIC_EXTRACTOR');
  }

  const base = safeName([info.uploader, info.id].filter(Boolean).join('-') || info.id, 'video');

  // Only call it audio when yt-dlp says so: a missing vcodec (common for HLS,
  // e.g. Pinterest) means "unknown", not "no picture".
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const audioOnly =
    info.vcodec === 'none' && !formats.some((f) => f.vcodec && f.vcodec !== 'none');
  // The name shown while downloading; the real one comes from yt-dlp below.
  // %(ext)s lets yt-dlp use the true extension; % in the title is escaped.
  const shownExt = ffmpegPath() || !info.ext ? (audioOnly ? 'm4a' : 'mp4') : info.ext;
  const out = `${base}.${shownExt}`;
  const template = `${base.replace(/%/g, '%%')}.%(ext)s`;

  job.name = out;
  job.total = Number(info.filesize || info.filesize_approx || 0);
  job.status = 'active';
  broadcast(true);

  let finalPath = '';
  const recent = [];
  const child = startDownload(binary, {
    url: job.url,
    parts: (info.requested_formats || []).map((part) => Number(part.filesize || part.filesize_approx) || 0),
    dir: job.dir,
    out: template,
    ffmpeg: ffmpegPath(),
    onFile: (filePath) => {
      finalPath = filePath;
    },
    onLog: (line) => {
      recent.push(line);
      if (recent.length > 20) recent.shift();
      send('engine:log', line);
    },
    onProgress: (progress) => {
      job.percent = progress.percent;
      job.speed = progress.speed;
      if (progress.total) job.total = progress.total;
      broadcast();
    },
  });

  job.child = child;
  job.stem = base;

  child.on('close', (code) => {
    job.child = null;
    if (job.cancelled) return;

    const target = [finalPath, path.join(job.dir, out)].find((candidate) => candidate && fs.existsSync(candidate));

    if (code === 0 && target) {
      const name = path.basename(target);
      job.status = 'complete';
      job.percent = 100;
      job.path = target;
      job.name = name;
      job.total = fs.statSync(target).size;
      trackActivity([{ gid: job.id, status: 'complete' }]);
      recordHistory([{ gid: job.id, status: 'complete', path: target, dir: job.dir, name, totalLength: job.total, url: job.url }]);
    } else {
      // Say what yt-dlp said, not just its exit code.
      const said = [...recent].reverse().find((line) => /ERROR|WARNING|no video|not available/i.test(line));
      job.status = 'error';
      job.error = said
        ? said.replace(/^\[yt-dlp\]\s*/, '').replace(/^ERROR:\s*/, '')
        : code === 0
          ? 'The page had no video Dung could save.'
          : `yt-dlp exited with code ${code}`;
      writeLog(`[yt-dlp] failed (code ${code}); last output:\n${recent.join('\n')}`);
    }

    broadcast(true);
  });
}

function cancelJob(id) {
  const job = jobs.get(id);
  if (!job) return false;

  job.cancelled = true;
  if (job.child) job.child.kill('SIGTERM');
  if (job.gid && aria) aria.remove(job.gid).catch(() => {}); // aria2 just took over
  jobs.delete(id);
  broadcast(true);
  // yt-dlp's partials: <name>.part, .ytdl, fragment files. Only once it was
  // started: until then the name is a guess, and other programs have .part files.
  if (job.status !== 'complete' && job.stem) {
    setTimeout(() => {
      let partials = [];
      try {
        partials = fs.readdirSync(job.dir)
          .filter((entry) => entry.startsWith(`${job.stem}.`) && /\.(part|ytdl)$|\.part-Frag\d+/.test(entry))
          .map((entry) => path.join(job.dir, entry));
      } catch {
        /* folder gone */
      }
      trashPaths(partials).catch((err) => writeLog(`[cancel] ${err.message}`));
    }, 800);
  }
  return true;
}

function startEngine() {
  if (aria) {
    const previous = aria;
    aria = null;
    previous.shutdown().catch(() => {});
  }

  const engine = new Aria2();
  aria = engine;
  lastStatus = { ok: false, error: 'starting engine…', info: engine.info() };

  engine.on('update', (payload) => {
    if (aria !== engine) return;
    lastPayload = payload;
    for (const job of jobs.values()) {
      if (job.gid && (payload.items || []).some((item) => item.gid === job.gid)) jobs.delete(job.id);
    }
    trackActivity([...(payload.items || []), ...externalItems()]);
    // A magnet's info step hands over to the real download.
    for (const item of payload.items || []) if (item.from) replace(item.from, item.gid);
    // Once aria2 reports a link, its real status decides whether it is busy.
    for (const item of payload.items || []) recentAdds.delete(sourceKey(item.url));
    recordHistory(payload.items);
    inspectDownloads(payload.items);
    detectConflicts(payload.items);
    broadcast(true);
  });

  engine.on('log', (line) => {
    writeLog(line);
    if (aria === engine) send('engine:log', line);
  });

  engine.on('exit', (info) => {
    if (aria !== engine || quitting) return;

    aria = null;
    lastStatus = {
      ok: false,
      error: `aria2c exited unexpectedly (code ${info.code})`,
      info: engine.info(),
    };
    send('engine:status', lastStatus);

    // One automatic recovery attempt; a missing binary fails in start() instead.
    if (engineRestarts < 2) {
      engineRestarts += 1;
      setTimeout(() => {
        if (!quitting && !aria) startEngine();
      }, 1500);
    }
  });

  return engine
    .start({ ...settings, dir: settings.dir, sessionFile: file('aria2.session'), dhtDir: file('dht') })
    .then((info) => {
      engineRestarts = 0;
      if (aria === engine) {
        lastStatus = { ok: true, info };
        send('engine:status', lastStatus);
      }
      return info;
    })
    .catch((err) => {
      if (aria === engine) {
        lastStatus = { ok: false, error: err.message, info: engine.info() };
        send('engine:status', lastStatus);
      }
      return null;
    });
}

/* Active download time per download, for the average speed in History.
   Only time spent actually downloading counts: pauses and waiting in line
   don't. Sampled on every engine update (~0.7s); the interval that ends in
   a finish still counts. */
const activity = new Map(); // gid -> { activeMs, last }

function trackActivity(items) {
  const now = Date.now();
  for (const item of items) {
    const entry = activity.get(item.gid) || { activeMs: 0, last: 0 };
    if (entry.last) entry.activeMs += Math.min(now - entry.last, 5000);
    entry.last = item.status === 'active' ? now : 0;
    activity.set(item.gid, entry);
  }
  if (activity.size > 10000) activity.delete(activity.keys().next().value);
}

function timingFor(gid, size) {
  const activeMs = (activity.get(gid) || {}).activeMs || 0;
  // Under a second is too short to say anything meaningful about speed.
  return activeMs >= 1000 ? { activeMs, avgSpeed: Math.round(size / (activeMs / 1000)) } : { activeMs };
}

const SHOWN = 200; // rows in the window, of each kind
const HISTORY_SHOWN = 100;
const HISTORY_KEPT = 1000; // an agent may ask for an older one by its id
const recorded = new Set(); // gids: aria2 lists a finished download until Dung quits

function recordHistory(items) {
  let changed = false;
  for (const item of items) {
    if (item.status !== 'complete' || !item.path || recorded.has(item.gid)) continue;
    recorded.add(item.gid);
    const entry = history.find((one) => one.path === item.path);
    if (entry) {
      // The same file once more. Its new id leads here too.
      if (!(entry.gids || []).includes(item.gid)) {
        entry.gids = [item.gid, ...(entry.gids || [])].slice(0, 5);
        changed = true;
      }
      continue;
    }
    history.unshift({
      gids: [item.gid],
      id: `h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      name: item.name,
      path: item.path,
      dir: item.dir,
      size: item.totalLength,
      url: item.url || '',
      finishedAt: Date.now(),
      ...timingFor(item.gid, item.totalLength),
    });
    changed = true;
  }
  if (changed) {
    history = history.slice(0, HISTORY_KEPT);
    writeJson(file('history.json'), history);
  }
}

function inspectDownloads(items) {
  // hdiutil is macOS-only; Windows has no equivalent for .dmg images.
  if (process.platform !== 'darwin' || !settings.verifyDmg) return;

  for (const item of items) {
    if (item.status !== 'complete' || !item.path) continue;
    if (!item.path.toLowerCase().endsWith('.dmg')) continue;
    if (verified.has(item.gid) || verifying.has(item.gid)) continue;

    verifying.add(item.gid);
    verifyDiskImage(item)
      .then((result) => {
        verified.add(item.gid);
        send('verify:result', { gid: item.gid, path: item.path, ...result });
      })
      .finally(() => verifying.delete(item.gid));
  }
}

function verifyDiskImage(item) {
  return new Promise((resolve) => {
    const child = spawn('hdiutil', ['verify', item.path]);
    let output = '';

    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.on('error', (err) => resolve({ ok: false, detail: err.message }));
    child.on('close', (code) => {
      const corrupt = /INVALID|corrupted|checksum failed/i.test(output);
      if (code === 0 && !corrupt) {
        resolve({ ok: true, detail: 'Checksum verified' });
      } else {
        resolve({ ok: false, detail: corrupt ? 'Image data corrupted - re-download' : `hdiutil exited ${code}` });
      }
    });
  });
}

let installing = false;

ipcMain.handle('engine:install', async () => {
  if (installing) return { ok: false, error: 'An install is already running' };

  installing = true;
  try {
    const result = await installAria2({
      destDir: file('bin'),
      onLog: (line) => send('engine:log', line),
    });

    if (!result.ok) return result;

    const binary = result.binary || findAria2(settings.aria2Path);
    if (!binary) return { ok: false, error: 'aria2c still not found after install' };

    if (settings.aria2Path !== binary) {
      settings.aria2Path = binary;
      writeJson(file('settings.json'), settings);
    }

    await startEngine();
    return { ok: true, binary };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    installing = false;
  }
});

// "Try again" after the downloader crashed: start a fresh aria2c. Resolves
// once it is up (or has failed again); status also arrives via engine:status.
ipcMain.handle('engine:restart', async () => {
  engineRestarts = 0;
  const info = await startEngine();
  return info ? { ok: true } : { ok: false, error: lastStatus.error };
});

// One shared download, so two video links pasted together fetch yt-dlp once.
let ytdlpInstall = null;
function installYtDlp() {
  if (ytdlpInstall) return ytdlpInstall;
  ytdlpInstall = (async () => {
    const dest = path.join(file('bin'), process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    send('engine:log', `[yt-dlp] downloading ${ytdlpDownloadUrl()}`);
    await downloadFile(ytdlpDownloadUrl(), dest, {
      onProgress: (received) => {
        if (received % (10 * 1048576) < 65536) send('engine:log', `[yt-dlp] ${(received / 1048576).toFixed(1)} MB`);
      },
    });
    if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);
    settings.ytdlpPath = dest;
    writeJson(file('settings.json'), settings);
    return dest;
  })().finally(() => {
    ytdlpInstall = null;
  });
  return ytdlpInstall;
}

ipcMain.handle('extractor:install', async () => {
  try {
    return { ok: true, binary: await installYtDlp() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('shell:external', (_event, url) => {
  if (typeof url !== 'string' || !/^https:\/\//i.test(url)) return false;
  shell.openExternal(url);
  return true;
});

/* ---------- updates ----------
   One state, pushed to the window on every change (banner and Settings both
   render it). A found update downloads in the background straight away;
   when it is ready the user gets a single "Restart to update". */

let updateState = { status: 'idle', download: { phase: 'idle' } };

function publishUpdate(patch = {}) {
  updateState = { ...updateState, ...patch };
  send('update:status', updateState);
}

function setDownload(patch) {
  publishUpdate({ download: { ...updateState.download, ...patch } });
}

async function runUpdateCheck({ manual = false } = {}) {
  publishUpdate({ status: 'checking', manual });

  try {
    const result = await checkForUpdates({ currentVersion: app.getVersion() });
    publishUpdate({ status: 'done', manual, error: '', ...result });
  } catch (err) {
    // Keep what a previous check found: a failed re-check (rate limit, flaky
    // network) must not take an update away from a visible banner.
    publishUpdate({ status: 'error', manual, error: err.message, currentVersion: app.getVersion() });
  }

  if (updateState.updateAvailable) startUpdateDownload().catch(() => {});
  return updateState;
}

async function startUpdateDownload() {
  const version = updateState.latestVersion;
  const current = updateState.download;
  if (current.version === version && ['downloading', 'ready', 'applying'].includes(current.phase)) return;

  const asset = pickAsset(updateState.assets);
  if (!asset) {
    setDownload({ phase: 'failed', version, error: `No installer published for ${process.platform}` });
    return;
  }

  // Keep update installers out of the user's Downloads folder.
  const dir = file('updates');
  fs.mkdirSync(dir, { recursive: true });
  for (const old of fs.readdirSync(dir)) if (old !== asset.name) fs.rmSync(path.join(dir, old), { force: true, recursive: true });
  const destination = path.join(dir, asset.name);

  if (fs.existsSync(destination) && asset.size && fs.statSync(destination).size === asset.size) {
    setDownload({ phase: 'ready', version, path: destination, percent: 100, error: '' });
    return;
  }

  setDownload({ phase: 'downloading', version, percent: 0, error: '', path: '' });
  try {
    let lastSent = 0;
    const result = await downloadFile(asset.url, destination, {
      onProgress: (received, total) => {
        const now = Date.now();
        if (now - lastSent < 400) return;
        lastSent = now;
        setDownload({ percent: total ? Math.round((received / total) * 100) : 0 });
      },
    });
    setDownload({ phase: 'ready', path: result.path, percent: 100 });
  } catch (err) {
    writeLog(`[update] download failed: ${err.message}`);
    setDownload({ phase: 'failed', error: err.message });
  }
}

ipcMain.handle('update:check', () => runUpdateCheck({ manual: true }));

// Retry after a failed background download.
ipcMain.handle('update:download', async () => {
  if (!updateState.updateAvailable) return { ok: false, error: 'No update available' };
  await startUpdateDownload();
  return { ok: updateState.download.phase === 'ready', error: updateState.download.error };
});

// "Restart to update": install over ourselves and reopen. If this platform or
// install cannot do that, open the installer (macOS DMG / Windows setup) so
// it is still one more click, never a hunt.
ipcMain.handle('update:apply', async () => {
  const { path: installer, phase } = updateState.download;
  if (phase !== 'ready' || !installer) return { ok: false, error: 'The update has not finished downloading yet.' };

  // The downloaded installer was deleted (or cleaned up) since: fetch it again.
  if (!fs.existsSync(installer)) {
    writeLog('[update] installer missing; downloading it again');
    setDownload({ phase: 'idle', version: '' });
    startUpdateDownload().catch(() => {});
    return { ok: false, redownloading: true };
  }

  let plan;
  try {
    plan = await prepareUpdate(installer, { isPackaged: app.isPackaged });
  } catch (err) {
    plan = { ok: false, reason: err.message };
  }

  if (!plan.ok) {
    writeLog(`[update] in-place install not possible (${plan.reason}); opening the installer`);
    if (plan.reason === 'portable') return { ok: false, manual: true, pageUrl: updateState.pageUrl };
    await shell.openPath(installer);
    return { ok: false, opened: true };
  }

  setDownload({ phase: 'applying' });
  writeLog(`[update] installing ${path.basename(installer)} and restarting`);
  writeJson(file(UPDATING), Date.now()); // agents wait instead of starting the old Dung again
  launchDetached(plan);
  setTimeout(() => app.quit(), 300);
  return { ok: true };
});

ipcMain.handle('update:open', async () => {
  if (!updateState.download.path) return false;
  await shell.openPath(updateState.download.path);
  return true;
});

ipcMain.handle('update:reveal', () => {
  if (!updateState.download.path) return false;
  shell.showItemInFolder(updateState.download.path);
  return true;
});

ipcMain.handle('state:get', () => ({
  settings,
  history,
  platform: process.platform,
  version: app.getVersion(),
  update: updateState,
  engine: aria ? aria.info() : { running: false },
  status: lastStatus,
}));

/* Helper locations (Settings → Advanced). An empty field means auto-detect;
   people paste paths in many shapes ("~/bin/x", '"/a b/x"', "/a\\ b/x"),
   so normalise before checking, and refuse a path that cannot be run instead
   of silently ignoring it. */
function normalizeToolPath(value) {
  let text = String(value || '').trim().replace(/^(['"])(.*)\1$/, '$2');
  if (process.platform !== 'win32') text = text.replace(/\\ /g, ' ');
  if (text === '~' || text.startsWith('~/')) text = path.join(app.getPath('home'), text.slice(1));
  return text;
}

function runnable(candidate) {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function toolStatus() {
  const bundled = path.join(process.resourcesPath || '', 'bin');
  const describe = (custom, found) => ({
    custom,
    customOk: !custom || runnable(custom),
    path: found || '',
    bundled: Boolean(found && path.dirname(found) === bundled),
    fetched: Boolean(found && path.dirname(found) === file('bin')),
  });
  return {
    aria2: describe(settings.aria2Path, (aria && aria.binary) || findAria2(settings.aria2Path)),
    ytdlp: describe(settings.ytdlpPath, findYtDlp(settings.ytdlpPath, file('bin'))),
  };
}

ipcMain.handle('tools:status', () => toolStatus());

ipcMain.handle('settings:update', (_event, patch) => updateSettings(patch));

async function updateSettings(patch) {
  for (const key of ['aria2Path', 'ytdlpPath']) {
    if (!(key in patch)) continue;
    patch[key] = normalizeToolPath(patch[key]);
    if (patch[key] && !runnable(patch[key])) {
      throw new Error(`Can't run ${patch[key]}. Pick the program file itself, or leave it empty to auto-detect.`);
    }
  }
  // aria2 rejects anything but bytes or a K/M/G suffix; never store junk.
  if ('globalLimit' in patch) {
    if (!/^\d{1,9}[KMG]?$/i.test(String(patch.globalLimit || '0'))) throw new Error('Speed limit must look like 500K or 5M.');
    patch.globalLimit = limitFor(patch.globalLimit);
  }
  const previous = settings;
  settings = { ...settings, ...patch };
  if (!settings.dir) settings.dir = app.getPath('downloads');
  writeJson(file('settings.json'), settings);

  // Changing the binary requires a relaunch; everything else can be applied
  // live through aria2.changeGlobalOption, so active downloads survive.
  if ('aria2Path' in patch && patch.aria2Path !== previous.aria2Path) {
    await startEngine();
    return settings;
  }

  if (patch.publicTrackers) publicTrackerList().catch(() => {});

  if (aria) {
    aria.defaultSplit = settings.split;
    aria.defaultConnections = settings.connections;
  }

  if (aria && aria.running) {
    const options = {};
    if ('connections' in patch) options['max-connection-per-server'] = String(settings.connections);
    if ('split' in patch) options.split = String(settings.split);
    if ('globalLimit' in patch) options['max-overall-download-limit'] = String(settings.globalLimit || '0');
    if ('dir' in patch) options.dir = settings.dir;

    if (Object.keys(options).length) {
      try {
        await aria.rpc('aria2.changeGlobalOption', [options]);
      } catch (err) {
        send('engine:log', `changeGlobalOption failed: ${err.message}`);
      }
    }
  }

  return settings;
}

/* ---------- public trackers (opt-in) ---------- */

// Read from the small cache file each time (refreshed online every few days).
// Note: aria2 treats extra trackers as a fallback list after the magnet's own
// (BEP 12): it announces to the first one that answers. So these mostly help
// magnets with no trackers or dead ones, which is the point.
function publicTrackerList() {
  return loadTrackers(file('trackers.json'), { onLog: (line) => send('engine:log', line) });
}

/* ---------- duplicate links ----------
   Pasting the same link again while it is still downloading must not start a
   second copy: aria2 would fail it with "file exists, no control file", which
   used to surface as an Overwrite dialog that could delete the file still
   being written. A link counts as busy while aria2 or a yt-dlp job is working
   on it, and for a few seconds after we hand it over (before the next poll). */

const RUNNING_STATUSES = new Set(['active', 'waiting', 'paused', 'probing']);
const recentAdds = new Map(); // url -> time we queued it
const RECENT_MS = 5000;

// The same torrent can be written as many different magnet links (extra
// trackers, display names, base32 or hex hashes). Compare torrents by their
// info hash; everything else by the exact URL.
function base32ToHex(text) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of text.toUpperCase()) {
    const value = alphabet.indexOf(ch);
    if (value < 0) return '';
    bits += value.toString(2).padStart(5, '0');
  }
  let hex = '';
  for (let i = 0; i + 4 <= bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

function sourceKey(url) {
  const match = /^magnet:\?.*?xt=urn:btih:([a-z0-9]+)/i.exec(String(url || ''));
  if (!match) return url;
  const hash = match[1].length === 32 ? base32ToHex(match[1]) : match[1].toLowerCase();
  return `btih:${hash}`;
}

const sameSource = (a, b) => Boolean(a) && Boolean(b) && sourceKey(a) === sourceKey(b);

// Links whose server is being asked right now (can outlast RECENT_MS).
const checking = new Set();

function isBusyUrl(url) {
  if (checking.has(sourceKey(url))) return true;
  const at = recentAdds.get(sourceKey(url));
  if (at && Date.now() - at < RECENT_MS) return true;
  if ((lastPayload.items || []).some((item) => sameSource(item.url, url) && RUNNING_STATUSES.has(item.status))) return true;
  for (const job of jobs.values()) {
    if (sameSource(job.url, url) && RUNNING_STATUSES.has(job.status)) return true;
  }
  return false;
}

// The link was downloaded before and the file is still on disk: say so
// instead of quietly "finishing" a second copy (aria2 --continue sees the
// complete file and reports done instantly).
function alreadyHave(url) {
  const candidates = [
    ...(lastPayload.items || []).filter((item) => sameSource(item.url, url) && item.status === 'complete'),
    ...history.filter((entry) => sameSource(entry.url, url)),
  ];
  for (const hit of candidates) {
    if (hit.path && fs.existsSync(hit.path)) return { url, name: hit.name || path.basename(hit.path), path: hit.path };
  }
  return null;
}

function busyWriter(target, exceptGid) {
  if (!target) return null;
  return (
    (lastPayload.items || []).find(
      (item) => item.gid !== exceptGid && samePath(item.path) === samePath(target) && RUNNING_STATUSES.has(item.status)
    ) || null
  );
}

const isBusyPath = (target, exceptGid) => Boolean(busyWriter(target, exceptGid));

ipcMain.handle('download:add', async (event, payload) => {
  const claimed = [];
  try {
    return await addDownloads(payload, claimed);
  } catch (err) {
    // A failed add must not leave its links marked busy, or a retry would be
    // turned away as "already rolling".
    for (const url of claimed) recentAdds.delete(url);
    throw err;
  }
});

async function addDownloads({ urls: pasted, options: rawOptions }, claimed) {
  if (!aria || !aria.running) throw new Error('Dung is still waking up. Try again in a moment.');

  const urls = pasted.map(directLink);
  if (urls.some((url) => /^thunder:/i.test(url))) {
    throw new Error('That Thunder link can’t be read. Copy the normal https:// link instead.');
  }

  // Files on their way to the Trash go now: otherwise Dung would say "you
  // already have it" about a file the user just threw away.
  for (const token of [...pendingTrash.keys()]) await commitTrash(token);

  // `again`: the user asked for a second copy of a file they already have.
  // `agent`: an AI agent asked, so no questions: a taken name gets a new one.
  // `inPlace`: a failed torrent once more, in the folder it already has.
  // They are ours, not aria2 options, so keep them out of what aria2 receives.
  const { again = false, agent = false, inPlace = false, ...options } = rawOptions || {};
  const result = { gids: [], jobs: [], skipped: [], duplicates: [], already: [], pages: [], conflicts: [] };

  const claim = (url) => {
    recentAdds.set(sourceKey(url), Date.now());
    claimed.push(sourceKey(url));
  };
  const release = (url) => recentAdds.delete(sourceKey(url));

  // Decide about duplicates first, in one go: from here on every link runs by
  // itself, so a slow server never holds up the others.
  const runs = [];
  for (const url of new Set(urls)) {
    if (isBusyUrl(url)) {
      result.duplicates.push(url);
      continue;
    }
    const have = alreadyHave(url);
    if (have && !again) {
      result.already.push(have);
      continue;
    }
    const kind = classify(url);
    if (kind === 'youtube') {
      result.skipped.push(url); // declined, not downloading
      continue;
    }
    claim(url);
    runs.push({ url, kind, copyOf: have ? have.name : '', job: createProbeJob(url, options.dir) });
  }

  // Where a download goes. options.out is a retry: it carries on with its file.
  function placeFor({ url, name, own, torrent, copyOf }) {
    const dir = options.dir || settings.dir;
    if (agent) {
      // Dung decides the name, not the server when aria2 asks it: no hidden
      // files, nothing overwritten. A torrent brings names of its own, so it
      // gets a folder of its own.
      if (torrent && inPlace) return { dir, ...asIs(true) };
      if (torrent) {
        const folder = path.join(dir, freeName(dir, tidyName(torrentLabel(url))));
        madeFolders.add(folder);
        return { dir: folder, ...asIs(true) };
      }
      return { dir, out: options.out || freeName(dir, tidyName(name || own)), ...asIs(false) };
    }
    if (options.out) return { dir, out: options.out };
    // A second copy never overwrites: it lands next to the first.
    if (copyOf) return torrent ? { dir: path.join(dir, freeName(dir, copyOf)) } : { dir, out: freeName(dir, copyOf) };
    // aria2 would take "a.zip.aria2" for its notes on a.zip.
    if (/\.aria2$/i.test(name || own)) return { dir, out: tidyName(name || own) };
    return name ? { dir, out: name } : { dir };
  }

  async function queue({ url, name, own, torrent, copyOf, job }) {
    const target = { ...options, ...placeFor({ url, name, own, torrent, copyOf }) };
    // Public trackers (opt-in) for magnet links only: private-tracker torrents
    // come as .torrent files and must never be announced to public trackers.
    if (settings.publicTrackers && /^magnet:/i.test(url)) {
      const trackers = await publicTrackerList();
      if (trackers.length) {
        target['bt-tracker'] = trackers.join(',');
        send('engine:log', `[trackers] adding ${trackers.length} public trackers to a magnet link`);
      }
    }

    try {
      const gid = await requireEngine().add([url], target);
      result.gids.push(gid);
      if (agent) markForAgent(gid);
      // Its "sniffing" row (slow servers only) stays until aria2 reports the
      // download, so the screen never blinks empty in between.
      if (job && jobs.has(job.id)) {
        job.gid = gid;
        continues.set(gid, job.id);
        replace(job.id, gid);
        setTimeout(() => {
          if (jobs.delete(job.id)) broadcast(true);
        }, 5000);
      }
      refreshNow();
    } catch (err) {
      if (job) jobs.delete(job.id);
      const conflict = conflictFromError(err.message, url, target);
      if (!conflict) throw err;
      if (agent) {
        const copy = await resolveConflict({ id: conflict.id, action: 'keep-both' }, { agent });
        markForAgent(copy.gid);
        result.gids.push(copy.gid);
        return;
      }
      result.conflicts.push(conflict);
    }
  }

  // Most servers answer at once; a row only appears for the slow ones, so a
  // normal download doesn't flash "sniffing" first.
  async function ask(job, question) {
    const key = sourceKey(job.url);
    const rowTimer = setTimeout(() => showJob(job), 500);
    checking.add(key);
    try {
      return await question();
    } finally {
      checking.delete(key);
      clearTimeout(rowTimer);
    }
  }

  async function run({ url, kind, copyOf, job }) {
    if (kind === 'direct' && !/^https?:/i.test(url)) {
      const own = lastSegment(url);
      return queue({ url, own, torrent: /^magnet:/i.test(url) || /\.torrent$/i.test(own), copyOf });
    }

    if (kind === 'x') {
      const post = await ask(job, () => resolveX(url, (line) => send('engine:log', line)));
      if (job.cancelled) return release(url);
      for (const [index, item] of post.items.entries()) {
        // The same video can be in several posts.
        if (isBusyUrl(item.url)) {
          result.duplicates.push(item.url);
          if (!index && jobs.delete(job.id)) broadcast(true);
          continue;
        }
        claim(item.url);
        await queue({ url: item.url, name: item.out, job: index ? null : job });
      }
      return undefined;
    }

    if (kind === 'direct' || kind === 'check') {
      const seen = await ask(job, () => peek(url));
      if (job.cancelled) return release(url);
      claim(url); // asking can outlast the first claim
      if (!seen.page) return queue({ url, ...seen, copyOf, job });

      // A web page. Try the video helper only if it is already here: never
      // fetch it on a guess.
      send('engine:log', `[route] ${url} is a web page`);
      if (!findYtDlp(settings.ytdlpPath, file('bin'))) {
        jobs.delete(job.id);
        broadcast(true);
        release(url);
        result.pages.push({ url, tryVideo: true });
        return undefined;
      }
    }

    showJob(job); // right away: probing can take a while
    try {
      await runExtractorJob(job);
      result.jobs.push(job.id);
    } catch (err) {
      const noVideo = kind !== 'extractor' && /unsupported url|no suitable extractor|GENERIC_EXTRACTOR/i.test(err.message);
      if (!noVideo) throw err;
      // Saving the page's HTML is never what was meant.
      jobs.delete(job.id);
      broadcast(true);
      release(url);
      result.pages.push({ url, tryVideo: false });
    }
    return undefined;
  }

  // One link's trouble is its own: it gets a row that says why. Only a lone
  // link aria2 refuses outright is reported as an error, and goes back into
  // the paste box.
  await Promise.all(runs.map((link) => run(link).catch((err) => {
    release(link.url);
    const { job } = link;
    if (job.cancelled) return;
    if (runs.length === 1 && ['direct', 'check'].includes(link.kind) && !jobs.has(job.id)) throw err;
    job.status = 'error';
    job.error = err.message;
    showJob(job);
    broadcast(true);
    result.jobs.push(job.id);
  })));

  for (const [url, at] of recentAdds) {
    if (Date.now() - at > RECENT_MS) recentAdds.delete(url);
  }
  return result;
}

ipcMain.handle('download:resolve', (_event, answer) => resolveConflict(answer));

async function resolveConflict({ id, action }, { agent = false } = {}) {
  const info = conflicts.get(id);
  if (!info) throw new Error('This download conflict is no longer pending');
  if (!aria || !aria.running) throw new Error('Download engine is not running');

  conflicts.delete(id);
  if (info.gid) {
    hiddenResults.add(info.gid);
    await aria.clearResult(info.gid);
  }

  if (action === 'cancel') return { ok: true };
  if (!info.url) throw new Error('Cannot retry this download: its source URL is missing');

  if (action === 'keep-both') {
    const place = besides(info);
    const newGid = await aria.add([info.url], { ...place, ...(agent ? asIs(info.torrent) : {}) });
    if (info.gid) replace(info.gid, newGid);
    return { ok: true, gid: newGid, name: place.out || path.basename(place.dir) };
  }

  if (action === 'overwrite') {
    if (isBusyPath(info.path)) {
      throw new Error(`${info.name} is still downloading. Wait for it to finish, or cancel it first.`);
    }
    try {
      fs.rmSync(info.path, { force: true });
      fs.rmSync(`${info.path}.aria2`, { force: true });
    } catch (err) {
      throw new Error(`Could not overwrite ${info.name}: ${err.message}`);
    }

    const newGid = await aria.add([info.url], { dir: info.dir, out: info.name });
    if (info.gid) replace(info.gid, newGid);
    return { ok: true, gid: newGid };
  }

  throw new Error(`Unknown conflict action: ${action}`);
}

// Buttons can be clicked while the downloader restarts; say so plainly
// instead of throwing "cannot read properties of null".
function requireEngine() {
  if (!aria || !aria.running) throw new Error('Dung is still waking up. Try again in a moment.');
  return aria;
}

// Show the result of a click now, not at the next poll.
function refreshNow() {
  if (aria) aria.refresh().catch(() => {});
}

ipcMain.handle('download:pause', async (_event, gid) => {
  await requireEngine().pause(gid);
  refreshNow();
});

ipcMain.handle('download:resume', async (_event, gid) => {
  await requireEngine().resume(gid);
  refreshNow();
});

// A failed download, once more: same link, same file name, so aria2 carries on
// from the part it already has.
ipcMain.handle('download:retry', (_event, gid) => retryDownload(gid));

async function retryDownload(gid, { agent = false } = {}) {
  if (hiddenResults.has(gid)) return null; // a double click: already on it
  const failed = jobs.get(gid) || (lastPayload.items || []).find((item) => item.gid === gid);
  if (!failed || !failed.url) throw new Error('Dung no longer has this link. Paste it again.');
  const engine = requireEngine();
  if (!jobs.delete(gid)) {
    hiddenResults.add(gid);
    await engine.clearResult(gid);
  }
  recentAdds.delete(sourceKey(failed.url));
  broadcast(true);
  const place = { dir: failed.dir || settings.dir, ...(!failed.torrent && !failed.extractor && failed.path ? { out: path.basename(failed.path) } : {}) };
  const result = await addDownloads({ urls: [failed.url], options: { ...place, again: true, inPlace: Boolean(failed.torrent), agent } }, []);
  const next = [...result.gids, ...result.jobs][0];
  if (next) replace(gid, next);
  return result;
}

ipcMain.handle('download:remove', (_event, gid) => removeDownload(gid));

async function removeDownload(gid) {
  // A cancelled link is free to be pasted again right away.
  const gone = (lastPayload.items || []).find((item) => item.gid === gid);
  if (gone && gone.url) recentAdds.delete(sourceKey(gone.url));
  const job = jobs.get(gid);
  if (job) recentAdds.delete(sourceKey(job.url));

  if (String(gid).startsWith('yt:')) return cancelJob(gid);

  requireEngine();
  const cancelled = gone && gone.status !== 'complete';
  const files = cancelled && gone.torrent ? await aria.files(gid) : [];
  await aria.remove(gid);
  await aria.clearResult(gid);
  verified.delete(gid);
  refreshNow();
  // Cancelling (not removing a finished one): trash the partial it left.
  if (cancelled) trashPartials(gone, files);
  return true;
}

ipcMain.handle('history:forget', (_event, id) => {
  history = history.filter((entry) => entry.id !== id);
  writeJson(file('history.json'), history);
  return history;
});

ipcMain.handle('history:clear', async () => {
  const finished = aria && aria.running ? (await aria.rpc('aria2.tellStopped', [0, 1000])) || [] : [];
  for (const item of finished) {
    try {
      await aria.rpc('aria2.removeDownloadResult', [item.gid]);
    } catch {
      /* already gone */
    }
  }
  for (const job of [...jobs.values()]) {
    if (['complete', 'error'].includes(job.status)) jobs.delete(job.id);
  }
  history = [];
  writeJson(file('history.json'), history);
  refreshNow();
  return true;
});

ipcMain.handle('dialog:dir', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Choose download folder',
    defaultPath: settings.dir,
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

// Open / Show in folder report a file that is no longer there instead of
// failing silently (shell.openPath only returns an error string).
ipcMain.handle('shell:reveal', async (_event, target) => {
  if (!target) return { ok: false };
  existsCache.delete(target);
  if (fileExists(target)) {
    shell.showItemInFolder(target);
    return { ok: true };
  }
  // The file is gone; its folder is the next most useful thing to show.
  const folder = path.dirname(target);
  if (fs.existsSync(folder)) await shell.openPath(folder);
  broadcast(true);
  return { ok: false, missing: true };
});

ipcMain.handle('app:open', async (_event, target) => {
  existsCache.delete(target);
  if (!fileExists(target)) {
    broadcast(true);
    return { ok: false, missing: true };
  }
  const error = await shell.openPath(target);
  return error ? { ok: false, error } : { ok: true };
});

app.whenReady().then(async () => {
  settings = { ...DEFAULTS, ...readJson(file('settings.json'), {}) };
  history = readJson(file('history.json'), []);
  // Windows, before 1.9.0: C:/a/b
  for (const entry of history) if (entry.path) entry.path = path.normalize(entry.path);
  settings.globalLimit = limitFor(settings.globalLimit); // "1G" could be saved before 1.9.0
  const ids = readJson(file('ids.json'), {});
  replaced = new Map(ids.next || []);
  forAgent = new Set(ids.agent || []);
  fs.rmSync(file(UPDATING), { force: true });

  console.log(`[app] ${app.getName()} · userData: ${app.getPath('userData')}`);
  writeLog(`[app] started, version ${app.getVersion()}`);

  process.on('uncaughtException', (err) => writeLog(`[main] uncaught: ${err.stack || err.message}`));

  if (!settings.dir) settings.dir = app.getPath('downloads');

  buildMenu();
  if (BACKGROUND) background.start();
  else createWindow();
  app.on('activate', () => showWindow());
  agentServer.listen();
  await startEngine();
});

// Only once there is a window to show the news in.
let updatesWatched = false;
function watchUpdates() {
  if (updatesWatched) return;
  updatesWatched = true;
  const look = () => runUpdateCheck().catch((err) => console.error('[update] check failed', err.message));
  setTimeout(look, 8000);
  setInterval(look, 6 * 60 * 60 * 1000).unref();
}

/* ---------- AI agents ----------
   The tools an agent can use (src/agent/tools.js), carried out with the same
   functions as the buttons in the window. */

const agentServer = createAgentServer({
  profile: app.getPath('userData'),
  leaving: () => leaving,
  log: writeLog,
  run: createActions({
    places: () => ({ home: app.getPath('home'), downloads: settings.dir }),
    ready: async () => {
      for (let i = 0; i < 150 && !(aria && aria.running && lastStatus.ok); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      if (!aria || !aria.running) throw new Error(`Dung can’t download right now (${lastStatus.error || 'still starting'}). Ask the user to open Dung.`);
      await aria.refresh();
    },
    items: visibleItems,
    find: (gid) => {
      const item = (lastPayload.items || []).find((one) => one.gid === gid) || externalItems().find((one) => one.gid === gid);
      return item && isVisible(item) ? dressed(item) : undefined;
    },
    history: () => history.filter((entry) => !hiddenPaths.has(entry.path)),
    current: currentId,
    running: (link) => {
      const url = directLink(link);
      return visibleItems().find((item) => sameSource(item.url, url) && RUNNING_STATUSES.has(item.status));
    },
    add: async (link, options) => {
      const claimed = [];
      try {
        return await addDownloads({ urls: [link], options: { ...options, agent: true } }, claimed);
      } catch (err) {
        for (const url of claimed) recentAdds.delete(url);
        throw err;
      }
    },
    addVideoSupport: async () => {
      if (!findYtDlp(settings.ytdlpPath, file('bin'))) await installYtDlp();
    },
    retry: (gid) => retryDownload(gid, { agent: true }),
    pause: (gid) => requireEngine().pause(gid),
    resume: (gid) => requireEngine().resume(gid),
    cancel: removeDownload,
    refresh: async () => {
      if (aria) await aria.refresh();
    },
    limit: () => String(settings.globalLimit || '0'),
    setLimit: async (globalLimit) => {
      await updateSettings({ globalLimit });
      send('settings:changed', settings); // the window has its own copy
    },
  }),
});

// Settings → AI agents.
const connector = () => createConnector({
  exe: process.execPath,
  script: path.join(__dirname, '..', 'agent', 'stdio.js'),
  home: app.getPath('home'),
});
ipcMain.handle('agents:list', () => ({ blocked: connector().blocked(), agents: connector().list() }));
ipcMain.handle('agents:connect', (_event, id) => connector().connect(id));
ipcMain.handle('agents:disconnect', (_event, id) => connector().disconnect(id));
ipcMain.handle('agents:copy', (_event, id) => {
  const agent = connector().list().find((one) => one.id === id);
  clipboard.writeText((agent && agent.command) || connector().snippet());
});

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', async (event) => {
  leaving = true;
  agentServer.close();
  // yt-dlp is its own process: left alone it would go on downloading, unseen.
  for (const job of jobs.values()) if (job.child) job.child.kill('SIGTERM');

  // A "Move to Trash" still in its Undo window is done before quitting.
  if (pendingTrash.size) {
    event.preventDefault();
    for (const token of [...pendingTrash.keys()]) await commitTrash(token);
    app.quit();
    return;
  }

  if (!aria) return;

  const instance = aria;
  aria = null;
  quitting = true;

  event.preventDefault();
  await instance.shutdown();
  app.quit();
});
