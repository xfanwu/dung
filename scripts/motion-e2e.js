#!/usr/bin/env node
'use strict';

/**
 * Watches the beetle frame by frame. Loads the real index.html in headless
 * Chromium with a scripted window.api, plays the moments where the beetle used
 * to flash or suddenly run across the track, and checks every painted frame.
 *
 *   node scripts/motion-e2e.js        (needs Playwright, like ui-e2e.js)
 */

const path = require('node:path');
const { chromium } = require('playwright');

const PAGE = `file://${path.resolve(__dirname, '..', 'src', 'renderer', 'index.html')}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function mockApi() {
  const subs = {};
  const sub = (key) => (fn) => { subs[key] = fn; };
  window.__emit = (key, value) => subs[key] && subs[key](value);
  const known = {
    platform: 'darwin',
    getState: () => Promise.resolve({ version: 'test', settings: { dir: '/d' }, history: [], status: { ok: true, info: {} } }),
    toolStatus: () => Promise.resolve({ aria2: { path: '/a' }, ytdlp: { path: '/y' } }),
    agents: () => Promise.resolve({ blocked: '', agents: [] }),
    onUpdate: sub('update'), onStatus: sub('status'),
  };
  window.api = new Proxy(known, {
    get: (target, key) => target[key] || (String(key).startsWith('on') ? sub(key) : () => Promise.resolve({})),
  });

  // One record per painted frame: a message posted from requestAnimationFrame
  // is handled after that frame was painted, so it sees what the user saw.
  window.__frames = [];
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    const mode = document.querySelector('.app') && document.querySelector('.app').dataset.mode;
    const beetles = [...document.querySelectorAll('dung-progress')]
      .filter((bar) => bar.offsetParent && bar._cv && bar._cv.width)
      .map((bar) => {
        const pixels = bar._ctx.getImageData(0, 0, bar._cv.width, bar._cv.height).data;
        let blank = true;
        for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) { blank = false; break; }
        const lane = bar.closest('.lane');
        return { gid: lane ? lane.dataset.gid : bar.dataset.gid || '', lane: Boolean(lane), p: bar._s.p, climbing: bar._s.done > 0, blank };
      });
    window.__frames.push({ t: performance.now(), mode, beetles });
  };
  const raf = window.requestAnimationFrame.bind(window);
  (function watch() { raf(() => { channel.port2.postMessage(0); watch(); }); })();
}

const item = (gid, status, done, extra = {}) => ({
  gid, status, name: `${gid}.bin`, path: `/d/${gid}.bin`, totalLength: 1e6, completedLength: done * 1e4,
  downloadSpeed: status === 'active' ? 1e5 : 0, connections: 4, url: `https://e.com/${gid}`, ...extra,
});

const results = [];
function check(name, ok, detail) {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  — ${detail}` : ''}`);
}

async function scene(browser, name, play) {
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  page.on('pageerror', (err) => check(`${name}: no page error`, false, err.message));
  await page.addInitScript(mockApi);
  await page.goto(PAGE);
  await sleep(300);
  const update = (...items) => page.evaluate((list) => window.__emit('update', { items: list, history: [] }), items);
  const record = () => page.evaluate(() => { window.__frames = []; });
  const frames = () => page.evaluate(() => window.__frames);
  await play({ page, update, record, frames });
  await page.close();
}

const pct = (value) => `${Math.round(value * 100)}%`;
// Positions of one beetle over the recording (the big one when gid is null).
const trail = (frames, gid) => frames.flatMap((f) => f.beetles.filter((b) => (gid ? b.lane && b.gid === gid : !b.lane)).map((b) => b.p));
const range = (list) => (list.length ? `${pct(Math.min(...list))}–${pct(Math.max(...list))}` : 'not shown');

