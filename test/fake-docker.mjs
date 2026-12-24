// Stands in for Docker: runs the container's script here, with its folders swapped for the real ones.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === 'image') process.exit(0);
if (args[0] !== 'run') process.exit(0);
const mounts = args.flatMap((a, i) => (args[i - 1] === '-v' ? [a.match(/^(.+?):(\/[^:]*)(?::(ro))?$/).slice(1)] : [])).filter(([from]) => /[\\/]/.test(from));
const real = (inside) => mounts.find(([, to]) => to === inside)[0];
fs.appendFileSync(path.join(real('/orch'), 'docker.json'), `${JSON.stringify(args)}\n`);
const swap = (t) => mounts.reduce((x, [from, to]) => x.replaceAll(to, from.replaceAll('\\', '/')), t);
const script = path.join(real('/orch'), 'here.sh');
// "mate" is the program in the container.
fs.writeFileSync(script, swap(fs.readFileSync(path.join(real('/orch'), 'start.sh'), 'utf8')).replace("'mate'", `'${process.execPath.replaceAll('\\', '/')}' '${path.join(import.meta.dirname, 'fake-cli.mjs').replaceAll('\\', '/')}'`));
const hook = path.join(real('/orch'), 'hooks', 'post-commit');
fs.writeFileSync(hook, swap(fs.readFileSync(hook, 'utf8')), { mode: 0o755 });
const env = Object.fromEntries(Object.entries(process.env).map(([k, v]) => [k, /^GIT_CONFIG_VALUE/.test(k) ? swap(v) : v]));
// Git brings a shell on every system.
const r = spawnSync('git', ['-c', `alias.here=!sh '${script.replaceAll('\\', '/')}'`, 'here'], { cwd: real('/work'), env, stdio: ['inherit', 'inherit', 'inherit'] });
process.exit(r.status ?? 1);
