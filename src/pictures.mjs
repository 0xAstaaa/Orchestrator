import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { UserError } from './git.mjs';
import { listenAnywhere, run } from './proc.mjs';

const SIZES = [{ id: 'computer', name: 'On a computer', width: 1280, height: 800 }, { id: 'phone', name: 'On a phone', width: 390, height: 844 }];
const TALLEST = 2400;
export const PICTURE = /^[0-9a-f]{8}-(computer|phone)\.png$/;

/** A browser of the Chrome family that is already on this computer. */
export function findBrowser() {
  if (process.env.ORCH_BROWSER) return fs.existsSync(process.env.ORCH_BROWSER) ? process.env.ORCH_BROWSER : null;
  const { ProgramFiles: a, 'ProgramFiles(x86)': b, LOCALAPPDATA: c, PATH = '' } = process.env;
  const places = process.platform === 'win32' ? [a, b, c].filter(Boolean).flatMap((d) => [path.join(d, 'Google/Chrome/Application/chrome.exe'), path.join(d, 'Microsoft/Edge/Application/msedge.exe')])
    : process.platform === 'darwin' ? ['Google Chrome', 'Microsoft Edge', 'Chromium'].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`)
      : PATH.split(':').flatMap((d) => ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'].map((n) => path.join(d, n)));
  return places.find((p) => fs.existsSync(p)) ?? null;
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
/** Whether something answers on this port of this computer. */
const answers = async (port) => (await Promise.all(['127.0.0.1', '::1'].map((host) => new Promise((resolve) => {
  const s = net.connect({ port, host });
  const end = (yes) => { s.destroy(); resolve(yes); };
  s.setTimeout(1000, () => end(false)).once('connect', () => end(true)).once('error', () => end(false));
})))).some(Boolean);

const TYPES = { '.html': 'text/html', '.htm': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ico': 'image/x-icon', '.wasm': 'application/wasm' };
/** Pages without a server of their own are served from here, because browsers block parts of pages opened as files. */
function serve(dir) {
  const root = fs.realpathSync(dir);
  const server = http.createServer((req, res) => {
    let file;
    try {
      file = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
      if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
      const real = fs.realpathSync(file), way = path.relative(root, real);
      if (way.startsWith('..') || path.isAbsolute(way) || way.split(path.sep)[0] === '.git') throw new Error('outside');
      const body = fs.readFileSync(real);
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(real).toLowerCase()] ?? 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404); res.end(); }
  });
  return listenAnywhere(server).then(() => server);
}

/** Talk to the browser. Returns { send(method, params, session), on(listener), close() }. */
async function connect(address) {
  const ws = new WebSocket(address), waiting = new Map(), listeners = [];
  let n = 0;
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('The browser did not answer.')); });
  ws.onclose = () => { for (const w of waiting.values()) w.reject(new Error('The browser closed.')); waiting.clear(); };
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); if (m.error) w?.reject(new Error(m.error.message)); else w?.resolve(m.result); } else for (const l of listeners) l(m);
  };
  return {
    send: (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++n, timer = setTimeout(() => { waiting.delete(id); reject(new Error('The browser took too long.')); }, 30000);
      waiting.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    }),
    on: (l) => listeners.push(l), close: () => ws.close(),
  };
}

/** Runs in the page. Lists what a person can see: its place, what it is, and how to find it in the code. */
/* node:coverage ignore next */
function findParts(height) {
  const out = [], clean = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
  const nameOf = (n) => { const id = n.id && /^[A-Za-z][\w-]{0,60}$/.test(n.id) ? `#${n.id}` : '', cls = id ? '' : [...n.classList].filter((c) => /^[A-Za-z][\w-]{0,40}$/.test(c)).slice(0, 2).map((c) => `.${c}`).join(''); return n.localName + id + cls; };
  for (const n of document.body?.querySelectorAll('*') ?? []) {
    if (out.length >= 1500) break;
    if (['script', 'style', 'br', 'template', 'noscript', 'path', 'g', 'source'].includes(n.localName)) continue;
    const r = n.getBoundingClientRect(), s = getComputedStyle(n), x = r.left + scrollX, y = r.top + scrollY;
    if (r.width < 6 || r.height < 6 || y > height || s.visibility === 'hidden' || Number(s.opacity) === 0) continue;
    const way = [];
    for (let p = n; p && p !== document.body && way.length < 4; p = p.parentElement) { way.unshift(nameOf(p)); if (p.id) break; }
    out.push({ x: Math.round(x), y: Math.round(y), w: Math.round(r.width), h: Math.round(r.height), at: way.join(' > ').slice(0, 300), text: clean(n.getAttribute('aria-label') || n.getAttribute('alt') || n.innerText).slice(0, 80) });
  }
  return out;
}

/**
 * Start a project, open its page in a browser nobody sees, and take a picture in each size.
 * `page` is a local address that `command` serves, or a file in `dir`. Everything started here is ended again.
 * Returns { pictures: [{ file, path, name, width, height }], problems: what the browser complained about }.
 */
