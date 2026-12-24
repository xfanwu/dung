'use strict';

/**
 * Thin, opinionated wrapper around an aria2c RPC daemon.
 *
 * Design notes (learned the hard way):
 *  - `--no-conf=true` ignores ~/.aria2/aria2.conf, so a stray `enable-rpc`
 *    or `split=10` in the user's config cannot hijack or corrupt a download.
 *  - The secret is generated per launch and never leaves the main process.
 *  - `completedLength` from the RPC is the source of truth for progress,
 *    because `--file-allocation=none` pre-truncates the file to its final
 *    size on disk.
 */

const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const IS_WIN = process.platform === 'win32';
const BINARY_NAME = IS_WIN ? 'aria2c.exe' : 'aria2c';

const NOMINAL_PATHS = IS_WIN
  ? [
      path.join(process.env.LOCALAPPDATA || '', 'aria2', BINARY_NAME),
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'aria2', BINARY_NAME),
      path.join(process.env.ProgramData || '', 'chocolatey', 'bin', BINARY_NAME),
      path.join(process.env.USERPROFILE || '', 'scoop', 'shims', BINARY_NAME),
    ]
  : [
      '/opt/homebrew/bin/aria2c',
      '/usr/local/bin/aria2c',
      '/opt/local/bin/aria2c',
      '/usr/bin/aria2c',
    ];

// Debug switch: make only the *first* lookup fail, so the install-then-
// redetect flow can be exercised on a machine that already has aria2.
let forcedMissing = process.env.ARIA2C_FORCE_MISSING === '1';

function findAria2(preferred) {
  if (forcedMissing) {
    forcedMissing = false;
    return null;
  }

  const fromPath = (process.env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir) => path.join(dir, BINARY_NAME));

  const candidates = [
    preferred,
    path.join(process.resourcesPath || '', 'bin', BINARY_NAME),
    ...NOMINAL_PATHS,
    ...fromPath,
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* try the next one */
    }
  }
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const num = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

/**
 * A speed limit the way aria2 takes it: bytes, K or M per second. It refuses to
 * start with anything else, "1G" included. '0' is no limit.
 */
function limitFor(value) {
  const match = /^(\d{1,9})([KMG]?)$/i.exec(String(value || '0').trim());
  if (!match) return '0';
  const unit = match[2].toUpperCase();
  const amount = Number(match[1]);
  if (amount * { '': 1, K: 2 ** 10, M: 2 ** 20, G: 2 ** 30 }[unit] > 2 ** 40) return '0';
  return unit === 'G' ? `${amount * 1024}M` : `${amount}${unit}`;
}

// All of aria2's answer that Dung reads. The rest (a map of every piece) is
// most of its size.
const KEYS = [
  'gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'connections', 'errorCode', 'errorMessage',
  'dir', 'files', 'bittorrent', 'infoHash', 'following', 'followedBy', 'seeder',
];

function magnetFor(raw) {
  return raw.infoHash ? `magnet:?xt=urn:btih:${String(raw.infoHash).toLowerCase()}` : '';
}

