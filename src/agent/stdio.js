'use strict';

/**
 * Dung for AI agents: a local MCP server on stdin and stdout.
 *
 * Agents start this file with Dung's own program (ELECTRON_RUN_AS_NODE=1), so
 * nothing else has to be installed. It only passes messages on. The downloads
 * happen in Dung itself, which is started without a window when it isn't
 * running and goes on after the agent has left.
 *
 * Loads everything up front: an update may replace these files while it runs.
 */

const { spawn } = require('node:child_process');
const path = require('node:path');

const pkg = require('../../package.json');
const { createLink, profileDir, readLines } = require('./link');
const { createProtocol } = require('./protocol');

const ROOT = path.join(__dirname, '..', '..');

function launch() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const exe = process.execPath;
  const packaged = ROOT.endsWith('.asar');
  const args = [...(packaged ? [] : [ROOT]), '--background'];
  const options = { env, cwd: path.dirname(exe), detached: true, stdio: 'ignore', windowsHide: true };
  const bundle = /^(.+\.app)\/Contents\/MacOS\//.exec(exe);

  let child;
  if (process.platform === 'darwin' && packaged && bundle) {
    // Through the system, so macOS asks about the Downloads folder in Dung's
    // name and not in the agent's. -g: stay in the back. -n: never "reopen" a
    // running Dung, which would bring up its window.
    child = spawn('/usr/bin/open', ['-n', '-g', bundle[1], '--args', ...args], options);
  } else if (process.platform === 'win32') {
    // "start" leaves no parent behind: agents end their tools with all children.
    const quoted = [exe, ...args].map((part) => `"${part}"`).join(' ');
    child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"start "" ${quoted}"`], { ...options, windowsVerbatimArguments: true });
  } else {
    child = spawn(exe, args, options);
  }
  child.on('error', () => {}); // open() in link.js reports that Dung didn't come up
  child.unref();
}

const link = createLink({ profile: profileDir(pkg), launch });
const protocol = createProtocol({
  version: pkg.version,
  call: link.request,
  write: (message) => process.stdout.write(`${JSON.stringify(message)}\n`),
});

function leave() {
  protocol.close();
  process.exit(0);
}

readLines(process.stdin, protocol.receive);
process.stdin.on('end', leave);
process.stdin.on('close', leave);
process.stdout.on('error', leave);
