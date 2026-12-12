// PRO CHAT — Node.js 16+, zero npm dependencies
// Render-ready single-instance chat with persistent media uploads, GIF search (GIPHY + Klipy),
// WebRTC screen-share signalling (up to 1080p / 60 FPS) and a mesh voice-call system.

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const INDEX = path.join(__dirname, 'public', 'index.html');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
const SESSION_SECRET = process.env.SESSION_SECRET || 'CHANGE_THIS_SECRET_BEFORE_PUBLIC_DEPLOYMENT';
const SESSION_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const GRACE_MS = 30000;
const MAX_HISTORY = 200;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_JSON_BYTES = 1024 * 1024;

const CALL_DROP_MS = 45000;   // how long a dropped connection may stay in a call
const MAX_CALL = 8;           // mesh calls: everyone connects to everyone, keep it small
const GIPHY_API_KEY = process.env.GIPHY_API_KEY || '';
const KLIPY_API_KEY = process.env.KLIPY_API_KEY || '';
const GIF_PAGE = 24;
const GIF_HOSTS = ['giphy.com', 'klipy.com', 'klipy.co', 'imgur.com', 'tenor.com'];

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const users = new Map(); // lowercase nickname -> user
const history = [];
let msgId = 0;
let activeShare = null;
let call = null; // { startedAt, startedBy, participants: Map(lowercase nick -> { nick, muted, deafened, joinedAt }) }
const knownGifs = new Map(); // gif urls returned by our own search proxy -> expiry
const gifCache = new Map();  // cache key -> { t, items }

function callSnapshot() {
  if (!call) return { active: false };
  return {
    active: true,
    startedAt: call.startedAt,
    startedBy: call.startedBy,
    participants: [...call.participants.values()].map(p => ({ nick: p.nick, muted: p.muted, deafened: p.deafened, cam: !!p.cam, screen: !!p.screen, sq: String(p.sq || '').slice(0, 12), facing: p.facing === 'environment' ? 'environment' : 'user' }))
  };
}

function pushCall() {
  broadcast('call', callSnapshot());
}

function joinCall(key, user) {
  let started = false;
  if (!call) {
    call = { startedAt: Date.now(), startedBy: user.nick, participants: new Map() };
    started = true;
  }
  if (!call.participants.has(key)) {
    call.participants.set(key, { nick: user.nick, muted: false, deafened: false, cam: false, screen: false, sq: '', facing: 'user', joinedAt: Date.now() });
  }
  if (started) systemMsg(`${user.nick} started a call`);
  pushCall();
}

function leaveCall(key) {
  if (!call || !call.participants.has(key)) return;
  call.participants.delete(key);
  if (!call.participants.size) {
    call = null;
    systemMsg('Call ended');
  }
  pushCall();
}

function json(res, code, obj) {
  if (res.headersSent) return;
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(JSON.stringify(obj));
}

function readBuffer(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let finished = false;
    req.on('data', chunk => {
      if (finished) return;
      total += chunk.length;
      if (total > limit) {
        finished = true;
        reject(new Error('too large'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!finished) resolve(Buffer.concat(chunks));
    });
    req.on('error', err => {
      if (!finished) reject(err);
    });
  });
}

async function readJson(req, limit = MAX_JSON_BYTES) {
  const buf = await readBuffer(req, limit);
  try {
    return buf.length ? JSON.parse(buf.toString('utf8')) : {};
  } catch {
    throw new Error('bad json');
  }
}

function sse(res, event, data) {
  if (!res.destroyed && !res.writableEnded) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
}

function broadcast(event, data, exceptKey = null) {
  for (const [key, user] of users) {
    if (key !== exceptKey && user.res) {
      try { sse(user.res, event, data); } catch {}
    }
  }
}

function onlineList() {
  return [...users.values()].filter(u => u.res).map(u => u.nick);
}

function pushOnline() {
  const list = onlineList();
  broadcast('online', { count: list.length, users: list });
}

function addHistory(message) {
  history.push(message);
  if (history.length > MAX_HISTORY) history.shift();
  broadcast(message.system ? 'system' : 'message', message);
}