const SCENES = {
  async 'one of two lanes finishes'({ update, record, frames }) {
    await update(item('old', 'active', 60));
    await sleep(100);
    await update(item('old', 'active', 60), item('new', 'active', 90));
    await sleep(1500);
    await record();
    await update(item('old', 'active', 61), item('new', 'complete', 100));
    await sleep(900);
    const p = trail(await frames(), 'old');
    check('a lane keeps its place when another one finishes', p.length > 0 && Math.min(...p) > 0.55, `60% lane moved ${range(p)}`);
  },

  async 'lanes fold back to one'({ page, update, record, frames }) {
    await update(item('a', 'active', 5));
    await sleep(700);
    await update(item('a', 'active', 6), item('b', 'active', 50));
    await sleep(900);
    await update(item('a', 'active', 88), item('b', 'active', 60));
    await sleep(600);
    await record();
    await update(item('a', 'active', 90)); // b was cancelled
    await sleep(3400);
    await update(item('a', 'active', 90));
    await sleep(700);
    const p = trail(await frames(), null);
    check('back from lanes, the big beetle is already where the download is', p.length > 0 && Math.min(...p) > 0.8, `90% download shown ${range(p)}`);
  },

  async 'window hidden for a while'({ page, update, record, frames }) {
    await update(item('a', 'active', 5));
    await sleep(700);
    // A covered window stops painting: hold every animation frame meanwhile.
    await page.evaluate(() => {
      const real = window.requestAnimationFrame;
      const held = [];
      window.requestAnimationFrame = (fn) => held.push(fn);
      window.__wake = () => { window.requestAnimationFrame = real; held.forEach((fn) => real(fn)); };
    });
    await sleep(100);
    await update(item('a', 'active', 85));
    await sleep(2500);
    await record();
    await page.evaluate(() => window.__wake());
    await sleep(500);
    const p = trail(await frames(), null).slice(1);
    check('after being hidden, the beetle is at the real progress', p.length > 0 && Math.min(...p) > 0.8, `85% download shown ${range(p)}`);
  },

  async 'size unknown'({ update, record, frames }) {
    const some = (status, bytes) => item('n', status, 0, { totalLength: status === 'complete' ? bytes : 0, completedLength: bytes });
    await update(some('active', 1e5));
    await sleep(400);
    await update(some('active', 9e5));
    await sleep(900);
    await record();
    await update(some('complete', 1e6));
    await sleep(900);
    const p = trail(await frames(), null);
    const run = p.filter((v) => v > 0.02 && v < 0.98).length;
    check('a download of unknown size does not run 0–100% at the end', run <= 1, `${run} frames of running`);
  },

  async 'magnet: info becomes the real download'({ update, record, frames }) {
    await update(item('meta', 'probing', 0, { totalLength: 0, name: 'Torrent info' }));
    await sleep(700);
    await record();
    await update(item('real', 'active', 1, { from: 'meta' }));
    await sleep(700);
    await update(item('real', 'active', 2, { from: 'meta' }));
    await sleep(700);
    const modes = [...new Set((await frames()).map((f) => f.mode))];
    check('a magnet stays one download, no lanes flashing by', modes.join() === 'active', modes.join(' → '));
  },

  async 'sniffing'({ update, record, frames }) {
    await update(item('s', 'probing', 0, { totalLength: 0 }));
    await sleep(500);
    await record();
    await sleep(6500);
    const list = await frames();
    const climbs = list.some((f) => f.beetles.some((b) => !b.lane && b.climbing));
    check('sniffing never looks like a finished download', !climbs, `position ${range(trail(list, null))}`);
  },

  async 'sniffing, then downloading'({ update, record, frames }) {
    await update(item('v', 'probing', 0, { totalLength: 0, extractor: 'yt-dlp' }));
    await sleep(3500);
    await record();
    await update(item('v', 'active', 1, { extractor: 'yt-dlp' }));
    await sleep(900);
    const p = trail(await frames(), null);
    check('the first bytes do not send the beetle backwards', p.length > 0 && p[0] - Math.min(...p.slice(3)) < 0.1, `1% download shown ${range(p)}`);
  },

  async 'slow link: sniffing becomes the real download'({ update, record, frames }) {
    await update(item('a', 'active', 40), item('yt:1', 'probing', 0, { totalLength: 0 }));
    await sleep(700);
    await record();
    await update(item('a', 'active', 41), item('real', 'active', 2, { from: 'yt:1' }));
    await sleep(700);
    const counts = [...new Set((await frames()).map((f) => f.beetles.length))];
    check('a slow link keeps one lane when its download starts', counts.join() === '2', `lanes: ${counts.join(' → ')}`);
  },

  async 'a lane finishes under the cursor'({ page, update }) {
    const order = () => page.evaluate(() => [...document.querySelectorAll('.lane')].map((lane) => lane.dataset.gid).join());
    await update(item('a', 'active', 60));
    await sleep(700);
    await update(item('a', 'active', 60), item('b', 'active', 90));
    await sleep(900);
    const before = await order();
    await update(item('a', 'active', 61), item('b', 'complete', 100));
    await sleep(300);
    const after = await order();
    check('lanes keep their order when one finishes', before === 'b,a' && before === after, `${before} → ${after}`);
  },

  async 'nearly there'({ update, record, frames }) {
    await update(item('a', 'active', 98));
    await sleep(500);
    await record();
    await update(item('a', 'active', 99.8));
    await sleep(900);
    const climbs = (await frames()).some((f) => f.beetles.some((b) => b.climbing));
    check('99.8% is not celebrated as finished', !climbs);
  },

  async 'switching layouts'({ update, record, frames }) {
    await sleep(200);
    await record();
    await update(item('a', 'active', 30));
    await sleep(700);
    await update(item('a', 'active', 31), item('b', 'active', 20));
    await sleep(700);
    await update(item('a', 'active', 32), item('b', 'active', 21), item('c', 'active', 5));
    await sleep(700);
    const list = await frames();
    const blank = list.filter((f) => f.beetles.some((b) => b.blank)).length;
    check('no empty frame when lanes appear', blank === 0, `${blank} empty of ${list.length}`);
    await record();
    await update(item('a', 'active', 33));
    await sleep(3000);
    await update(item('a', 'active', 34));
    await sleep(800);
    const back = await frames();
    const empty = back.filter((f) => f.beetles.some((b) => b.blank)).length;
    check('no empty frame when lanes fold back to one', back.at(-1).mode === 'active' && empty === 0, `${empty} empty of ${back.length}, now ${back.at(-1).mode}`);
  },
};

(async () => {
  const browser = await chromium.launch();
  // Independent pages, so the scenes can play side by side.
  const names = Object.keys(SCENES);
  for (let i = 0; i < names.length; i += 3) {
    await Promise.all(names.slice(i, i + 3).map((name) => scene(browser, name, SCENES[name])));
  }
  await browser.close();
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
})().catch((err) => { console.error(err); process.exit(1); });
