import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { randomBytes, randomInt, timingSafeEqual, X509Certificate } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';

const ownerPort = Number(process.env.MAC_EXTENSION_OWNER_PORT || 48764);
const receiverPort = Number(process.env.MAC_EXTENSION_RECEIVER_PORT || 48765);
const ownerHost = `127.0.0.1:${ownerPort}`;
const ownerOrigin = `http://${ownerHost}`;
const networks = Object.entries(networkInterfaces())
  .flatMap(([name, interfaces]) => interfaces.map((address) => ({ name, ...address })))
  .filter((address) => !address.internal && address.family === 'IPv4' && !address.address.startsWith('169.254.'));
const address = process.env.MAC_EXTENSION_ADDRESS ||
  networks.find((entry) => entry.name === 'en0')?.address || networks[0]?.address || '127.0.0.1';
if (!isIPv4(address)) throw new Error('Invalid receiver address.');
const receiverHost = `${address}:${receiverPort}`;
const receiverOrigin = `https://${receiverHost}`;
const cookieName = '__Host-mac-extension';

const dataDir = process.argv[2];
const keyPath = join(dataDir, `key-${address}.pem`);
const certPath = join(dataDir, `cert-${address}.pem`);

function certificate() {
  try {
    const key = readFileSync(keyPath);
    const cert = readFileSync(certPath);
    const parsed = new X509Certificate(cert);
    if (parsed.checkIP(address) && Date.parse(parsed.validTo) > Date.now() + 86400000) return { key, cert };
  } catch {}
  const configPath = join(dataDir, 'openssl.cnf');
  writeFileSync(configPath, `[req]
prompt = no
distinguished_name = name
x509_extensions = leaf
[name]
CN = Mac Extension Display
[leaf]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = IP:${address}
`, { mode: 0o600 });
  execFileSync('/usr/bin/openssl', ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-days', '365', '-config', configPath, '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

const tls = certificate();
const fingerprint = new X509Certificate(tls.cert).fingerprint256;
const assets = new Map([
  ['owner.html', 'text/html; charset=utf-8'], ['receiver.html', 'text/html; charset=utf-8'],
  ['ui.css', 'text/css; charset=utf-8'], ['owner.js', 'text/javascript; charset=utf-8'],
  ['receiver.js', 'text/javascript; charset=utf-8'],
].map(([path, type]) => [path, [type, readFileSync(new URL(`./web/${path}`, import.meta.url))]]));

const codeDuration = 10 * 60 * 1000;
let code;
let codeUntil = 0;
let permission = null;
let session;
let previous;
let lastError = '';
const attempts = new Map();
const globalAttempts = [];
const pending = new Set();

function issueCode() {
  code = String(randomInt(0, 100000000)).padStart(8, '0');
  codeUntil = Date.now() + codeDuration;
}

function command(action, fields = {}) {
  process.stdout.write(JSON.stringify({ action, ...fields }) + '\n');
}

function send(response, status, content, headers = {}) {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  response.end(content);
}

function json(response, status, body, headers) {
  send(response, status, JSON.stringify(body), { 'Content-Type': 'application/json; charset=utf-8', ...headers });
}

function asset(response, name) {
  const [type, body] = assets.get(name);
  send(response, 200, body, { 'Content-Type': type });
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024) {
      request.destroy();
      throw new Error('Request too large.');
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function isPost(request, origin) {
  return request.method === 'POST' && request.headers.origin === origin &&
    request.headers['content-type'] === 'application/json';
}

function pruneAttempts(now) {
  for (const [ip, entry] of attempts) if (entry.until < now) attempts.delete(ip);
  while (globalAttempts.length && globalAttempts[0] < now - 60000) globalAttempts.shift();
}

function allowAttempt(ip) {
  const now = Date.now();
  pruneAttempts(now);
  const entry = attempts.get(ip) || { count: 0, until: now + 60000 };
  if (entry.count >= 8 || globalAttempts.length >= 40) return false;
  entry.count++;
  attempts.set(ip, entry);
  globalAttempts.push(now);
  return true;
}

function matchesCode(candidate) {
  return typeof candidate === 'string' && /^\d{8}$/.test(candidate) && Date.now() < codeUntil &&
    timingSafeEqual(Buffer.from(candidate), Buffer.from(code));
}

function tokenFrom(request) {
  return request.headers.cookie?.split(/;\s*/).find((value) => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
}

function errorFor(token) {
  if (token && previous?.token === token && Date.now() < previous.until) return previous.message;
  return '连接已结束，请在 Mac 上查看新的授权码。';
}

function sizeFrom(body) {
  const { width, height } = body || {};
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 300 || height < 300 || width > 5120 || height > 5120) return null;
  if (width * height > 16777216) return null;
  return { width, height };
}

function stop(message, failed = false) {
  if (!session || session.phase === 'stopping') return;
  if (failed) lastError = message;
  previous = { token: session.token, message, until: Date.now() + 120000 };
  session.phase = 'stopping';
  session.frames = [];
  session.stopAt = Date.now();
  for (const poll of pending) poll.finish(() => json(poll.response, 410, { message }));
  command('stop', { id: session.id });
}

function status() {
  const recent = session?.updates.filter((entry) => Date.now() - entry.time < 3000) || [];
  return {
    url: receiverOrigin,
    fingerprint,
    permission,
    code: session ? null : code,
    expires: codeUntil,
    phase: session?.phase || 'idle',
    size: session ? `${session.width} × ${session.height}` : null,
    lastError,
    sequence: session?.sequence || 0,
    updates: recent.length,
    changedPixels: recent.reduce((total, entry) => total + entry.pixels, 0),
    frameBytes: recent.reduce((total, entry) => total + entry.bytes, 0),
  };
}

function onOwner(request, response) {
  if (request.headers.host !== ownerHost) return send(response, 421);
  const path = request.url;
  if (request.method === 'GET' && path === '/') return asset(response, 'owner.html');
  if (request.method === 'GET' && ['/ui.css', '/owner.js'].includes(path)) return asset(response, path.slice(1));
  if (request.method === 'GET' && path === '/api/status') {
    if (request.headers['sec-fetch-site'] === 'cross-site') return send(response, 403);
    return json(response, 200, status());
  }
  if (!isPost(request, ownerOrigin)) return send(response, 404);
  request.resume();
  if (path === '/api/renew' && !session) {
    issueCode();
    lastError = '';
  } else if (path === '/api/stop') {
    stop('Mac 已结束共享。');
  } else if (path === '/api/permission') {
    command('permission');
  } else if (path === '/api/settings') {
    command('settings');
  } else if (path === '/api/quit') {
    stop('Mac 已退出扩展屏。');
    setTimeout(() => command('quit'), 500).unref();
  } else {
    return send(response, 404);
  }
  json(response, 200, status());
}

function sendFrame(response, frame) {
  send(response, 200, frame.png, {
    'Content-Type': 'image/png',
    'X-Frame-Number': String(frame.sequence),
    'X-Frame-Rect': frame.rect.join(','),
  });
}

function frameAfter(current, after) {
  if (after === current.sequence) return null;
  // A full frame can replace any missing updates. Otherwise changes must be contiguous.
  const frame = after > 0 && current.sequence - after <= 10 &&
    current.frames.find((entry) => entry.sequence === after + 1);
  if (frame) return frame;
  const full = current.frames.findLast((entry) => entry.full && entry.sequence > after);
  if (full && current.sequence - full.sequence <= 10) return full;
  if (current.sequence && !current.keyframeRequested) {
    current.keyframeRequested = true;
    command('keyframe', { id: current.id });
  }
  return null;
}

async function onReceiver(request, response) {
  if (request.headers.host !== receiverHost) return send(response, 421);
  const path = new URL(request.url, receiverOrigin);
  if (request.method === 'GET' && path.pathname === '/') return asset(response, 'receiver.html');
  if (request.method === 'GET' && ['/ui.css', '/receiver.js'].includes(path.pathname)) return asset(response, path.pathname.slice(1));
  if (path.pathname === '/api/join' && isPost(request, receiverOrigin)) {
    if (session) {
      request.resume();
      return json(response, 409, { message: 'Mac 正在连接或共享屏幕。请结束当前连接后再试。' });
    }
    if (!allowAttempt(request.socket.remoteAddress)) {
      request.resume();
      return json(response, 429, { message: '尝试次数太多，请等一分钟后再试。' });
    }
    let body;
    try { body = await readJson(request); }
    catch { return json(response, 400, { message: '无法读取连接请求。' }); }
    if (session) return json(response, 409, { message: 'Mac 已接受另一台设备的连接。' });
    if (!matchesCode(body?.code)) return json(response, 403, { message: '授权码有误或已过期。' });
    const size = sizeFrom(body);
    if (!size) return json(response, 400, { message: '目前支持最大约 4K 的接收屏幕。请调整 Windows 的显示分辨率后重试。' });
    session = { ...size, id: randomBytes(16).toString('hex'), token: randomBytes(32).toString('hex'),
      phase: 'starting', lastSeen: Date.now(), created: Date.now(), sequence: 0,
      frames: [], frameBytes: 0, keyframeRequested: false, updates: [] };
    lastError = '';
    command('start', { ...size, id: session.id });
    return json(response, 200, size, {
      'Set-Cookie': `${cookieName}=${session.token}; Secure; HttpOnly; SameSite=Strict; Path=/`,
    });
  }

  const token = tokenFrom(request);
  const current = session;
  if (path.pathname === '/api/screen' && request.method === 'GET' && !token) return send(response, 204);
  if (!current || current.phase === 'stopping' || !token || token !== current.token) {
    return json(response, token ? 410 : 401, { message: errorFor(token) });
  }
  if (path.pathname === '/api/screen' && request.method === 'GET') {
    return json(response, 200, { width: current.width, height: current.height });
  }
  if (path.pathname === '/api/leave' && isPost(request, receiverOrigin)) {
    request.resume();
    stop('Windows 已断开连接。');
    return json(response, 200, {});
  }
  if (path.pathname !== '/api/frame' || request.method !== 'GET') return send(response, 404);
  current.lastSeen = Date.now();
  const requested = Number(path.searchParams.get('after'));
  const after = Number.isSafeInteger(requested) && requested >= 0 && requested <= current.sequence ? requested : 0;
  const next = frameAfter(current, after);
  if (next) return sendFrame(response, next);
  if (pending.size >= 2) return send(response, 204);
  const poll = {
    response, after,
    finish(reply) {
      if (!pending.delete(poll)) return;
      clearTimeout(timer);
      reply?.();
    },
  };
  const timer = setTimeout(() => poll.finish(() => send(response, 204)), 1200);
  pending.add(poll);
  response.once('close', () => poll.finish());
}

function nativeEvent(event) {
  if (event.event === 'permission') {
    permission = event.granted;
    return;
  }
  if (!session || event.id !== session.id) return;
  if (event.event === 'capturing') {
    permission = true;
    if (session.phase === 'starting') session.phase = 'live';
  } else if (event.event === 'error') {
    stop(event.message || 'Mac 未能共享屏幕。', true);
  } else if (event.event === 'stopped') {
    session = null;
    issueCode();
  }
}

function nativePacket(packet) {
  if (packet[0] === 123) return nativeEvent(JSON.parse(packet));
  const current = session;
  if (!current || current.phase === 'stopping' ||
      packet.toString('ascii', 0, 32) !== current.id || packet[40] !== 137) return;
  const rect = [32, 34, 36, 38].map((offset) => packet.readUInt16BE(offset));
  const [x, y, width, height] = rect;
  if (!width || !height || x + width > current.width || y + height > current.height) return;
  const full = width === current.width && height === current.height;
  if (full) {
    current.keyframeRequested = false;
    current.frames = [];
    current.frameBytes = 0;
  }
  const png = packet.subarray(40);
  const frame = { sequence: ++current.sequence, full, rect, png };
  current.frames.push(frame);
  current.frameBytes += png.length;
  while (current.frames.length > 1 && (current.frames.length > 36 || current.frameBytes > 32 * 1024 * 1024)) {
    current.frameBytes -= current.frames.shift().png.length;
  }
  const now = Date.now();
  current.updates.push({ time: now, bytes: png.length, pixels: width * height });
  while (current.updates[0].time < now - 3000) current.updates.shift();
  for (const poll of pending) {
    const next = frameAfter(current, poll.after);
    if (next) poll.finish(() => sendFrame(poll.response, next));
  }
}

async function readNative() {
  let packet = Buffer.alloc(4);
  let position = 0;
  let header = true;
  for await (const chunk of process.stdin) {
    let offset = 0;
    while (offset < chunk.length) {
      const copied = chunk.copy(packet, position, offset, offset + packet.length - position);
      offset += copied;
      position += copied;
      if (position !== packet.length) continue;
      if (header) {
        const length = packet.readUInt32BE();
        if (!length || length > 72 * 1024 * 1024) throw new Error('Invalid native packet size.');
        packet = Buffer.allocUnsafe(length);
      } else {
        nativePacket(packet);
        packet = Buffer.allocUnsafe(4);
      }
      header = !header;
      position = 0;
    }
  }
  process.exit(0);
}

const owner = createHttpServer(onOwner);
const receiver = createHttpsServer(tls, (request, response) => {
  onReceiver(request, response).catch((error) => {
    console.error(error);
    if (!response.headersSent) send(response, 500);
    else response.destroy();
  });
});
for (const server of [owner, receiver]) {
  server.headersTimeout = 10000;
  server.requestTimeout = 15000;
  server.maxHeadersCount = 30;
}

issueCode();
await Promise.all([[owner, ownerPort, '127.0.0.1'], [receiver, receiverPort, address]]
  .map(([server, port, host]) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  })));
command('ready');
setInterval(() => {
  const now = Date.now();
  if (!session && now >= codeUntil) issueCode();
  if (session?.phase === 'starting' && now - session.created > 18000) stop('Mac 未在 18 秒内完成显示器初始化。', true);
  if (session?.phase === 'live' && !session.sequence && now - session.created > 18000) stop('Mac 已启动采集，但未收到屏幕画面。', true);
  if (session && now - session.lastSeen > 25000) stop('Windows 超过 25 秒未响应，共享已结束。');
  if (session?.phase === 'stopping' && now - session.stopAt > 12000) command('quit');
  if (previous && now >= previous.until) previous = null;
  pruneAttempts(now);
}, 1000).unref();
await readNative();