function systemMsg(text) {
  addHistory({ id: ++msgId, system: true, text, t: Date.now() });
}

function stopShareIfOwner(nick) {
  if (activeShare && activeShare.owner.toLowerCase() === nick.toLowerCase()) {
    const old = activeShare;
    activeShare = null;
    broadcast('screen', { active: false, owner: old.owner });
  }
}

function removeUser(key, user) {
  if (users.get(key) !== user) return;
  if (user.res) {
    try { user.res.end(); } catch {}
    user.res = null;
  }
  clearTimeout(user.timer);
  clearTimeout(user.callTimer);
  users.delete(key);
  stopShareIfOwner(user.nick);
  leaveCall(key);
  if (user.announced) systemMsg(`${user.nick} left the chat`);
  pushOnline();
}

function validNick(nick) {
  return typeof nick === 'string' &&
    nick.length >= 2 && nick.length <= 20 &&
    !/[\u0000-\u001f\u007f]/.test(nick);
}

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

function makeToken(nick) {
  const payload = b64url(JSON.stringify({
    nick,
    exp: Date.now() + SESSION_TTL_MS,
    nonce: crypto.randomBytes(16).toString('hex')
  }));
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(parts[0]).digest();
  let actual;
  try { actual = Buffer.from(parts[1], 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!validNick(data.nick) || !Number.isFinite(data.exp) || data.exp < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

function userFromToken(token, restore = true) {
  const data = verifyToken(token);
  if (!data) return null;
  const key = data.nick.toLowerCase();
  let user = users.get(key);
  if (user && user.token !== token) return null;
  if (!user && restore) {
    user = {
      nick: data.nick,
      token,
      res: null,
      timer: null,
      announced: false,
      joinedAtId: msgId
    };
    users.set(key, user);
  }
  return user ? { key, user } : null;
}

function parseMultipartFile(contentType, body) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!match) throw new Error('Missing multipart boundary');
  const boundary = Buffer.from('--' + (match[1] || match[2]));
  const start = body.indexOf(Buffer.from('\r\n\r\n'));
  if (start < 0) throw new Error('Invalid upload');
  const headerStart = body.indexOf(boundary);
  const headerEnd = body.indexOf(Buffer.from('\r\n\r\n'), headerStart);
  if (headerEnd < 0) throw new Error('Invalid upload headers');
  const headers = body.subarray(headerStart, headerEnd).toString('utf8');
  const disposition = /content-disposition:\s*form-data;[^\r\n]*name="file";\s*filename="([^"]*)"/i.exec(headers);
  const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headers);
  if (!disposition) throw new Error('Choose a file first');
  const dataStart = headerEnd + 4;
  const marker = Buffer.concat([Buffer.from('\r\n'), boundary]);
  const dataEnd = body.indexOf(marker, dataStart);
  if (dataEnd < 0) throw new Error('Invalid file data');
  return {
    filename: disposition[1],
    mime: (typeMatch ? typeMatch[1].trim().toLowerCase() : 'application/octet-stream'),
    data: body.subarray(dataStart, dataEnd)
  };
}

const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov'
};

function serveUpload(req, res, pathname) {
  const name = decodeURIComponent(pathname.slice('/uploads/'.length));
  if (!/^[a-f0-9-]+\.(jpg|png|gif|webp|avif|mp4|webm|mov)$/.test(name)) {
    res.writeHead(404); return res.end('Not found');
  }
  const file = path.join(UPLOAD_DIR, name);
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(name);
    const mime = Object.keys(MIME_EXT).find(k => MIME_EXT[k] === ext) || 'application/octet-stream';
    const baseHeaders = {
      'Content-Type': mime,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes'
    };
    // Byte-range support: Safari / iOS refuse to play video without it, and it makes seeking instant.
    const range = req.headers.range;
    if (range && req.method !== 'HEAD') {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      let start = NaN, end = NaN;
      if (m) {
        start = m[1] === '' ? NaN : parseInt(m[1], 10);
        end = m[2] === '' ? NaN : parseInt(m[2], 10);
        if (isNaN(start)) {
          if (!isNaN(end)) { start = Math.max(0, stat.size - end); end = stat.size - 1; }
        } else if (isNaN(end) || end >= stat.size) {
          end = stat.size - 1;
        }
      }
      if (!m || isNaN(start) || isNaN(end) || start > end || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      }
      res.writeHead(206, Object.assign({}, baseHeaders, {
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Content-Length': end - start + 1
      }));
      const part = fs.createReadStream(file, { start, end });
      part.on('error', () => res.destroy());
      res.on('close', () => part.destroy());
      return part.pipe(res);
    }
    res.writeHead(200, Object.assign({}, baseHeaders, { 'Content-Length': stat.size }));
    if (req.method === 'HEAD') return res.end();
    const full = fs.createReadStream(file);
    full.on('error', () => res.destroy());
    res.on('close', () => full.destroy());
    full.pipe(res);
  });
}

