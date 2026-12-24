'use strict';

/**
 * Carries out what an AI agent asks for (the tools in src/agent/tools.js) and
 * describes downloads the way an agent needs them: plain words, exact numbers,
 * full paths.
 */

const fs = require('node:fs');

const { resolveFolder } = require('./agent-folder');

const START_MS = 20000; // how long `download` waits for a slow server
const LOST_MS = 3000; // a download changing hands is in no list for a moment
const WAIT_SECONDS = 45;
const WAIT_MAX_SECONDS = 1500;

const STATUS = { probing: 'starting', active: 'downloading', waiting: 'queued', paused: 'paused', complete: 'finished', error: 'failed' };
const MOVING = new Set(['starting', 'downloading', 'queued']);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** "5M", "500 KB/s", "1.5M" -> aria2's form; null for anything unclear. */
function parseLimit(value) {
  const text = String(value === undefined ? '' : value).trim();
  if (/^(0|none|unlimited)$/i.test(text)) return '0';
  const match = /^(\d+(?:\.\d+)?)\s*([KMG])(?:i?B)?(?:\/s)?$/i.exec(text);
  if (!match || !Number(match[1])) return null;
  const unit = match[2].toUpperCase();
  if (Number.isInteger(Number(match[1]))) return `${Number(match[1])}${unit}`;
  return { K: `${Math.ceil(match[1] * 1024)}`, M: `${Math.round(match[1] * 1024)}K`, G: `${Math.round(match[1] * 1024)}M` }[unit];
}

function describe(item, id) {
  const status = STATUS[item.status] || item.status;
  const known = item.totalLength > 0;
  const left = item.totalLength - item.completedLength;
  return {
    id,
    name: item.name,
    status,
    ...(status === 'finished'
      ? { path: item.path, size_bytes: item.totalLength, ...(item.missing ? { note: 'The file was moved or deleted since.' } : {}) }
      : {
          ...(known ? { percent: Math.min(99, Math.floor((item.completedLength / item.totalLength) * 100)), size_bytes: item.totalLength } : {}),
          downloaded_bytes: item.completedLength,
          folder: item.dir,
        }),
    ...(status === 'downloading'
      ? { bytes_per_second: item.downloadSpeed, ...(known && item.downloadSpeed ? { seconds_left: Math.ceil(left / item.downloadSpeed) } : {}) }
      : {}),
    ...(status === 'failed' ? { error: item.errorMessage || 'Unknown error' } : {}),
    ...(item.url ? { link: item.url } : {}),
  };
}

/**
 * @param {object} dung  what the main process lends out
 * @param {() => { home: string, downloads: string }} dung.places
 * @param {() => Promise<void>} dung.ready        the downloader is up
 * @param {() => object[]} dung.items             every download, as in the window
 * @param {(id: string) => object | undefined} dung.find  one of them
 * @param {() => object[]} dung.history           finished files, newest first
 * @param {(id: string) => string} dung.current   the id a download goes by now
 * @param {(link: string, options: object) => Promise<object>} dung.add
 * @param {() => Promise<void>} dung.addVideoSupport
 * @param {(link: string) => object | undefined} dung.running  the unfinished download of a link
 * @param {(id: string) => Promise<object | null>} dung.retry
 * @param {(id: string) => Promise<unknown>} dung.pause
 * @param {(id: string) => Promise<unknown>} dung.resume
 * @param {(id: string) => Promise<unknown>} dung.cancel
 * @param {() => Promise<void>} dung.refresh
 * @param {() => string} dung.limit
 * @param {(limit: string) => Promise<void>} dung.setLimit
 */
