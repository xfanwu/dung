'use strict';

/**
 * Closing the window while something is downloading hides it and carries on.
 * When the last download is through, a notification says so and Dung quits, as
 * closing the window has always done. It stays if something needs the user: a
 * failed download, or a file that is in the way.
 *
 * The way back in is the Dock icon on a Mac and a tray icon elsewhere; starting
 * Dung again works everywhere.
 *
 * An AI agent starts Dung with no window at all. Then there is nothing to show
 * and no one to notify: Dung works, answers and quits when it has been idle.
 */

const path = require('node:path');
const { app, Menu, Notification, Tray } = require('electron');

const CHECK_MS = 1500;
// Long enough to click the notification and land on the finish screen.
const QUIT_AFTER_MS = Number(process.env.DUNG_QUIT_AFTER_MS) || 60000;
const RUNNING = new Set(['probing', 'active', 'waiting']);
// With no window and no icon nobody would notice Dung waiting for a dead link
// for days. It goes on trying the next time it runs.
const STUCK_MS = Number(process.env.DUNG_STUCK_AFTER_MS) || 30 * 60000;

/**
 * @param {object} deps
 * @param {() => object[]} deps.items      every download, as shown in the window
 * @param {() => boolean} deps.needsUser   a question is waiting for an answer
 * @param {() => boolean} deps.agentWaiting  an AI agent is waiting for an answer
 * @param {() => void} deps.show           bring the window back
 * @param {(line: string) => void} deps.log
 */
function createBackground({ items, needsUser, agentWaiting, show, log }) {
  let timer = null;
  let tray = null;
  let unseen = false; // started without a window
  let quietChecks = 0;
  let doneAt = 0;
  let notice = null; // kept: a collected notification loses its click
  const watched = new Map(); // gid -> last seen item, for what ran while hidden

  let movedAt = 0;
  let sofar = '';

  /** Unseen, and nothing has come in for a long time. */
  function stuck() {
    const now = items().filter((item) => RUNNING.has(item.status)).map((item) => `${item.gid} ${item.completedLength}`).join();
    if (now !== sofar || agentWaiting()) movedAt = Date.now();
    sofar = now;
    return unseen && Date.now() - movedAt > STUCK_MS;
  }

  const busy = () => agentWaiting() || items().some((item) => RUNNING.has(item.status));

  function notify(title, body) {
    if (!Notification.isSupported()) return;
    notice = new Notification({ title, body });
    notice.on('click', show);
    notice.show();
  }

  function report() {
    const list = [...watched.values()];
    const done = list.filter((item) => item.status === 'complete');
    const failed = list.filter((item) => item.status === 'error');
    log(`[background] finished: ${done.length} done, ${failed.length} failed`);
    if (needsUser()) return notify('Dung has a question', 'A file with that name already exists. Click to choose.');
    if (failed.length) {
      return notify(failed.length === 1 ? `${failed[0].name} dropped` : `${failed.length} downloads dropped`, 'Click to see why and try again.');
    }
    if (done.length) notify(done.length === 1 ? done[0].name : `${done.length} downloads`, 'Rolled home. Click to open Dung.');
    return undefined;
  }

  function check() {
    for (const item of items()) if (RUNNING.has(item.status) || watched.has(item.gid)) watched.set(item.gid, item);
    if (busy() && !stuck()) {
      quietChecks = 0;
      doneAt = 0;
      return;
    }
    // A download that finishes between two polls is in neither list for a
    // moment, so one quiet look is not the end yet.
    quietChecks += 1;
    if (quietChecks < 2) return;
    if (!doneAt) {
      doneAt = Date.now();
      if (!unseen) report();
    }
    const stay = !unseen && (needsUser() || [...watched.values()].some((item) => item.status === 'error'));
    if (stay || Date.now() - doneAt < QUIT_AFTER_MS) return;
    clearInterval(timer);
    app.quit();
  }

  function addTray() {
    if (process.platform === 'darwin' || tray) return;
    try {
      tray = new Tray(path.join(__dirname, 'assets', 'tray.png'));
      tray.setToolTip('Dung is still rolling');
      tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Open Dung', click: show }, { label: 'Quit', click: () => app.quit() }]));
      tray.on('click', show);
    } catch (err) {
      log(`[background] no tray icon: ${err.message}`);
    }
  }

  function watch() {
    watched.clear();
    quietChecks = 0;
    doneAt = 0;
    check();
    timer = setInterval(check, CHECK_MS);
  }

  return {
    busy,

    /** Dung was started for an agent: no window, no icon, no notifications. */
    start() {
      log('[background] started without a window');
      unseen = true;
      watch();
    },

    /** Hides the window and keeps going. `firstTime` explains where it went. */
    enter(win, { firstTime = false } = {}) {
      const hide = () => {
        if (!win.isDestroyed()) win.hide();
      };
      // Hiding a full-screen window on a Mac leaves an empty black space.
      if (win.isFullScreen()) {
        win.once('leave-full-screen', hide);
        win.setFullScreen(false);
      } else {
        hide();
      }
      if (timer) return;
      log('[background] window closed, still downloading');
      addTray();
      watch();
      if (firstTime) notify('Still rolling', 'Dung keeps downloading and quits by itself when it is done.');
    },

    /** The window is back. */
    leave() {
      unseen = false;
      clearInterval(timer);
      timer = null;
      if (tray) tray.destroy();
      tray = null;
    },
  };
}

module.exports = { createBackground };
