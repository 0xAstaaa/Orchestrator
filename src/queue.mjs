import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './git.mjs';

/** Tasks that wait for their project to be free. Kept in a file, so they survive a restart. */
export function openQueue(home) {
  const file = path.join(home, 'queue.json');
  const list = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; } };
  const save = (items) => { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(file, JSON.stringify(items, null, 2)); };
  return {
    list,
    add(item) {
      // Two tasks can come in the same moment, and still have an order.
      const created = Math.max(Date.now(), (list().at(-1)?.created ?? 0) + 1), x = { id: crypto.randomBytes(4).toString('hex'), created, ...item };
      save([...list(), x]);
      return x;
    },
    /** Take a task out, to start it or to drop it. */
    take(id) {
      const x = list().find((i) => i.id === id);
      if (!x) throw new UserError('That task is no longer waiting.');
      save(list().filter((i) => i.id !== id));
      return x;
    },
    /** Put a task that could not start back in its place, with the reason. */
    putBack(item, problem) { save([...list(), { ...item, problem }].sort((a, b) => a.created - b.created)); },
  };
}

const MAX = 20 * 1024 * 1024;
/** Files the user attaches wait here until their task starts. */
export function openUploads(home) {
  const dir = path.join(home, 'uploads');
  const at = (id) => { if (!/^[0-9a-f]{12}$/.test(id ?? '')) throw new UserError('That file is gone. Attach it again.'); return path.join(dir, id); };
  return {
    add(name, data) {
      const bytes = Buffer.from(String(data ?? ''), 'base64');
      if (!bytes.length) throw new UserError('That file is empty.');
      if (bytes.length > MAX) throw new UserError('Files can be up to 20 MB.');
      const clean = path.basename(String(name ?? '').replaceAll('\\', '/')).replace(/[^\p{L}\p{N}._ -]/gu, '_').replace(/^\.+/, '').slice(-100).trim() || 'file';
      const id = crypto.randomBytes(6).toString('hex');
      fs.mkdirSync(at(id), { recursive: true });
      fs.writeFileSync(path.join(at(id), clean), bytes);
      return { id, name: clean, size: bytes.length };
    },
    /** [{ name, path }], with a number in front of names that are used twice. */
    find(ids) {
      const used = new Set();
      return ids.map((id) => {
        let file;
        try { [file] = fs.readdirSync(at(id)); } catch { throw new UserError('An attached file is gone. Attach it again.'); }
        let name = file;
        for (let i = 2; used.has(name.toLowerCase()); i++) name = `${i}-${file}`;
        used.add(name.toLowerCase());
        return { name, path: path.join(at(id), file) };
      });
    },
    /** Forget files that were attached but never sent. */
    sweep(keep) {
      let ids = [];
      try { ids = fs.readdirSync(dir); } catch { /* none yet */ }
      for (const id of ids) if (!keep.has(id) && Date.now() - fs.statSync(path.join(dir, id)).mtimeMs > 86400000) fs.rmSync(path.join(dir, id), { recursive: true, force: true });
    },
  };
}