function normalize(raw, meta = {}) {
  const file = raw.files && raw.files[0] ? raw.files[0] : {};
  const bt = raw.bittorrent || null;
  const torrentName = bt && bt.info && bt.info.name;
  // A torrent's own name and folder (multi-file torrents live in a folder).
  // On Windows aria2 says C:/a/b, and Dung compares it with C:\a\b.
  const said = torrentName && raw.dir ? path.join(raw.dir, torrentName) : file.path;
  const filePath = said ? path.normalize(said) : '';
  const uri = (file.uris && file.uris[0] && file.uris[0].uri) || magnetFor(raw);

  let status = raw.status;
  let name = filePath ? path.basename(filePath) : decodeURIComponent(uri.split('/').pop() || 'unknown');
  const total = num(raw.totalLength);
  const completed = num(raw.completedLength);

  if (bt && !torrentName) {
    // Magnet link, first step: fetching the torrent's metadata from peers.
    if (status === 'active' || status === 'waiting') status = 'probing';
    name = 'Torrent info';
  } else if (bt && status === 'active' && (raw.seeder === 'true' || (total > 0 && completed >= total))) {
    // Finished and only seeding: for Dung that is done.
    status = 'complete';
  }

  return {
    gid: raw.gid,
    status,
    totalLength: total,
    completedLength: completed,
    downloadSpeed: status === 'complete' ? 0 : num(raw.downloadSpeed),
    connections: num(raw.connections),
    split: meta.split || 0,
    maxConnectionPerServer: meta.maxConnectionPerServer || 0,
    errorCode: num(raw.errorCode),
    errorMessage: raw.errorMessage || '',
    dir: raw.dir || '',
    path: filePath,
    url: uri,
    name,
    torrent: Boolean(bt),
    // A magnet's info, or a .torrent file, turns into the real download under a
    // new id. Say which one it continues, so it isn't shown as a second one.
    from: raw.following || '',
  };
}

class Aria2 extends EventEmitter {
  constructor() {
    super();
    this.process = null;
    this.binary = null;
    this.port = 0;
    this.secret = crypto.randomBytes(16).toString('hex');
    this.pollTimer = null;
    this.polling = false;
    this.lastError = '';
    this.defaultSplit = 4;
    this.defaultConnections = 4;
    this.meta = new Map();
    this.magnets = new Map(); // info hash -> the magnet link as it was pasted
    this.links = new Map(); // gid -> its link, for the torrent that comes out of a .torrent file
  }

  get running() {
    return Boolean(this.process && this.process.exitCode === null && !this.process.killed);
  }

  async start(options = {}) {
    if (this.running) return this.info();

    this.binary = findAria2(options.aria2Path);
    if (!this.binary) {
      throw new Error('aria2c not found (the copy bundled with Dung is missing)');
    }

    this.port = await freePort();
    this.lastError = '';

    const connections = clamp(options.connections, 1, 16, 4);
    const split = clamp(options.split, 1, 16, 4);

    this.defaultSplit = split;
    this.defaultConnections = connections;

    const args = [
      '--no-conf=true',
      '--enable-rpc=true',
      '--rpc-listen-all=false',
      `--rpc-listen-port=${this.port}`,
      `--rpc-secret=${this.secret}`,
      '--rpc-allow-origin-all=false',
      `--dir=${options.dir}`,
      '--file-allocation=none',
      // Never "continue" a file aria2 did not start: with --continue=true a
      // same-named file of the user's is treated as a partial download and
      // overwritten. aria2 still resumes its own downloads from their .aria2
      // control files (and the session); foreign files become a conflict the
      // user decides on.
      '--continue=false',
      '--auto-file-renaming=false',
      '--allow-overwrite=false',
      '--summary-interval=0',
      '--console-log-level=warn',
      '--max-concurrent-downloads=5',
      `--max-connection-per-server=${connections}`,
      `--split=${split}`,
      '--min-split-size=8M',
      `--max-overall-download-limit=${limitFor(options.globalLimit)}`,
      '--check-certificate=true',
      '--follow-torrent=mem',
      // Stop seeding as soon as a torrent finishes. aria2's default seeds until
      // the upload ratio reaches 1.0, which with few peers is never: the
      // download then stays "active" at 100% with 0 B/s forever.
      '--seed-time=0',
    ];

    // DHT: the trackerless way to find peers. Without bootstrap nodes and a
    // saved routing table a fresh install knows no DHT nodes, so a magnet
    // link with no trackers could never start. Bootstrap from the standard
    // public routers (what qBittorrent/Transmission use) and keep the table in
    // Dung's data folder so later launches find peers faster.
    if (options.dhtDir) {
      fs.mkdirSync(options.dhtDir, { recursive: true });
      args.push(
        '--enable-dht=true',
        '--enable-dht6=true',
        '--dht-entry-point=router.bittorrent.com:6881',
        '--dht-entry-point6=dht.libtorrent.org:25401',
        `--dht-file-path=${path.join(options.dhtDir, 'dht.dat')}`,
        `--dht-file-path6=${path.join(options.dhtDir, 'dht6.dat')}`,
        '--enable-peer-exchange=true'
      );
    }

    if (options.sessionFile) {
      fs.mkdirSync(path.dirname(options.sessionFile), { recursive: true });
      const hasSession =
        fs.existsSync(options.sessionFile) && fs.statSync(options.sessionFile).size > 0;

      if (hasSession) {
        args.push(`--input-file=${options.sessionFile}`);
      }
      args.push(`--save-session=${options.sessionFile}`, '--save-session-interval=5');
    }

    this.process = spawn(this.binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });

