import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { listenAnywhere } from '../src/proc.mjs';
import { checkAccount, openAccounts, readModelList } from '../src/accounts.mjs';
import { jsonIn, makeLooseReader } from '../src/agents.mjs';
import { addPreset, readConfig, setPermissions } from '../src/config.mjs';
import { levelOf } from '../src/permissions.mjs';
import { findAgent, startable } from '../src/find.mjs';
import { cleanMessage } from '../src/git.mjs';
import { listSkills } from '../src/skills.mjs';
import { bins, setup, sub, plan, two } from './helpers.mjs';

const cli = path.join(import.meta.dirname, 'fake-cli.mjs');
const write = (x, config) => { fs.mkdirSync(x.home, { recursive: true }); fs.writeFileSync(path.join(x.home, 'config.json'), typeof config === 'string' ? config : JSON.stringify(config)); };
const team = (x, agents) => { write(x, { agents }); const c = readConfig(x.home); assert.deepEqual(c.problems, []); return { agents: c.agents, bins: { ...bins, mate: [process.execPath, cli] } }; };
const mate = { name: 'Mate', args: ['go'], readArgs: ['look'], modelArgs: ['-m', '{model}'] };

describe('other agents', { concurrency: 3 }, () => {
  it('works beside Claude, commits as the user, and leaves no credit lines', async (t) => {
    const x = setup(t), control = {};
    const p = plan(sub('m', 'mate', ['.'], 'SAY one\nWAIT ../../../go\nWRITE m.txt M\nCOMMIT Add m\nWRITE n.txt N\nCOMMIT Add n'), sub('c', 'claude', ['c.txt'], 'NEEDS m.txt\nWRITE c.txt C\nCOMMIT Add c | Text.', ['m']));
    const r = await x.go(p, { ...team(x, { claude: {}, mate }), review: true, control, emit: (e) => { x.events.push(e); if (e.text === 'one') { control.message('m', 'WRITE told.txt T'); fs.writeFileSync(path.join(x.home, 'go'), ''); } } });
    assert.equal(r.status, 'merged', r.error);
    assert.ok(x.has('m.txt') && x.has('n.txt') && x.has('c.txt') && x.has('told.txt') && !x.has('reviewer-was-here.txt'));
    const commits = x.of('commit').filter((c) => c.lane === 'm');
    assert.deepEqual(commits.map((c) => [c.subject, c.body, c.agent]).slice(0, 2), [['Add m', '', 'mate'], ['Add n', '', 'mate']]);
    assert.equal(new Set(x.g('log', '--all', '--format=%an %cn').split('\n')).size, 1);
    assert.equal(x.g('log', '-1', '--format=%an'), 'Test');
    assert.doesNotMatch(x.g('log', '--all', '--format=%B'), /co-authored|generated with/i);
    assert.ok(x.of('act').some((e) => e.kind === 'edit' && e.text === 'm.txt'));
    assert.deepEqual(x.of('review').filter((e) => e.state === 'done').map((e) => [e.lane, e.by]).sort(), [['c', 'mate'], ['m', 'claude']]);
  });
  it('can be the only agent, and even plan', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('m', 'mate', ['a.txt'], 'ARGS a.txt')), { ...team(x, { mate }), review: true, models: { mate: 'fake/large' } });
    assert.equal(r.status, 'merged', r.error);
    assert.equal(x.read('a.txt'), 'go -m fake/large');
    assert.equal(x.of('review').at(-1).by, 'mate');
  });
  it('refuses to plan with a program that has no read-only setting', async (t) => {
    const x = setup(t);
    await assert.rejects(x.go(two, team(x, { mate: { ...mate, readArgs: undefined } })), /cannot plan/);
  });
  it('signs with the name from the config', async (t) => {
    const x = setup(t);
    await x.go(two, { author: { name: '0xtest', email: '0xtest@example.com' } });
    assert.deepEqual([...new Set(x.g('log', '--format=%an', 'main~2..main').split('\n'))], ['0xtest']);
  });
  it('hands work over at a limit to the agent the user picks', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('a', 'claude', ['.'], 'LIMIT claude\nWRITE a.txt A')), { ...team(x, { claude: {}, codex: {}, mate }), ask: async (k, _, e) => { if (k === 'limit') assert.deepEqual(e.others, ['codex', 'mate']); return k === 'limit' ? { to: 'mate' } : true; } });
    assert.equal(r.status, 'merged', r.error);
    assert.equal(r.results[0].agent, 'mate');
  });
});

