'use strict';

/**
 * Settings → AI agents: tells the agents on this computer how to start Dung.
 *
 * Claude Code and Codex have a command for it, which knows their settings
 * best. Claude Desktop and Cursor read a JSON file: Dung adds its own entry and
 * leaves everything else as it is, or leaves the file alone when it can't be
 * read.
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const NAME = 'dung';
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const read = (file) => {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\ufeff/, '');
  } catch {
    return '';
  }
};

const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** Changes a JSON file in one step, keeping its indentation, rights and symlink. */
function editJson(file, change) {
  let target = file;
  let text = '';
  try {
    target = fs.realpathSync(file);
    text = fs.readFileSync(target, 'utf8').replace(/^\ufeff/, '');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const data = text.trim() ? parse(text) : {};
  if (!isObject(data) || (data.mcpServers !== undefined && !isObject(data.mcpServers))) {
    throw new Error(`${file} can’t be read as plain JSON, so Dung left it alone. Use “Copy setup” and add it by hand.`);
  }
  change(data);

  const indent = (/^([ \t]+)"/m.exec(text) || [null, '  '])[1];
  const mode = fs.statSync(target, { throwIfNoEntry: false })?.mode ?? 0o600;
  const draft = `${target}.dung-${process.pid}`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.writeFileSync(draft, `${JSON.stringify(data, null, indent)}\n`, { mode });
    fs.renameSync(draft, target);
  } finally {
    fs.rmSync(draft, { force: true });
  }
}

/** Where command line tools live. Apps started from the Finder don't get the shell's PATH. */
function toolFolders({ home, env, platform }) {
  const inPath = (env.PATH || env.Path || '').split(platform === 'win32' ? ';' : ':');
  if (platform === 'win32') return [...inPath, path.join(home, '.local', 'bin'), path.join(env.APPDATA || '', 'npm')].filter(Boolean);
  let nvm = [];
  try {
    const versions = path.join(home, '.nvm', 'versions', 'node');
    nvm = fs.readdirSync(versions).sort().reverse().map((version) => path.join(versions, version, 'bin'));
  } catch {
    /* no nvm */
  }
  const inHome = ['.local/bin', '.claude/local', '.npm-global/bin', '.bun/bin', '.volta/bin', '.asdf/shims', '.local/share/mise/shims'];
  return [...inPath, '/opt/homebrew/bin', '/usr/local/bin', ...inHome.map((dir) => path.join(home, dir)), ...nvm].filter(Boolean);
}

function findTool(name, folders, platform) {
  const files = platform === 'win32' ? [`${name}.exe`, `${name}.cmd`] : [name];
  for (const folder of folders) {
    for (const file of files) {
      const candidate = path.join(folder, file);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        /* keep looking */
      }
    }
  }
  return '';
}

