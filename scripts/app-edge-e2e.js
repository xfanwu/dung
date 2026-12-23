#!/usr/bin/env node
'use strict';

/**
 * The real app again (see app-e2e.js), in the situations people run into by
 * accident: a server that is down for a moment, a second copy of Dung, a file
 * dropped in the wrong place, quitting in the middle of a video…
 *
 *   node scripts/app-edge-e2e.js      (Linux: xvfb-run -a node scripts/app-edge-e2e.js)
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { ARGS, ELECTRON, ROOT, SMALL, check, envFor, exposeItems, finish, launch, profile, sleep, startServer, ui } = require('./lib/app-harness');

const IS_WIN = process.platform === 'win32';
const NAME = IS_WIN ? 'aria2c.exe' : 'aria2c';

async function main() {
  const server = await startServer();
  const base = `http://127.0.0.1:${server.address().port}`;
  const { home, dl } = profile('');
  // Its own copy: app-e2e.js kills aria2 by path to test crash recovery.
  const aria2c = path.join(home, NAME);
  fs.copyFileSync(path.join(ROOT, 'vendor', 'bin', NAME), aria2c);
  fs.chmodSync(aria2c, 0o755);
  for (const dir of [path.join(home, '.config', 'dung'), path.join(home, 'Library', 'Application Support', 'dung'), path.join(home, 'AppData', 'dung')]) {
    const target = path.join(dir, 'settings.json');
    fs.writeFileSync(target, JSON.stringify({ ...JSON.parse(fs.readFileSync(target, 'utf8')), aria2Path: aria2c }));
  }

  const { app, win } = await launch(home);
  await exposeItems(win);
  const u = ui(win);
  const has = (name) => fs.existsSync(path.join(dl, name)) && !fs.existsSync(path.join(dl, `${name}.aria2`));
  const done = (name, timeout = 15000) =>
    u.waitFor((n) => (window.__items || []).some((i) => i.name === n && i.status === 'complete'), name, timeout).then(() => true, () => false);

  // 1. A server that is down for a moment
  server.flakyDown = true;
  await u.paste(`${base}/flaky/later.bin`);
  await u.waitFor(() => document.querySelector('#stage-actions [data-action="retry"]'), null, 20000).catch(() => {});
  const why = await u.ev(() => document.querySelector('#current-meta').textContent);
  check('a busy server is explained in plain words', /server is busy/.test(why), why);
  server.flakyDown = false;
  await u.ev(() => {
    const button = document.querySelector('#stage-actions [data-action="retry"]');
    button.click();
    button.disabled = false;
    button.click(); // an impatient double click
  });
  check('Try again downloads it', (await done('later.bin')) && has('later.bin'));
  await sleep(1000);
  check('...once, however often it is clicked', !has('later (1).bin') && (await u.items()).filter((i) => /later/.test(i.name)).length === 1, JSON.stringify((await u.items()).map((i) => `${i.name}:${i.status}`)));

  // 2. Thrown away, then wanted again before the Undo time is over
  await u.ev((p) => window.api.trash(p), path.join(dl, 'later.bin'));
  await u.paste(`${base}/flaky/later.bin`);
  await sleep(2500);
  const note = await u.banner();
  check('a file on its way to the Trash is not "already there"', !note && has('later.bin'), JSON.stringify(note));
  await sleep(6000);
  check('...and the new copy is not swept away with the old one', has('later.bin'));
  await u.clearAll();

  // 3. A thunder:// link is a normal link in disguise
  await u.paste(`thunder://${Buffer.from(`AA${base}/small/thunder.binZZ`).toString('base64')}`);
  check('a thunder:// link downloads', await done('thunder.bin'));
  await u.paste('thunder://garbage');
  await sleep(500);
  const bad = await u.banner();
  check('...and a broken one is explained', Boolean(bad && /Thunder link can’t be read/.test(bad.text)), JSON.stringify(bad));
  await u.clearAll();

  if (!IS_WIN) {
    await u.ev((p) => window.api.updateSettings({ ytdlpPath: p }), path.join(ROOT, 'scripts', 'fixtures', 'fake-yt-dlp.js'));

    // 4. Picture and sound come as two files: still one trip for the beetle
    await u.ev(() => {
      window.__trip = [];
      const bar = document.querySelector('#progress');
      const sample = () => {
        const item = (window.__items || []).find((i) => /222/.test(i.name));
        if (item) window.__trip.push({ status: item.status, p: bar._s.p });
        window.__trip.length < 3000 && requestAnimationFrame(sample);
      };
      sample();
    });
    await u.paste('https://www.pinterest.com/pin/1222/');
    await u.waitFor(() => (window.__items || []).some((i) => /1222/.test(i.name) && i.status === 'complete'), null, 20000).catch(() => {});
    const trip = (await u.ev(() => window.__trip)).filter((x) => x.status === 'active').map((x) => x.p);
    let farthest = 0;
    const back = Math.max(0, ...trip.map((p) => (farthest = Math.max(farthest, p)) - p));
    check('a video in two parts rolls forward only, once', trip.length > 50 && back < 0.01 && Math.max(...trip) > 0.7, `fell back ${(back * 100).toFixed(0)}%, reached ${(Math.max(...trip) * 100).toFixed(0)}%`);

    // 5. Clear finished clears videos too
    await u.ev(() => window.api.clearFinished());
    await sleep(500);
    check('Clear finished clears videos too', !(await u.items()).length, JSON.stringify((await u.items()).map((i) => i.name)));

    // 6. A slow video link doesn't hold up the file pasted with it
    await u.paste(`https://www.pinterest.com/pin/1333/ ${base}/small/quick.bin`);
    const quick = await done('quick.bin', 3500);
    check('a file does not wait for the video pasted before it', quick && (await u.items()).some((i) => i.status === 'probing'), JSON.stringify((await u.items()).map((i) => `${i.name}:${i.status}`)));
    await u.waitFor(() => (window.__items || []).some((i) => /1333/.test(i.name) && i.status === 'complete'), null, 15000).catch(() => {});
    await u.clearAll();
  }

  // 6b. Each link is on its own: a failing post or a slow server stops nobody
  await u.paste(`https://x.com/nobody/status/1 ${base}/cdn/late.zip ${base}/small/fast.bin`);
  check('a fast link does not wait for the slow ones pasted with it', await done('fast.bin', 1400));
  check('...and the slow one follows', await done('late.zip'));
  const failed = await u.waitFor(() => (window.__items || []).some((i) => i.status === 'error' && /status\/1$/.test(i.url)), null, 35000).then(() => true, () => false);
  check('a post that cannot be read says so in its own row', failed, JSON.stringify((await u.items()).map((i) => `${i.name}:${i.status}:${i.errorMessage}`)));
  await u.clearAll();

  // 7. Nothing may replace the app inside its own window
  const url = win.url();
  await u.ev((target) => { window.location.href = target; }, `file://${path.join(ROOT, 'package.json')}`);
  await sleep(700);
  check('a dropped file cannot replace the app', win.url() === url && (await u.ev(() => Boolean(document.querySelector('#url-input')))), win.url());

  // 8. A second copy would write into the same files
  const second = spawn(ELECTRON, ARGS, { env: envFor(home), stdio: 'ignore' });
  const code = await Promise.race([new Promise((resolve) => second.on('exit', resolve)), sleep(10000).then(() => 'still running')]);
  if (code === 'still running') second.kill();
  check('starting Dung twice keeps one Dung', code === 0, String(code));
  await u.paste(`${base}/small/still-fine.bin`);
  check('...and the first one keeps working', (await done('still-fine.bin')) && fs.statSync(path.join(dl, 'still-fine.bin')).size === SMALL.length);

  // 8b. Closing the window while something downloads hides it and carries on
  const shown = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible()));
  const close = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await u.paste(`${base}/slow/background.bin`);
  await u.waitFor(() => (window.__items || []).some((i) => i.name === 'background.bin' && i.completedLength > 0), null, 10000).catch(() => {});
  await close();
  await sleep(500);
  check('closing the window mid-download hides it', !(await shown()));
  spawn(ELECTRON, ARGS, { env: envFor(home), stdio: 'ignore' });
  await sleep(2500);
  check('...starting Dung again brings it back', await shown());
  await close();
  // A hidden page paints no frames, which waitFor relies on: ask instead.
  const finished = async () => (await u.items()).some((i) => i.name === 'background.bin' && i.status === 'complete');
  for (let i = 0; i < 40 && !(await finished()); i += 1) await sleep(500);
  check('...and the download finishes while hidden', (await finished()) && !(await shown()) && has('background.bin'));

  // 9. Quitting in the middle of a video
  if (!IS_WIN) {
    await u.paste('https://www.pinterest.com/pin/1444/');
    const pidFile = path.join(dl, 'pid');
    for (let i = 0; i < 50 && !fs.existsSync(pidFile); i += 1) await sleep(100);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    const alive = () => {
      try {
        return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
      } catch {
        if (process.platform === 'linux') return false;
      }
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const before = alive();
    await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
    await sleep(3500);
    check('quitting stops a video download too', before && !alive(), `before ${before}, after ${alive()}`);
    if (alive()) process.kill(pid);
  } else {
    await app.close();
  }

  // 10. Hidden and done: Dung leaves by itself; with nothing running, close means quit
  const exits = (electronApp, ms) => Promise.race([new Promise((resolve) => electronApp.process().once('exit', () => resolve(true))), sleep(ms).then(() => false)]);
  process.env.DUNG_QUIT_AFTER_MS = '1000';
  let next = await launch(home);
  await exposeItems(next.win);
  await ui(next.win).paste(`${base}/slow/last.bin`);
  await ui(next.win).waitFor(() => (window.__items || []).some((i) => i.name === 'last.bin' && i.completedLength > 0), null, 10000).catch(() => {});
  let gone = exits(next.app, 25000);
  await next.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  check('hidden Dung quits by itself once everything is done', (await gone) && has('last.bin'));

  // last.bin finished a second before Dung quit
  next = await launch(home);
  await exposeItems(next.win);
  await sleep(2000);
  const leftovers = await ui(next.win).items();
  check('a file that finished just before quitting is not fetched again', !leftovers.length && !(await ui(next.win).conflictOpen()), JSON.stringify(leftovers.map((i) => `${i.name}:${i.status}`)));
  gone = exits(next.app, 6000);
  await next.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close()).catch(() => {});
  check('closing the window with nothing running still quits', await gone);

  server.close();
  finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
