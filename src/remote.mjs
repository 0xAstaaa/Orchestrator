import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { UserError } from './git.mjs';
import { listenAnywhere, run } from './proc.mjs';
import { qrCode } from './qr.mjs';

const CODE_MS = 5 * 60000, TRIES = 10, COOKIE = '__Host-orchestrator';
const hash = (v) => crypto.createHash('sha256').update(String(v)).digest();
const same = (a, b) => crypto.timingSafeEqual(hash(a), hash(b));
const secret = () => crypto.randomBytes(24).toString('base64url');

/** Cloudflare's tunnel program, if it is installed. */
export function findTunnel() {
  const name = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared', { ProgramFiles: a, 'ProgramFiles(x86)': b, LOCALAPPDATA: c } = process.env;
  const places = [...(process.env.PATH ?? '').split(path.delimiter), a && path.join(a, 'cloudflared'), b && path.join(b, 'cloudflared'), c && path.join(c, 'Microsoft', 'WinGet', 'Links'), '/opt/homebrew/bin', '/usr/local/bin'];
  const file = places.filter(Boolean).map((d) => path.join(d, name)).find((f) => fs.existsSync(f));
  return file ? [file] : null;
}

/** What kind of device it is, for the list of devices. The device says so itself, so it is only a hint. */
const deviceName = (agent = '') => (/iPhone/.test(agent) ? 'iPhone' : /iPad/.test(agent) ? 'iPad' : /Android/.test(agent) ? 'Android phone or tablet' : /Windows/.test(agent) ? 'Windows computer' : /Mac OS/.test(agent) ? 'Mac' : 'Device');

/**
 * A second door to the app, for the user's own devices outside this computer. It is a server of its own, so what comes
 * through it can never be taken for the page on this computer. Nothing is answered without a login, except the login page.
 * `handle(req, res, url, session)` answers a request of a device that has logged in. `page(url)` gives the files of the login page.
 */
