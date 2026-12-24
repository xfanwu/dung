#!/usr/bin/env node
'use strict';
// Stand-in for yt-dlp in tests. Behaves like a Pinterest pin: metadata has
// no vcodec, and the real file's extension differs from Dung's guess.
//   pin id ending in 000: exits 0 without writing anything
//   ... ending in 222:    picture and sound as two files, 0-100% each
//   ... ending in 333:    takes 4 seconds to answer
//   ... ending in 444:    never finishes; its process id is in <folder>/pid
//   any other pin:        writes <template with ext=webm>, prints its path
const fs = require('node:fs');
const args = process.argv.slice(2);
const url = args[args.length - 1];
const id = (/(\d+)\/?$/.exec(url) || [])[1] || 'x';
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const line = (pct, size) => fs.writeSync(1, `[download]  ${pct}.0% of ${size}.00MiB at 1.00MiB/s ETA 00:01\n`);
if (args.includes('-J')) {
  if (id.endsWith('333')) wait(4000);
  const parts = id.endsWith('222') ? { requested_formats: [{ filesize: 9 * 1024 * 1024 }, { filesize: 1024 * 1024 }] } : {};
  process.stdout.write(JSON.stringify({ id, extractor: 'Pinterest', uploader: 'Fake%User', ext: 'mp4', formats: [{ format_id: 'hls-720', ext: 'mp4', protocol: 'm3u8_native' }], ...parts }));
  process.exit(0);
}
if (id.endsWith('000')) process.exit(0);
const template = args[args.indexOf('-o') + 1];
const printTpl = args[args.indexOf('--print') + 1].replace(/^after_move:/, '');
const file = template.replace('%(ext)s', 'webm').replace(/%%/g, '%');
if (id.endsWith('444')) {
  fs.writeFileSync(require('node:path').join(require('node:path').dirname(file), 'pid'), String(process.pid));
  for (;;) {
    line(10, 1);
    wait(500);
  }
}
if (id.endsWith('222')) {
  for (const size of [9, 1]) {
    for (const pct of [0, 25, 50, 75, 100]) {
      line(pct, size);
      wait(450);
    }
  }
}
for (const pct of [10, 50, 100]) console.log(`[download]  ${pct}.0% of 1.00MiB at 1.00MiB/s ETA 00:01`);
fs.writeFileSync(file, Buffer.alloc(1024 * 1024, 1));
console.log(printTpl.replace('%(filepath)s', file));
