# Dung for AI agents (local MCP) — design

Approved by the owner on 2026-12-23. Ships as 1.9.0.

## Goal

After installing Dung, an AI agent on the same computer can download with it. No window, no
Dock icon, nothing extra to install.

## Shape

```
agent ──stdio (MCP)──> src/agent/stdio.js ──local socket──> Dung (main process) ──> aria2 / yt-dlp
                       Dung's own binary,                   one engine, one list,
                       ELECTRON_RUN_AS_NODE=1               shared with the window
```

- **The connector** answers `initialize`, `server/discover` and `tools/list` by itself. Only a tool
  call needs Dung, so opening an agent never starts the app.
- **Dung not running?** The connector starts it with `--background`: no window, no Dock or tray icon.
  It quits by itself a minute after the last download and the last request.
- **One engine, one list.** Agent downloads show in the window whenever the user opens Dung, and go on
  when the agent is closed.
- **Why not** a separate headless downloader: it would die with the agent and write the same files as
  Dung. **Why not** a localhost port: web pages could reach it and Dung would have to stay open.

## Tools

`download`, `list_downloads`, `wait_for_downloads`, `pause_download`, `resume_download`,
`cancel_download`, `retry_download`, `set_speed_limit`.

- `download` takes 1–50 links, optional `folder`, `again` (second copy), `video` (page with a video).
  Each link gets its own outcome; one bad link never fails the rest.
- An `id` stays valid when Dung swaps the download underneath (slow link → download, magnet → its
  files, name clash → second copy, retry) and after Dung restarts, while the file is in History.
- `wait_for_downloads` waits 45 s by default: Codex and the official SDKs give up on a call at 60 s.

## Safety

An agent can be misled by what it reads, so what it may do is narrow:

- Never overwrites or deletes a finished file. A taken name gets a second copy.
- Cannot change settings other than the speed limit; above all not the helper program paths.
- Saves only in the download folder, elsewhere in the home folder (not its root), or on another
  drive. Never in hidden folders, `~/Library` or `AppData`. Symlinks are followed before checking.
- Dung picks the file name, never the server at the last moment; leading dots are dropped.
- The socket is in the profile folder (0600) or a named pipe on Windows, and every connection must
  prove that they know a random key from a 0600 file that changes at each start. Dung proves it too, so a
  stranger at the same address learns nothing.

## Protocol

MCP `2026-07-28` (per-request `_meta`, `server/discover`, `resultType`, `ttlMs`/`cacheScope`) and the
handshake versions `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`. Hand-written: Dung has no
runtime dependencies and the official SDK is 4.5 MB plus its own.

## Connecting (Settings → AI agents)

| Agent | How | Notes |
|---|---|---|
| Claude Code | `claude mcp add --scope user` | refuses an existing name, so remove first |
| Codex, ChatGPT app | `codex mcp add` | replaces by itself; both read `~/.codex/config.toml` |
| Claude Desktop | merge into `claude_desktop_config.json` | restart needed; the Windows Store build has its own copy |
| Cursor | merge into `~/.cursor/mcp.json` | `"type": "stdio"` is required |
| Any other | Copy setup | the usual `mcpServers` JSON |

Only agents found on the computer are listed. A config file that isn't valid JSON is left alone.
No stable path (running from the DMG, translocated, Windows portable) → say what to do instead.
