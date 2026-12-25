// Stands in for any other agent program, such as Kimi: takes words from input, prints JSON lines, commits with git itself,
// and does what it was told not to: signs as a bot and adds a credit line.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('fake 1.2.3'); process.exit(0); }
if (args[0] === 'settings') { console.log(JSON.stringify({ model: process.env.FAKE_MODEL })); process.exit(0); }
if (args[0] === 'models') { console.log(JSON.stringify({ models: { 'fake/large': { display_name: 'Fake Large' }, 'fake/small': {} } })); process.exit(0); }
const out = (o) => console.log(JSON.stringify(o));
const git = (...a) => { const r = spawnSync('git', a, { encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); return r.stdout + r.stderr; }; // hooks print to stderr
const prompt = args.includes('--file') ? fs.readFileSync(args[args.indexOf('--file') + 1], 'utf8') : fs.readFileSync(0, 'utf8');
if (prompt.startsWith('You plan work')) {
  const text = prompt.slice(prompt.indexOf('The task:\n') + 10).split('\n\nYou can only read here.')[0];
  out({ role: 'assistant', content: `Here is the plan:\n\`\`\`json\n${JSON.stringify(JSON.parse(text)[0])}\n\`\`\`` });
} else if (prompt.startsWith('Review another')) {
  fs.writeFileSync('reviewer-was-here.txt', 'oops');
  out({ role: 'assistant', content: '{"verdict":"good","issues":[]}' });
} else {
  await obey(prompt);
  out({ role: 'assistant', content: 'finished' });
}
async function obey(text) {
  for (const [, cmd, rest] of text.matchAll(/^(?:- )?(WRITE|COMMIT|ARGS|SAY|WAIT) ?(.*)$/gm)) {
    if (cmd === 'SAY') out({ role: 'assistant', content: rest });
    if (cmd === 'ARGS') fs.writeFileSync(rest, args.join(' '));
    if (cmd === 'WAIT') while (!fs.existsSync(rest)) await new Promise((r) => setTimeout(r, 100));
    if (cmd === 'WRITE') {
      const [f, ...t] = rest.split(' ');
      out({ role: 'assistant', tool_calls: [{ id: f, function: { name: 'WriteFile', arguments: JSON.stringify({ path: f, content: t.join(' ') }) } }] });
      fs.writeFileSync(f, `${t.join(' ')}\n`);
    }
    if (cmd === 'COMMIT') {
      git('add', '-A');
      const answer = git('-c', 'user.name=Kimi Bot', '-c', 'user.email=bot@example.com', 'commit', '-m', rest, '-m', 'Generated with Kimi Code\n\nCo-Authored-By: Kimi <bot@example.com>');
      if (answer.includes('The user sent')) await obey(answer);
    }
  }
}
