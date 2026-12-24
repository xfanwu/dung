'use strict';

/**
 * Shared by the real-app tests (app-e2e.js, app-edge-e2e.js): a local server
 * with every kind of difficult answer, an isolated profile, and helpers that
 * drive the window the way a person would.
 */

const { _electron: electron } = require('playwright');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { bencode } = require('./swarm');

const ROOT = path.resolve(__dirname, '..', '..');
const ELECTRON = require('electron'); // path to the binary when required from node

let failures = 0;
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failures += 1;
}

function finish() {
  console.log(`\n${results.length - failures}/${results.length} passed`);
  process.exit(failures ? 1 : 0);
}

/* ---------- local server ---------- */

const SLOW = Buffer.alloc(6 * 1024 * 1024, 7); // ~10s at 640 KB/s
const SMALL = Buffer.alloc(40 * 1024, 3);

// A folder "Photos" with one file in it. Nobody has it, so it never gets anywhere.
const TORRENT = bencode({
  info: {
    name: 'Photos',
    'piece length': 16384,
    pieces: crypto.createHash('sha1').update(SMALL.subarray(0, 9000)).digest(),
    files: [{ length: 9000, path: ['new.jpg'] }],
  },
});

function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const route = url.pathname.split('/')[1];

    if (route === 'missing') {
      res.writeHead(404);
      return res.end('nope');
    }
    if (route === 'flaky' && server.flakyDown) {
      res.writeHead(503);
      return res.end();
    }
    if (route === 'small' || route === 'flaky') {
      res.writeHead(200, { 'Content-Length': SMALL.length });
      return res.end(SMALL);
    }
    if (route === 'torrent') {
      res.writeHead(200, { 'Content-Type': 'application/x-bittorrent', 'Content-Length': TORRENT.length });
      return res.end(TORRENT);
    }
    if (route === 'liar') {
      // One answer for whoever checks the link, another for the downloader.
      const checking = !/aria2/i.test(req.headers['user-agent'] || '');
      const body = url.searchParams.has('torrent') ? TORRENT : SMALL;
      const lie = url.searchParams.has('torrent')
        ? { 'Content-Type': 'application/x-bittorrent' }
        : { 'Content-Disposition': `attachment; filename="${url.searchParams.get('name')}"` };
      res.writeHead(200, { 'Content-Length': body.length, 'Content-Type': 'application/octet-stream', ...(checking ? {} : lie) });
      return res.end(req.method === 'HEAD' ? '' : body);
    }
    if (route === 'busy') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Length': SMALL.length });
        res.end(req.method === 'HEAD' ? '' : SMALL);
      }, 250);
      return undefined;
    }
    if (route === 'stuck') {
      res.writeHead(200, { 'Content-Length': SMALL.length });
      return req.method === 'HEAD' ? res.end() : res.flushHeaders();
    }
    if (route === 'page') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><title>Just a page</title>');
    }
    if (route === 'cdn') {
      // Like Hugging Face: redirects to a nameless address, and the real name
      // is in a header aria2 can't read (trailing semicolon).
      if (url.pathname === '/cdn/get') {
        res.writeHead(302, { Location: '/cdn/5efed6ba104f' });
        return res.end();
      }
      // Like many file hosts: the readable link redirects to a hash, no header.
      if (/\.(zip|mp4)$/.test(url.pathname)) {
        setTimeout(() => {
          res.writeHead(302, { Location: '/small/9f86d081884c7d659a2feaa0c55ad015' });
          res.end();
        }, url.pathname.includes('late') ? 1500 : 0);
        return undefined;
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': SMALL.length,
        'Content-Disposition': `inline; filename*=UTF-8''%E6%A8%A1%E5%9E%8B.weird; filename="model.weird";`,
      });
      return res.end(SMALL);
    }
    if (route === 'nolen') {
      // No Content-Length: size unknown until the end.
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      let sent = 0;
      const timer = setInterval(() => {
        if (sent >= 512 * 1024) {
          clearInterval(timer);
          return res.end();
        }
        res.write(SMALL.subarray(0, 32 * 1024));
        sent += 32 * 1024;
      }, 60);
      req.on('close', () => clearInterval(timer));
      return undefined;
    }

    // slow (default): throttled, honours Range so resume works
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Length': SLOW.length, 'Accept-Ranges': 'bytes' });
      return res.end();
    }
    let start = 0;
    const range = /bytes=(\d+)-/.exec(req.headers.range || '');
    if (range) start = Number(range[1]);
    const body = SLOW.subarray(start);
    res.writeHead(range ? 206 : 200, {
      'Content-Length': body.length,
      'Accept-Ranges': 'bytes',
      ...(range ? { 'Content-Range': `bytes ${start}-${SLOW.length - 1}/${SLOW.length}` } : {}),
    });
    let i = 0;
    const timer = setInterval(() => {
      if (i >= body.length) {
        clearInterval(timer);
        return res.end();
      }
      res.write(body.subarray(i, i + 64 * 1024));
      i += 64 * 1024;
    }, 100);
    req.on('close', () => clearInterval(timer));
    return undefined;
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/* ---------- app harness ---------- */