function runTool(file, args, { home, env, folders, platform }) {
  const options = {
    cwd: home,
    timeout: 30000,
    windowsHide: true,
    // The tool may itself need node, which lives next to it.
    env: { ...env, PATH: [path.dirname(file), ...folders].join(platform === 'win32' ? ';' : ':') },
  };
  let command = [file, args];
  if (platform === 'win32' && /\.cmd$/i.test(file)) {
    // A .cmd only runs through the command prompt, which has its own quoting.
    const quoted = [file, ...args].map((part) => `"${part}"`).join(' ');
    command = [env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`]];
    options.windowsVerbatimArguments = true;
  }
  return new Promise((resolve, reject) => {
    execFile(...command, options, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const said = String(stderr || stdout || err.message).trim().split('\n').pop();
      return reject(new Error(said));
    });
  });
}

/**
 * @param {object} options
 * @param {string} options.exe       Dung's own program
 * @param {string} options.script    src/agent/stdio.js
 * @param {string} options.home
 * @param {object} [options.env]
 * @param {string} [options.platform]
 */
function createConnector({ exe, script, home, env = process.env, platform = process.platform }) {
  const entry = { type: 'stdio', command: exe, args: [script], env: { ELECTRON_RUN_AS_NODE: '1' } };
  const isMine = (found) => isObject(found) && found.command === exe && Array.isArray(found.args) && found.args[0] === script;
  const exists = (file) => fs.existsSync(file);

  const variable = 'ELECTRON_RUN_AS_NODE=1';
  const claudeArgs = ['mcp', 'add', '--env', variable, '--transport', 'stdio', '--scope', 'user', NAME, '--', exe, script];
  const codexArgs = ['mcp', 'add', NAME, '--env', variable, '--', exe, script];
  // PowerShell keeps a bare -- for itself.
  const plain = (part) => /^[\w./:=\\-]+$/.test(part) && !(platform === 'win32' && part === '--');
  const shown = (tool, args) => [tool, ...args].map((part) => (plain(part) ? part : `"${part}"`)).join(' ');

  const claudeJson = path.join(env.CLAUDE_CONFIG_DIR || home, '.claude.json');
  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  const cursorHome = path.join(home, '.cursor');

  function claudeDesktopFolder() {
    if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Claude');
    if (platform !== 'win32') return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Claude');
    // The Windows Store build keeps a copy of its own and ignores the usual one.
    const packages = path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Packages');
    try {
      const store = fs.readdirSync(packages).find((name) => name.startsWith('Claude_'));
      const own = store && path.join(packages, store, 'LocalCache', 'Roaming', 'Claude');
      if (own && exists(own)) return own;
    } catch {
      /* not from the Store */
    }
    return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Claude');
  }

  const jsonAgent = ({ id, name, folder, file, next }) => ({
    id,
    name,
    next,
    found: () => exists(folder),
    connected: () => isMine((parse(read(file)) || {}).mcpServers?.[NAME]),
    connect: () => editJson(file, (data) => {
      data.mcpServers = { ...data.mcpServers, [NAME]: entry };
    }),
    disconnect: () => editJson(file, (data) => {
      if (data.mcpServers) delete data.mcpServers[NAME];
    }),
  });

  const toolAgent = ({ id, name, tool, folder, connected, taken = () => false, add, remove, next }) => {
    const folders = toolFolders({ home, env, platform });
    const binary = findTool(tool, folders, platform);
    const run = async (args) => {
      if (!binary) throw new Error(`Dung can’t find the ${tool} command. Run it yourself: ${shown(tool, args)}`);
      return runTool(binary, args, { home, env, folders, platform });
    };
    return {
      id,
      name,
      next,
      connected,
      found: () => Boolean(binary) || exists(folder),
      // Installed, but its command is nowhere to be found: offer it to paste.
      command: binary ? '' : shown(tool, add),
      connect: async () => {
        if (taken()) await run(remove);
        await run(add);
      },
      disconnect: () => run(remove),
    };
  };

  const agents = () => {
    const desktop = claudeDesktopFolder();
    const inClaudeCode = () => (parse(read(claudeJson)) || {}).mcpServers?.[NAME];
    return [
      toolAgent({
        id: 'claude-code',
        name: 'Claude Code',
        tool: 'claude',
        folder: claudeJson,
        connected: () => isMine(inClaudeCode()),
        taken: () => Boolean(inClaudeCode()), // it refuses a name it already has
        add: claudeArgs,
        remove: ['mcp', 'remove', '--scope', 'user', NAME],
        next: 'New sessions can use Dung.',
      }),
      jsonAgent({
        id: 'claude-desktop',
        name: 'Claude Desktop',
        folder: desktop,
        file: path.join(desktop, 'claude_desktop_config.json'),
        next: 'Quit Claude and open it again to use Dung.',
      }),
      toolAgent({
        id: 'codex',
        name: 'Codex',
        tool: 'codex',
        folder: codexHome,
        connected: () => {
          const text = read(path.join(codexHome, 'config.toml'));
          const mine = /^\[mcp_servers\.(?:dung|"dung")\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text);
          const plain = mine ? mine[1].replace(/\\\\/g, '\\') : '';
          return plain.includes(exe) && plain.includes(script);
        },
        add: codexArgs,
        remove: ['mcp', 'remove', NAME],
        next: 'New sessions can use Dung, in the ChatGPT app too.',
      }),
      jsonAgent({
        id: 'cursor',
        name: 'Cursor',
        folder: cursorHome,
        file: path.join(cursorHome, 'mcp.json'),
        next: 'Restart Cursor to use Dung.',
      }),
    ];
  };

  const pick = (id) => {
    const agent = agents().find((one) => one.id === id);
    if (!agent) throw new Error('Dung doesn’t know that agent.');
    return agent;
  };
  const show = ({ id, name, next, command = '', connected }) => ({ id, name, next, command, connected: connected() });

  return {
    /** Why agents can't be connected to this copy of Dung, or ''. */
    blocked() {
      if (platform === 'win32' && env.PORTABLE_EXECUTABLE_FILE) {
        return 'The portable Dung has no fixed place on this computer, so agents can’t find it. Install Dung with the setup file first.';
      }
      if (platform === 'darwin' && /^\/Volumes\/|\/AppTranslocation\//.test(exe)) {
        return 'Move Dung to the Applications folder and open it from there, so agents can find it.';
      }
      return '';
    },

    /** The agents found on this computer. */
    list: () => agents().filter((agent) => agent.found()).map(show),

    async connect(id) {
      await pick(id).connect();
      const agent = pick(id);
      if (!agent.connected()) throw new Error(`${agent.name} didn’t keep the setting. Use “Copy setup” and add it by hand.`);
      return show(agent);
    },

    async disconnect(id) {
      await pick(id).disconnect();
      return show(pick(id));
    },

    /** To paste into any other agent. */
    snippet: () => JSON.stringify({ mcpServers: { [NAME]: entry } }, null, 2),
  };
}

module.exports = { createConnector };