describe('config', () => {
  it('is made on first use, reports mistakes, and follows changes', (t) => {
    const x = setup(t, { git: false });
    assert.deepEqual(readConfig(x.home).agents.map((a) => a.id), ['claude', 'codex']);
    write(x, { agents: { claude: {}, deepseek: {}, robo: {}, 'Bad Name': {}, off: { enabled: false }, mine: { preset: 'kimi', name: 'My Kimi' } }, commits: { name: 'x' } });
    const c = readConfig(x.home);
    assert.deepEqual(c.agents.map((a) => [a.id, a.name, a.engine]), [['claude', 'Claude', 'claude'], ['deepseek', 'DeepSeek', 'claude'], ['mine', 'My Kimi', 'command']]);
    assert.equal(c.problems.length, 3);
    assert.match(c.problems.join('\n'), /"robo" is not an agent Orchestrator knows, so it needs "args"/);
    write(x, '{ broken');
    assert.equal(readConfig(x.home).agents.length, 3);
    assert.match(readConfig(x.home).problems[0], /last working version/);
    write(x, { agents: { claude: {} } });
    addPreset(x.home, 'opencode');
    assert.deepEqual(readConfig(x.home).agents.map((a) => a.id), ['claude', 'opencode']);
  });
  it('sends another service its own key, and nothing of the Claude sign-in', async (t) => {
    const x = setup(t, { git: false });
    let given;
    const server = http.createServer((req, res) => { given = req.headers.authorization; res.writeHead(given === 'Bearer k1' ? 200 : 401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v9', display_name: 'V9' }] })); });
    await listenAnywhere(server);
    t.after(() => server.close());
    write(x, { agents: { deepseek: { key: '${TEST_KEY}', modelsUrl: `http://127.0.0.1:${server.address().port}/models` } } });
    const [def] = readConfig(x.home).agents, look = () => checkAccount(def, ['x'], {}, x.home);
    delete process.env.TEST_KEY;
    assert.match((await look()).problem, /TEST_KEY/);
    process.env.TEST_KEY = 'k1';
    process.env.ANTHROPIC_API_KEY = 'secret';
    t.after(() => { delete process.env.ANTHROPIC_API_KEY; });
    assert.deepEqual((await look()).models, [{ id: 'deepseek-flash', name: 'deepseek-flash' }, { id: 'deepseek-v9', name: 'V9' }]);
    const env = openAccounts(x.home).env('deepseek-main');
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'k1');
    assert.equal(env.ANTHROPIC_BASE_URL, 'https://api.deepseek.com/anthropic');
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.match(env.CLAUDE_CONFIG_DIR, /agents.deepseek$/);
    process.env.TEST_KEY = 'wrong';
    assert.match((await look()).problem, /did not accept the key/);
  });
  it('finds programs, also behind npm\u2019s start files', async (t) => {
    const x = setup(t, { git: false }), bin = path.join(x.repo, 'bin');
    fs.mkdirSync(path.join(bin, 'node_modules', 'mate'), { recursive: true });
    fs.copyFileSync(cli, path.join(bin, 'node_modules', 'mate', 'cli.mjs'));
    if (process.platform !== 'win32') return;
    fs.writeFileSync(path.join(bin, 'mate.cmd'), '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\mate\\cli.mjs" %*\r\n');
    const old = process.env.PATH;
    process.env.PATH = `${bin};${old}`;
    t.after(() => { process.env.PATH = old; });
    const found = await findAgent({ id: 'mate', engine: 'command', command: 'mate' });
    assert.deepEqual(found, { command: [process.execPath, path.join(bin, 'node_modules', 'mate', 'cli.mjs')], version: '1.2.3' });
    assert.deepEqual((await checkAccount({ id: 'mate', engine: 'command', models: { command: ['models'] }, env: {} }, found.command, process.env, x.repo)).models, [{ id: 'fake/large', name: 'Fake Large' }, { id: 'fake/small', name: 'fake/small' }]);
    fs.writeFileSync(path.join(bin, 'odd.cmd'), 'echo hi');
    assert.equal(startable(path.join(bin, 'odd.cmd')), null);
    assert.equal(await findAgent({ id: 'nothing-like-this', engine: 'command', command: 'nothing-like-this' }), null);
  });
  it('finds the skills of every agent', (t) => {
    const x = setup(t, { git: false });
    for (const d of ['.claude', '.codex', '.kimi-code', '.gemini', '.qwen', '.config/opencode', '.agents', '.mine']) { const s = path.join(x.repo, d, 'skills', d.replace(/\W/g, '')); fs.mkdirSync(s, { recursive: true }); fs.writeFileSync(path.join(s, 'SKILL.md'), '---\ndescription: d\n---'); }
    const found = listSkills({ home: x.home, userHome: x.repo, agents: [{ name: 'Mine', skills: ['~/.mine/skills'] }] });
    assert.deepEqual(found.map((s) => s.from), ['Mine', 'Claude', 'Codex', 'Kimi', 'OpenCode', 'Gemini', 'Qwen Code', 'Shared']);
  });
});

it('notices that a program is set to a model it does not have', async (t) => {
  const x = setup(t, { git: false }), def = { id: 'm', engine: 'command', models: { command: ['models'] }, settings: ['settings'], env: {} };
  const look = (model) => checkAccount(def, [process.execPath, cli], { ...process.env, FAKE_MODEL: model }, x.home.replace(/home$/, ''));
  assert.deepEqual((await look('fake/large')).noModel, undefined);
  const s = await look('ollama/gone:4B');
  assert.equal(s.noModel, 'ollama/gone:4B');
  assert.match(s.problem, /not available/);
});
it('reports the cause of a failure, not what followed from it', () => {
  const r = makeLooseReader({ cwd: '.', act() {} });
  for (const message of ['Model not found: x.', 'Unexpected server error.']) r.line(JSON.stringify({ type: 'error', error: { data: { message } } }));
  assert.equal(r.error(), 'Model not found: x.');
});
it('reads the output of different programs', () => {
  const read = (...lines) => { const acts = []; const r = makeLooseReader({ cwd: process.cwd(), act: (a) => acts.push([a.kind, a.text, a.state].filter(Boolean).join(' ')) }); lines.forEach((l) => r.line(typeof l === 'string' ? l : JSON.stringify(l))); return [r.text(), ...acts]; };
  assert.deepEqual(read({ type: 'message', role: 'assistant', content: 'He', delta: true }, { type: 'message', role: 'assistant', content: 'llo', delta: true }, { type: 'tool_use', tool_id: '1', tool_name: 'run_shell_command', parameters: { command: 'ls' } }, { type: 'tool_result', tool_id: '1', output: 'x', status: 'success' }, { type: 'result', status: 'success' }), ['Hello', 'say Hello', 'command ls running', 'command ls done']);
  assert.deepEqual(read({ type: 'tool_use', part: { tool: 'read', callID: 'a', state: { status: 'completed', input: { filePath: 'a.js' }, output: 'x' } } }, { type: 'text', part: { text: 'Done' } }), ['Done', 'read a.js', 'say Done']);
  assert.deepEqual(read('Plain words', 'and more', '', 'The end'), ['The end', 'say Plain words\nand more', 'say The end']);
  assert.deepEqual(jsonIn('Sure:\n```json\n{"a":1}\n```\nBye'), { a: 1 });
  assert.deepEqual(readModelList('a/b\nc-1\n\nnot a model name\n').map((m) => m.id), ['a/b', 'c-1']);
});
it('keeps ordinary words in commit messages', () => {
  assert.equal(cleanMessage('Add x\n\n\u{1F916} Generated with [Claude Code](https://x)\n\nCo-Authored-By: Claude <a@b>'), 'Add x');
  assert.equal(cleanMessage('Add AI search\n\nWritten by hand. Reports are generated with Excel.'), 'Add AI search\n\nWritten by hand. Reports are generated with Excel.');
});

it('gives each agent only the permissions it was set to', async (t) => {
  const x = setup(t), p = plan(sub('a', 'claude', ['a.txt'], 'ARGS a.txt'), sub('b', 'codex', ['b.txt'], 'ARGS b.txt'));
  const go = async (claude, codex) => {
    write(x, { agents: { claude: claude ? { permissions: claude } : {}, codex: codex ? { permissions: codex } : {} } });
    const { agents, problems } = readConfig(x.home);
    assert.deepEqual(problems, []);
    const r = await x.go(p, { agents, review: true });
    assert.equal(r.status, 'merged', r.error);
    return [x.read('a.txt'), x.read('b.txt')];
  };
  const [safeA, safeB] = await go();
  assert.match(safeA, /--permission-mode acceptEdits --tools Read,Glob,Grep,Edit,Write --/);
  assert.match(safeB, /-s workspace-write/);
  assert.doesNotMatch(safeA + safeB, /Bash|skip-permissions|network_access|bypass/);
  const [moreA, fullB] = await go('commands', 'full');
  assert.match(moreA, /Edit,Write,Bash,WebFetch,WebSearch.*--allowedTools mcp__work__commit Bash WebFetch WebSearch/);
  assert.match(fullB, /--dangerously-bypass-approvals-and-sandbox/);
  assert.doesNotMatch(fullB, / -s /);
  const [fullA, moreB] = await go('full', 'commands');
  assert.match(fullA, /--dangerously-skip-permissions --tools default/);
  assert.match(moreB, /-s workspace-write -c sandbox_workspace_write\.network_access=true/);
  assert.deepEqual(x.of('run').at(-1).using.claude.permissions, 'full');
  // Reading is all a planner or a cross-check may do, whatever the level.
  const reads = path.join(x.home, 'reads'), env = { ...process.env, FAKE_READS: reads };
  write(x, { agents: { claude: { permissions: 'full' }, codex: { permissions: 'full' } } });
  await x.go(p, { agents: readConfig(x.home).agents, review: true, accounts: { claude: { env }, codex: { env } } });
  const lines = fs.readFileSync(reads, 'utf8').trim().split('\n');
  assert.equal(lines.length, 3);
  for (const l of lines) { assert.match(l, /--tools Read,Glob,Grep |-s read-only/); assert.doesNotMatch(l, /Bash|bypass|skip-permissions/); }
});
it('keeps a level in the config, and refuses ones an agent cannot have', (t) => {
  const x = setup(t, { git: false });
  write(x, { agents: { claude: {}, kimi: {}, codex: { permissions: 'all' }, opencode: { permissions: 'full' } }, extra: 1 });
  assert.match(readConfig(x.home).problems.join('\n'), /"permissions" must be[\s\S]*Its own "args" decide/);
  setPermissions(x.home, 'claude', 'full');
  setPermissions(x.home, 'kimi', 'container');
  const { agents } = readConfig(x.home);
  assert.deepEqual(agents.map((a) => levelOf(a)), ['full', 'container']);
  assert.equal(levelOf(agents[0], 'safe'), 'safe');
  assert.equal(levelOf(agents[1], 'full'), 'container');
  setPermissions(x.home, 'claude', 'safe');
  assert.equal(JSON.parse(fs.readFileSync(path.join(x.home, 'config.json'), 'utf8')).agents.claude.permissions, undefined);
  assert.throws(() => setPermissions(x.home, 'kimi', 'commands'), /not a permission/);
});