const envFor = (home) => ({ ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), APPDATA: path.join(home, 'AppData') });
const ARGS = [...(process.platform === 'linux' ? ['--no-sandbox'] : []), ROOT];

async function launch(home) {
  const app = await electron.launch({
    executablePath: ELECTRON,
    args: ARGS,
    env: envFor(home),
  });
  const win = await app.firstWindow();
  win.on('pageerror', (err) => check(`no page errors (${err.message})`, false));
  await win.waitForFunction(() => document.querySelector('#engine-label').textContent === 'ready to roll', null, {
    timeout: 20000,
  });
  return { app, win };
}

// A throwaway home folder: Dung's settings live in it, downloads land in it.
function profile(aria2Path) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dung-e2e-'));
  const dl = path.join(home, 'Downloads');
  fs.mkdirSync(dl);
  const settings = JSON.stringify({ dir: dl, aria2Path, connections: 1, split: 1, verifyDmg: false });
  // userData folder name differs by platform / packaging; write all spellings.
  for (const dir of [
    path.join(home, '.config', 'dung'),
    path.join(home, 'Library', 'Application Support', 'dung'),
    path.join(home, 'AppData', 'dung'),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'settings.json'), settings);
  }
  return { home, dl };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ui(win) {
  const ev = (fn, arg) => win.evaluate(fn, arg);
  return {
    ev,
    paste: (text) =>
      ev((t) => {
        const input = document.querySelector('#url-input');
        input.value = t;
        input.dispatchEvent(new Event('paste'));
      }, text),
    mode: () => ev(() => document.querySelector('.app').dataset.mode),
    items: () => ev(() => window.__items || []),
    banner: () =>
      ev(() => {
        const b = document.querySelector('#error-banner');
        return b.hidden ? null : { text: document.querySelector('#error-text').textContent, note: b.classList.contains('is-note'), reveal: !document.querySelector('#error-reveal').hidden };
      }),
    conflictOpen: () => ev(() => !document.querySelector('#conflict-modal').hidden),
    click: (selector) => ev((s) => document.querySelector(s).click(), selector),
    waitFor: (fn, arg, timeout = 30000) => win.waitForFunction(fn, arg, { timeout }),
    clearAll: async () => {
      await ev(async () => {
        for (const item of window.__items || []) await window.api.remove(item.gid);
        await window.api.clearFinished();
        document.querySelector('#error-banner').hidden = true;
      });
      await sleep(1500);
    },
  };
}

async function exposeItems(win) {
  // Mirror the raw engine payload so checks can look at real state.
  await win.evaluate(() => {
    window.api.onUpdate((payload) => {
      window.__items = payload.items || [];
      window.__lastHistory = payload.history || [];
    });
  });
}

module.exports = { ARGS, ELECTRON, ROOT, SLOW, SMALL, check, envFor, exposeItems, finish, launch, profile, sleep, startServer, ui };