export async function takePictures({ dir, page, command, out, mark, signal, readyMs = 60000 }) {
  const browser = findBrowser();
  if (!browser) throw new UserError('No pictures of the page: Chrome or Edge was not found on this computer.');
  const mine = new AbortController(), stop = signal ? AbortSignal.any([signal, mine.signal]) : mine.signal;
  const jobs = [];
  let server, talk, profile, used, result;
  try {
    let url;
    if (/^[a-z]+:\/\//i.test(page)) {
      try { url = new URL(page); } catch { throw new UserError(`No pictures: ${page} is not an address.`); }
      if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || !url.port) throw new UserError('No pictures: the page must be on this computer, such as http://localhost:3000/.');
      if (!command) throw new UserError('No pictures: there is no command that starts the project.');
      if (/\b(docker|podman)\b/i.test(command)) throw new UserError('No pictures: the project starts in containers, which would keep running afterwards.');
      const port = Number(url.port);
      used = port;
      if (await answers(port)) throw new UserError(`No pictures: another program already uses port ${port}, so they could show the wrong page. Close it, or change the port.`);
      let ended;
      const job = run(command, [], { cwd: dir, shell: true, signal: stop, logFile: path.join(out, 'start.log'), env: { ...process.env, BROWSER: 'none' } }).then((r) => { ended = r; });
      jobs.push(job);
      for (const until = Date.now() + readyMs; !(await answers(port));) {
        if (stop.aborted) throw new Error('stopped');
        if (ended) throw new UserError(`No pictures: "${command}" ended before the page was there. ${(ended.stderr.trim() || ended.stdout.trim()).slice(-400)}`);
        if (Date.now() > until) throw new UserError(`No pictures: "${command}" did not open port ${port} within ${Math.round(readyMs / 1000)} seconds.`);
        await sleep(250);
      }
    } else {
      const file = path.resolve(dir, page), way = path.relative(dir, file);
      if (way.startsWith('..') || path.isAbsolute(way) || !fs.existsSync(file)) throw new UserError(`No pictures: ${page} is not in the project.`);
      server = await serve(dir);
      url = new URL(way.split(path.sep).map(encodeURIComponent).join('/'), `http://127.0.0.1:${server.address().port}/`);
    }

    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-browser-'));
    let gone;
    jobs.push(run(browser, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--mute-audio', '--hide-scrollbars', ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), 'about:blank'], { signal: stop }).then((r) => { gone = r; }));
    const note = path.join(profile, 'DevToolsActivePort');
    let where;
    for (const until = Date.now() + 30000; !where;) {
      if (stop.aborted) throw new Error('stopped');
      if (gone || Date.now() > until) throw new UserError('No pictures: the browser did not start.');
      try { const [port, way] = fs.readFileSync(note, 'utf8').trim().split('\n'); if (way) where = `ws://127.0.0.1:${port}${way}`; } catch { /* not yet */ }
      if (!where) await sleep(100);
    }
    talk = await connect(where);
    const { targetId } = await talk.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await talk.send('Target.attachToTarget', { targetId, flatten: true });
    const tell = (method, params) => talk.send(method, params, sessionId);
    const problems = new Set();
    let loaded;
    talk.on(({ method, params }) => {
      if (method === 'Page.loadEventFired') loaded?.();
      if (method === 'Runtime.exceptionThrown') problems.add(`Error in the page: ${String(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text).split('\n')[0].slice(0, 300)}`);
      if (method === 'Network.responseReceived' && params.response.status >= 400 && params.response.url.startsWith(url.origin) && !params.response.url.endsWith('/favicon.ico')) problems.add(`${params.response.url.slice(url.origin.length, 300)} answered ${params.response.status}`);
      if (method === 'Page.javascriptDialogOpening') tell('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
    });
    for (const m of ['Page.enable', 'Runtime.enable', 'Network.enable']) await tell(m);
    const pictures = [];
    fs.mkdirSync(out, { recursive: true });
    for (const s of SIZES) {
      await tell('Emulation.setDeviceMetricsOverride', { width: s.width, height: s.height, deviceScaleFactor: 1, mobile: s.id === 'phone' });
      const ready = new Promise((r) => { loaded = r; });
      const { errorText } = await tell('Page.navigate', { url: url.href });
      if (errorText) throw new UserError(`No pictures: the page did not open (${errorText}).`);
      await Promise.race([ready, sleep(20000)]);
      await sleep(1200); // pages draw themselves after they are loaded
      const { result: { value: is } } = await tell('Runtime.evaluate', { returnByValue: true, expression: '({ wide: document.documentElement.scrollWidth, high: document.documentElement.scrollHeight, screen: innerWidth })' });
      if (is.wide > s.width + 1) problems.add(`${s.name}, the page is ${is.wide - s.width} pixels wider than the screen`);
      const height = Math.min(TALLEST, Math.max(s.height, is.high));
      const { data } = await tell('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: s.width, height, scale: 1 } });
      const file = `${mark}-${s.id}.png`;
      // What lies where, so somebody can point at it.
      const { result: { value: parts = [] } = {} } = await tell('Runtime.evaluate', { returnByValue: true, expression: `(${findParts})(${height})` }).catch(() => ({}));
      fs.writeFileSync(path.join(out, `${file}.json`), JSON.stringify(parts));
      fs.writeFileSync(path.join(out, file), Buffer.from(data, 'base64'));
      pictures.push({ file, path: path.join(out, file), name: s.name, width: s.width, height });
    }
    result = { pictures, problems: [...problems].slice(0, 10) };
    return result;
  } finally {
    talk?.close();
    server?.closeAllConnections();
    server?.close();
    mine.abort();
    await Promise.all(jobs); // nothing may still run or hold files
    if (result && used && await answers(used)) result.problems.push(`The command left something running on port ${used}. End it yourself, or no more pictures can be taken`);
    if (profile) try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* a temporary folder */ }
  }
}
