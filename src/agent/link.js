'use strict';

/**
 * The private line between the MCP connector and the running Dung.
 *
 * A socket in Dung's profile folder (a named pipe on Windows), never a network
 * port: web pages can reach those. Both sides first prove that they know the
 * key from a file only this user can read; it changes at every start.
 *
 * One JSON message per line. The connector sends { hello: nonce }, Dung answers
 * { nonce, proof }, the connector { proof }, Dung { ready }. Then the connector
 * sends { id, tool, args } and { id, cancel }, and Dung answers each request
 * with { id, got }, followed by { id, progress }… and { id, result } or
 * { id, error }. { id, again } means Dung is just quitting: ask the next one.
 */

const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const START_MS = 30000; // a cold start on a slow disk
const RELAUNCH_MS = 4000; // the first try can meet a Dung that is still quitting
const HELLO_MS = 3000;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Dung's profile folder, as Electron's app.getPath('userData') finds it. */
function profileDir({ productName, name }) {
  if (process.env.DUNG_PROFILE) return process.env.DUNG_PROFILE; // tests
  const app = productName || name;
  // The account's home, not $HOME: agents may run their tools with another one.
  if (process.platform === 'darwin') return path.join(os.userInfo().homedir, 'Library', 'Application Support', app);
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), app);
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), app);
}

function address(profile) {
  const key = path.join(profile, 'agent.key');
  const id = createHash('sha256').update(path.resolve(profile).toLowerCase()).digest('hex').slice(0, 16);
  if (process.platform === 'win32') return { socket: `\\\\.\\pipe\\dung-${id}`, key };
  const socket = path.join(profile, 'agent.sock');
  // Socket paths are limited to about 104 bytes on macOS.
  return { socket: Buffer.byteLength(socket) < 100 ? socket : `/tmp/dung-${id}.sock`, key };
}

/** Calls `onLine` for every full line of a text stream. */
function readLines(stream, onLine) {
  let rest = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) onLine(line);
  });
}

// Said, not repaired: starting Dung again by itself would undo what the user
// has just done.
const QUIT =
  'Dung was quit while working on this, most likely by the user, so check with them before you go on. ' +
  'This request may not have been carried out. Downloads that had started continue the next time Dung runs.';
const AGAIN = Symbol('again');

/** Proves knowing the key without saying it: the name of a pipe can be guessed, and
    another user could be the one listening there. */
const proof = (key, side, nonce) => createHmac('sha256', key).update(`${side} ${nonce}`).digest('hex');
const sameText = (a, b) => typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// Dung is being replaced by a newer one and must not be started until then.
const UPDATING = 'updating';
const UPDATE_MS = 180000;

function isUpdating(profile) {
  try {
    return Date.now() - Number(fs.readFileSync(path.join(profile, UPDATING), 'utf8')) < UPDATE_MS;
  } catch {
    return false;
  }
}

/** One open line to Dung. Resolves once both have shown that they know the key. */
function connect(profile) {
  return new Promise((resolve, reject) => {
    const at = address(profile);
    const key = fs.readFileSync(at.key, 'utf8');
    const socket = net.connect(at.socket);
    const pending = new Map();
    let lastId = 0;
    const timer = setTimeout(() => socket.destroy(new Error('no answer')), HELLO_MS);

    const send = (message) => socket.write(`${JSON.stringify(message)}\n`);
    const line = {
      open: true,
      close: () => socket.destroy(),
      request: (tool, args, { signal, progress }) =>
        new Promise((done, failed) => {
          lastId += 1;
          const id = lastId;
          pending.set(id, { done, failed, progress, got: false });
          signal.addEventListener('abort', () => {
            if (pending.delete(id)) send({ id, cancel: true });
            failed(new Error('Cancelled'));
          }, { once: true });
          send({ id, tool, args });
        }),
    };

    const nonce = randomBytes(16).toString('hex');
    let known = false; // is it really Dung?
    socket.on('connect', () => send({ hello: nonce }));
    readLines(socket, (text) => {
      let message;
      try {
        message = Object(JSON.parse(text));
      } catch {
        socket.destroy(); // not Dung
        return;
      }
      if (!known) {
        known = sameText(message.proof, proof(key, 'dung', nonce));
        if (known) send({ proof: proof(key, 'agent', message.nonce) });
        else socket.destroy();
        return;
      }
      if (message.ready) {
        clearTimeout(timer);
        resolve(line);
        return;
      }
      const request = pending.get(message.id);
      if (!request) return;
      if (message.got) request.got = true;
      else if (message.progress) request.progress(message.progress);
      else {
        pending.delete(message.id);
        if (message.again) request.done(AGAIN);
        else if (message.error !== undefined) request.failed(new Error(message.error));
        else request.done(message.result);
      }
    });
    socket.on('error', () => {}); // 'close' follows
    socket.on('close', () => {
      clearTimeout(timer);
      line.open = false;
      reject(new Error('closed'));
      for (const request of pending.values()) {
        // Never picked up: the next Dung can do it, and not twice.
        if (request.got) request.failed(new Error(QUIT));
        else request.done(AGAIN);
      }
      pending.clear();
    });
  });
}

/**
 * @param {object} options
 * @param {string} options.profile
 * @param {() => void} options.launch  starts Dung in the background
 */
function createLink({ profile, launch }) {
  let opening = null;

  async function open() {
    let deadline = Date.now() + START_MS;
    let launchedAt = 0;
    while (Date.now() < deadline) {
      try {
        return await connect(profile);
      } catch {
        if (isUpdating(profile)) {
          deadline = Date.now() + START_MS;
        } else if (Date.now() - launchedAt > RELAUNCH_MS) {
          launchedAt = Date.now();
          launch();
        }
        await delay(150);
      }
    }
    throw new Error('Dung did not start. Ask the user to open it once, then try again.');
  }

  // Calls made at the same time share one line, and one start of Dung.
  async function line() {
    for (;;) {
      const mine = opening;
      const current = mine && (await mine.catch(() => null));
      if (current && current.open) return current;
      if (opening !== mine) continue; // another call is already at it
      opening = open();
      return opening;
    }
  }

  return {
    async request(tool, args, extra) {
      for (let tries = 0; tries < 5; tries += 1) {
        const current = await line();
        if (extra.signal.aborted) throw new Error('Cancelled');
        const result = await current.request(tool, args, extra);
        if (result !== AGAIN) return result;
        current.close();
        await delay(300);
      }
      throw new Error('Dung keeps quitting. Ask the user to open it, then try again.');
    },
  };
}

module.exports = { UPDATING, address, createLink, profileDir, proof, readLines, sameText };