export function openRemote({ handle, loginFiles, tunnel = findTunnel, waitMs = 60000 }) {
  let on = null; // { control, server, address, host, state, problem, code, sessions }

  const headers = (res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Strict-Transport-Security', 'max-age=86400');
    res.setHeader('X-Robots-Tag', 'noindex');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  };
  const reply = (res, code, data) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
  const sessionOf = (me, req) => {
    const key = (req.headers.cookie ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    return key ? me.sessions.get(hash(key).toString('hex')) : undefined;
  };

  async function login(me, req, res) {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 500) return reply(res, 400, { error: 'That is too long.' }); }
    let given;
    try { given = JSON.parse(body).code; } catch { /* no code */ }
    const c = me.code;
    if (!c || Date.now() > c.until || typeof given !== 'string' || !same(given, c.value)) {
      // Guessing is hopeless, but a code that is being guessed at is taken back anyway.
      if (c && --c.tries <= 0) me.code = null;
      return reply(res, 403, { error: 'This code does not work any more. Show a new one on your computer, and scan that.' });
    }
    me.code = null; // each code lets one device in, once
    const key = secret(), session = { id: crypto.randomBytes(4).toString('hex'), name: deviceName(req.headers['user-agent']), at: Date.now(), seen: Date.now(), open: new Set() };
    me.sessions.set(hash(key).toString('hex'), session);
    res.setHeader('Set-Cookie', `${COOKIE}=${key}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=1209600`);
    return reply(res, 200, {});
  }

  async function answer(me, req, res) {
    headers(res);
    if (on !== me || !me.host || req.headers.host !== me.host) return reply(res, 403, { error: 'Nothing here.' });
    if (!['GET', 'POST'].includes(req.method)) return reply(res, 405, { error: 'Nothing here.' });
    if (req.method === 'POST' && (req.headers.origin !== me.address || !/^application\/json\b/.test(req.headers['content-type'] ?? ''))) return reply(res, 403, { error: 'This request did not come from the app.' });
    const url = new URL(req.url, 'http://localhost'), session = sessionOf(me, req);
    if (!session) {
      if (req.method === 'POST' && url.pathname === '/login') return login(me, req, res);
      const file = req.method === 'GET' && loginFiles(url.pathname);
      if (!file) return reply(res, 401, { error: 'Log in first: show a code on your computer, and scan it.' });
      res.writeHead(200, { 'Content-Type': `${file.type}; charset=utf-8`, 'Cache-Control': 'no-store' });
      return res.end(file.body);
    }
    session.seen = Date.now();
    session.open.add(res);
    res.on('close', () => session.open.delete(res));
    if (req.method === 'POST' && url.pathname === '/logout') { drop(me, session.id); res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`); return reply(res, 200, {}); }
    return handle(req, res, url, session);
  }

  function drop(me, id) {
    for (const [k, s] of me.sessions) if (s.id === id) { me.sessions.delete(k); for (const r of s.open) if (!r.writableEnded) setImmediate(() => r.destroy()); }
  }
  function stop() {
    const me = on;
    if (!me) return Promise.resolve();
    on = null;
    me.sessions.clear();
    me.code = null;
    me.control.abort(); // ends the tunnel program
    me.server.closeAllConnections();
    me.server.close();
    return me.done ?? Promise.resolve();
  }

  async function start() {
    if (on) return;
    const found = tunnel();
    if (!found) throw new UserError('Install cloudflared first.');
    const me = on = { control: new AbortController(), sessions: new Map(), state: 'starting', code: null };
    me.server = http.createServer((req, res) => { answer(me, req, res).catch((e) => { console.error(e); if (!res.headersSent) reply(res, 500, { error: 'Something went wrong.' }); else res.end(); }); });
    const port = await listenAnywhere(me.server);
    if (on !== me) { me.server.close(); return; }
    const late = setTimeout(() => { if (on === me && me.state === 'starting') { me.problem = 'Cloudflare did not give an address. Check your internet connection, then try again.'; me.state = 'failed'; me.control.abort(); } }, waitMs);
    const read = (line) => {
      const address = !me.address && line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com(?![\w.-])/)?.[0];
      const ready = () => { if (on === me && me.state === 'starting') { me.state = 'on'; clearTimeout(late); } };
      // The address comes a few seconds before the way to it is open. A phone that asks too early remembers that it does not exist.
      if (address && address !== 'https://api.trycloudflare.com') { Object.assign(me, { address, host: new URL(address).host }); setTimeout(ready, 15000).unref(); }
      if (me.address && /Registered tunnel connection/i.test(line)) setTimeout(ready, 3000);
      if (/\bERR\b|error/i.test(line)) me.complaint = line.replace(/^\S+Z\s+/, '').slice(0, 300);
    };
    me.done = run(found[0], [...found.slice(1), 'tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], { signal: me.control.signal, onLine: read, onErrLine: read }).then(() => {
      clearTimeout(late);
      if (on !== me) return;
      // Its address is gone for good, so nobody can be logged in any more.
      me.sessions.clear();
      me.code = null;
      me.host = null;
      me.server.closeAllConnections();
      me.server.close();
      me.state = 'failed';
      me.problem ??= `The connection to Cloudflare ended. ${me.complaint ?? ''}`.trim();
    });
  }

  return {
    /** For the page on this computer only: it contains the code. */
    view() {
      const c = on?.code && Date.now() < on.code.until ? on.code : null, link = c && `${on.address}/#${c.value}`;
      return { installed: Boolean(tunnel()), state: on?.state ?? 'off', problem: on?.problem, address: on?.state === 'on' ? on.address : undefined, code: link ? { link, rows: qrCode(link), until: c.until } : null,
        devices: [...on?.sessions.values() ?? []].map(({ id, name, at, seen }) => ({ id, name, at, seen })) };
    },
    async start() { if (on?.state === 'failed') await stop(); await start(); },
    stop,
    newCode() { if (on?.state !== 'on') throw new UserError('Turn it on first.'); on.code = { value: secret(), until: Date.now() + CODE_MS, tries: TRIES }; },
    drop: (id) => { if (on) drop(on, id); },
  };
}

const RUN = ['early', 'answer', 'message', 'handover', 'continue', 'undo', 'stop', 'delete', 'github', 'side'];
/** What a device outside may ask for. Everything that is not named here is refused. */
export function mayAsk(method, area, id, action) {
  if (method === 'GET') return (['state', 'night', 'stats', 'tokens', 'accounts', 'memory', 'templates', 'schedule', 'issues', 'checks', 'inspect', 'skills'].includes(area) && !id) || (area === 'runs' && ['log', 'diff', 'pictures', 'elements', 'forecast', 'github', 'pr', 'side'].includes(action));
  return (area === 'files' && !id) || (area === 'runs' && (!id || RUN.includes(action))) || area === 'queue' || area === 'memory' || (area === 'schedule' && Boolean(id));
}
const COMMANDS = ['setup_command', 'check_command', 'test_command', 'run_command', 'page_url'];
/** Commands and permissions are decided at the computer, so they are taken out of what a device sends. */
export function withoutPower(body) {
  const { permissions: _p, test: _t, setup: _s, ...rest } = body ?? {};
  if (rest.plan && typeof rest.plan === 'object') { rest.plan = { ...rest.plan }; for (const k of COMMANDS) delete rest.plan[k]; }
  return rest;
}
