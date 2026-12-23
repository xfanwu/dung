'use strict';

/**
 * Looks at what a link really is before downloading it: reads only the
 * response headers, never the body. This is what lets Dung accept any file
 * type without a list of extensions, and tell a file from a web page.
 *
 * Whenever the answer is unclear (offline, 403, timeout, no type) the link
 * counts as a file, so aria2 gets it and reports the real error itself.
 */

const TIMEOUT_MS = 8000;
const PAGE = /^\s*(?:text\/html|application\/xhtml\+xml)\b/i;

function netFetch(url, options) {
  try {
    const { net } = require('electron');
    if (net && typeof net.fetch === 'function') return net.fetch(url, options); // system proxy
  } catch {
    /* not running inside Electron */
  }
  return fetch(url, options);
}

// Headers arrive one byte per character, but servers do put raw UTF-8 names in
// them. Undo that; for any other encoding give up and let aria2 pick the name.
function utf8(text) {
  if (!/[\u0080-\u00ff]/.test(text) || /[^\u0000-\u00ff]/.test(text)) return text;
  const decoded = Buffer.from(text, 'latin1').toString('utf8');
  return decoded.includes('\ufffd') ? '' : decoded;
}

/** The name in a Content-Disposition header, made safe to use as a file name. */
function dispositionName(header) {
  const value = String(header || '');
  let name = '';
  const encoded = /filename\*\s*=\s*(?:utf-8|iso-8859-1)?'[^']*'([^;]+)/i.exec(value);
  if (encoded) {
    try {
      name = decodeURIComponent(encoded[1].trim());
    } catch {
      /* not valid UTF-8: use the plain name */
    }
  }
  if (!name) {
    const plain = /filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]+))/i.exec(value);
    if (plain) name = utf8(plain[1] !== undefined ? plain[1].replace(/\\(.)/g, '$1') : plain[2]).trim();
  }
  // Never a path: keep the last part, drop characters no file system likes.
  const base = name.split(/[\\/]/).pop().replace(/[\u0000-\u001f:*?"<>|]+/g, '').trim();
  return /^\.*$/.test(base) ? '' : base.slice(0, 200);
}

async function headers(url, method, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method,
      redirect: 'follow',
      headers: { accept: '*/*' },
      signal: controller.signal,
    });
    return {
      ok: response.ok,
      type: response.headers.get('content-type') || '',
      disposition: response.headers.get('content-disposition') || '',
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    controller.abort(); // a GET stops here, before its body arrives
  }
}

/** Resolves { page, name }: is it a web page, and the file name the server gave (or ''). */
async function peek(url, { fetchImpl = netFetch } = {}) {
  // Some servers answer HEAD with an error or a generic page, so only a GET
  // may decide that a link is "just a page".
  for (const method of ['HEAD', 'GET']) {
    const seen = await headers(url, method, fetchImpl);
    if (!seen) break; // unreachable: aria2 will say why
    if (!seen.ok) continue;
    const attached = /^\s*attachment\b/i.test(seen.disposition);
    if (attached || !PAGE.test(seen.type)) return { page: false, name: dispositionName(seen.disposition) };
    if (method === 'GET') return { page: true, name: '' };
  }
  return { page: false, name: '' };
}

module.exports = { peek, dispositionName };
