#!/usr/bin/env node
'use strict';
// Stand-in for yt-dlp in tests. Behaves like a Pinterest pin: metadata has
// no vcodec, and the real file's extension differs from Dung's guess.
//   pin id ending in 000: exits 0 without writing anything
//   any other pin:        writes <template with ext=webm>, prints its path
const fs = require('node:fs');
const args = process.argv.slice(2);
const url = args[args.length - 1];
const id = (/(\d+)\/?$/.exec(url) || [])[1] || 'x';
if (args.includes('-J')) {
  process.stdout.write(JSON.stringify({ id, extractor: 'Pinterest', uploader: 'Fake%User', ext: 'mp4', formats: [{ format_id: 'hls-720', ext: 'mp4', protocol: 'm3u8_native' }] }));
  process.exit(0);
}
if (id.endsWith('000')) process.exit(0);
const template = args[args.indexOf('-o') + 1];
const printTpl = args[args.indexOf('--print') + 1].replace(/^after_move:/, '');
const file = template.replace('%(ext)s', 'webm').replace(/%%/g, '%');
for (const pct of [10, 50, 100]) console.log(`[download]  ${pct}.0% of 1.00MiB at 1.00MiB/s ETA 00:01`);
fs.writeFileSync(file, Buffer.alloc(1024 * 1024, 1));
console.log(printTpl.replace('%(filepath)s', file));
