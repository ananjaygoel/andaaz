// Runs the app on this computer: files from public/, everything else through lib/api.mjs.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { handle } from './lib/api.mjs';
import { hasKey } from './lib/gemini.mjs';

const publicDir = path.join(import.meta.dirname, 'public');
const port = Number(process.env.PORT) || 5180;
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.jpg': 'image/jpeg', '.mp4': 'video/mp4',
};

async function sendFile(req, res, file) {
  const info = file.startsWith(publicDir + path.sep) && await stat(file).catch(() => null);
  if (!info || !info.isFile()) { res.writeHead(404).end('Not found.'); return; }
  const headers = { 'content-type': types[path.extname(file)] || 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'no-cache' };
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
  if (start > end) { res.writeHead(416, { 'content-range': `bytes */${info.size}` }).end(); return; }
  if (range) headers['content-range'] = `bytes ${start}-${end}/${info.size}`;
  res.writeHead(range ? 206 : 200, { ...headers, 'content-length': end - start + 1 });
  createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
}

http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/api' && req.method === 'POST') {
      const reply = await handle(new Request(`http://localhost${req.url}`, { method: 'POST', headers: req.headers, body: Readable.toWeb(req), duplex: 'half' }));
      res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(await reply.text());
      return;
    }
    await sendFile(req, res, path.join(publicDir, pathname === '/' ? 'index.html' : path.normalize(decodeURIComponent(pathname))));
  } catch (e) {
    console.error(e.message);
    if (res.headersSent) res.destroy(); else res.writeHead(400).end();
  }
}).listen(port, '127.0.0.1', () => {
  console.log(`Andaaz is at http://localhost:${port}${hasKey() ? '' : '  (no GEMINI_API_KEY yet: see .env.example)'}`);
});