function createActions(dung) {
  /** The download behind an id the agent holds, or null. */
  function look(id) {
    const now = dung.current(id);
    const item = dung.find(now);
    if (item) return describe(item, id);
    const file = dung.history().find((entry) => (entry.gids || []).some((gid) => gid === now || gid === id));
    return file ? describe({ ...file, status: 'complete', totalLength: file.size, missing: !fs.existsSync(file.path) }, id) : null;
  }

  const lost = (id) => ({ id, status: 'unknown', note: 'Not in Dung’s list: cancelled, cleared, or a video that was cut off when Dung was quit. Add the link again if needed.' });

  /** A new download, once Dung has seen it: with its name, and an early failure. */
  async function appear(id) {
    for (let i = 0; i < 20; i += 1) {
      const found = look(id);
      if (found && (found.status !== 'queued' || i > 5)) return found;
      await delay(100);
    }
    return look(id) || { id, status: 'starting' };
  }

  async function outcome(link, adding) {
    let result;
    try {
      result = await Promise.race([adding, delay(START_MS)]);
    } catch (err) {
      return [{ link, status: 'failed', error: err.message }];
    }
    if (!result) {
      // Still asking a slow server. It goes on; the row it has by now has an id.
      const slow = dung.running(link);
      return [slow ? describe(slow, slow.gid) : { link, status: 'starting', note: 'Slow to answer. Look at list_downloads in a moment.' }];
    }

    const list = await Promise.all([...result.gids, ...result.jobs].map(appear));
    for (const url of result.duplicates) {
      const running = dung.running(url);
      list.push({ ...(running ? describe(running, running.gid) : { link: url, status: 'starting' }), note: 'Was already downloading.' });
    }
    for (const have of result.already) {
      list.push({ link: have.url, name: have.name, status: 'finished', path: have.path, note: 'Downloaded earlier and still there. Use again: true for a second copy.' });
    }
    for (const url of result.skipped) list.push({ link: url, status: 'failed', error: 'Dung does not download from YouTube.' });
    for (const page of result.pages) {
      list.push({
        link: page.url,
        status: 'failed',
        error: page.tryVideo
          ? 'This is a web page, not a file. Find the link of the file itself, or if the page has a video, use video: true.'
          : 'This is a web page, not a file, and it has no video Dung can save. Find the link of the file itself.',
      });
    }
    return list;
  }

  function idsFrom(args) {
    const ids = typeof args.ids === 'string' ? [args.ids] : args.ids;
    if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== 'string')) throw new Error('ids must be a list of download ids.');
    return [...new Set(ids)];
  }

  /** The same step for every id; what can't be done is said in the id's own entry. */
  async function each(args, step) {
    await dung.ready();
    const notes = new Map();
    for (const id of idsFrom(args)) {
      const found = look(id);
      if (!found) {
        notes.set(id, lost(id));
        continue;
      }
      try {
        notes.set(id, (await step(found, dung.current(id))) || {});
      } catch (err) {
        notes.set(id, { note: err.message });
      }
    }
    await dung.refresh();
    return { downloads: [...notes].map(([id, extra]) => ({ ...(extra.status ? {} : look(id) || lost(id)), ...extra })) };
  }

  const isVideo = (gid) => gid.startsWith('yt:');

  const actions = {
    async download({ links: given, folder, again = false, video = false }) {
      const links = typeof given === 'string' ? [given] : given;
      if (!Array.isArray(links) || !links.length || links.some((link) => typeof link !== 'string')) throw new Error('links must be a list of links.');
      if (links.length > 50) throw new Error('At most 50 links at a time.');
      const dir = folder === undefined || folder === '' ? undefined : resolveFolder(folder, dung.places());
      await dung.ready();
      if (video) await dung.addVideoSupport();

      const results = await Promise.all(
        [...new Set(links.map((link) => link.trim()))].map((link) =>
          /^(https?|ftp|sftp|magnet|thunder):/i.test(link)
            ? outcome(link, dung.add(link, { again: Boolean(again), ...(dir ? { dir } : {}) }))
            : [{ link, status: 'failed', error: 'Not a link Dung can open. Links start with https:// or magnet:.' }]
        )
      );
      return { downloads: results.flat() };
    },

    async list_downloads({ finished = 10 }) {
      await dung.ready();
      const count = Math.min(100, Math.max(0, Math.floor(Number(finished)) || 0));
      const all = dung.items().map((item) => describe(item, item.gid));
      const files = dung.history().map((file) => look((file.gids || [])[0]) || describe({ ...file, status: 'complete', totalLength: file.size }, undefined));
      return {
        downloads: all.filter((item) => item.status !== 'finished'),
        finished: files.slice(0, count),
        speed_limit: dung.limit(),
      };
    },

    async wait_for_downloads(args, { signal, progress }) {
      await dung.ready();
      const ids = args.ids === undefined ? dung.items().filter((item) => MOVING.has(STATUS[item.status])).map((item) => item.gid) : idsFrom(args);
      const seconds = Math.min(WAIT_MAX_SECONDS, Math.max(1, Number(args.timeout_seconds) || WAIT_SECONDS));
      const deadline = Date.now() + seconds * 1000;
      const missing = new Map(); // id -> since when

      for (;;) {
        const list = ids.map((id) => {
          const found = look(id);
          if (found) missing.delete(id);
          else if (!missing.has(id)) missing.set(id, Date.now());
          if (found || Date.now() - missing.get(id) > LOST_MS) return found || lost(id);
          return { id, status: 'starting' };
        });
        const moving = list.filter((item) => MOVING.has(item.status));
        if (!moving.length) return { done: true, downloads: list };
        if (signal.aborted) throw new Error('Cancelled');
        if (Date.now() >= deadline) return { done: false, note: 'Still going. Call wait_for_downloads again.', downloads: list };
        progress({ message: moving.map((item) => `${item.name || item.id} ${item.percent === undefined ? '' : `${item.percent}%`}`.trim()).slice(0, 3).join(', ') });
        await delay(500);
      }
    },

    pause_download: (args) =>
      each(args, async ({ status }, gid) => {
        if (!MOVING.has(status)) return undefined;
        if (isVideo(gid)) return { note: 'Videos from video sites can’t be paused.' };
        await dung.pause(gid);
        return undefined;
      }),

    resume_download: (args) =>
      each(args, async ({ status }, gid) => {
        if (status === 'paused') await dung.resume(gid);
      }),

    cancel_download: (args) =>
      each(args, async ({ id, name, status }, gid) => {
        if (status === 'finished') return { note: 'Already finished. The file was kept.' };
        await dung.cancel(gid);
        return { id, name, status: 'cancelled' };
      }),

    retry_download: (args) =>
      each(args, async ({ link, status }, gid) => {
        if (status !== 'failed') return { note: 'Not a failed download, so nothing to retry.' };
        const [first] = await outcome(link, dung.retry(gid));
        return first && !first.id ? first : undefined;
      }),

    async set_speed_limit({ limit }) {
      const parsed = parseLimit(limit);
      if (parsed === null) throw new Error('Give the limit per second, like "500K" or "5M", or "0" for none.');
      const previous = dung.limit();
      await dung.setLimit(parsed);
      return { speed_limit: dung.limit(), previous };
    },
  };

  return async function run(tool, args, extra) {
    if (!Object.hasOwn(actions, tool)) throw new Error('This version of Dung doesn’t have that tool. Restart the agent after updating Dung.');
    return actions[tool](args, extra);
  };
}

module.exports = { createActions, parseLimit };