    const relay = (chunk) => {
      const text = chunk.toString().trim();
      if (text) this.emit('log', text);
    };
    this.process.stdout.on('data', relay);
    this.process.stderr.on('data', relay);

    this.process.on('exit', (code, signal) => {
      this.stopPolling();
      this.emit('exit', { code, signal });
    });

    await this.waitForRpc();
    this.startPolling();
    return this.info();
  }

  info() {
    return {
      running: this.running,
      binary: this.binary,
      port: this.port,
      pid: this.process ? this.process.pid : null,
    };
  }

  async waitForRpc(timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const version = await this.rpc('aria2.getVersion');
        this.emit('log', `aria2 ${version.version} ready on port ${this.port}`);
        return;
      } catch (err) {
        this.lastError = err.message;
        await delay(150);
      }
    }
    throw new Error(`aria2c did not come up: ${this.lastError}`);
  }

  async rpc(method, params = []) {
    const payload = {
      jsonrpc: '2.0',
      id: 'aria2-desktop',
      method,
      params: [`token:${this.secret}`, ...params],
    };

    const response = await fetch(`http://127.0.0.1:${this.port}/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });

    // aria2 answers JSON-RPC errors with HTTP 400 *and* a JSON body that says
    // what went wrong; prefer that message over the bare status.
    let body = null;
    try {
      body = await response.json();
    } catch {
      /* not JSON */
    }
    if (!response.ok && !(body && body.error)) {
      throw new Error(`aria2 RPC responded ${response.status}`);
    }
    if (body.error) {
      throw new Error(body.error.message || 'aria2 RPC error');
    }
    return body.result;
  }

  startPolling(interval = 700) {
    this.stopPolling();
    this.pollTimer = setInterval(() => this.tick(), interval);
  }

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async tick() {
    if (this.polling || !this.running) return;
    this.polling = true;
    try {
      const [active, waiting, stopped, global] = await Promise.all([
        this.rpc('aria2.tellActive', [KEYS]),
        this.rpc('aria2.tellWaiting', [0, 5000, KEYS]),
        this.rpc('aria2.tellStopped', [0, 1000, KEYS]), // aria2 keeps 1000
        this.rpc('aria2.getGlobalStat'),
      ]);

      this.emit('update', {
        // A finished magnet metadata step hands over to a new download
        // (followedBy); showing it would look like a second, empty file.
        // Nor is a cancelled one still worth a row while aria2 lets go of it.
        items: [...active, ...waiting, ...stopped]
          .filter((raw) => !(raw.followedBy && raw.followedBy.length && raw.status === 'complete') && raw.status !== 'removed')
          .map((raw) => {
            const item = normalize(raw, this.meta.get(raw.gid) || {
              split: this.defaultSplit,
              maxConnectionPerServer: this.defaultConnections,
            });
            // aria2 only keeps the hash; the pasted link also has the trackers.
            if (item.torrent) item.url = this.magnets.get(String(raw.infoHash).toLowerCase()) || this.links.get(raw.following) || item.url;
            return item;
          }),
        global: {
          downloadSpeed: num(global.downloadSpeed),
          numActive: num(global.numActive),
          numWaiting: num(global.numWaiting),
          numStopped: num(global.numStopped),
        },
      });
    } catch (err) {
      this.lastError = err.message;
      this.emit('log', `poll failed: ${err.message}`);
    } finally {
      this.polling = false;
    }
  }

  // Ask again now instead of at the next poll, so a click shows at once.
  async refresh() {
    while (this.polling) await delay(20);
    await this.tick();
  }

  async add(urls, options = {}) {
    // aria2 keeps its list of downloads as lines of text. A line break in a link
    // would add a line there: another download, with options of its own.
    if ([...urls, ...Object.values(options)].some((text) => /[\u0000-\u001f\u007f]/.test(String(text)))) {
      throw new Error('That link is broken: there is a line break or another invisible character in it.');
    }
    const gid = await this.rpc('aria2.addUri', [urls, options]);
    const magnet = /^magnet:\?.*?xt=urn:btih:([a-f0-9]{40})/i.exec(urls[0]);
    if (magnet) this.magnets.set(magnet[1].toLowerCase(), urls[0]);
    else this.links.set(gid, urls[0]);

    // aria2 does not report per-download split/connection settings through
    // tellStatus, so remember what this download was actually created with.
    this.meta.set(gid, {
      split: num(options.split) || this.defaultSplit,
      maxConnectionPerServer: num(options['max-connection-per-server']) || this.defaultConnections,
    });

    return gid;
  }

  // Pause/Resume race the download itself: it can finish (or already be
  // paused/running) between the click and the call. Those are not errors.
  async statusOf(gid) {
    try {
      return (await this.rpc('aria2.tellStatus', [gid, ['status']])).status;
    } catch {
      return 'gone';
    }
  }

  async pause(gid) {
    try {
      return await this.rpc('aria2.forcePause', [gid]);
    } catch (err) {
      const status = await this.statusOf(gid);
      if (status !== 'active' && status !== 'waiting') return null;
      try {
        return await this.rpc('aria2.pause', [gid]);
      } catch {
        if ((await this.statusOf(gid)) !== 'active') return null;
        throw err;
      }
    }
  }

  async resume(gid) {
    try {
      return await this.rpc('aria2.unpause', [gid]);
    } catch (err) {
      if ((await this.statusOf(gid)) !== 'paused') return null;
      throw err;
    }
  }

  async remove(gid) {
    try {
      return await this.rpc('aria2.forceRemove', [gid]);
    } catch {
      return null;
    }
  }

  /** The full paths of a download's files. */
  async files(gid) {
    try {
      return (await this.rpc('aria2.getFiles', [gid])).map((one) => path.normalize(one.path));
    } catch {
      return [];
    }
  }

  async clearResult(gid) {
    try {
      return await this.rpc('aria2.removeDownloadResult', [gid]);
    } catch {
      return null;
    }
  }

  async shutdown() {
    this.stopPolling();
    if (!this.process) return;

    try {
      // The list of unfinished downloads is written every 5s. Write it now: an
      // old one would fetch a file that has just finished all over again.
      await Promise.race([this.rpc('aria2.saveSession').then(() => this.rpc('aria2.shutdown')), delay(1500)]);
    } catch {
      /* daemon already gone */
    }

    const child = this.process;
    this.process = null;

    // Usually gone in a moment; a busy one gets time to note how far it was.
    const gone = () => child.exitCode !== null || child.signalCode !== null;
    if (!gone()) child.kill('SIGTERM');
    for (let waited = 0; !gone() && waited < 2000; waited += 50) await delay(50);
    if (!gone()) child.kill('SIGKILL');
  }
}

function clamp(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = Aria2;
module.exports.findAria2 = findAria2;
module.exports.limitFor = limitFor;
