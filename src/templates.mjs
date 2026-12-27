import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './git.mjs';

/** Tasks the user starts again and again, with their settings. They only fill in the form, and never start anything. */
export function openTemplates(home) {
  const file = path.join(home, 'templates.json');
  const list = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; } };
  const save = (all) => { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(`${file}.new`, JSON.stringify(all, null, 2)); fs.renameSync(`${file}.new`, file); };
  return {
    list,
    /** A template with the same name is replaced. */
    add(name, task, options) {
      const title = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60), words = String(task ?? '').trim();
      if (!title) throw new UserError('Give the template a name.');
      if (!words) throw new UserError('Describe the task first.');
      const all = list(), at = all.findIndex((x) => x.name.toLowerCase() === title.toLowerCase());
      if (at < 0 && all.length >= 50) throw new UserError('You have 50 templates. Remove one first.');
      const x = { id: at < 0 ? crypto.randomBytes(4).toString('hex') : all[at].id, name: title, task: words, options };
      if (at < 0) all.push(x); else all[at] = x;
      save(all);
      return x;
    },
    remove(id) { save(list().filter((x) => x.id !== id)); },
  };
}
