// PRO CHAT — Node.js 16+, zero npm dependencies
// Render-ready single-instance chat with persistent media uploads and WebRTC screen-share signalling.

'use strict';

const http = require('http');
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

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const users = new Map(); // lowercase nickname -> user
const history = [];
let msgId = 0;
let activeShare = null;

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
  users.delete(key);
  stopShareIfOwner(user.nick);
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
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': stat.size,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes'
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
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
      screen: activeShare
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
    if (!text) return json(res, 400, { error: 'Empty message' });
    if (text.length > 2000) return json(res, 400, { error: 'Message too long (max 2000)' });
    const m = { id: ++msgId, nick: found.user.nick, text, t: Date.now() };
    addHistory(m);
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
        quality: body.quality === '480' ? '480' : '720',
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
    sse(target.res, 'signal', { from: found.user.nick, payload: body.payload });
    return json(res, 200, { ok: true });
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.listen(PORT, HOST, () => {
  console.log(`PRO CHAT running on ${HOST}:${PORT}`);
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
