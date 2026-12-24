'use strict';

/** Dung's end of the private line to its MCP connector (src/agent/link.js). */

const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const { address, proof, readLines, sameText } = require('../agent/link');

const HELLO_MS = 5000;

/**
 * @param {object} options
 * @param {string} options.profile
 * @param {(tool: string, args: object, extra: { signal: AbortSignal, progress: (state: object) => void }) => Promise<object>} options.run
 * @param {() => boolean} options.leaving  Dung is quitting and takes no new requests
 * @param {(line: string) => void} options.log
 */
function createAgentServer({ profile, run, leaving, log }) {
  const at = address(profile);
  const key = randomBytes(32).toString('hex');
  const sockets = new Set();
  let active = 0;

  function serve(socket) {
    const running = new Map(); // request id -> AbortController
    const nonce = randomBytes(16).toString('hex');
    let trusted = false;
    const timer = setTimeout(() => socket.destroy(), HELLO_MS);
    const send = (message) => {
      if (socket.writable) socket.write(`${JSON.stringify(message)}\n`);
    };

    async function handle({ id, tool, args }) {
      if (leaving()) return send({ id, again: true });
      send({ id, got: true });
      const controller = new AbortController();
      running.set(id, controller);
      active += 1;
      try {
        const result = await run(tool, args || {}, { signal: controller.signal, progress: (progress) => send({ id, progress }) });
        send({ id, result });
      } catch (err) {
        if (!controller.signal.aborted) log(`[agent] ${tool}: ${err.message}`);
        send({ id, error: err.message });
      } finally {
        active -= 1;
        running.delete(id);
      }
      return undefined;
    }

    sockets.add(socket);
    readLines(socket, (text) => {
      let message;
      try {
        message = Object(JSON.parse(text));
      } catch {
        socket.destroy();
        return;
      }
      if (!trusted && message.hello) {
        send({ nonce, proof: proof(key, 'dung', message.hello) });
      } else if (!trusted) {
        if (!sameText(message.proof, proof(key, 'agent', nonce))) {
          socket.destroy();
          return;
        }
        trusted = true;
        clearTimeout(timer);
        send({ ready: true });
      } else if (message.cancel) {
        const controller = running.get(message.id);
        if (controller) controller.abort();
      } else {
        handle(message);
      }
    });
    socket.on('error', () => {}); // 'close' follows
    socket.on('close', () => {
      clearTimeout(timer);
      sockets.delete(socket);
      for (const controller of running.values()) controller.abort();
    });
  }

  const server = net.createServer(serve);
  server.on('error', (err) => log(`[agent] not available: ${err.message}`));

  return {
    /** Dung works without agents, so trouble here is only noted. */
    listen() {
      try {
        fs.mkdirSync(path.dirname(at.key), { recursive: true });
        // Left behind by a crash. Only one Dung runs per profile, so it isn't in use.
        fs.rmSync(at.key, { force: true });
        if (process.platform !== 'win32') fs.rmSync(at.socket, { force: true });
        fs.writeFileSync(at.key, key, { mode: 0o600 });
        server.listen(at.socket, () => {
          if (process.platform !== 'win32') fs.chmodSync(at.socket, 0o600);
        });
      } catch (err) {
        log(`[agent] not available: ${err.message}`);
      }
    },

    /** Is an agent waiting for an answer right now? */
    active: () => active > 0,

    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
      try {
        fs.rmSync(at.key, { force: true });
      } catch {
        /* the next Dung writes its own */
      }
    },
  };
}

module.exports = { createAgentServer };
