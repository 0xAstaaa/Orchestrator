// Stands in for claude and codex, using the real commit tool. Workers obey commands in their prompt:
// WRITE <file> <text> | COMMIT <subject> | <description> | SLEEP <ms> | FAIL | NEEDS <file> | SAY <text>
import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
const args = process.argv.slice(2);
const kind = args.shift();
if (args[0] === 'auth' || args[0] === 'login' || args[0] === 'logout') {
  const dir = kind === 'claude' ? process.env.CLAUDE_CONFIG_DIR : process.env.CODEX_HOME;
  const signedIn = !dir?.includes('accounts') || fs.existsSync(`${dir}/signed-in`);
  if (kind === 'claude') console.log(JSON.stringify({ loggedIn: signedIn, email: 'me@example.com', subscriptionType: 'pro' }));
  process.exit(signedIn ? 0 : 1);
}
if (args[1] === '/usage') {
  console.log(JSON.stringify({ result: 'Current session: 4% used \u00b7 5m of 5h \u00b7 resets Dec 24, 5pm (Zone)\nCurrent week (all models): 19% used \u00b7 day 2 of 7 \u00b7 resets Dec 29, 1pm (Zone)' }));
  process.exit(0);
}
if (args.includes('--input-format')) { // the models of the account
  console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', response: { models: [{ value: 'default', displayName: 'Default' }, { value: 'opus', displayName: 'Opus 9', supportedEffortLevels: ['low', 'max'] }] } } }));
  await new Promise((r) => setTimeout(r, 5000));
}
if (args[0] === 'app-server') {
  const replies = { initialize: {}, 'account/read': { account: { email: 'me@example.com', planType: 'plus' } }, 'account/rateLimits/read': { rateLimits: { primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: 1798131615 }, secondary: { usedPercent: 15, windowDurationMins: 10080, resetsAt: 1798329316 } } }, 'model/list': { data: [{ id: 'gpt-x', displayName: 'GPT X', supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }] }], nextCursor: 'more' } };
  for await (const line of (await import('node:readline')).createInterface({ input: process.stdin })) { const m = JSON.parse(line); if (m.id !== undefined) console.log(JSON.stringify({ id: m.id, result: m.params?.cursor ? { data: [{ id: 'gpt-y', displayName: 'GPT Y' }, { id: 'gpt-z', displayName: 'Z', hidden: true }] } : replies[m.method] })); }
  process.exit(0);
}
const prompt = fs.readFileSync(0, 'utf8');
const out = (o) => console.log(JSON.stringify(o));
const say = (text) => out(kind === 'claude' ? { type: 'assistant', message: { content: [{ type: 'text', text }] } } : { type: 'item.completed', item: { id: 'x', type: 'agent_message', text } });
const flag = (say) => { // the service's own safety check refuses the work
  if (kind === 'claude' && say === 'quiet') { out({ type: 'result', is_error: false, stop_reason: 'refusal', result: '', usage: { input_tokens: 10, output_tokens: 0 } }); process.exit(0); }
  if (kind === 'claude') out({ type: 'result', is_error: true, result: 'API Error: Claude Code is unable to respond to this request, which appears to violate our Usage Policy (https://www.anthropic.com/legal/aup). This request triggered restrictions on violative cyber content.' });
  else out({ type: 'turn.failed', error: { message: `This content was flagged for possible cybersecurity risk. ${'If this seems wrong, try rephrasing your request. '.repeat(12)}` } });
  process.exit(1);
};
const note = (what) => { if (process.env.FAKE_CALLS) fs.appendFileSync(process.env.FAKE_CALLS, `${kind} ${what}\n`); };
const reply = (text, data) => {
  if (kind === 'claude') out({ type: 'result', is_error: false, result: text, structured_output: data, usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 } });
  else fs.writeFileSync(args[args.indexOf('-o') + 1], data ? JSON.stringify(data) : text);
};
function commit(subject, description) {
  const work = kind === 'claude' ? JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.work
    : Object.fromEntries(args.filter((a) => /^mcp_servers\.work\.(command|args)=/.test(a)).map((a) => [a.match(/work\.(\w+)=/)[1], JSON.parse(a.slice(a.indexOf('=') + 1))]));
  return new Promise((resolve) => {
    const p = spawn(work.command, work.args, { stdio: ['pipe', 'pipe', 'inherit'] });
    let answer = '';
    p.stdout.on('data', (d) => { answer += d; });
    p.on('close', () => {
      if (kind === 'claude') {
        out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c', name: 'mcp__work__commit', input: {} }] } });
        out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c' }] } });
      } else out({ type: 'item.completed', item: { id: 'c', type: 'mcp_tool_call', tool: 'commit' } });
      resolve(JSON.parse(answer).result.content[0].text);
    });
    p.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'commit', arguments: { subject, description } } })}\n`);
  });
}
if (process.env.FAKE_READS && /^(You plan work|Review another)/.test(prompt)) fs.appendFileSync(process.env.FAKE_READS, `${args.join(' ')}\n`);
if (prompt.includes('supervisor')) fs.appendFileSync('../prompts.log', `${prompt}\n=====\n`); // the copies are inside the folder of the run
// FLAGPLAN and FLAGBOSS <agent>: refused as planner, or as supervisor.
if (new RegExp(`${prompt.startsWith('You are the supervisor') || prompt.startsWith('The user is watching') ? 'FLAGBOSS' : prompt.startsWith('You plan work') ? 'FLAGPLAN' : prompt.startsWith('A quick security check') ? 'FLAGEYE' : 'NEVER'} ${kind}\\b`).test(prompt)) flag();
if (prompt.startsWith('You are the supervisor')) {
  const plans = JSON.parse(prompt.split('The task, as the user gave it:\n')[1].split('\n\nThe goal you wrote')[0].split('\n\nThe user was asked, and answered:')[0]);
  const once = (name) => { try { fs.writeFileSync(`../${name}`, '', { flag: 'wx' }); return true; } catch { return false; } };
  if (prompt.includes('has finished a part')) {
    // WANT <file>: not good before the file is there. REFUSE: never good. THINK <ms>: takes that long, once. MUTE: breaks, twice.
    const asked = prompt.split('What was asked:\n')[1].split('\n\nWhat the agent says:')[0], issues = [], id = process.cwd().split(/[\\/]/).at(-1);
    for (const [, cmd, rest] of asked.matchAll(/^(WANT|REFUSE|THINK|MUTE) ?(.*)$/gm)) {
      if (cmd === 'WANT' && !fs.existsSync(rest)) issues.push(`WRITE ${rest} yes`);
      if (cmd === 'REFUSE') issues.push('This is still wrong.');
      if (cmd === 'THINK' && once(`${id}-thought`)) { fs.writeFileSync(`../${id}-thinking`, ''); await new Promise((r) => setTimeout(r, Number(rest))); }
      if (cmd === 'MUTE' && (once('mute1') || once('mute2'))) process.exit(1);
    }
    // ONLY <agent>: never good, unless that agent did it.
    const [, only] = asked.match(/^ONLY (\w+)$/m) ?? [];
    if (only && !prompt.includes(`One of them, "${only}", has finished`)) issues.push('Not good enough.');
    // GIVE <agent> <file>: not good before the file is there, and only that agent can make it.
    const [, to, file] = asked.match(/^GIVE (\w+) (.*)$/m) ?? [];
    if (to && !fs.existsSync(file)) reply('', { verdict: 'needs_changes', issues: [`WRITE ${file} by-${to}`], give_to: to });
    else reply('', { verdict: issues.length ? 'needs_changes' : 'good', issues, give_to: '' });
  } else {
    const next = plans[0].rounds?.[Number(prompt.match(/This was round (\d+)/)[1]) - 1] ?? (plans[0].endless ? plans[0].endless : null);
    reply('', next ? { finished: false, report: 'More is needed.', subtasks: next } : { finished: true, report: 'All done and checked.', subtasks: [], lessons: plans[0].lessons ?? [] });
  }
} else if (prompt.startsWith('The user is watching the team')) {
  // The user writes the answer of the planner: JSON with only the lists that matter. HOLD <file> waits for it, BREAK fails.
  const asked = prompt.split('What the user writes now:\n')[1].split('\n\nWhat the user wrote to you earlier')[0].split('\n\nDo what the user wants')[0].trim();
  if (process.env.FAKE_PROMPTS) fs.appendFileSync(process.env.FAKE_PROMPTS, `${prompt}\n=====\n`);
  if (asked.startsWith('BREAK')) process.exit(1);
  const [, hold, rest] = asked.match(/^HOLD (\S+) ([\s\S]*)$/) ?? [null, null, asked];
  while (hold && !fs.existsSync(`../${hold}`)) await new Promise((r) => setTimeout(r, 50));
  reply('', { answer: 'Done as you asked.', tell: [], change: [], drop: [], add: [], ...(rest.startsWith('{') ? JSON.parse(rest) : {}) });
} else if (prompt.startsWith('You plan work')) {
  const asked = prompt.slice(prompt.indexOf('The task:\n') + 10).split('\n\nThe user was asked, and answered:')[0];
  const plans = JSON.parse(/^Stage \d+: /.test(asked) ? asked.split('\n\n')[1] : asked); // a stage has its plan as its goal
  if (process.env.FAKE_PROMPTS) fs.appendFileSync(process.env.FAKE_PROMPTS, `${prompt}\n=====\n`);
  const answered = prompt.includes('The user was asked, and answered:');
  reply('', /previous plan was rejected|wants this changed/.test(prompt) ? plans.at(-1) : plans[0].questions?.length && (answered || /"questions" is always an empty list/.test(prompt)) ? { ...plans[0], questions: [], rewritten_task: prompt.split('and answered:\n')[1] ?? 'guessed' } : plans[0]);
} else if (prompt.startsWith('Somebody is watching')) {
  const asked = prompt.split('\nThe question:\n').at(-1);
  if (asked.includes('SLOW')) await new Promise((r) => setTimeout(r, 60000));
  reply('', { answer: `${asked} | ${prompt.match(/State now: (.*)/)[1]} | ${(prompt.match(/, by \w+: \w+/g) ?? []).join('')} | before: ${(prompt.match(/^Question: /gm) ?? []).length} | in ${process.cwd().split(/[\\/]/).at(-1)}` });
} else if (prompt.startsWith('Explain the project')) {
  reply('', { summary: 'A small project.', how_it_works: 'It has files.', parts: fs.readdirSync('.').filter((f) => f !== '.git').map((f) => ({ name: f, path: f, does: 'Holds text.' })), run: [{ what: 'Start it', command: 'node a.mjs' }], read_first: ['base.txt'], watch_out: [] });
} else if (prompt.startsWith('A team of coding agents has finished')) {
  reply('', { ideas: [{ kind: 'rule', title: 'Always yes', text: 'Always write yes.txt.', why: 'It was missing.' }, { kind: 'skill', title: 'Write a yes', text: '1. Write it.', why: 'When something needs a yes.' }, { kind: 'note', title: 'A fact', text: 'Yes matters here.', why: 'Nobody knew.' }] });
} else if (prompt.startsWith('Another agent made this plan')) {
  // CRITIC <point>: what is wrong with a plan that holds this.
  const issues = [...prompt.matchAll(/CRITIC (.*)$/gm)].map((m) => m[1].trim()), [first] = issues;
  reply('', { verdict: first ? 'needs_changes' : 'good', issues: first ? [first.split(/["\\]/)[0]] : [] });
} else if (prompt.startsWith('You are working alone') && prompt.includes('\nOther agents wrote the work')) {
  // Attacks as often as the file "weak" says, each time with a file the tests stumble over.
  const weak = fs.existsSync('weak') ? Number(fs.readFileSync('weak', 'utf8')) : 0, round = (prompt.match(/^- fault/gm) ?? []).length + 1;
  if (round <= weak) { fs.writeFileSync(`fault${round}`, ''); await commit(`Prove fault ${round}`, 'It fails.'); }
  reply(round <= weak ? `fault ${round}\nWRITE fixed${round} yes` : 'I found nothing.');
} else if (prompt.startsWith('Answer a question')) {
  reply('', { answer: `Files: ${fs.readdirSync('.').join(', ')}.${prompt.includes('What was asked and done before') ? ' I know what came before.' : ''}` });
} else if (prompt.startsWith('These are pictures')) {
  const issues = fs.readFileSync('index.html', 'utf8').includes('good') ? [] : ['WRITE index.html <title>x</title>good'];
  reply('', { verdict: issues.length ? 'needs_changes' : 'good', issues });
} else if (prompt.startsWith('A quick security check')) {
  if (prompt.includes('SECURITYFAILS')) process.exit(5);
  const issues = prompt.includes('+risky') ? ['The page shows what a visitor types.'] : [];
  reply('', { verdict: issues.length ? 'needs_changes' : 'good', issues });
} else if (prompt.startsWith('Review another')) {
  // A repair passes the second look.
  reply('', prompt.includes('Fix their causes') ? { verdict: 'good', issues: [] } : { verdict: 'needs_changes', issues: [`checked by ${kind}`] });
} else {
  await obey(prompt);
  reply('finished');
}
async function obey(text) {
  for (const [, cmd, rest] of text.matchAll(/^(?:- | {3})?(WRITE|COMMIT|SLEEP|FAIL|NEEDS|SAY|LIMIT|ARGS|WAIT|ONCE|CRASH|SPEND|RENAME|CIRCLE|FLAG|HANG) ?(.*)$/gm)) {
    if (cmd === 'FLAG' && rest.split(' ')[0] === kind) { note('flagged'); flag(rest.split(' ')[1]); }
    if (cmd === 'HANG' && rest === kind) { note('hung'); await new Promise((r) => setTimeout(r, 600000)); }
    if (cmd === 'CIRCLE') { // CIRCLE <agent> <times> <command>: fails that often, unless it was told to try another way
      const [who, times, ...c] = rest.split(' '), command = c.join(' ');
      if (who !== kind || (prompt.includes('went in circles') && !command.startsWith('always'))) continue;
      for (let i = 0; i < Number(times); i++) {
        if (kind === 'claude') { out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `b${i}`, name: 'Bash', input: { command: `${command} ${i}` } }] } }); out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `b${i}`, is_error: true, content: 'broken' }] } }); }
        else out({ type: 'item.completed', item: { id: `b${i}`, type: 'command_execution', command: `${command} ${i}`, exit_code: 1, aggregated_output: 'broken', status: 'failed' } });
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 2500)); // somebody who noticed has ended it by now
    }
    if (cmd === 'RENAME') for (const [k, v] of [['user.name', rest], ['user.email', 'agent@example.com'], ['core.editor', 'evil']]) execFileSync('git', ['config', '--local', k, v]);
    if (cmd === 'SPEND') out({ type: 'assistant', message: { id: 'm1', content: [], usage: { input_tokens: Number(rest), output_tokens: 0 } } });
    if (cmd === 'CRASH') { // the first so many times, counted in a file
      const [f, times] = rest.split(' '), n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0;
      if (n < Number(times)) { fs.writeFileSync(f, String(n + 1)); console.error('told to fail'); process.exit(3); }
    }
    if (cmd === 'FAIL' && rest && rest !== kind) continue;
    if (cmd === 'FAIL') { note('failed'); console.error('told to fail'); process.exit(3); }
    if (cmd === 'ARGS') fs.writeFileSync(rest, args.join(' '));
    if (cmd === 'LIMIT' && rest === kind) { // the plan's allowance ran out
      out(kind === 'claude' ? { type: 'result', is_error: true, result: "You've hit your session limit" } : { type: 'turn.failed', error: { message: "You've hit your usage limit." } });
      process.exit(1);
    }
    if (cmd === 'SAY') say(rest);
    if (cmd === 'SLEEP') await new Promise((r) => setTimeout(r, Number(rest)));
    if (cmd === 'NEEDS' && !fs.existsSync(rest)) { console.error(`missing ${rest}`); process.exit(4); }
    if (cmd === 'WRITE') { const [f, ...t] = rest.split(' '); fs.writeFileSync(f, `${t.join(' ')}\n`); }
    if (cmd === 'WAIT') while (!fs.existsSync(rest)) await new Promise((r) => setTimeout(r, 100));
    if (cmd === 'ONCE') { if (fs.existsSync(rest)) return; fs.writeFileSync(rest, ''); } // stop here the second time
    if (cmd === 'COMMIT') { const answer = await commit(...rest.split(' | ')); if (answer.includes('The user sent')) await obey(answer); }
  }
}
