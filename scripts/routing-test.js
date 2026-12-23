'use strict';

// Which backend a link goes to, Hugging Face page -> file rewriting, and
// telling a file from a web page by its response headers.
const assert = require('node:assert');
const http = require('node:http');
const { classify, directLink } = require('../src/main/routing');
const { wholeProgress } = require('../src/main/ytdlp');
const { peek, dispositionName, chooseName } = require('../src/main/peek');

const HF = 'https://huggingface.co/google/glr-v4';
const FILE = `${HF}/resolve/main/v4_0/tflite/glr_head_large/model.tflite`;

const routes = {
  direct: [
    FILE,
    `${FILE}?download=true`,
    FILE.replace('/resolve/', '/blob/'),
    `${HF}/resolve/main/LICENSE`,
    'https://huggingface.co/datasets/a/b/resolve/main/data/train.parquet',
    'https://huggingface.co/gpt2/resolve/main/config.json',
    'https://hf-mirror.com/a/b/resolve/main/m.gguf',
    'https://example.com/w/model.safetensors?token=1',
    'https://example.com/yolo.pt',
    'https://example.com/a.zip',
    'magnet:?xt=urn:btih:abc',
  ],
  // Unknown: the response headers decide. Never yt-dlp just because the type is unfamiliar.
  check: ['https://example.com/a.xyz', 'https://example.com/download?id=1', 'https://example.pt', 'https://example.pt/', HF, `${HF}/tree/main`, 'https://example.com/?m=x.gguf'],
  extractor: ['https://www.pinterest.pt/pin/1/', 'https://soundcloud.com/a/b', 'https://streamable.com/x', 'https://dai.ly/x', 'https://b23.tv/x'],
  x: ['https://x.com/a/status/1'],
  youtube: ['https://youtu.be/x'],
};
for (const [kind, urls] of Object.entries(routes)) {
  for (const url of urls) assert.strictEqual(classify(url), kind, url);
}

const links = [
  [FILE, FILE],
  [`${FILE}?download=true`, FILE],
  [`${FILE.replace('/resolve/', '/blob/')}#x`, FILE],
  ['https://huggingface.co/datasets/a/b/blob/main/x.csv', 'https://huggingface.co/datasets/a/b/resolve/main/x.csv'],
  // A folder called "blob" inside the repo stays as it is.
  [`${HF}/resolve/main/blob/main/x.bin`, `${HF}/resolve/main/blob/main/x.bin`],
  // Other sites are never touched.
  ['https://github.com/a/b/blob/main/x.bin?download=true', 'https://github.com/a/b/blob/main/x.bin?download=true'],
  ['magnet:?xt=urn:btih:abc&dn=a+b', 'magnet:?xt=urn:btih:abc&dn=a+b'],
  ['not a link', 'not a link'],
  // Xunlei links are a normal link in disguise.
  [`thunder://${Buffer.from('AAhttps://example.com/电影.zipZZ').toString('base64')}`, 'https://example.com/电影.zip'],
  ['thunder://nonsense', 'thunder://nonsense'],
];
for (const [from, to] of links) assert.strictEqual(directLink(from), to, from);

const names = [
  // Hugging Face's CDN, trailing semicolon included: aria2 ignores this one.
  [`inline; filename*=UTF-8''model.tflite; filename="model.tflite";`, 'model.tflite'],
  [`attachment; filename*=UTF-8''%E4%B8%AD%E6%96%87.zip`, '中文.zip'],
  ['attachment; filename=plain.bin', 'plain.bin'],
  ['attachment; filename="a \\"b\\".txt"', 'a b.txt'],
  [`attachment; filename="${Buffer.from('中文.zip').toString('latin1')}"`, '中文.zip'],
  [`attachment; filename="${Buffer.from([0xd6, 0xd0]).toString('latin1')}.zip"`, ''], // GBK: leave it to aria2
  ['attachment; filename="../../etc/passwd"', 'passwd'],
  ['attachment; filename=".."', ''],
  ['attachment', ''],
  ['', ''],
];
for (const [header, name] of names) assert.strictEqual(dispositionName(header), name, header);

