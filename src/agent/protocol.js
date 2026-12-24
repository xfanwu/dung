'use strict';

/**
 * The Model Context Protocol, as much of it as a server with tools needs.
 *
 * Two generations are spoken side by side:
 *   - 2026-07-28: no handshake, every request names its version in `_meta`;
 *   - 2025-11-25 and earlier: `initialize` first, then plain requests.
 *
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning
 */

const { INSTRUCTIONS, TOOLS } = require('./tools');

const MODERN = ['2026-07-28'];
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const META = 'io.modelcontextprotocol/';
const CACHE = { ttlMs: 3600000, cacheScope: 'public' }; // the tools only change with an update

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const NO_METHOD = -32601;
const INVALID_PARAMS = -32602;
const UNSUPPORTED_VERSION = -32022;

const PROGRESS_MS = 3000;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * @param {object} options
 * @param {string} options.version   Dung's version
 * @param {(name: string, args: object, extra: { signal: AbortSignal, progress: (state: { message: string }) => void }) => Promise<object>} options.call
 * @param {(message: object) => void} options.write
 */
function createProtocol({ version, call, write }) {
  const serverInfo = { name: 'dung', title: 'Dung', version };
  const running = new Map(); // request id -> AbortController

  const fail = (id, code, message, data) =>
    write({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });

  const answer = (id, modern, result) =>
    write({
      jsonrpc: '2.0',
      id,
      result: modern ? { resultType: 'complete', ...result, _meta: { [`${META}serverInfo`]: serverInfo } } : result,
    });

  async function callTool(id, modern, params) {
    if (!TOOLS.some((tool) => tool.name === params.name)) {
      return fail(id, INVALID_PARAMS, `Unknown tool: ${params.name}`);
    }
    if (params.arguments !== undefined && !isObject(params.arguments)) {
      return fail(id, INVALID_PARAMS, 'arguments must be an object');
    }

    const controller = new AbortController();
    running.set(id, controller);

    // Long waits report progress, for clients that asked and would otherwise
    // take silence for a hang.
    const token = isObject(params._meta) ? params._meta.progressToken : undefined;
    let sentAt = 0;
    let step = 0;
    const progress = ({ message }) => {
      if (token === undefined || controller.signal.aborted || Date.now() - sentAt < PROGRESS_MS) return;
      sentAt = Date.now();
      step += 1; // must go up every time; percentages can stand still
      write({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: step, message } });
    };

    let result;
    try {
      const value = await call(params.name, params.arguments || {}, { signal: controller.signal, progress });
      result = { content: [{ type: 'text', text: JSON.stringify(value, null, 1) }], isError: false };
    } catch (err) {
      // The agent should read what went wrong and act on it, so this is a
      // result and not a protocol error.
      result = { content: [{ type: 'text', text: err.message }], isError: true };
    }
    running.delete(id);
    if (!controller.signal.aborted) answer(id, modern, result);
    return undefined;
  }

  function request({ id, method, params }) {
    const meta = isObject(params._meta) ? params._meta : {};
    const asked = meta[`${META}protocolVersion`];
    const modern = asked !== undefined || method === 'server/discover';

    if (modern) {
      if (typeof asked !== 'string') return fail(id, INVALID_PARAMS, `Missing _meta["${META}protocolVersion"]`);
      if (!MODERN.includes(asked)) {
        return fail(id, UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: [...MODERN, ...LEGACY], requested: asked });
      }
      if (!isObject(meta[`${META}clientCapabilities`])) {
        return fail(id, INVALID_PARAMS, `Missing _meta["${META}clientCapabilities"]`);
      }
    }

    switch (method) {
      case 'server/discover':
        return answer(id, true, { supportedVersions: [...MODERN, ...LEGACY], capabilities: { tools: {} }, instructions: INSTRUCTIONS, ...CACHE });
      case 'initialize':
        return answer(id, false, {
          protocolVersion: LEGACY.includes(params.protocolVersion) ? params.protocolVersion : LEGACY[0],
          capabilities: { tools: {} },
          serverInfo,
          instructions: INSTRUCTIONS,
        });
      case 'ping':
        return answer(id, modern, {});
      case 'tools/list':
        return answer(id, modern, { tools: TOOLS, ...(modern ? CACHE : {}) });
      case 'tools/call':
        return callTool(id, modern, params);
      default:
        return fail(id, NO_METHOD, `Method not found: ${method}`);
    }
  }

  return {
    /** One line from the client. */
    receive(line) {
      if (!line.trim()) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        fail(null, PARSE_ERROR, 'Parse error');
        return;
      }
      if (!isObject(message) || typeof message.method !== 'string') {
        // A response to something we never asked, or not JSON-RPC at all.
        if (!isObject(message) || !('result' in message || 'error' in message)) fail(null, INVALID_REQUEST, 'Invalid request');
        return;
      }
      const params = isObject(message.params) ? message.params : {};
      if (message.id === undefined || message.id === null) {
        if (message.method === 'notifications/cancelled') {
          const controller = running.get(params.requestId);
          if (controller) controller.abort();
        }
        return;
      }
      request({ id: message.id, method: message.method, params });
    },

    /** The client is gone. */
    close() {
      for (const controller of running.values()) controller.abort();
    },
  };
}

module.exports = { LEGACY, MODERN, createProtocol };
