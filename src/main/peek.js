'use strict';

/**
 * Looks at what a link really is before downloading it: the response headers,
 * and for a suspected web page the first bytes. This is what lets Dung accept
 * any file type without a list of extensions, tell a file from a web page, and
 * keep a file's name when the link redirects to a nameless CDN address.
 *
 * Whenever the answer is unclear (offline, 403, timeout) the link counts as a
 * file, so aria2 gets it and reports the real error itself.
 */

// Some servers never answer HEAD at all, so don't wait long before trying GET.
const TIMEOUT_MS = { HEAD: 2000, GET: 6000 };
const MAX_REDIRECTS = 10;
const HTML_TYPE = /^\s*(?:text\/html|application\/xhtml\+xml)\b/i;

/* ---------- names ---------- */

// Endings that say how the server works, not what the file is.
const SCRIPT = /\.(?:php\d?|aspx?|jspx?|cgi|do|action|html?)$/i;

// For servers that name the type but nothing else, as browsers do.
const EXTENSION = {
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/x-7z-compressed': '.7z',
  'application/x-rar-compressed': '.rar',
  'application/vnd.rar': '.rar',
  'application/gzip': '.gz',
  'application/pdf': '.pdf',
  'application/epub+zip': '.epub',
  'application/x-apple-diskimage': '.dmg',
  'application/vnd.android.package-archive': '.apk',
  'application/x-iso9660-image': '.iso',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/flac': '.flac',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

/** Never a path: keep the last part, drop characters no file system likes. */
function safe(name) {
  const base = String(name || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f:*?"<>|]+/g, '').trim();
  return /^\.*$/.test(base) ? '' : base.slice(0, 200);
}

// Headers arrive one byte per character, but servers do put raw UTF-8 names in
// them. Undo that; for any other encoding give up on the header's name.
function utf8(text) {
  if (!/[\u0080-\u00ff]/.test(text) || /[^\u0000-\u00ff]/.test(text)) return text.includes('\ufffd') ? '' : text;
  const decoded = Buffer.from(text, 'latin1').toString('utf8');
  return decoded.includes('\ufffd') ? '' : decoded;
}

/** The file name in a Content-Disposition header, or ''. */
function dispositionName(header) {
  const value = String(header || '');
  const encoded = /filename\*\s*=\s*(?:utf-8|iso-8859-1)?'[^']*'([^;]+)/i.exec(value);
  if (encoded) {
    try {
      const name = safe(decodeURIComponent(encoded[1].trim()));
      if (name) return name;
    } catch {
      /* not valid UTF-8: use the plain name */
    }
  }
  const plain = /filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]+))/i.exec(value);
  return plain ? safe(utf8(plain[1] !== undefined ? plain[1].replace(/\\(.)/g, '$1') : plain[2])) : '';
}

function lastSegment(url) {
  try {
    const raw = new URL(url).pathname.split('/').pop();
    try {
      return safe(decodeURIComponent(raw));
    } catch {
      return safe(raw);
    }
  } catch {
    return '';
  }
}

/** ".mp4" of "a.mp4"; '' for "v1.2" (no letter), "get.php" and plain ids. */
function extensionOf(name) {
  const match = /[^.](\.(?=[a-z0-9_]*[a-z])[a-z0-9_]{1,12})$/i.exec(name);
  return match && !SCRIPT.test(name) ? match[1].toLowerCase() : '';
}

