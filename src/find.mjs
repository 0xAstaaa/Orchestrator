import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from './proc.mjs';

const isWin = process.platform === 'win32';
const ls = (dir) => { try { return fs.readdirSync(dir).map((d) => path.join(dir, d)); } catch { return []; } };

/** Folders where programs are installed, beyond the ones on PATH. A window opened before an install has an old PATH. */
function places() {
  const home = os.homedir(), at = (...p) => path.join(home, ...p);
  const appData = process.env.APPDATA ?? at('AppData', 'Roaming'), local = process.env.LOCALAPPDATA ?? at('AppData', 'Local');
  return [
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean),
    at('.local', 'bin'), at('bin'), at('.bun', 'bin'), at('.cargo', 'bin'), at('.deno', 'bin'), at('go', 'bin'), at('.npm-global', 'bin'),
    ...(isWin ? [path.join(appData, 'npm'), at('scoop', 'shims'), path.join(local, 'pnpm'), path.join(local, 'Microsoft', 'WinGet', 'Links'), ...ls(path.join(local, 'Programs')).flatMap((d) => [d, path.join(d, 'bin')])]
      : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/snap/bin']),
  ];
}

/** Copies that come with an editor's extension. Their folder name changes on every update. */
const extensions = (prefix) => ['.vscode', '.vscode-insiders', '.cursor', '.windsurf', '.vscode-oss'].flatMap((d) => ls(path.join(os.homedir(), d, 'extensions'))).filter((d) => path.basename(d).startsWith(prefix));

function known(program) {
  const home = os.homedir(), exe = isWin ? '.exe' : '';
  const npm = path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'npm', 'node_modules');
  if (program === 'claude') return [path.join(npm, '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), ...extensions('anthropic.claude-code-').map((d) => path.join(d, 'resources', 'native-binary', `claude${exe}`))];
  if (program === 'codex') {
    return [path.join(npm, '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
      path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'), path.join(home, '.codex', 'packages', 'standalone', 'current', 'bin', `codex${exe}`),
      ...extensions('openai.chatgpt-').flatMap((d) => ls(path.join(d, 'bin')).map((b) => path.join(b, `codex${exe}`)))];
  }
  return [];
}

/**
 * How to start a file. Programs installed with npm get a small .cmd file on Windows, which Node cannot start safely,
 * so the program it points to is started instead. Returns null when that cannot be told.
 */
export function startable(file) {
  if (!isWin || /\.exe$/i.test(file)) return [file];
  if (!/\.cmd$/i.test(file)) return null;
  const target = fs.readFileSync(file, 'utf8').match(/"%(?:~dp0|dp0%)\\?([^"%]+)"\s+%\*/)?.[1];
  if (!target) return null;
  const real = path.join(path.dirname(file), target);
  if (!fs.existsSync(real)) return null;
  return /\.exe$/i.test(real) ? [real] : [process.execPath, real];
}

/** Every copy of an agent's program on this computer, as commands. */
export function locate(def) {
  const override = process.env[`ORCH_${def.id.toUpperCase().replaceAll('-', '_')}_BIN`];
  const name = override ?? def.command ?? def.engine;
  const files = /[\\/]/.test(name) ? [name.replace(/^~(?=[\\/])/, os.homedir())]
    : [...places().flatMap((d) => (isWin ? [`${name}.exe`, `${name}.cmd`] : [name]).map((f) => path.join(d, f))), ...known(name)];
  const seen = new Set();
  return files.filter((f) => { const k = path.resolve(f).toLowerCase(); return !seen.has(k) && seen.add(k) && fs.existsSync(f) && fs.statSync(f).isFile(); })
    .map(startable).filter(Boolean);
}

/** Which common tools this computer has, so a planner knows without looking for them. */
export function toolsHere(names = ['docker', 'node', 'npm', 'pnpm', 'python', 'cargo', 'go', 'java', 'dotnet', 'make']) {
  const dirs = [...new Set([...places(), ...(process.env.ProgramFiles ? [path.join(process.env.ProgramFiles, 'Docker', 'Docker', 'resources', 'bin')] : [])])];
  const has = (name) => dirs.some((d) => (isWin ? ['.exe', '.cmd', '.bat'] : ['']).some((x) => fs.existsSync(path.join(d, name + x))));
  return { have: names.filter(has), miss: names.filter((x) => !has(x)) };
}

export function compareVersions(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/** The newest working copy of an agent's program, or null. Editors ship test versions, so one only gives way to the finished release of the same number. */
export async function findAgent(def) {
  const found = (await Promise.all(locate(def).map(async (command) => {
    const r = await run(command[0], [...command.slice(1), '--version'], { timeoutMs: 15000 });
    const m = (r.stdout + r.stderr).match(/(\d+\.\d+\.\d+)(-[\w.]+)?/);
    return r.code === 0 && (m || def.engine === 'command') ? { command, version: m?.[1] ?? '', test: Boolean(m?.[2]) } : null;
  }))).filter(Boolean);
  const best = found.sort((a, b) => compareVersions(b.version, a.version) || a.test - b.test)[0];
  return best ? { command: best.command, version: best.version } : null;
}
