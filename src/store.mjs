import fs from 'node:fs';
import path from 'node:path';

/** One small JSON file in the home folder. It is written beside itself and swapped in, so a crash never leaves half of it. */
export function openStore(home, name, empty) {
  const file = path.join(home, name);
  return {
    read: () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return structuredClone(empty); } },
    write(value) { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(`${file}.new`, JSON.stringify(value, null, 2)); fs.renameSync(`${file}.new`, file); },
  };
}