const looksRandom = (name) => /^(?:[0-9a-f]{16,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(name.replace(/\.[^.]*$/, ''));

/**
 * The name to save under, or '' when aria2's own choice (the last part of the
 * final address) is already right.
 */
function chooseName({ url, finalUrl, disposition, type }) {
  const given = dispositionName(disposition);
  if (given) return given;

  const asked = lastSegment(url);
  const landed = lastSegment(finalUrl || url);
  const askedExt = extensionOf(asked);
  const landedExt = extensionOf(landed);

  // "latest.zip" -> "app-1.2.3.zip" is the better name; "movie.mp4" -> "9f86d0….mp4" is not.
  if (landedExt && !(askedExt === landedExt && looksRandom(landed) && !looksRandom(asked))) return '';
  if (askedExt) return asked === landed ? '' : asked;

  const ext = EXTENSION[String(type || '').split(';')[0].trim().toLowerCase()];
  if (!ext) return '';
  return `${(landed || asked || 'download').replace(SCRIPT, '')}${ext}`;
}

/* ---------- requests ---------- */

const header = (headers, name) => {
  const value = headers[name];
  return String((Array.isArray(value) ? value[0] : value) || '');
};

/**
 * One request, following redirects by hand to learn the final address (which
 * Electron's net.fetch does not report). Resolves null when unreachable; for
 * GET, `start` holds the first bytes and the rest is never downloaded.
 */
function ask(url, method, hops = 0, deadline = Date.now() + TIMEOUT_MS[method]) {
  let electronNet = null;
  try {
    electronNet = require('electron').net; // system proxy
  } catch {
    /* not running inside Electron */
  }
  const viaElectron = electronNet && typeof electronNet.request === 'function';

  return new Promise((resolve) => {
    let request;
    let settled = false;
    const finish = (answer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (viaElectron) request.abort();
        else request.destroy();
      } catch {
        /* already over */
      }
      resolve(answer);
    };
    const timer = setTimeout(() => finish(null), Math.max(0, deadline - Date.now()));

    const follow = (location) => {
      let next = '';
      try {
        next = new URL(location, url).href;
      } catch {
        /* broken Location */
      }
      if (!/^https?:/i.test(next) || hops >= MAX_REDIRECTS) finish(null);
      else finish(ask(next, method, hops + 1, deadline));
    };

    const onResponse = (response) => {
      const { statusCode: status, headers } = response;
      response.on('error', () => finish(null)); // also what aborting looks like
      if (status >= 300 && status < 400 && header(headers, 'location')) return follow(header(headers, 'location'));
      const answer = {
        ok: status >= 200 && status < 300,
        finalUrl: url,
        type: header(headers, 'content-type'),
        disposition: header(headers, 'content-disposition'),
        start: '',
      };
      if (method === 'HEAD') return finish(answer);
      response.on('data', (chunk) => finish({ ...answer, start: chunk.subarray(0, 512).toString('latin1') }));
      response.on('end', () => finish(answer));
      return undefined;
    };

    try {
      if (viaElectron) {
        request = electronNet.request({ url, method, redirect: 'manual' });
        request.on('redirect', (_status, _method, location) => follow(location));
      } else {
        request = require(/^https:/i.test(url) ? 'node:https' : 'node:http').request(url, { method });
      }
      request.setHeader('accept', '*/*');
      request.on('response', onResponse);
      request.on('error', () => finish(null));
      request.end();
    } catch {
      finish(null);
    }
  });
}

/**
 * Resolves { page, name, own, torrent }: is it a web page, the name to save it
 * under ('' = aria2's choice), what aria2's choice would be ('' = not known),
 * and is it a torrent, which names its files itself.
 */
async function peek(url) {
  // Some servers answer HEAD with an error or a generic page, and scripts often
  // send files labelled text/html. So only a GET that really starts like HTML
  // makes a link "just a page".
  for (const method of ['HEAD', 'GET']) {
    const seen = await ask(url, method);
    if (!seen || !seen.ok) continue;
    const suspect = HTML_TYPE.test(seen.type) && !/^\s*attachment\b/i.test(seen.disposition);
    if (suspect && method === 'HEAD') continue;
    if (suspect && /^(?:\u00ef\u00bb\u00bf)?\s*</.test(seen.start)) return { page: true, name: '', own: '', torrent: false };
    // aria2 opens torrents by itself and names what is inside.
    if (/^application\/x-bittorrent\b/i.test(seen.type) || /\.torrent$/i.test(lastSegment(seen.finalUrl))) {
      return { page: false, name: '', own: '', torrent: true };
    }
    return { page: false, name: chooseName({ url, ...seen }), own: lastSegment(seen.finalUrl), torrent: false };
  }
  // No answer (aria2 will say why): a link that names a file is still the best guess, since a
  // redirect may lead aria2 to a nameless address.
  const asked = lastSegment(url);
  const torrent = /\.torrent$/i.test(asked);
  return { page: false, name: extensionOf(asked) && !torrent ? asked : '', own: torrent ? '' : asked, torrent };
}

module.exports = { peek, dispositionName, chooseName, lastSegment };
