// Minimal Node.js application server with a WebSocket reverse proxy.
// On startup it fetches a pinned upstream binary release, verifies its
// SHA-256 checksum, and runs it as a local backend process. WebSocket
// upgrade requests on WS_PATH are proxied to that backend; everything
// else gets a small health response.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';

const PORT = Number(process.env.PORT || 3000);
const UUID = process.env.UUID || '';
const WS_PATH = process.env.WS_PATH || '/ws';
const BACKEND_PORT = Number(process.env.BACKEND_PORT || 10001);
const WORK_DIR = process.env.WORK_DIR || '/tmp/ws-node-app';

const RELEASE_URL =
  'https://github.com/XTLS/Xray-core/releases/download/v26.11.9/Xray-linux-64.zip';
const RELEASE_SHA256 =
  'b651f7e1d9966ee2c1b1ee1bf8b52c72771824d3065dce96bbc8bcc19ed95f82';

const binPath = path.join(WORK_DIR, 'xray');
const cfgPath = path.join(WORK_DIR, 'config.json');

let backendReady = false;
let readyWaiters = [];
function setReady(v) {
  backendReady = v;
  if (v) {
    const waiters = readyWaiters;
    readyWaiters = [];
    waiters.forEach((fn) => fn(true));
  }
}
function waitReady(timeoutMs) {
  if (backendReady) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    readyWaiters.push((v) => {
      clearTimeout(timer);
      resolve(v);
    });
  });
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

// Minimal ZIP reader: returns the contents of one named entry.
function extractEntry(zip, wanted) {
  // Find End Of Central Directory record.
  let eocd = -1;
  for (let i = zip.length - 22; i >= 0 && i >= zip.length - 22 - 65536; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip: EOCD not found');
  const count = zip.readUInt16LE(eocd + 10);
  let off = zip.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(off) !== 0x02014b50) throw new Error('zip: bad central directory');
    const method = zip.readUInt16LE(off + 10);
    const compSize = zip.readUInt32LE(off + 20);
    const nameLen = zip.readUInt16LE(off + 28);
    const extraLen = zip.readUInt16LE(off + 30);
    const commentLen = zip.readUInt16LE(off + 32);
    const localOff = zip.readUInt32LE(off + 42);
    const name = zip.toString('utf8', off + 46, off + 46 + nameLen);
    if (name === wanted) {
      if (zip.readUInt32LE(localOff) !== 0x04034b50) throw new Error('zip: bad local header');
      const lNameLen = zip.readUInt16LE(localOff + 26);
      const lExtraLen = zip.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const comp = zip.subarray(dataStart, dataStart + compSize);
      if (method === 0) return Buffer.from(comp);
      if (method === 8) return zlib.inflateRawSync(comp);
      throw new Error('zip: unsupported method ' + method);
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error('zip: entry not found: ' + wanted);
}

async function downloadBackend() {
  fs.mkdirSync(WORK_DIR, { recursive: true });
  if (fs.existsSync(binPath)) return;
  log('downloading backend release...');
  const res = await fetch(RELEASE_URL, { redirect: 'follow' });
  if (!res.ok) throw new Error('download failed: HTTP ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  const digest = crypto.createHash('sha256').update(buf).digest('hex');
  if (digest !== RELEASE_SHA256) {
    throw new Error('checksum mismatch: ' + digest);
  }
  log('checksum ok, extracting...');
  const bin = extractEntry(buf, 'xray');
  fs.writeFileSync(binPath, bin, { mode: 0o755 });
  log('backend binary ready,', bin.length, 'bytes');
}

function writeConfig() {
  const config = {
    log: { loglevel: 'warning' },
    inbounds: [
      {
        listen: '127.0.0.1',
        port: BACKEND_PORT,
        protocol: 'vless',
        settings: {
          clients: [{ id: UUID }],
          decryption: 'none',
        },
        streamSettings: {
          network: 'ws',
          wsSettings: { path: WS_PATH },
        },
      },
    ],
    outbounds: [{ protocol: 'freedom', tag: 'direct' }],
  };
  fs.writeFileSync(cfgPath, JSON.stringify(config));
}

function probeBackend() {
  return new Promise((resolve) => {
    const sock = net.connect(BACKEND_PORT, '127.0.0.1');
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
    setTimeout(() => { sock.destroy(); resolve(false); }, 1000);
  });
}

let restartDelay = 1000;
async function startBackend() {
  try {
    await downloadBackend();
    writeConfig();
  } catch (err) {
    log('backend setup failed:', err.message, '- retrying in 10s');
    setTimeout(startBackend, 10000);
    return;
  }
  const child = spawn(binPath, ['run', '-c', cfgPath], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  log('backend started, pid', child.pid);
  const probe = setInterval(async () => {
    if (await probeBackend()) {
      clearInterval(probe);
      restartDelay = 1000;
      setReady(true);
      log('backend accepting connections');
    }
  }, 500);
  child.on('exit', (code, signal) => {
    clearInterval(probe);
    setReady(false);
    log('backend exited', code, signal, '- restarting in', restartDelay, 'ms');
    setTimeout(startBackend, restartDelay);
    restartDelay = Math.min(restartDelay * 2, 30000);
  });
  child.on('error', (err) => log('backend spawn error:', err.message));
}

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ready: backendReady }));
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

server.on('upgrade', async (req, socket, head) => {
  const pathname = (req.url || '').split('?')[0];
  if (pathname !== WS_PATH) {
    socket.destroy();
    return;
  }
  const ok = await waitReady(60000);
  if (!ok) {
    socket.destroy();
    return;
  }
  const upstream = net.connect(BACKEND_PORT, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

server.listen(PORT, '0.0.0.0', () => {
  log('listening on 0.0.0.0:' + PORT, 'ws path', WS_PATH);
});

if (!UUID) {
  log('WARNING: UUID env not set; backend will reject all clients');
}
startBackend();
