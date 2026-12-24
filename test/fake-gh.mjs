// Stands in for the GitHub program. Nothing leaves this computer.
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, `${JSON.stringify(args)}\n`);
if (args[0] === 'pr') { fs.appendFileSync(process.env.FAKE_GH_LOG, fs.readFileSync(0, 'utf8')); console.log('https://github.com/me/x/pull/1'); }
if (args[0] === 'repo') { console.error('told to fail'); process.exit(1); }
