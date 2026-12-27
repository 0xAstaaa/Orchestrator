import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './git.mjs';

const MOST = 40;
const keyOf = (root) => { const p = path.resolve(root); return process.platform === 'win32' ? p.toLowerCase() : p; };
const oneLine = (v) => String(v ?? '').replace(/[\s\p{C}]+/gu, ' ').trim().slice(0, 400);

/** What was learned about each project. Kept beside the runs, never in the project itself. */
export function openMemory(home) {
  const file = path.join(home, 'memory.json');
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
  const save = (all) => {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(`${file}.new`, JSON.stringify(all, null, 2));
    fs.renameSync(`${file}.new`, file);
  };
  const find = (id) => {
    const all = read();
    for (const [key, p] of Object.entries(all)) { const l = p.lessons.find((x) => x.id === id); if (l) return { all, key, l }; }
    throw new UserError('That note is already gone.');
  };
  return {
    list: (root) => read()[keyOf(root)]?.lessons ?? [],
    all: () => Object.values(read()).filter((p) => p.lessons.length),
    /** Returns the new note, or null when there was nothing new in it. `by` is 'you' or the name of the supervisor. */
    add(root, text, by) {
      const words = oneLine(text), all = read(), key = keyOf(root), p = all[key] ??= { root, lessons: [] };
      if (!words || p.lessons.some((l) => l.text.toLowerCase() === words.toLowerCase())) return null;
      const note = { id: crypto.randomBytes(4).toString('hex'), text: words, by, created: Date.now() };
      p.lessons.push(note);
      // What the user wrote stays longest.
      while (p.lessons.length > MOST) p.lessons.splice(Math.max(0, p.lessons.findIndex((l) => l.by !== 'you')), 1);
      save(all);
      return note;
    },
    change(id, text) { const { all, l } = find(id); const words = oneLine(text); if (!words) throw new UserError('Write something first.'); l.text = words; l.by = 'you'; save(all); },
    remove(id) { const { all, key, l } = find(id); all[key].lessons = all[key].lessons.filter((x) => x !== l); save(all); },
  };
}
