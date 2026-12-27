import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './git.mjs';

export const EVERY = ['hour', 'day', 'weekday', 'week'];
/**
 * How far the clock the user sees is from the one Node works out, in ms. Countries change their clocks, and Node's
 * list of time zones can be older than the one in Windows. Then 02:00 would come an hour early.
 */
export function clockShift(shown = windowsTime(), now = new Date()) {
  const m = shown?.match(/(\d{1,2})\D(\d{2})/);
  if (!m) return 0;
  const apart = (Number(m[1]) * 60 + Number(m[2])) - (now.getHours() * 60 + now.getMinutes());
  return Math.round((((apart + 720) % 1440 + 1440) % 1440 - 720) / 15) * 15 * 60000 || 0;
}
function windowsTime() {
  if (process.platform !== 'win32') return null;
  try { return execFileSync('cmd.exe', ['/d', '/c', 'echo %TIME%'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }); } catch { return null; }
}

/** The next time after `from`, in the clock of this computer. `at` is "HH:MM", `day` 0 (Sunday) to 6. */
export const nextTime = (when, from = Date.now(), shift = clockShift()) => inNodeTime(when, from + shift) - shift;
function inNodeTime({ every, at = '00:00', day = 1 }, from) {
  const [h, m] = at.split(':').map(Number), t = new Date(from);
  if (every === 'hour') { t.setMinutes(m, 0, 0); if (t.getTime() <= from) t.setHours(t.getHours() + 1); return t.getTime(); }
  t.setHours(h, m, 0, 0);
  const fits = () => t.getTime() > from && (every === 'day' || (every === 'week' ? t.getDay() === day : ![0, 6].includes(t.getDay())));
  // Setting the hour again keeps the time right on days when the clock changes.
  while (!fits()) { t.setDate(t.getDate() + 1); t.setHours(h, m, 0, 0); }
  return t.getTime();
}

/** Tasks that start by themselves while Orchestrator is open. */
export function openSchedule(home) {
  const file = path.join(home, 'schedule.json');
  const list = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; } };
  const save = (all) => { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(`${file}.new`, JSON.stringify(all, null, 2)); fs.renameSync(`${file}.new`, file); };
  const change = (id, fn) => { const all = list(), x = all.find((i) => i.id === id); if (!x) throw new UserError('That scheduled task is gone.'); fn(x); save(all); return x; };
  return {
    list, change,
    add({ every, at, day, ...item }) {
      if (!EVERY.includes(every)) throw new UserError('Choose how often it should run.');
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at ?? '')) throw new UserError('Type the time like 02:30.');
      const when = { every, at, day: Math.min(6, Math.max(0, Math.round(Number(day)) || 0)) };
      const x = { id: crypto.randomBytes(4).toString('hex'), created: Date.now(), ...item, ...when, next: nextTime(when) };
      save([...list(), x]);
      return x;
    },
    remove(id) { change(id, () => {}); save(list().filter((i) => i.id !== id)); },
  };
}
