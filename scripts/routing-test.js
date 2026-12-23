'use strict';

// Which backend a link goes to, Hugging Face page -> file rewriting, and
// telling a file from a web page by its response headers.
const assert = require('node:assert');
const http = require('node:http');
const { classify, directLink, promisedName } = require('../src/main/routing');
const { peek, dispositionName } = require('../src/main/peek');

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
];
for (const [from, to] of links) assert.strictEqual(directLink(from), to, from);

assert.strictEqual(promisedName(FILE), 'model.tflite');
assert.strictEqual(promisedName(`${HF}/resolve/main/%E6%A8%A1%E5%9E%8B.onnx`), '模型.onnx');
assert.strictEqual(promisedName('https://example.com/a.zip'), '');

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

async function peeks() {
  const html = { 'Content-Type': 'text/html; charset=utf-8' };
  const bin = { 'Content-Type': 'application/octet-stream' };
  const server = http.createServer((req, res) => {
    const head = req.method === 'HEAD';
    const answers = {
      '/file': [200, bin],
      '/untyped': [200, {}],
      '/named': [200, { ...bin, 'Content-Disposition': 'attachment; filename="report.xyz"' }],
      '/page': [200, html],
      '/attached-page': [200, { ...html, 'Content-Disposition': 'attachment; filename="saved.html"' }],
      '/no-head': head ? [405, html] : [200, bin],
      '/head-lies': head ? [200, html] : [200, bin],
      '/no-head-page': head ? [403, html] : [200, html],
      '/gone': [404, html],
      '/moved': [302, { Location: '/named' }],
    };
    const [status, headers] = answers[req.url];
    res.writeHead(status, headers);
    res.end(head ? undefined : 'x');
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
    '/no-head-page': [true, ''],
    '/gone': [false, ''], // aria2 reports the 404
    '/moved': [false, 'report.xyz'],
  };
  for (const [route, [page, name]] of Object.entries(expected)) {
    assert.deepStrictEqual(await peek(base + route), { page, name }, route);
  }
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  assert.deepStrictEqual(await peek(`${base}/file`), { page: false, name: '' }, 'unreachable');
}

peeks().then(
  () => console.log('routing: all passed'),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
