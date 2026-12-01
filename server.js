// PRO CHAT server — zero dependencies (Node 16+)
// Realtime via Server-Sent Events (receive) + POST (send)

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const INDEX = path.join(__dirname, 'public', 'index.html');

const RESERVE_MS = 15000; // time to open the stream after /join
const GRACE_MS = 8000;    // reconnect grace after a disconnect
const MAX_HISTORY = 100;

const users = new Map(); // nickLower -> { nick, token, res, timer, announced }
const history = [];
let msgId = 0;

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 20000) {
        reject(new Error('too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcast(event, data) {
  for (const u of users.values()) {
    if (u.res) {
      try { sse(u.res, event, data); } catch (e) { /* ignore */ }
    }
  }
}

function onlineList() {
  return [...users.values()].filter((u) => u.res).map((u) => u.nick);
}

function pushOnline() {
  const list = onlineList();
  broadcast('online', { count: list.length, users: list });
}

function systemMsg(text) {
  const m = { id: ++msgId, system: true, text, t: Date.now() };
  history.push(m);
  if (history.length > MAX_HISTORY) history.shift();
  broadcast('system', m);
}

function removeUser(key, user) {
  if (users.get(key) !== user) return;
  users.delete(key);
  if (user.announced) systemMsg(`${user.nick} left the chat`);
  pushOnline();
}

function findByToken(token) {
  if (!token) return null;
  for (const [key, u] of users) {
    if (u.token === token) return { key, user: u };
  }
  return null;
}

function validNick(nick) {
  if (typeof nick !== 'string') return false;
  if (nick.length < 2 || nick.length > 20) return false;
  if (/[\u0000-\u001f\u007f]/.test(nick)) return false;
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  // ---- static ----
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    fs.readFile(INDEX, (err, buf) => {
      if (err) { res.writeHead(500); return res.end('index.html missing'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
    return;
  }

  // ---- join / reserve nickname ----
  if (req.method === 'POST' && url.pathname === '/join') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { error: 'Bad request' }); }
    const nick = String(body.nick || '').trim();
    if (!validNick(nick)) return json(res, 400, { error: 'Nickname must be 2-20 characters' });

    const key = nick.toLowerCase();
    const existing = users.get(key);

    if (existing) {
      if (body.token && body.token === existing.token) {
        // same person re-joining (refresh)
        clearTimeout(existing.timer);
        existing.timer = setTimeout(() => removeUser(key, existing), RESERVE_MS);
        return json(res, 200, { ok: true, nick: existing.nick, token: existing.token });
      }
      return json(res, 409, { error: 'Nickname already taken' });
    }

    const user = {
      nick,
      token: crypto.randomBytes(16).toString('hex'),
      res: null,
      timer: null,
      announced: false,
    };
    user.timer = setTimeout(() => removeUser(key, user), RESERVE_MS);
    users.set(key, user);
    return json(res, 200, { ok: true, nick, token: user.token });
  }

  // ---- event stream ----
  if (req.method === 'GET' && url.pathname === '/events') {
    const found = findByToken(url.searchParams.get('token'));
    if (!found) { res.writeHead(401); return res.end(); }
    const { key, user } = found;

    clearTimeout(user.timer);
    if (user.res) { try { user.res.end(); } catch (e) { /* ignore */ } }
    user.res = res;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    sse(res, 'init', { history, nick: user.nick });

    if (!user.announced) {
      user.announced = true;
      systemMsg(`${user.nick} joined the chat`);
    }
    pushOnline();

    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* ignore */ } }, 20000);

    req.on('close', () => {
      clearInterval(ping);
      if (user.res === res) {
        user.res = null;
        pushOnline();
        user.timer = setTimeout(() => removeUser(key, user), GRACE_MS);
      }
    });
    return;
  }

  // ---- send message ----
  if (req.method === 'POST' && url.pathname === '/send') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { error: 'Bad request' }); }
    const found = findByToken(body.token);
    if (!found) return json(res, 401, { error: 'Session expired' });

    const text = String(body.text || '').replace(/\r\n/g, '\n').trim();
    if (!text) return json(res, 400, { error: 'Empty message' });
    if (text.length > 2000) return json(res, 400, { error: 'Message too long (max 2000)' });

    const m = { id: ++msgId, nick: found.user.nick, text, t: Date.now() };
    history.push(m);
    if (history.length > MAX_HISTORY) history.shift();
    broadcast('message', m);
    return json(res, 200, { ok: true });
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.listen(PORT, () => console.log(`PRO CHAT running on port ${PORT}`));
