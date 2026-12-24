#!/usr/bin/env node
'use strict';

/**
 * Renderer flow test: loads the real index.html in headless Chromium with a
 * scripted window.api, replays the situations that matter end to end, and
 * checks what the screen shows.
 *
 *   node scripts/ui-e2e.js        (needs Playwright: npm i -D playwright && npx playwright install chromium)
 *
 * Covers: pasting while Dung is waking up, restored results at launch, the
 * finish screen, switching downloads without the beetle rolling backwards,
 * lanes (and keeping them across a History visit), Done, crash recovery,
 * the missing-binary path, and Escape on dialogs.
 */

const { chromium } = require('playwright');
const R = require('node:path').resolve(__dirname, '..');
let failures = 0;
const check = (name, ok, extra='') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`); if (!ok) failures++; };
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 900, height: 620 } });
  p.on('pageerror', e => { console.log('PAGEERROR', e.message); failures++; });
  await p.addInitScript(() => {
    window.__now = 1_000_000; Date.now = () => window.__now;
    const subs = {}; window.__calls = [];
    const sub = (k) => (fn) => { subs[k] = fn; };
    window.__emit = (k, v) => subs[k] && subs[k](v);
    window.api = { platform: 'darwin',
      getState: () => Promise.resolve({ version: '1.5.0', settings: { dir: '/d' }, history: [], status: { ok: false, error: 'starting engine…' } }),
      add: (urls) => { window.__calls.push(['add', urls]); return Promise.resolve({ gids: ['x'] }); },
      remove: (g) => { window.__calls.push(['remove', g]); return Promise.resolve(true); },
      restartEngine: () => { window.__calls.push(['restart']); return Promise.resolve({ ok: true }); },
      installEngine: () => { window.__calls.push(['install']); return Promise.resolve({ ok: false, reason: 'reinstall' }); },
      openExternal: (u) => { window.__calls.push(['external', u]); },
      updateSettings: (patch) => { window.__calls.push(['settings', patch]); return Promise.resolve({ dir: '/d', ...patch }); },
      onUpdate: sub('update'), onStatus: sub('status'), onUpdateStatus: sub('us'), onUpdateProgress: sub('up'),
      onOpenSettings: sub('os'), onView: sub('view'), onConflict: sub('conflict'), onVerify: sub('verify'), onLog: sub('log'),
      onSettings: sub('settings'),
      agents: () => Promise.resolve(window.__agents || { blocked: '', agents: [] }),
      connectAgent: (id) => { window.__calls.push(['connect', id]); return id === 'cursor' ? Promise.reject(new Error("Error invoking remote method 'agents:connect': Error: /x/mcp.json can’t be read as plain JSON")) : Promise.resolve({ id, name: 'Claude Desktop', next: 'Quit Claude and open it again to use Dung.', command: '', connected: true }); },
      disconnectAgent: (id) => { window.__calls.push(['disconnect', id]); return Promise.resolve({ id, name: 'Claude Desktop', next: '', command: '', connected: false }); },
      copyAgentSetup: (id) => { window.__calls.push(['copy', id]); return Promise.resolve(); },
      onClipboardLink: sub('clip'), onTrashFailed: sub('trashfail'),
      trash: (p) => { window.__calls.push(['trash', p]); return Promise.resolve({ ok: true, token: 't1', delay: 7000 }); },
      untrash: (t) => { window.__calls.push(['untrash', t]); return Promise.resolve({ ok: true }); },
    };
    // drop view transitions in this harness so DOM updates are synchronous
    document.startViewTransition = undefined;
  });
  await p.goto('file://' + R + '/src/renderer/index.html');
  await p.waitForTimeout(300);
  const ev = (fn, arg) => p.evaluate(fn, arg);
  const mode = () => ev(() => document.querySelector('.app').dataset.mode);
  const item = (gid, status, done=0, total=100, extra={}) => ({ gid, status, name: gid + '.bin', path: '/d/' + gid + '.bin', totalLength: total, completedLength: done, downloadSpeed: status==='active'?10:0, connections: 4, ...extra });
  const update = (items, advanceMs=0) => ev(([items, ms]) => { window.__now += ms; window.__emit('update', { items, history: [] }); }, [items, advanceMs]);

  // 1. Paste while waking up -> queued, then sent when ready
  await ev(() => { document.querySelector('#url-input').value = 'https://e.com/a.bin'; document.querySelector('#url-input').dispatchEvent(new Event('paste')); });
  await p.waitForTimeout(50);
  check('paste while waking up does not call add', (await ev(() => window.__calls.filter(c=>c[0]==='add').length)) === 0);
  check('no error banner while waking up', await ev(() => document.querySelector('#error-banner').hidden));
  await ev(() => window.__emit('status', { ok: true, info: {} }));
  await p.waitForTimeout(50);
  check('queued link sent once ready', (await ev(() => JSON.stringify(window.__calls.filter(c=>c[0]==='add')))) === '[["add",["https://e.com/a.bin"]]]');

  // 2. Restored finished items at launch are old news
  await update([]);
  check('nothing running -> idle', (await mode()) === 'idle', await mode());
  check('no "+N more" when idle', await ev(() => document.querySelector('#others-link').hidden));

  // 3. One download runs, then finishes; finish screen stays
  await update([item('old1', 'complete', 100), item('old2', 'complete', 100)], 500); // finished long ago
  await update([item('A', 'active', 30), item('old1', 'complete', 100), item('old2', 'complete', 100)], 20000);
  check('one running -> active', (await mode()) === 'active');
  check('shows A', (await ev(() => document.querySelector('#current-name').textContent)) === 'A.bin');
  await update([item('old1', 'complete', 100), item('old2', 'complete', 100), item('A', 'complete', 100)], 500);
  check('A finished -> still active with Open', (await mode()) === 'active' && (await ev(() => !!document.querySelector('#stage-actions [data-action="open"]'))));
  check('finish shows A (not an older item)', (await ev(() => document.querySelector('#current-name').textContent)) === 'A.bin');
  await update([item('old1', 'complete', 100), item('old2', 'complete', 100), item('A', 'complete', 100)], 20000);
  check('finish screen still there after 20s', (await ev(() => document.querySelector('#current-name').textContent)) === 'A.bin');

  // 4. New download replaces it, beetle snaps to 0 instead of rolling back
  await update([item('B', 'active', 5), item('old1', 'complete', 100), item('A', 'complete', 100)], 500);
  check('new download B takes over', (await ev(() => document.querySelector('#current-name').textContent)) === 'B.bin');
  const p0 = await ev(() => document.querySelector('#progress')._s.p);
  check('beetle snapped near 0 (no backwards roll)', p0 < 0.1, `p=${p0.toFixed(2)}`);

  // 5. Second download -> lanes; A (finished 20s ago) not a lane
  await update([item('B', 'active', 20), item('C', 'waiting', 0), item('A', 'complete', 100)], 500);
  check('two running -> lanes', (await mode()) === 'lanes');
  check('lanes are B and C only', (await ev(() => [...document.querySelectorAll('.lane')].map(l=>l.dataset.gid).join())) === 'C,B' || (await ev(() => [...document.querySelectorAll('.lane')].map(l=>l.dataset.gid).join())) === 'B,C', await ev(() => [...document.querySelectorAll('.lane')].map(l=>l.dataset.gid).join()));

  // 6. History and back keeps lane beetles
  await ev(() => { document.querySelector('.lane[data-gid="B"]').__marker = 'same'; });
  await ev(() => document.querySelector('#door-handle').click());
  await update([item('B', 'active', 25), item('C', 'waiting', 0), item('A', 'complete', 100)], 500);
  await ev(() => document.querySelector('#door-handle').click());
  check('lane B is the same element after History', (await ev(() => document.querySelector('.lane[data-gid="B"]').__marker)) === 'same');
  const pB = await ev(() => document.querySelector('.lane[data-gid="B"] dung-progress')._s.p);
  check('lane B started at its real progress, not 0', pB >= 0.19, `p=${pB.toFixed(2)}`);

  // 7. B finishes -> lane lingers, then folds into active(C)
  await update([item('C', 'active', 10), item('B', 'complete', 100), item('A', 'complete', 100)], 500);
  check('B finished: still lanes (B lingers)', (await mode()) === 'lanes');
  await update([item('C', 'active', 40), item('B', 'complete', 100), item('A', 'complete', 100)], 9000);
  check('after linger: single active C', (await mode()) === 'active' && (await ev(() => document.querySelector('#current-name').textContent)) === 'C.bin');

  // 8. Done removes the finished item
  await update([item('C', 'complete', 100), item('B', 'complete', 100), item('A', 'complete', 100)], 500);
  await ev(() => document.querySelector('#stage-actions [data-action="remove"]').click());
  await p.waitForTimeout(30);
  check('Done calls remove(C)', (await ev(() => JSON.stringify(window.__calls.at(-1)))) === '["remove","C"]');
  await update([item('B', 'complete', 100), item('A', 'complete', 100)], 500);
  check('after Done: falls back to B (most recent other finish)', (await ev(() => document.querySelector('#current-name').textContent)) === 'B.bin');

  // 9. Crash -> Try again restarts (not reinstall)
  await ev(() => window.__emit('status', { ok: false, error: 'aria2c exited unexpectedly (code 1)' }));
  check('crash shows recovery card', !(await ev(() => document.querySelector('#setup-card').hidden)));
  await ev(() => document.querySelector('#install-btn').click()); await p.waitForTimeout(30);
  check('Try again restarts the engine', (await ev(() => JSON.stringify(window.__calls.at(-1)))) === '["restart"]');
  await ev(() => window.__emit('status', { ok: true, info: {} }));
  check('card hides when engine is back', await ev(() => document.querySelector('#setup-card').hidden));

  // 10. Missing binary on mac -> Get Dung again opens releases
  await ev(() => window.__emit('status', { ok: false, error: 'aria2c not found (the copy bundled with Dung is missing)' }));
  await ev(() => document.querySelector('#install-btn').click()); await p.waitForTimeout(30);
  check('missing on mac opens releases page', (await ev(() => window.__calls.at(-1)[0])) === 'external');

  // 12. Finishing download missing from one poll: no flash to idle, no beetle replay
  await ev(() => window.__emit('status', { ok: true, info: {} }));
  await update([], 500);
  await update([item('F', 'active', 90)], 500);
  await ev(() => { window.__modes = []; new MutationObserver(() => window.__modes.push(document.querySelector('.app').dataset.mode)).observe(document.querySelector('.app'), { attributes: true, attributeFilter: ['data-mode'] }); });
  await update([], 400); // the in-between poll
  check('vanishing finisher keeps Home on it (no idle flash)', (await mode()) === 'active' && (await ev(() => document.querySelector('#current-name').textContent)) === 'F.bin');
  await update([item('F', 'complete', 100)], 400);
  check('no idle flash recorded during finish', !(await ev(() => window.__modes.includes('idle'))), await ev(() => window.__modes.join(',')));

  // 13. Buttons are not rebuilt on every progress tick
  await update([item('G', 'active', 10), item('F', 'complete', 100)], 500);
  await ev(() => { document.querySelector('#stage-actions').firstElementChild.__marker = 'kept'; });
  await update([item('G', 'active', 20), item('F', 'complete', 100)], 500);
  await update([item('G', 'active', 30), item('F', 'complete', 100)], 500);
  check('stage buttons untouched by progress updates', (await ev(() => document.querySelector('#stage-actions').firstElementChild.__marker)) === 'kept');

  // 14. Pasting a link that is already downloading shows a calm note
  await ev(() => { window.api.add = () => Promise.resolve({ gids: [], jobs: [], duplicates: ['https://e.com/g.bin'] }); });
  await ev(() => { document.querySelector('#url-input').value = 'https://e.com/g.bin'; document.querySelector('#url-input').dispatchEvent(new Event('paste')); });
  await p.waitForTimeout(60);
  check('duplicate paste -> calm "already rolling" note', await ev(() => !document.querySelector('#error-banner').hidden && document.querySelector('#error-banner').classList.contains('is-note') && /Already rolling/.test(document.querySelector('#error-text').textContent)));

  // 15. A note/warning never moves the page (it floats)
  await update([], 9000);
  await update([], 9000);
  const topBefore = await ev(() => document.querySelector('.hero-bar').getBoundingClientRect().top);
  await ev(() => showNote('You already have “a.bin” — it’s in the burrow.', '/d/a.bin'));
  await p.waitForTimeout(400);
  const topAfter = await ev(() => document.querySelector('.hero-bar').getBoundingClientRect().top);
  check('showing a note does not move the page', Math.abs(topAfter - topBefore) < 1, `${topBefore} -> ${topAfter}`);
  await ev(() => hideError());
  await p.waitForTimeout(100);
  check('hiding it does not move the page either', Math.abs((await ev(() => document.querySelector('.hero-bar').getBoundingClientRect().top)) - topBefore) < 1);

  // 16. Speed limit: junk refused, plain numbers mean MB/s
  await ev(() => document.querySelector('#settings-btn').click());
  const setLimit = (v) => ev((val) => { const f = document.querySelector('#set-limit'); f.value = val; f.dispatchEvent(new Event('input')); f.dispatchEvent(new Event('change')); }, v);
  const settingsCalls = () => ev(() => window.__calls.filter((c) => c[0] === 'settings').length);
  const n0 = await settingsCalls();
  await setLimit('fast please');
  await p.waitForTimeout(50);
  check('junk speed limit is refused inline', await ev(() => document.querySelector('#set-limit').classList.contains('invalid') && !document.querySelector('#limit-error').hidden));
  check('...and not saved', (await settingsCalls()) === n0);
  await setLimit('5');
  await p.waitForTimeout(50);
  check('"5" saves as 5 MB/s', (await ev(() => JSON.stringify(window.__calls.filter((c) => c[0] === 'settings').at(-1)[1]))) === '{"globalLimit":"5M"}');
  check('...and reads back as "5 MB/s"', (await ev(() => document.querySelector('#set-limit').value)) === '5 MB/s');
  await setLimit('');
  await p.waitForTimeout(50);
  check('empty means no limit', (await ev(() => JSON.stringify(window.__calls.filter((c) => c[0] === 'settings').at(-1)[1]))) === '{"globalLimit":"0"}');
  await ev(() => document.querySelector('#settings-done').click());

  // 17. The wardrobe door: click, drag with snap, keyboard, focus safety
  const doorOpen = () => ev(() => document.querySelector('.app').classList.contains('door-open'));
  await ev(() => document.querySelector('#door-handle').click());
  check('clicking the handle slides History open', await doorOpen());
  check('Home is not tabbable behind the open door', await ev(() => document.querySelector('#main-view').inert));
  await ev(() => document.querySelector('#door-handle').click());
  check('clicking again slides it shut', !(await doorOpen()));
  check('History is not tabbable while shut', await ev(() => document.querySelector('#door-body').inert));
  check('handle stays clickable while shut', await ev(() => !document.querySelector('#door-handle').closest('[inert]')));
  const hb = await (await p.$('#door-handle')).boundingBox();
  await p.mouse.move(hb.x + 15, hb.y + 50); await p.mouse.down();
  await p.mouse.move(hb.x - 200, hb.y + 50, { steps: 6 });
  check('door follows the drag', Number(await ev(() => getComputedStyle(document.querySelector('#history-view')).getPropertyValue('--door-open'))) > 0.1);
  await p.mouse.move(hb.x - 120, hb.y + 50, { steps: 4 });
  await p.mouse.up();
  await p.waitForTimeout(600); // let the door settle before grabbing it again
  check('a short drag snaps back shut', !(await doorOpen()));
  await p.mouse.move(hb.x + 15, hb.y + 50); await p.mouse.down();
  await p.mouse.move(hb.x - 600, hb.y + 50, { steps: 10 }); await p.mouse.up();
  await p.waitForTimeout(100);
  check('a long drag snaps open', await doorOpen());
  await p.keyboard.press('Escape');
  check('Escape slides it shut', !(await doorOpen()));
  await p.keyboard.press('Control+]');
  check('Ctrl/Cmd+] opens, Ctrl/Cmd+[ closes', (await doorOpen()) && (await p.keyboard.press('Control+['), !(await doorOpen())));

  // 18. Hovering the handle must not move it (it used to jitter in and out of hover)
  await p.waitForTimeout(600); // let the door finish sliding shut first
  const hh = await p.$('#door-handle');
  const hb0 = await hh.boundingBox();
  await p.mouse.move(hb0.x + hb0.width - 3, hb0.y + hb0.height / 2);
  const xs = [];
  for (let i = 0; i < 8; i++) { await p.waitForTimeout(70); xs.push(Math.round((await hh.boundingBox()).x)); }
  check('handle holds still under the cursor', new Set(xs).size === 1 && (await ev(() => document.querySelector('#door-handle').matches(':hover'))), xs.join(','));
  await p.mouse.move(450, 100);

  // 19. Updates: background download, then one "Restart to update" on the
  //     banner AND in Settings; failures offer the browser
  await ev(() => { window.api.applyUpdate = () => { window.__calls.push(['apply']); return Promise.resolve({ ok: true }); }; });
  const up = (payload) => ev((pl) => applyUpdateStatus(pl), payload);
  const bannerState = () => ev(() => ({ shown: !document.querySelector('#update-banner').hidden, text: document.querySelector('#update-text').textContent, button: document.querySelector('#update-download').hidden ? '' : document.querySelector('#update-download').textContent, settings: document.querySelector('#settings-update').hidden ? '' : document.querySelector('#settings-update').textContent }));
  await up({ status: 'done', updateAvailable: true, latestVersion: '9.9.9', currentVersion: '1.6.2', pageUrl: 'https://github.com/xfanwu/dung/releases/tag/v9.9.9', download: { phase: 'downloading', percent: 42, version: '9.9.9' } });
  let bs = await bannerState();
  check('downloading quietly: banner shows progress, no button to press', bs.shown && /42%/.test(bs.text) && !bs.button, JSON.stringify(bs));
  await up({ download: { phase: 'ready', percent: 100 } });
  bs = await bannerState();
  check('ready: one "Restart to update" on the banner', bs.button === 'Restart to update', JSON.stringify(bs));
  check('...and the same button in Settings', bs.settings === 'Restart to update');
  await ev(() => document.querySelector('#settings-btn').click());
  await ev(() => document.querySelector('#settings-update').click());
  await p.waitForTimeout(30);
  check('Settings button installs without closing the dialog first', (await ev(() => JSON.stringify(window.__calls.at(-1)))) === '["apply"]');
  await ev(() => document.querySelector('#settings-done').click());
  await up({ download: { phase: 'failed', error: 'The download stalled — GitHub may be blocked or slow on your network.' } });
  bs = await bannerState();
  check('failed: banner says why and offers Open in browser', /stalled/.test(bs.text) && bs.button === 'Open in browser', JSON.stringify(bs));
  await ev(() => document.querySelector('#update-download').click());
  await p.waitForTimeout(30);
  check('Open in browser opens the release page', (await ev(() => JSON.stringify(window.__calls.at(-1)))) === '["external","https://github.com/xfanwu/dung/releases/tag/v9.9.9"]');
  await ev(() => document.querySelector('#update-later').click());
  await up({ download: { phase: 'ready' } });
  check('Later hides the banner for this version', !(await bannerState()).shown);
  check('...but Settings still offers it', (await bannerState()).settings === 'Restart to update');
  await up({ updateAvailable: false, status: 'done', manual: false, download: { phase: 'idle' } });

  // 20. History: average speed over active time
  await ev(() => window.__emit('update', { items: [], history: [
    { id: 'h1', name: 'big.iso', path: '/d/big.iso', size: 5.6e9, url: 'https://e.com/big.iso', finishedAt: Date.now(), activeMs: 312000, avgSpeed: Math.round(5.6e9 / 312) },
    { id: 'h2', name: 'old.zip', path: '/d/old.zip', size: 1e6, url: 'https://e.com/old.zip', finishedAt: Date.now() },
  ] }));
  await ev(() => document.querySelector('#door-handle').click());
  const metas = await ev(() => [...document.querySelectorAll('#list .item')].map((r) => r.querySelector('.meta').textContent));
  check('History shows average speed and active time', metas.some((m) => /big|5\.\d GB/.test(m) && /avg 17\.\d MB\/s · 5m 12s/.test(m)), JSON.stringify(metas));
  check('older entries without timing show no speed', metas.some((m) => /^9\d\d(\.\d)? KB · /.test(m) && !/avg/.test(m)), JSON.stringify(metas));

  // 21. Remove from list vs Move to Trash, with Undo
  const row = () => ev(() => [...document.querySelectorAll('#list .item')].find((r) => /big\.iso/.test(r.textContent)));
  check('History rows have Move to Trash and a separate Remove from list', await ev(() => {
    const r = [...document.querySelectorAll('#list .item')].find((x) => /big\.iso/.test(x.textContent));
    return Boolean(r.querySelector('[data-action="trash"]')) && r.querySelector('[data-action="forget"]').getAttribute('aria-label') === 'Remove from list';
  }));
  await ev(() => [...document.querySelectorAll('#list .item')].find((x) => /big\.iso/.test(x.textContent)).querySelector('[data-action="trash"]').click());
  await p.waitForTimeout(50);
  check('Move to Trash asks the main process to trash that file', (await ev(() => JSON.stringify(window.__calls.at(-1)))) === '["trash","/d/big.iso"]');
  check('...and offers Undo', await ev(() => /Moved “big\.iso” to the Trash/.test(document.querySelector('#error-text').textContent) && !document.querySelector('#note-undo').hidden));
  await ev(() => document.querySelector('#note-undo').click());
  await p.waitForTimeout(30);
  check('Undo cancels the move', (await ev(() => JSON.stringify(window.__calls.at(-1)))) === '["untrash","t1"]');
  await ev(() => document.querySelector('#door-handle').click());

  // 22. Copied-link chip
  await ev(() => window.__emit('clip', { url: 'https://e.com/files/report.pdf', name: 'report.pdf' }));
  check('a copied download link shows as a chip', await ev(() => !document.querySelector('#clip-chip').hidden && document.querySelector('#clip-name').textContent === 'report.pdf'));
  const addsBefore = await ev(() => window.__calls.filter((c) => c[0] === 'add').length);
  await ev(() => { window.api.add = (urls) => { window.__calls.push(['add', urls]); return Promise.resolve({ gids: ['z'] }); }; document.querySelector('#clip-go').click(); });
  await p.waitForTimeout(50);
  check('one click on the chip downloads it', (await ev(() => JSON.stringify(window.__calls.filter((c) => c[0] === 'add').at(-1)))) === '["add",["https://e.com/files/report.pdf"]]' && (await ev(() => window.__calls.filter((c) => c[0] === 'add').length)) === addsBefore + 1);
  check('...and the chip goes away', await ev(() => document.querySelector('#clip-chip').hidden));

  // 23. One Escape closes one thing
  await ev(() => { if (!document.querySelector('.app').classList.contains('door-open')) document.querySelector('#door-handle').click(); });
  await ev(() => document.querySelector('#settings-btn').click());
  check('the page behind a dialog cannot be tabbed into', await ev(() => document.querySelector('.app').inert));
  await p.keyboard.press('Escape');
  check('Escape closes Settings but leaves History open', (await ev(() => document.querySelector('#settings-modal').hidden)) && (await doorOpen()));
  check('...and the page is usable again', !(await ev(() => document.querySelector('.app').inert)));

  // 24. A click on a History button survives the updates that arrive meanwhile
  await update([item('H', 'active', 10)], 500);
  await p.waitForTimeout(600);
  const cancel = await (await p.$('#list [data-action="remove"][data-gid="H"]')).boundingBox();
  await p.mouse.move(cancel.x + cancel.width / 2, cancel.y + cancel.height / 2);
  await p.mouse.down();
  await update([item('H', 'active', 11, 100, { connections: 3 })], 500);
  await p.mouse.up();
  await p.waitForTimeout(30);
  check('a click that spans an update still counts', (await ev(() => JSON.stringify(window.__calls.at(-1)))) === '["remove","H"]');
  check('...and the row shows the new numbers', await ev(() => /11 B of 100 B/.test(document.querySelector('#list').textContent) && /threads 3/.test(document.querySelector('#list').textContent)));
  await update([item('H', 'complete', 100)], 500);
  check('...and the finished row has the finished buttons', (await ev(() => [...document.querySelectorAll('#list .item[data-key="H"] button')].map((b) => b.dataset.action).join())) === 'open,reveal,trash,remove', await ev(() => [...document.querySelectorAll('#list .item[data-key="H"] button')].map((b) => b.dataset.action).join()));
  await p.keyboard.press('Escape');

  // 25. Failures say why, and can be tried again
  await ev(() => { window.api.retry = (g) => { window.__calls.push(['retry', g]); return Promise.resolve({ gids: [], jobs: [], pages: [{ url: 'https://e.com/x', tryVideo: false }] }); }; });
  await update([item('X', 'active', 10)], 9000);
  await update([item('X', 'error', 10, 100, { url: 'https://e.com/x', errorCode: 3, errorMessage: 'Resource not found' })], 9000);
  check('a 404 says the link may have expired', /not found — the link may have expired/.test(await ev(() => document.querySelector('#current-meta').textContent)));
  await ev(() => document.querySelector('#stage-actions [data-action="retry"]').click());
  await p.waitForTimeout(50);
  check('Try again retries it', (await ev(() => JSON.stringify(window.__calls.at(-1)))) === '["retry","X"]');
  check('...and says so when the link turned into a web page', await ev(() => /web page, not a file/.test(document.querySelector('#error-text').textContent)));
  await ev(() => hideError());

  // 26. Unknown size never reads "of 0 B"
  await update([item('N', 'active', 5e6, 0)], 9000);
  const unsized = await ev(() => document.querySelector('#current-meta').textContent + ' | ' + document.querySelector('#list .item').textContent.replace(/\s+/g, ' '));
  check('unknown size reads "so far", not "of 0 B"', /so far/.test(unsized) && !/[/of] 0 B/.test(unsized) && !/ETA/.test(unsized), unsized);

  // 27. Dropping a file explains itself, and never replaces the page
  const dropped = await ev(() => {
    const data = new DataTransfer(); data.items.add(new File(['x'], 'a.torrent'));
    const on = (node) => { const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }); node.dispatchEvent(drop); return drop.defaultPrevented; };
    return { app: on(document.querySelector('.app')), behind: on(document.querySelector('#settings-modal')), text: document.querySelector('#error-text').textContent };
  });
  check('a dropped file is explained and never opened', dropped.app && dropped.behind && /links, not files/.test(dropped.text), JSON.stringify(dropped));
  await ev(() => hideError());

  // 28. Nothing to clear, no button
  await update([], 9000); await update([], 9000);
  check('Clear finished hides when there is nothing to clear', await ev(() => document.querySelector('#clear-btn').hidden));

  // 29. AI agents in Settings
  const agent = (id, name, more = {}) => ({ id, name, next: '', command: '', connected: false, ...more });
  const openAgents = async (agents) => {
    await ev((value) => { window.__agents = value; document.querySelector('#settings-done').click(); document.querySelector('#settings-btn').click(); }, agents);
    await p.waitForTimeout(50);
  };
  const rows = () => ev(() => [...document.querySelectorAll('#agents-list li')].map((li) => [li.querySelector('strong').textContent, li.querySelector('em').textContent, li.querySelector('button').textContent, li.querySelector('em').classList.contains('is-bad')]));
  const press = async (n) => { await ev((i) => document.querySelectorAll('#agents-list button')[i].click(), n); await p.waitForTimeout(50); };
  await openAgents({ blocked: '', agents: [agent('claude-code', 'Claude Code', { command: 'claude mcp add x' }), agent('claude-desktop', 'Claude Desktop'), agent('cursor', 'Cursor')] });
  let list = await rows();
  check('Settings lists the agents found, and any other', list.map((one) => one[0]).join() === 'Claude Code,Claude Desktop,Cursor,Any other agent' && list.map((one) => one[2]).join() === 'Copy command,Connect,Connect,Copy setup', JSON.stringify(list));
  if (process.env.SHOT) await p.screenshot({ path: `${process.env.SHOT}-list.png` });
  await press(1);
  list = await rows();
  check('Connect says what to do next', list[1][1] === 'Connected. Quit Claude and open it again to use Dung.' && list[1][2] === 'Disconnect', JSON.stringify(list[1]));
  check('...and keeps the keyboard focus', await ev(() => document.activeElement === document.querySelectorAll('#agents-list button')[1]));
  await press(2);
  list = await rows();
  check('a failure is explained in its row and can be tried again', list[2][3] === true && list[2][1] === '/x/mcp.json can’t be read as plain JSON' && list[2][2] === 'Connect', JSON.stringify(list[2]));
  if (process.env.SHOT) { await ev(() => document.querySelector('.agents').scrollIntoView()); await p.screenshot({ path: `${process.env.SHOT}-after.png` }); }
  await press(1);
  check('Disconnect', (await rows())[1][2] === 'Connect');
  await press(0); await press(3);
  check('Copy command and Copy setup', JSON.stringify(await ev(() => window.__calls.filter((c) => c[0] === 'copy'))) === '[["copy","claude-code"],["copy",""]]' && (await rows())[3][2] === 'Copied');
  await openAgents({ blocked: 'Move Dung to the Applications folder first.', agents: [agent('cursor', 'Cursor')] });
  check('a Dung without a fixed place says so instead', (await rows()).length === 0 && (await ev(() => document.querySelector('#agents-note').textContent)) === 'Move Dung to the Applications folder first.');
  await ev(() => document.querySelector('#settings-done').click());

  // 11. Escape closes unsupported modal
  await ev(() => showUnsupported());
  await p.keyboard.press('Escape');
  check('Escape closes Not supported', await ev(() => document.querySelector('#modal').hidden));

  await b.close();
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  process.exit(failures ? 1 : 0);
})();