// ---------- GIF sources (GIPHY + Klipy). Tenor's public API was shut down on 30 Jun 2026. ----------
function fetchJson(urlStr, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.get(urlStr, { headers: { 'User-Agent': 'pro-chat/2.1', Accept: 'application/json' } }, r => {
      if (r.statusCode !== 200) { r.resume(); return reject(new Error('HTTP ' + r.statusCode)); }
      let body = '';
      r.setEncoding('utf8');
      r.on('data', c => {
        body += c;
        if (body.length > 3e6) { req.destroy(new Error('response too large')); }
      });
      r.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function gifSources() {
  const list = [];
  if (GIPHY_API_KEY) list.push({ id: 'giphy', label: 'GIPHY' });
  if (KLIPY_API_KEY) list.push({ id: 'klipy', label: 'Klipy' });
  return list;
}

function httpsUrl(u) {
  return typeof u === 'string' && u.length <= 700 && /^https:\/\//i.test(u);
}

function giphyItems(j) {
  const out = [];
  for (const g of (j && j.data) || []) {
    const im = g.images || {};
    const pick = (...names) => { for (const n of names) { if (im[n] && httpsUrl(im[n].url)) return im[n]; } return null; };
    const full = pick('downsized_medium', 'fixed_height', 'downsized', 'original');
    if (!full) continue;
    const prev = pick('fixed_width', 'fixed_width_small', 'fixed_height_small') || full;
    out.push({
      id: 'giphy:' + g.id, source: 'giphy', title: String(g.title || '').slice(0, 80),
      url: full.url, preview: prev.url, w: Number(prev.width) || 0, h: Number(prev.height) || 0
    });
  }
  return out;
}

function klipyItems(j) {
  const out = [];
  const arr = (j && j.data && Array.isArray(j.data.data)) ? j.data.data : (Array.isArray(j && j.data) ? j.data : []);
  for (const g of arr) {
    const f = g.file || g.files || {};
    const fmt = size => {
      const s = f[size];
      if (!s) return null;
      const o = s.gif || s.webp || s;
      return o && httpsUrl(o.url) ? o : null;
    };
    const full = fmt('md') || fmt('hd') || fmt('sm') || (httpsUrl(g.url) ? { url: g.url } : null);
    if (!full) continue;
    const prev = fmt('sm') || fmt('xs') || full;
    out.push({
      id: 'klipy:' + (g.id || g.slug || full.url), source: 'klipy', title: String(g.title || '').slice(0, 80),
      url: full.url, preview: prev.url, w: Number(prev.width) || 0, h: Number(prev.height) || 0
    });
  }
  return out;
}

async function gifQuery(source, q, page, nick, kind) {
  const seg = kind === 'sticker' ? 'stickers' : 'gifs';
  const cacheKey = `${source}|${seg}|${q}|${page}`;
  const hit = gifCache.get(cacheKey);
  if (hit && Date.now() - hit.t < 60000) return hit.items;
  let items = [];
  if (source === 'giphy') {
    const base = `https://api.giphy.com/v1/${seg}/${q ? 'search' : 'trending'}`;
    const params = `api_key=${encodeURIComponent(GIPHY_API_KEY)}&limit=${GIF_PAGE}&offset=${(page - 1) * GIF_PAGE}&rating=pg-13` +
      (q ? `&q=${encodeURIComponent(q.slice(0, 50))}` : '');
    items = giphyItems(await fetchJson(`${base}?${params}`));
  } else if (source === 'klipy') {
    const cid = crypto.createHash('sha256').update(String(nick)).digest('hex').slice(0, 16);
    const base = `https://api.klipy.com/api/v1/${encodeURIComponent(KLIPY_API_KEY)}/${seg}/${q ? 'search' : 'trending'}`;
    const params = `per_page=${GIF_PAGE}&page=${page}&customer_id=${cid}` + (q ? `&q=${encodeURIComponent(q.slice(0, 80))}` : '');
    items = klipyItems(await fetchJson(`${base}?${params}`));
  }
  if (gifCache.size > 300) gifCache.clear();
  gifCache.set(cacheKey, { t: Date.now(), items });
  const expiry = Date.now() + 30 * 60 * 1000;
  for (const it of items) knownGifs.set(it.url, expiry);
  if (knownGifs.size > 5000) {
    const now = Date.now();
    for (const [u, exp] of knownGifs) if (exp < now) knownGifs.delete(u);
  }
  return items;
}

function gifUrlAllowed(u) {
  if (!httpsUrl(u)) return false;
  const exp = knownGifs.get(u);
  if (exp && exp > Date.now()) return true;
  try {
    const host = new URL(u).hostname.toLowerCase();
    return GIF_HOSTS.some(h => host === h || host.endsWith('.' + h));
  } catch {
    return false;
  }
}

function iceServers() {
  const servers = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }
  ];
  const turn = (process.env.TURN_URLS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (turn.length && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    servers.push({ urls: turn, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL });
  }
  return servers;
}

// ---------- TURN relay (so voice calls work between different networks / phones on mobile data) ----------
function postJson(urlStr, body, headers) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request(urlStr, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'User-Agent': 'pro-chat/2.2' }, headers || {})
    }, r => {
      let out = '';
      r.setEncoding('utf8');
      r.on('data', c => { out += c; if (out.length > 1e6) req.destroy(new Error('response too large')); });
      r.on('end', () => {
        if (r.statusCode < 200 || r.statusCode >= 300) return reject(new Error('HTTP ' + r.statusCode));
        try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
      });
    });
    req.setTimeout(8000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(data);
  });
}

