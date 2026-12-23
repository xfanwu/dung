'use strict';

/**
 * Decides which backend a URL should go to.
 *
 *   direct    -> aria2, it is a file (model weights included) or a magnet
 *   x         -> the built-in X resolver, then aria2
 *   youtube   -> declined outright
 *   extractor -> a site we know yt-dlp handles
 *   check     -> anything else: look at the response headers (peek.js). A file of
 *                any type goes to aria2; only a web page is not a download.
 *
 * yt-dlp is a whitelist (ytdlp.js SUPPORTED), never the fallback. The extension
 * lists below are not what makes a type work: they only skip the header check
 * and decide which copied links are worth offering.
 */

const { isXUrl } = require('./resolvers/x');
const { isYouTubeUrl } = require('./unsupported');
const { isExtractorUrl } = require('./ytdlp');

const DIRECT_FILE =
  /\.(zip|dmg|pkg|7z|rar|tar|tgz|gz|bz2|xz|zst|iso|exe|msi|apk|deb|rpm|pdf|epub|mp4|m4v|mkv|avi|mov|webm|flv|mp3|flac|wav|m4a|aac|ogg|opus|png|jpe?g|gif|webp|svg|txt|csv|json|xml|srt|vtt|torrent|bin|img)(?:[?#]|$)/i;

// Model weights and datasets. Matched on the path only: .pt is also Portugal's
// domain, so https://example.pt must not look like a PyTorch file.
const MODEL_FILE =
  /\.(tflite|litertlm|task|onnx|onnx_data|safetensors|gguf|ggml|pt|pth|ckpt|h5|hdf5|keras|pb|mlmodel|npz|npy|pkl|parquet|arrow|whl)$/i;

const HF_HOST = /^(?:www\.)?(?:huggingface\.co|hf\.co|hf-mirror\.com)$/i;

function parse(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** Splits a Hugging Face file link: [, "/owner/repo/", "blob"|"resolve", "/main/…/file"]. */
function huggingFaceFile(parsed) {
  if (!parsed || !HF_HOST.test(parsed.hostname)) return null;
  return /^(\/(?:(?:datasets|spaces)\/)?[^/]+(?:\/[^/]+)?\/)(blob|resolve)(\/[^/]+\/.+)$/.exec(parsed.pathname);
}

/**
 * The file behind a link. Copying a Hugging Face file from the address bar
 * gives its /blob/ page; the file itself is the same path under /resolve/.
 * Every other link comes back untouched.
 */
function directLink(url) {
  const value = String(url || '').trim();
  const parsed = parse(value);
  const file = huggingFaceFile(parsed);
  if (!file) return value;
  parsed.pathname = `${file[1]}resolve${file[3]}`;
  parsed.searchParams.delete('download'); // the site's own button adds ?download=true
  parsed.hash = '';
  return parsed.href;
}

/** The file name a link promises when its server redirects to a nameless address. */
function promisedName(url) {
  const file = huggingFaceFile(parse(url));
  if (!file) return '';
  try {
    return decodeURIComponent(file[3].split('/').pop()).replace(/[\\/:*?"<>|]+/g, '');
  } catch {
    return '';
  }
}

function classify(url) {
  const value = String(url || '').trim();

  if (/^magnet:/i.test(value)) return 'direct';

  const parsed = parse(value);
  if (huggingFaceFile(parsed)) return 'direct';
  if (isXUrl(value)) return 'x';
  if (isYouTubeUrl(value)) return 'youtube';
  if (isExtractorUrl(value)) return 'extractor';
  if (DIRECT_FILE.test(value)) return 'direct';
  if (parsed && MODEL_FILE.test(parsed.pathname)) return 'direct';

  return /^https?:/i.test(value) ? 'check' : 'direct';
}

module.exports = { classify, directLink, promisedName };
