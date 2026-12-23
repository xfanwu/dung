'use strict';

/**
 * yt-dlp backend for sites aria2 cannot handle on its own.
 *
 * YouTube, Instagram and friends serve DASH: the video and audio arrive as
 * separate streams that must be muxed, and the URLs are signed and short-lived.
 * aria2 downloads bytes; it does not speak those protocols. yt-dlp does the
 * extraction, the format selection and the merge (via ffmpeg), so for these
 * sites it is the downloader, not a resolver.
 *
 * TikTok is the happy case: it also exposes a progressive MP4, but routing
 * everything through one backend keeps the behaviour predictable.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The only sites that go to yt-dlp. Everything else is checked and handed to
// aria2 (see routing.js), so an ordinary file never pulls in yt-dlp.
const SUPPORTED = [
  /^https?:\/\/(?:www\.|vm\.)?tiktok\.com\//i,
  /^https?:\/\/(?:www\.)?instagram\.com\//i,
  /^https?:\/\/(?:www\.)?vimeo\.com\//i,
  /^https?:\/\/(?:www\.|m\.)?facebook\.com\//i,
  /^https?:\/\/fb\.watch\//i,
  /^https?:\/\/(?:www\.)?twitch\.tv\//i,
  /^https?:\/\/(?:www\.|m\.)?bilibili\.com\//i,
  /^https?:\/\/b23\.tv\//i,
  /^https?:\/\/(?:www\.|m\.|on\.)?soundcloud\.com\//i,
  /^https?:\/\/(?:www\.)?streamable\.com\//i,
  /^https?:\/\/(?:www\.)?dailymotion\.com\//i,
  /^https?:\/\/dai\.ly\//i,
  // Pinterest: every country domain (pinterest.com, .co.uk, .de, .com.au …)
  // and pin.it short links.
  /^https?:\/\/(?:[a-z]{2,3}\.)?pinterest\.(?:com|ca|ch|cl|de|dk|es|fr|ie|it|jp|nz|pt|se|at|co\.uk|co\.kr|com\.au|com\.mx)\//i,
  /^https?:\/\/pin\.it\//i,
];

function isExtractorUrl(url) {
  return SUPPORTED.some((pattern) => pattern.test(String(url || '').trim()));
}

function binaryName() {
  return process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
}

function findYtDlp(preferred, binDir) {
  const name = binaryName();
  const candidates = [
    preferred,
    binDir ? path.join(binDir, name) : null,
    // GUI apps on macOS don't get the shell's PATH, so name the usual homes.
    '/opt/homebrew/bin/yt-dlp',
    '/usr/local/bin/yt-dlp',
    '/opt/local/bin/yt-dlp',
    '/usr/bin/yt-dlp',
    path.join(os.homedir(), '.local', 'bin', name),
    ...(process.platform === 'win32'
      ? [
          path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', name),
          path.join(process.env.USERPROFILE || '', 'scoop', 'shims', name),
          path.join(process.env.ProgramData || '', 'chocolatey', 'bin', name),
        ]
      : []),
    ...(process.env.PATH || '')
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, name)),
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function downloadUrl() {
  return process.platform === 'win32'
    ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
    : 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos';
}

const PROGRESS = /\[download\]\s+([\d.]+)%\s+of\s+~?\s*([\d.]+)\s*([KMGT]?i?B)(?:\s+at\s+([\d.]+)\s*([KMGT]?i?B)\/s)?(?:\s+ETA\s+([\d:]+))?/i;

function unitToBytes(value, unit) {
  const scale = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, TIB: 1024 ** 4 };
  return Number(value) * (scale[unit.toUpperCase()] || 1);
}

function run(binary, args, { onLine, timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (onLine) chunk.toString().split('\n').forEach((line) => line && onLine(line));
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.message, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

async function probe(binary, url) {
  const args = ['-J', '--no-warnings', '--no-playlist', '--skip-download', '--socket-timeout', '15'];
  args.push(url);

  // Real sites routinely take 25-30s to answer, so the hard ceiling is well
  // above the 12s mark where the UI switches to "still detecting".
  const result = await run(binary, args, { timeoutMs: 45000 });
  if (result.code !== 0) {
    const line = (result.stderr || '').split('\n').find((entry) => entry.includes('ERROR')) || 'extraction failed';
    const message = line.replace(/^ERROR:\s*/, '').trim();
    if (/private|login required|rate-limit/i.test(message)) {
      throw new Error(`This post is not publicly accessible: ${message}`);
    }

    throw new Error(message);
  }

  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error('yt-dlp returned unreadable metadata');
  }
}

function safeName(value, fallback = 'video') {
  const cleaned = String(value || '')
    .replace(/[\\/:*?"<>|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

/**
 * ffmpeg is only needed to merge separate video and audio streams. It is not
 * bundled, so look for one the user already has (app bin dir, common places,
 * PATH). When there is none, downloads fall back to the best single file that
 * already carries both picture and sound, instead of failing.
 */
function findFfmpeg(binDir) {
  const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [
    binDir ? path.join(binDir, name) : null,
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/usr/bin/ffmpeg',
    ...(process.env.PATH || '')
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, name)),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

// Best video + best audio merged when ffmpeg exists; otherwise the best file
// that is already complete on its own (no merge step that could fail).
function formatArgs(ffmpeg) {
  return ffmpeg
    ? ['-f', 'bv*+ba/b', '--merge-output-format', 'mp4', '--ffmpeg-location', ffmpeg]
    : ['-f', 'b[ext=mp4]/b'];
}

/**
 * Starts a download. Returns the child process so the caller can cancel it.
 *
 * @param {object} options
 * @param {(p: {percent: number, speed: number, eta: string, total: number}) => void} options.onProgress
 */
const FILE_MARK = 'DUNG_FILE:';

function startDownload(binary, { url, dir, out, ffmpeg = null, onProgress, onLog, onFile }) {
  if (onLog) onLog(ffmpeg ? `[yt-dlp] merging best video+audio with ${ffmpeg}` : '[yt-dlp] no ffmpeg: using the best single file');
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--newline',
    '--progress',
    ...formatArgs(ffmpeg),
    '--no-mtime',
    // yt-dlp names the file itself (the real extension can differ from the
    // guess, e.g. Pinterest's HLS streams), so ask it where the file ended up
    // instead of assuming a name. --print implies --quiet; --progress above
    // keeps the progress lines coming.
    '--no-simulate',
    '--print',
    `after_move:${FILE_MARK}%(filepath)s`,
    '-o',
    path.join(dir.replace(/%/g, '%%'), out),
  ];

  args.push(url);

  const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });

  const handle = (chunk) => {
    const text = chunk.toString();
    for (const line of text.split('\n')) {
      if (!line) continue;

      const match = PROGRESS.exec(line);
      if (match) {
        const percent = Number(match[1]);
        const total = unitToBytes(match[2], match[3]);
        const speed = match[4] ? unitToBytes(match[4], match[5]) : 0;
        onProgress({ percent, total, speed, eta: match[6] || '' });
        continue;
      }

      if (line.startsWith(FILE_MARK)) {
        if (onFile) onFile(line.slice(FILE_MARK.length).trim());
        continue;
      }
      if (onLog && !/^\s*$/.test(line)) onLog(`[yt-dlp] ${line.trim()}`);
    }
  };

  child.stdout.on('data', handle);
  child.stderr.on('data', handle);

  return child;
}

module.exports = {
  findFfmpeg,
  formatArgs,
  isExtractorUrl,
  findYtDlp,
  downloadUrl,
  binaryName,
  probe,
  startDownload,
  safeName,
};