const CF_TURN_KEY_ID = process.env.CF_TURN_KEY_ID || '';
const CF_TURN_API_TOKEN = process.env.CF_TURN_API_TOKEN || '';
const METERED_APP = (process.env.METERED_APP || '').replace(/\.metered\.live.*$/i, '').replace(/^https?:\/\//i, '');
const METERED_API_KEY = process.env.METERED_API_KEY || '';
let iceCache = { t: 0, servers: null };

function turnSourceName() {
  const names = [];
  if ((process.env.TURN_URLS || '').trim() && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) names.push('manual TURN');
  if (CF_TURN_KEY_ID && CF_TURN_API_TOKEN) names.push('Cloudflare TURN');
  if (METERED_APP && METERED_API_KEY) names.push('Metered TURN');
  return names;
}

async function buildIceServers() {
  const SIX_HOURS = 6 * 3600 * 1000;
  if (iceCache.servers && Date.now() - iceCache.t < SIX_HOURS) return iceCache.servers;
  let servers = iceServers();
  let failed = false;
  if (CF_TURN_KEY_ID && CF_TURN_API_TOKEN) {
    try {
      const r = await postJson(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(CF_TURN_KEY_ID)}/credentials/generate-ice-servers`,
        { ttl: 86400 },
        { Authorization: 'Bearer ' + CF_TURN_API_TOKEN }
      );
      if (r && Array.isArray(r.iceServers)) servers = servers.concat(r.iceServers.filter(x => x && x.urls));
      else failed = true;
    } catch (e) { failed = true; console.warn('Cloudflare TURN credentials failed:', e.message); }
  }
  if (METERED_APP && METERED_API_KEY) {
    try {
      const j = await fetchJson(`https://${encodeURIComponent(METERED_APP)}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(METERED_API_KEY)}`);
      if (Array.isArray(j)) servers = servers.concat(j.filter(x => x && x.urls));
      else failed = true;
    } catch (e) { failed = true; console.warn('Metered TURN credentials failed:', e.message); }
  }
  // on a failure, try again in a minute instead of waiting six hours
  iceCache = { t: failed ? Date.now() - SIX_HOURS + 60000 : Date.now(), servers };
  return servers;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    return res.end('ok');
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/uploads/')) {
    return serveUpload(req, res, pathname);
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    fs.readFile(INDEX, (err, buf) => {
      if (err) { res.writeHead(500); return res.end('index.html missing'); }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(buf);
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/join') {
    let body;
    try { body = await readJson(req, 20000); } catch { return json(res, 400, { error: 'Bad request' }); }
    const nick = String(body.nick || '').trim();
    if (!validNick(nick)) return json(res, 400, { error: 'Nickname must be 2-20 characters' });

    const key = nick.toLowerCase();
    const tokenData = body.token ? verifyToken(body.token) : null;
    if (tokenData && tokenData.nick.toLowerCase() !== key) {
      return json(res, 401, { error: 'Invalid session. Please join again.' });
    }

    let existing = users.get(key);
    if (existing) {
      if (!body.token || body.token !== existing.token) {
        return json(res, 409, { error: 'Nickname already taken' });
      }
      clearTimeout(existing.timer);
      existing.timer = null;
      return json(res, 200, { ok: true, nick: existing.nick, token: existing.token });
    }

    if (body.token && tokenData) {
      const user = {
        nick: tokenData.nick,
        token: body.token,
        res: null,
        timer: null,
        announced: false,
        joinedAtId: msgId
      };
      users.set(key, user);
      return json(res, 200, { ok: true, nick: user.nick, token: user.token });
    }

    const token = makeToken(nick);
    const user = {
      nick,
      token,
      res: null,
      timer: null,
      announced: false,
      joinedAtId: msgId
    };
    users.set(key, user);
    return json(res, 200, { ok: true, nick, token });
  }

  if (req.method === 'GET' && pathname === '/events') {
    const found = userFromToken(url.searchParams.get('token'));
    if (!found) { res.writeHead(401); return res.end(); }
    const { key, user } = found;

    clearTimeout(user.timer);
    user.timer = null;
    clearTimeout(user.callTimer);
    user.callTimer = null;
    const previous = user.res;
    user.res = res;
    if (previous && previous !== res) {
      try { previous.end(); } catch {}
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 2000\n\n');
    // Only messages created after this nickname first joined are sent on reconnect.
    sse(res, 'init', {
      history: history.filter(m => m.id > user.joinedAtId),
      nick: user.nick,
      screen: activeShare,
      call: callSnapshot()
    });

    if (!user.announced) {
      user.announced = true;
      systemMsg(`${user.nick} joined the chat`);
    }
    pushOnline();

    const ping = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) {
        try { res.write(': ping\n\n'); } catch {}
      }
    }, 20000);

    // Listen to the response closing, not req.close. req.close can fire after request parsing.
    res.on('close', () => {
      clearInterval(ping);
      if (user.res === res) {
        user.res = null;
        pushOnline();
        clearTimeout(user.timer);
        user.timer = setTimeout(() => removeUser(key, user), GRACE_MS);
        // A dropped connection cannot carry call signalling: leave the call unless it reconnects quickly.
        if (call && call.participants.has(key)) {
          clearTimeout(user.callTimer);
          user.callTimer = setTimeout(() => leaveCall(key), CALL_DROP_MS);
        }
      }
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/send') {
    let body;
    try { body = await readJson(req); } catch { return json(res, 400, { error: 'Bad request' }); }
    const found = userFromToken(body.token, false);
    if (!found) return json(res, 401, { error: 'Session expired. Rejoin the chat.' });
    const text = String(body.text || '').replace(/\r\n/g, '\n').trim();
    const gif = body.gif && typeof body.gif === 'object' ? body.gif : null;
    if (!text && !gif) return json(res, 400, { error: 'Empty message' });
    if (text.length > 2000) return json(res, 400, { error: 'Message too long (max 2000)' });
    const m = { id: ++msgId, nick: found.user.nick, text, t: Date.now() };
    if (gif) {
      if (!gifUrlAllowed(gif.url)) {
        return json(res, 400, { error: 'Use a GIF from the picker, or a link from GIPHY, Klipy or Imgur.' });
      }
      m.media = { type: 'image', url: gif.url, name: String(gif.title || (gif.sticker ? 'Sticker' : 'GIF')).slice(0, 80), gif: true, sticker: gif.sticker === true };
    }
    addHistory(m);
    return json(res, 200, { ok: true });
  }

  if (req.method === 'GET' && pathname === '/ice') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ iceServers: await buildIceServers() }));
  }

  if (req.method === 'GET' && pathname === '/gif/sources') {
    if (!userFromToken(req.headers['x-chat-token'], false)) return json(res, 401, { error: 'Session expired' });
    return json(res, 200, { sources: gifSources() });
  }

  if (req.method === 'GET' && pathname === '/gif/search') {
    const auth = userFromToken(req.headers['x-chat-token'], false);
    if (!auth) return json(res, 401, { error: 'Session expired' });
    const sources = gifSources();
    if (!sources.length) return json(res, 200, { items: [], sources: [], errors: [] });
    const q = String(url.searchParams.get('q') || '').trim().slice(0, 80);
    const wanted = String(url.searchParams.get('source') || 'all');
    const kind = url.searchParams.get('type') === 'sticker' ? 'sticker' : 'gif';
    const page = Math.max(1, Math.min(50, parseInt(url.searchParams.get('page') || '1', 10) || 1));
    const use = wanted === 'all' ? sources : sources.filter(s => s.id === wanted);
    const results = await Promise.allSettled(use.map(s => gifQuery(s.id, q, page, auth.user.nick, kind)));
    const errors = [];
    const lists = [];
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') lists.push(r.value);
      else errors.push({ source: use[i].id, error: String(r.reason && r.reason.message || r.reason) });
    });
    // interleave the sources so "All" shows a real mix
    const items = [];
    for (let i = 0; lists.some(l => i < l.length); i++) for (const l of lists) if (i < l.length) items.push(l[i]);
    return json(res, 200, { items, sources, errors });
  }

  if (req.method === 'POST' && pathname === '/call/join') {
    let body;
    try { body = await readJson(req, 20000); } catch { return json(res, 400, { error: 'Bad request' }); }
    const found = userFromToken(body.token, false);
    if (!found) return json(res, 401, { error: 'Session expired' });
    if (call && !call.participants.has(found.key) && call.participants.size >= MAX_CALL) {
      return json(res, 409, { error: `The call is full (${MAX_CALL} people).` });
    }
    clearTimeout(found.user.callTimer);
    joinCall(found.key, found.user);
    return json(res, 200, { ok: true, call: callSnapshot() });
  }

  if (req.method === 'POST' && pathname === '/call/leave') {
    let body;
    try { body = await readJson(req, 20000); } catch { return json(res, 400, { error: 'Bad request' }); }
    const found = userFromToken(body.token, false);
    if (!found) return json(res, 401, { error: 'Session expired' });
    clearTimeout(found.user.callTimer);
    leaveCall(found.key);
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/call/state') {
    let body;
    try { body = await readJson(req, 20000); } catch { return json(res, 400, { error: 'Bad request' }); }
    const found = userFromToken(body.token, false);
    if (!found) return json(res, 401, { error: 'Session expired' });
    const p = call && call.participants.get(found.key);
    if (!p) return json(res, 409, { error: 'You are not in the call' });
    p.muted = !!body.muted;
    p.deafened = !!body.deafened;
    p.cam = !!body.cam;
    p.screen = !!body.screen;
    p.sq = /^[0-9]{3,4}p[0-9]{2}$/.test(String(body.sq || '')) ? String(body.sq) : '';
    p.facing = body.facing === 'environment' ? 'environment' : 'user';
    pushCall();
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/upload') {
    const auth = userFromToken(req.headers['x-chat-token'], false);
    if (!auth) return json(res, 401, { error: 'Session expired. Rejoin the chat.' });
    let body;
    try { body = await readBuffer(req, MAX_VIDEO_BYTES + 1024 * 1024); }
    catch { return json(res, 413, { error: 'Upload too large. Video limit is 100 MB.' }); }

    let file;
    try { file = parseMultipartFile(req.headers['content-type'], body); }
    catch (e) { return json(res, 400, { error: e.message }); }

    const ext = MIME_EXT[file.mime];
    if (!ext) return json(res, 415, { error: 'Supported: JPG, PNG, GIF, WEBP, AVIF, MP4, WEBM, MOV' });
    const isImage = file.mime.startsWith('image/');
    const limit = isImage ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
    if (file.data.length < 1 || file.data.length > limit) {
      return json(res, 413, { error: isImage ? 'Image limit is 15 MB.' : 'Video limit is 100 MB.' });
    }

    const filename = crypto.randomUUID() + ext;
    const destination = path.join(UPLOAD_DIR, filename);
    try { await fs.promises.writeFile(destination, file.data, { flag: 'wx' }); }
    catch { return json(res, 500, { error: 'Could not save uploaded file. Check Render persistent disk.' }); }

    const m = {
      id: ++msgId,
      nick: auth.user.nick,
      text: '',
      media: { type: isImage ? 'image' : 'video', url: '/uploads/' + filename, name: path.basename(file.filename || filename) },
      t: Date.now()
    };
    addHistory(m);
    return json(res, 200, { ok: true, message: m });
  }

  if (req.method === 'POST' && pathname === '/screen') {
    let body;
    try { body = await readJson(req, 20000); } catch { return json(res, 400, { error: 'Bad request' }); }
    const found = userFromToken(body.token, false);
    if (!found) return json(res, 401, { error: 'Session expired' });
    if (body.active) {
      activeShare = {
        owner: found.user.nick,
        quality: ['480', '720', '1080'].includes(String(body.quality)) ? String(body.quality) : '720',
        fps: body.fps === 30 ? 30 : 60,
        audio: !!body.audio
      };
    } else if (activeShare && activeShare.owner.toLowerCase() === found.user.nick.toLowerCase()) {
      activeShare = null;
    } else {
      return json(res, 403, { error: 'You are not the current screen sharer.' });
    }
    broadcast('screen', activeShare ? { active: true, ...activeShare } : { active: false, owner: found.user.nick });
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/signal') {
    let body;
    try { body = await readJson(req, 200000); } catch { return json(res, 400, { error: 'Bad request' }); }
    const found = userFromToken(body.token, false);
    if (!found) return json(res, 401, { error: 'Session expired' });
    const targetNick = String(body.to || '');
    const target = users.get(targetNick.toLowerCase());
    if (!target || !target.res) return json(res, 404, { error: 'Peer is not connected' });
    if (!body.payload || typeof body.payload !== 'object') return json(res, 400, { error: 'Invalid signal' });
    // Call signalling is only relayed between two people who are both in the call.
    if (body.payload.ch === 'call' || body.payload.ch === 'cam') {
      if (!call || !call.participants.has(found.key) || !call.participants.has(targetNick.toLowerCase())) {
        return json(res, 409, { error: 'Not in the call' });
      }
    }
    sse(target.res, 'signal', { from: found.user.nick, payload: body.payload });
    return json(res, 200, { ok: true });
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.listen(PORT, HOST, () => {
  console.log(`PRO CHAT running on ${HOST}:${PORT}`);
  const gs = gifSources().map(s => s.label);
  console.log(gs.length
    ? `GIF sources enabled: ${gs.join(', ')}`
    : 'GIF sources: none (set GIPHY_API_KEY and/or KLIPY_API_KEY in the Environment tab, then redeploy)');
  const ts = turnSourceName();
  console.log(ts.length
    ? `Voice relay (TURN) enabled: ${ts.join(', ')}`
    : 'Voice relay (TURN): none. Calls between different networks may fail (see README: CF_TURN_KEY_ID / CF_TURN_API_TOKEN).');
});

function shutdown() {
  for (const user of users.values()) {
    clearTimeout(user.timer);
    if (user.res) {
      try { user.res.end(); } catch {}
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 8000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
