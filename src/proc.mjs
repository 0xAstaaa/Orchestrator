import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const live = new Set();
const isWin = process.platform === 'win32';

export function killTree(child) {
  if (child.exitCode !== null || !child.pid) return;
  try {
    if (isWin) execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch { child.kill('SIGKILL'); /* it already exited, or has no group of its own */ }
}

export function killAll() {
  for (const child of live) killTree(child);
}

/** Run a program to completion. `idleMs` ends one that has printed nothing for that long. Never rejects: failures are in the returned object. */
export function run(file, args, { cwd, env, input, timeoutMs, idleMs, logFile, shell = false, onLine, onErrLine, signal } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    if (signal?.aborted) return resolve({ code: -1, stdout: '', stderr: 'stopped', timedOut: false, stopped: true, ms: 0 });
    const out = [], err = [];
    let timedOut = false, idle = false, settled = false, timer, quiet;
    // Some programs trust PWD more than the folder they are started in, and it would still name ours.
    const child = spawn(file, args, { cwd, env: cwd ? { ...env ?? process.env, PWD: cwd } : env, shell, windowsHide: true, detached: !isWin });
    live.add(child);
    const abort = () => killTree(child);
    signal?.addEventListener('abort', abort);
    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(quiet);
      signal?.removeEventListener('abort', abort);
      live.delete(child);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8') + (error ? `\n${error.message}` : '');
      if (logFile) fs.writeFileSync(logFile, `exit: ${code}${timedOut ? ' (timed out)' : ''}\n\n--- stdout\n${stdout}\n--- stderr\n${stderr}\n`);
      resolve({ code, stdout, stderr, timedOut, idle, stopped: Boolean(signal?.aborted), ms: Date.now() - started });
    };
    if (timeoutMs) timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const alive = () => { if (!idleMs) return; clearTimeout(quiet); quiet = setTimeout(() => { timedOut = idle = true; killTree(child); }, idleMs); };
    alive();
    const decoder = new StringDecoder('utf8');
    let rest = '';
    child.stdout.on('data', (d) => {
      alive();
      out.push(d);
      if (!onLine) return;
      const lines = (rest + decoder.write(d)).split('\n');
      rest = lines.pop();
      lines.forEach(onLine);
    });
    const errDecoder = new StringDecoder('utf8');
    let errRest = '';
    child.stderr.on('data', (d) => {
      alive();
      err.push(d);
      if (err.length > 5000) err.shift(); // a program that stays open for days must not fill the memory
      if (!onErrLine) return;
      const lines = (errRest + errDecoder.write(d)).split('\n');
      errRest = lines.pop();
      lines.forEach(onErrLine);
    });
    child.on('error', (e) => finish(-1, e));
    child.on('close', (code) => finish(code));
    child.stdin.on('error', () => { /* the program exited before reading its input */ });
    child.stdin.end(input ?? '');
  });
}

/** End agents of one run that outlived the app, e.g. after a crash. Only programs working in that run's folder match. */
export async function killLeftovers(runId) {
  if (!isWin) return;
  const names = ['claude.exe', 'codex.exe', 'node.exe'].map((n) => `Name='${n}'`).join(' OR ');
  const script = `Get-CimInstance Win32_Process -Filter "${names}" | Where-Object { $_.CommandLine -match 'runs[\\\\/]+${runId}' -and $_.ProcessId -ne ${process.pid} } | ForEach-Object { taskkill /PID $_.ProcessId /T /F }`;
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 30000 });
}

/**
 * Listen on a free port of this computer that a browser accepts. Browsers never open some ports up to 10080, and a
 * system that is asked for any port may give those, many in a row. So the port is chosen here.
 */
export async function listenAnywhere(server, choose = () => 20000 + Math.floor(Math.random() * 40000)) {
  let last;
  for (let i = 0; i < 100; i++) {
    const port = choose();
    last = await new Promise((resolve) => {
      const failed = (e) => { server.off('listening', ready); resolve(e); }, ready = () => { server.off('error', failed); resolve(null); };
      server.once('error', failed).once('listening', ready).listen(port, '127.0.0.1');
    });
    if (!last) return port;
    if (!['EADDRINUSE', 'EACCES'].includes(last.code)) throw last;
  }
  throw last;
}
