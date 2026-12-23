'use strict';

/**
 * Where an AI agent may save files, and under what name.
 *
 * An agent can be talked into things by a web page it reads. So it can use the
 * download folder, the rest of the home folder and other drives, but not the
 * places where a new file changes how the computer behaves: hidden folders
 * (~/.ssh, ~/.config), ~/Library and AppData (programs started at login) and
 * the home folder itself (.zshrc and friends).
 */

const fs = require('node:fs');
const path = require('node:path');

const SYSTEM_IN_HOME = new Set(['library', 'appdata', 'application data', 'local settings', 'start menu']);

const REFUSED =
  'Dung can’t save there for an agent. Use the download folder, another folder inside the home folder, or another drive. ' +
  'Hidden and system folders and the home folder itself are off limits.';

/** The path with every symlink on the way resolved, also when its end doesn't exist yet. */
function realPath(target, paths) {
  let existing = target;
  const rest = [];
  for (;;) {
    try {
      return paths.join(fs.realpathSync.native(existing), ...rest);
    } catch {
      // A dangling symlink "doesn't exist" either, but would be written through.
      if (fs.lstatSync(existing, { throwIfNoEntry: false })) throw new Error(REFUSED);
      const parent = paths.dirname(existing);
      if (parent === existing) return target;
      rest.unshift(paths.basename(existing));
      existing = parent;
    }
  }
}

/** The parts of `target` below `base`, or null when it isn't inside. */
function below(base, target, paths) {
  const relative = paths.relative(base, target);
  if (relative === '') return [];
  if (relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative)) return null;
  return relative.split(paths.sep);
}

function allowed(target, { home, downloads, platform, systemDrive }, paths) {
  const visible = (parts) => !parts.some((part) => part.startsWith('.'));

  const inDownloads = below(downloads, target, paths);
  const inHome = below(home, target, paths);
  if (inHome && !(inHome.length && !SYSTEM_IN_HOME.has(inHome[0].toLowerCase()))) return Boolean(inDownloads && !inDownloads.length);
  if (inDownloads || inHome) return visible(inDownloads || inHome);

  if (platform === 'win32') {
    const { root } = paths.parse(target);
    return /^[a-z]:\\$/i.test(root) && root[0].toLowerCase() !== systemDrive[0].toLowerCase() && visible(below(root, target, paths));
  }
  const drives = platform === 'darwin' ? ['/Volumes'] : ['/mnt', '/media', '/run/media'];
  return drives.some((base) => {
    const parts = below(base, target, paths);
    return Boolean(parts && parts.length && visible(parts));
  });
}

/**
 * @param {string} input  what the agent asked for
 * @param {object} places
 * @param {string} places.home
 * @param {string} places.downloads  the user's download folder
 * @param {string} [places.platform]
 * @param {string} [places.systemDrive]  Windows: "C:"
 * @returns {string} the full path; throws a sentence the agent can act on
 */
function resolveFolder(input, { home, downloads, platform = process.platform, systemDrive = process.env.SystemDrive || 'C:' }) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  let text = String(input || '').trim();
  if (text === '~' || /^~[\\/]/.test(text)) text = paths.join(home, text.slice(1));
  // On Windows "\x" is on an unknown drive, and "a:b" is a hidden stream of "a".
  const full = platform === 'win32' ? /^[a-z]:[\\/][^:]*$/i.test(text) : paths.isAbsolute(text);
  if (!full || /[\u0000-\u001f\u007f]/.test(text)) throw new Error('Give the folder as a full path, or starting with ~/.');

  const folder = paths.resolve(text);
  const places = { home, downloads, platform, systemDrive };
  const real = { ...places, home: realPath(home, paths), downloads: realPath(downloads, paths) };
  if (!allowed(folder, places, paths) || !allowed(realPath(folder, paths), real, paths)) throw new Error(REFUSED);

  const stat = fs.statSync(folder, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error(`${folder} is a file, not a folder.`);
  return folder;
}

/**
 * A plain file name out of whatever a link or a server says: never a path, never
 * a hidden file (".npmrc"), a Windows device ("NUL") or stream ("a:b"), nor one
 * that looks like the downloader's own notes ("a.zip.aria2"), which would make
 * it "carry on" with a file it never started.
 */
function tidyName(name) {
  const whole = String(name || '').split(/[\\/]/).pop();
  const ending = whole.length > 200 ? path.extname(whole).slice(0, 20) : '';
  const last = `${whole.slice(0, 200 - ending.length)}${ending}`
    .replace(/[\u0000-\u001f\u007f:*?"<>|]+/g, '')
    .replace(/^[.\s]+/, '')
    .replace(/(?:\.aria2|[.\s])+$/i, '');
  return /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(last) ? `_${last}` : last || 'download';
}

module.exports = { resolveFolder, tidyName };
