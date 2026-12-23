# Developing Dung

Everything behind the one paste box: how to build it, how it works, what it talks to, and how it is tested. For the look, the words and the motion, read the [design guide](DESIGN.md).

## Install details

The downloader ([aria2](https://aria2.github.io/)) ships inside the app (`Contents/Resources/bin/aria2c` on macOS, `resources\bin\aria2c.exe` on Windows).

If that copy ever goes missing (antivirus quarantine, a damaged install), Home shows a
**Quick fix** card: on Windows it re-downloads the official `aria2-*-win-64bit` zip into
`%APPDATA%\Dung\bin`; on macOS it points you to the latest release to reinstall. Power users can
point Dung at their own build under *Settings → Advanced*.

### First launch

**macOS** builds are ad-hoc signed but not notarized, so Gatekeeper blocks them once:

```sh
xattr -dr com.apple.quarantine "/Applications/Dung.app"
```

Or right-click the app → **Open** → **Open**.

If macOS says the app **"is damaged and can't be opened"**, that is not a bad download — it is
Gatekeeper reacting to an incomplete signature. Releases up to 1.3.0 shipped without a bundle
signature; 1.4.0 and later are ad-hoc signed at build time (`scripts/after-pack.js`). Repair an
already-installed copy without re-downloading:

```sh
xattr -dr com.apple.quarantine "/Applications/Dung.app"
codesign --force --deep --sign - "/Applications/Dung.app"
```

A signed build still shows "unidentified developer" on first launch. Only a Developer ID plus
notarization removes that prompt.

**Windows** builds are unsigned too — SmartScreen shows "Windows protected your PC". Choose
**More info** → **Run anyway**.

## First launch, in full

**macOS** builds are ad-hoc signed but not notarized, so Gatekeeper blocks them once:

```sh
xattr -dr com.apple.quarantine "/Applications/Dung.app"
```

Or right-click the app → **Open** → **Open**.

If macOS says the app **"is damaged and can't be opened"**, that is not a bad download — it is
Gatekeeper reacting to an incomplete signature. Releases up to 1.3.0 shipped without a bundle
signature; 1.4.0 and later are ad-hoc signed at build time (`scripts/after-pack.js`). Repair an
already-installed copy without re-downloading:

```sh
xattr -dr com.apple.quarantine "/Applications/Dung.app"
codesign --force --deep --sign - "/Applications/Dung.app"
```

A signed build still shows "unidentified developer" on first launch. Only a Developer ID plus
notarization removes that prompt.

**Windows** builds are unsigned too — SmartScreen shows "Windows protected your PC". Choose
**More info** → **Run anyway**.

## Build from source

```sh
git clone https://github.com/xfanwu/dung.git
cd dung
npm install
npm run vendor     # put aria2c into vendor/bin (compiles it on macOS, ~2 min)
npm start          # run in development
npm run dist       # produce dist/Dung-<version>-arm64.dmg
```

Requires Node 18+. Packaging the DMG needs macOS with the Xcode command-line tools
(`xcode-select --install`) because aria2 is compiled from source. In development, any aria2c on
your `PATH` works too.

The app icon is pixel art drawn in code — a sparkling swirl of golden dung, in the golden-trail
colours of the progress bar. Regenerate `build/icon.png` and `build/icon.icns`
(all macOS sizes, no Mac tools needed) with:

```sh
node scripts/make-icon.js
```

## Privacy

This app is deliberately anonymous. There is no account system, no sign-in, no cookies, and no
telemetry.

- It never reads browser cookies and never asks for credentials.
- Outbound requests are limited to: the URL you paste, the media host it points at, and
  `api.github.com` for update checks.
- Local state is `settings.json`, `history.json`, `ids.json`, the key for AI agents and the aria2 session
  file in your app-support folder. Nothing is reported anywhere; there is no server component.

YouTube is intentionally **not** supported. Its terms forbid downloading, and every workaround
(cookies, accounts, headless browsers) requires tying your identity to the request. Rather than ship a
feature that half-works and leaks an account, the app declines the link outright:

> YouTube downloading is not supported due to restrictions from YouTube's side.

## BitTorrent

- **DHT** is bootstrapped from `router.bittorrent.com:6881` (IPv4) and `dht.libtorrent.org:25401` (IPv6), and its routing table is kept in the app data folder (`dht/dht.dat`, `dht/dht6.dat`). Peer exchange is on; local peer discovery is off. aria2 logs a one-time error on first launch when those files don't exist yet.
- **Seeding** stops when a torrent finishes (`--seed-time=0`).
- **Public trackers** (opt-in): `src/main/trackers.js` loads ngosang/trackerslist "best" (raw.githubusercontent.com, then a jsDelivr mirror), caches it in `trackers.json` for 3 days, and falls back to a built-in list. They are passed per download as `bt-tracker`, **only for magnet links**. aria2 treats extra trackers as a fallback after the magnet's own (BEP 12), so they matter mostly for trackerless or dead-tracker magnets.
- Tests: `scripts/lib/swarm.js` runs a local swarm (generated torrent, per-info-hash HTTP tracker, a seeding aria2c).

## Supported sites

yt-dlp is a whitelist (`SUPPORTED` in `src/main/ytdlp.js`), never the fallback. Everything else is a file
until the server says it is a web page:

| Input | Backend |
|---|---|
| Magnet, known file extension (including model weights) | aria2 |
| Hugging Face file (`/resolve/`, or its `/blob/` page) | aria2, on the `/resolve/` address, keeping the file's name |
| X / Twitter status | built-in resolver, then aria2 |
| TikTok, Instagram, Vimeo, Facebook, Twitch, Bilibili, Pinterest, SoundCloud, Streamable, Dailymotion | yt-dlp |
| Anything else, answered with a file (any type) | aria2 |
| Anything else, answered with a web page | explained in the banner; tried with yt-dlp only if it is already installed, otherwise offered |
| YouTube | declined with a dialog |

Every http(s) link except the listed video sites and X is looked at first by `src/main/peek.js`: a HEAD (2s),
then a GET if HEAD fails or claims HTML. Only a response that really starts like HTML counts as a page. If the
answer is unclear (error, timeout), the link goes to aria2, which reports the real problem.

The same look decides the file name, because file hosts often redirect to a nameless CDN address: the
`Content-Disposition` name (aria2 misses some), else the final address's name, else (when that is a hash or has
no extension) the name in the pasted link, else an extension from the content type.

A link that takes over half a second to answer, or goes to yt-dlp, shows a *sniffing it out…* row meanwhile
(looping beetle, cancellable); it never looks like the button did nothing. While yt-dlp probes, after 12 seconds the row says the source is slow,
and at 45 seconds it gives up — real sites routinely take 25–30 seconds to answer, so cutting earlier
would break them.

To support another video site, add its hostname to `SUPPORTED`. yt-dlp itself is fetched the first time a
listed site is used, or with one click ("Add video support") for other pages. Some sites serve
picture and sound as separate streams; if [ffmpeg](https://ffmpeg.org/) happens to be on your
machine, Dung uses it to merge the best of both, and otherwise it takes the best single file that
already has both — so videos download either way, with nothing extra to install.

Sites that require an account — Vimeo, parts of Facebook and Twitch — produce an explicit error row
rather than a broken file. That is intentional: this app has no login.

YouTube links are rejected with a dialog and never queued.

## AI agents (MCP)

Dung is a local [MCP](https://modelcontextprotocol.io) server. An agent starts it with Dung's own program, so
no Node is needed:

```json
{ "mcpServers": { "dung": { "type": "stdio",
  "command": "/Applications/Dung.app/Contents/MacOS/Dung",
  "args": ["/Applications/Dung.app/Contents/Resources/app.asar/src/agent/stdio.js"],
  "env": { "ELECTRON_RUN_AS_NODE": "1" } } } }
```

```
agent ── stdin/stdout ── src/agent/stdio.js ── private socket ── Dung (window or --background) ── aria2, yt-dlp
```

- **The connector** (`src/agent/`) only passes messages on. When no Dung is running it starts one with
  `--background`: no window, no Dock icon. That one quits a minute after its last download and last call, or when
  nothing has come in for half an hour (it goes on the next time Dung runs). While "Restart to update" replaces
  Dung, the file `updating` tells the connectors to wait instead of starting the old one.
- **The socket** is `agent.sock` in the app data folder (a named pipe on Windows). Both sides first prove that they
  know the key in `agent.key`, without sending it. Only the same user can read it. Nothing listens on the network.
- **Tools** (`src/agent/tools.js`): `download`, `list_downloads`, `wait_for_downloads`, `pause_download`,
  `resume_download`, `cancel_download`, `retry_download`, `set_speed_limit`. `wait_for_downloads` answers after
  45 seconds by default, because many agents give up on a tool after a minute; they call it again.
- **Ids stay valid.** aria2 gives a new id when a download is started anew (slow link, magnet, taken name, retry).
  `ids.json` maps the old one to the new one.
- **Limits** (`agent-folder.js`): only the home folder, the download folder and other drives; no hidden or
  system folders. Links may come from a page that means harm, so for an agent Dung always picks the file name
  itself (`placeFor` in `main.js`): never a path, never one that starts with a dot, never one that is taken. A
  torrent names its files itself and gets a new folder. A file that turns out to be a torrent stays a file.
- **Versions:** MCP `2026-07-28`, and the ones with a handshake back to `2024-11-05`. Written by hand in
  `src/agent/protocol.js`; there are no runtime dependencies.
- **Connect** (`agent-connect.js`) uses the `claude` and `codex` commands, and adds one entry to the JSON file of
  Claude Desktop and Cursor. A file that isn't plain JSON is left alone.

`DUNG_PROFILE=/some/folder` gives Dung another app data folder, and `DUNG_QUIT_AFTER_MS` shortens the idle time;
the tests use both.

## Updates

The app checks `api.github.com/repos/xfanwu/dung/releases/latest` shortly after launch and every
six hours. Settings has the current version plus a **Check for updates** button.

When something newer exists you get a banner with **Download**, which fetches the installer for your
platform into `~/Downloads` (or `%USERPROFILE%\Downloads`) and then offers **Open installer**.

**One-click updates (1.7.0+).** A found update downloads in the background; "Restart to update" then installs it in place (`src/main/self-update.js`): on macOS a detached script waits for Dung to quit, copies the new `Dung.app` from the mounted DMG over the old one via a temporary copy, clears quarantine and reopens it; on Windows the NSIS installer runs with `/S --force-run`. The portable build, read-only installs and development fall back to opening the installer or the release page.

Originally: **silent self-replacement was not implemented.** macOS's Squirrel updater
refuses to swap in a bundle whose code signature does not match, and these builds are unsigned, so a
real in-place update would fail. Windows NSIS could do it, but the flow is kept identical on both
platforms for predictability. Signing the app with a Developer ID would unlock true background
updates.

Update checks send nothing but a plain anonymous HTTPS request to GitHub; there is no telemetry.

## Under the shell

<p><a href="https://github.com/xfanwu/dung/actions/workflows/build.yml"><img alt="build" src="https://img.shields.io/github/actions/workflow/status/xfanwu/dung/build.yml?style=flat-square&label=build"></a> <img alt="aria2 bundled" src="https://img.shields.io/badge/aria2-1.37%20bundled-111111?style=flat-square"> <img alt="Electron 33" src="https://img.shields.io/badge/Electron-33-111111?style=flat-square"></p>

### Why the defaults are what they are

aria2 is excellent and its command line is hostile. Wrapping it badly is easy, and the failure mode is silent:

- `~/.aria2/aria2.conf` is read by default, so a stray `enable-rpc=true` or `split=10` changes what your app does.
- With 16 parallel connections, some CDNs return mismatched byte ranges. You get a file that is *exactly* the right size and still corrupt.
- `--file-allocation=none` truncates the file to full length immediately, so `ls -l` proves nothing.
- A stalled range can leave the daemon running forever while the download looks complete.

Dung exists because an 845 MB DMG came down at 100% and macOS refused to open it. Every default here is a response to one of those failures:

| | |
|---|---|
| **Isolated engine** | Each launch spawns its own `aria2c` with `--no-conf=true`, a random localhost port, and a per-run RPC secret. Your global config cannot hijack it. |
| **Safe concurrency** | 4 connections / 4 splits by default. The slider (Settings → Advanced) warns loudly above 8 — the point where CDNs start corrupting large files. |
| **Real progress** | Reads `completedLength` over RPC instead of trusting file size. |
| **Disk image verification** | Every finished `.dmg` is checked with `hdiutil verify`; the row reports `checksum ok` or the failure reason. |
| **Existing files** | If the target already exists, choose Cancel, Overwrite, or Keep Both instead of getting a failed download. |
| **Resumable queue** | `--save-session` / `--input-file` persist the queue; interrupted downloads resume on next launch. |
| **Live settings** | Connections, split, speed limit and folder go through `changeGlobalOption`, so active downloads keep running. |
| **Bundled, pinned aria2** | macOS builds compile checksum-pinned aria2 source against system libraries only; Windows uses the pinned official build. A missing copy is repaired in one click on Windows. |

### Code map

```
src/main/aria2.js              aria2c process + JSON-RPC client, polling, pause/resume, session
src/main/installer.js          repair path: re-downloads aria2c on Windows if the bundled copy is gone
src/main/resolvers/x.js        turns x.com/twitter.com status URLs into direct MP4 links
src/main/updater.js            GitHub Releases check, asset selection, download
src/main/ytdlp.js              extractor backend for DASH sites (TikTok, Instagram, …)
src/main/routing.js            decides aria2 vs resolver vs yt-dlp vs decline
src/main/peek.js               file or web page, and its real name? asks the server
src/main/unsupported.js        sites the app declines, with a user-facing reason
src/main/main.js               Electron main: window, IPC, settings/history, hdiutil verification
src/main/background.js         closed window, running downloads: hide, finish, notify, quit
src/main/agent-server.js       private socket for AI agents
src/main/agent-actions.js      what an agent can do
src/main/agent-folder.js       where an agent may save
src/main/agent-connect.js      Settings → AI agents: Connect / Disconnect
src/agent/*                    MCP server on stdin/stdout, started by the agent
src/main/preload.js            contextBridge API — the renderer gets no Node access
src/renderer/*                 vanilla HTML/CSS/JS, no bundler, no framework
src/renderer/dung-progress.js  the <dung-progress> pixel beetle, a dependency-free web component
scripts/vendor-aria2.js        build step: puts a pinned, self-contained aria2c into vendor/bin
scripts/smoke-engine.js        headless engine test (ARIA2C=… to test a specific binary)
```

The renderer never talks to aria2 directly. Every call crosses IPC, so the RPC secret stays in the
main process and the UI cannot be tricked into issuing arbitrary RPC.

Progress comes from `aria2.tellStatus`, split and connection settings are remembered at queue time
because aria2 does not report them back through `tellStatus`.

### Testing

There is no test runner — the checks are real downloads through the real engine.

```sh
node scripts/smoke-engine.js                   # spawn, download, verify bytes, pause, resume, remove, shutdown
node scripts/smoke-x.js                        # resolve a real X post, download it, check the MP4 header
npm run test:ui                                # replay Home/lanes/finish/recovery flows in headless Chromium
npm run test:motion                            # watch the beetle frame by frame: no leaps, no empty frames
xvfb-run -a npm run test:edge                  # real app: retry, second copy, dropped files, closing and quitting mid-download
xvfb-run -a npm run test:agent                 # AI agents: protocol, folders, connecting, then the real app without a window
                                               # (DUNG_APP=… tests a packaged Dung)
npm run test:app                               # the real app + bundled aria2 + a local server: 36 edge cases
                                               # (duplicates, conflicts, pause, cancel, 404, crash, relaunch…)
                                               # on Linux without a display: xvfb-run -a npm run test:app

# extractor path (needs yt-dlp on PATH or in settings):
#   paste a TikTok/Instagram URL into the app, or drive it with SMOKE_URL

SMOKE_TEST=1 SMOKE_UPDATE=1 npx electron .                    # hit the real GitHub Releases API
SMOKE_TEST=1 SMOKE_UPDATE=1 SMOKE_UPDATE_DOWNLOAD=1 npx electron .   # download the update asset

SMOKE_TEST=1 npx electron .                    # window boots, engine reports ready
SMOKE_TEST=1 SMOKE_DOWNLOAD=1 npx electron .   # IPC -> download -> rendered row
ARIA2C_FORCE_MISSING=1 SMOKE_TEST=1 SMOKE_INSTALL=1 npx electron .   # install flow
```

Before packaging, bundle aria2 (CI does this automatically):

```sh
npm run vendor                                   # build/fetch aria2c into vendor/bin
ARIA2C=vendor/bin/aria2c node scripts/smoke-engine.js   # real download through the bundled copy
```

Chrome developer tools (and View → Reload) exist only in development (`npm start`). Released builds
have them switched off; to inspect a release anyway, launch it with `DUNG_DEVTOOLS=1`
(e.g. `DUNG_DEVTOOLS=1 /Applications/Dung.app/Contents/MacOS/Dung`). `DUNG_DEVTOOLS=0` turns them off
in development to check the release setup.

`ARIA2C_FORCE_MISSING=1` makes the *first* binary lookup fail so the install-then-redetect path can
be exercised on a machine that already has aria2.

### Notes on safety

- Never trust a large download's size as proof of integrity. Run `hdiutil verify` (automatic here for
  `.dmg` on macOS), or compare a published SHA-256.
- X video downloads rely on X's embedded-player payload exposing MP4 renditions. Long or
  protected posts that are HLS-only cannot be fetched by aria2 at all; the app says so rather
  than writing a broken file.
- Disk-image verification is macOS-only; the toggle is hidden on Windows because `hdiutil` does not
  exist there.
- Above 8 connections you are gambling on CDN consistency. The app defaults to 4 for that reason.
- macOS builds are ad-hoc signed, not notarized; Windows builds are unsigned. macOS needs the quarantine flag cleared and Windows needs
  SmartScreen bypassed; both builds are reproducible from source.

## Contributing

PRs welcome. Keep it simple: one obvious action per screen, no new colours outside the beetle,
no jargon on the surface. The [design guide](DESIGN.md) has the tokens and the checklist.

## License

[MIT](../LICENSE) © 2026 xfanwu

### Third-party licenses

Dung bundles an unmodified **[aria2](https://aria2.github.io/) 1.37.0** (© Tatsuhiro Tsujikawa and
contributors), licensed under the **GNU GPL v2 or later**. Dung runs it as a separate program, so
Dung's own code stays MIT. The GPL text ships next to the binary (`bin/licenses/`), and the exact
source tarball (`aria2-1.37.0.tar.xz`) is attached to every [release](https://github.com/xfanwu/dung/releases).
You can swap in your own aria2 build under *Settings → Advanced*.

The brand typeface is **[Pixelify Sans](https://github.com/eifetx/Pixelify-Sans)** © The Pixelify Sans
Project Authors, under the SIL Open Font License 1.1 (`src/renderer/fonts/OFL.txt`).