const HASH = '5efed6ba104f83b9ab5445de9ba31673fdca1290a882737cc5689a678eb0e4aa';
const chosen = [
  // [link, where it landed, type, name ('' = aria2's own choice is right)]
  ['https://a.com/movie.mp4', `https://cdn.com/${HASH}`, '', 'movie.mp4'],
  ['https://a.com/movie.mp4', `https://cdn.com/${HASH}.mp4`, '', 'movie.mp4'],
  ['https://a.com/%E7%94%B5%E5%BD%B1.zip', 'https://cdn.com/x/8812?sig=a.b', '', '电影.zip'],
  ['https://a.com/latest.zip', 'https://cdn.com/app-1.2.3.zip', '', ''],
  ['https://a.com/a.zip', 'https://a.com/a.zip', '', ''],
  ['https://a.com/get.php?id=1', 'https://cdn.com/real.rar', '', ''],
  ['https://a.com/get.php?id=1', 'https://a.com/get.php?id=1', 'application/zip', 'get.zip'],
  ['https://a.com/dl/77', `https://cdn.com/${HASH}`, 'video/mp4; x=1', `${HASH}.mp4`],
  ['https://a.com/dl/77', 'https://cdn.com/88', 'application/octet-stream', ''],
  ['https://a.com/', 'https://a.com/', 'application/pdf', 'download.pdf'],
];
for (const [url, finalUrl, type, name] of chosen) {
  assert.strictEqual(chooseName({ url, finalUrl, type, disposition: '' }), name, `${url} -> ${finalUrl}`);
}

async function peeks() {
  const html = { 'Content-Type': 'text/html; charset=utf-8' };
  const bin = { 'Content-Type': 'application/octet-stream' };
  const server = http.createServer((req, res) => {
    const head = req.method === 'HEAD';
    if (head && req.url === '/head-hangs') return;
    const answers = {
      '/file': [200, bin],
      '/untyped': [200, {}],
      '/named': [200, { ...bin, 'Content-Disposition': 'attachment; filename="report.xyz"' }],
      '/page': [200, html],
      '/attached-page': [200, { ...html, 'Content-Disposition': 'attachment; filename="saved.html"' }],
      '/no-head': head ? [405, html] : [200, bin],
      '/head-hangs': [200, bin],
      '/head-lies': head ? [200, html] : [200, bin],
      '/no-head-page': head ? [403, html] : [200, html],
      '/gone': [404, html],
      '/moved': [302, { Location: '/named' }],
      '/movie.mp4': [302, { Location: `/${HASH}` }],
      [`/${HASH}`]: [200, bin],
      '/loop': [302, { Location: '/loop' }],
      '/mislabelled': [200, html],
    };
    const [status, headers] = answers[req.url];
    res.writeHead(status, headers);
    res.end(head ? undefined : req.url === '/mislabelled' ? 'PK\u0003\u0004' : '\n<!doctype html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const expected = {
    '/file': [false, ''],
    '/untyped': [false, ''],
    '/named': [false, 'report.xyz'],
    '/page': [true, ''],
    '/attached-page': [false, 'saved.html'],
    '/no-head': [false, ''],
    '/head-lies': [false, ''],
    '/head-hangs': [false, ''],
    '/no-head-page': [true, ''],
    '/gone': [false, ''], // aria2 reports the 404
    '/moved': [false, 'report.xyz'],
    '/movie.mp4': [false, 'movie.mp4'],
    '/loop': [false, ''],
    '/mislabelled': [false, ''],
  };
  for (const [route, [page, name]] of Object.entries(expected)) {
    const seen = await peek(base + route);
    assert.deepStrictEqual([seen.page, seen.name], [page, name], route);
  }
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  assert.deepStrictEqual(await peek(`${base}/file`), { page: false, name: '', own: 'file', torrent: false }, 'unreachable');
  assert.deepStrictEqual(await peek(`${base}/a.zip`), { page: false, name: 'a.zip', own: 'a.zip', torrent: false }, 'unreachable, but named');
  assert.deepStrictEqual(await peek(`${base}/a.torrent`), { page: false, name: '', own: '', torrent: true }, 'a torrent names its own files');
}

// Picture and sound are two files, each counted 0-100% by yt-dlp: together they
// must read as one download that only ever moves forward.
function videoProgress() {
  const MB = 1e6;
  const follow = (expected, steps) => {
    const next = wholeProgress(expected);
    return steps.map(([percent, total]) => next({ percent, total, speed: 1 }));
  };
  const forward = (list) => list.every((p, i) => !i || p.percent >= list[i - 1].percent);
  const twoParts = [[0, 90 * MB], [50, 90 * MB], [100, 90 * MB], [100, 90 * MB], [0, 10 * MB], [50, 10 * MB], [100, 10 * MB]];

  const known = follow([90 * MB, 10 * MB], twoParts);
  assert.deepStrictEqual(known.map((p) => Math.round(p.percent)), [0, 45, 90, 90, 90, 95, 100]);
  assert.strictEqual(known.at(-1).total, 100 * MB);
  assert.ok(forward(known));
  const unknown = follow([0, 0], twoParts);
  assert.ok(forward(unknown) && unknown[2].percent < 95 && unknown.at(-1).percent > 99.9, 'sizes unknown');
  assert.ok(forward(follow([], twoParts)), 'parts unknown');
  assert.ok(forward(follow([0], [[10, 5 * MB], [30, 8 * MB], [24, 12 * MB], [60, 9 * MB], [100, 9 * MB]])), 'a stream that re-estimates');
}

videoProgress();
peeks().then(
  () => console.log('routing: all passed'),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
