import test from 'node:test';
import assert from 'node:assert/strict';
import { planProblems, pathsOverlap } from '../src/plan.mjs';
import { compareVersions } from '../src/find.mjs';
import { agentEnv } from '../src/agents.mjs';

const sub = (id, files, depends_on = [], extra = {}) => ({ id, title: id, agent: 'codex', prompt: 'x', files, depends_on, ...extra });
const problems = (...subtasks) => planProblems({ subtasks }, ['claude', 'codex']).join('\n');

test('accepts good plans', () => {
  assert.equal(problems(sub('a', ['src/a.js'])), '');
  assert.equal(problems(sub('a', ['src/a.js']), sub('b', ['src/b.js'])), '');
  assert.equal(problems(sub('a', ['x.js']), sub('b', ['y.js'], ['a']), sub('c', ['x.js'], ['b'])), '');
});
test('rejects bad plans', () => {
  assert.match(problems(), /1 to 4/);
  assert.match(problems(sub('../x', ['a'])), /valid id/);
  assert.match(problems(sub('merged', ['a'])), /valid id/);
  assert.match(problems(sub('a', ['a']), sub('a', ['b'])), /twice/);
  assert.match(problems(sub('a', ['a'], ['zzz'])), /unknown id/);
  assert.match(problems(sub('a', ['a'], ['b']), sub('b', ['b'], ['a'])), /loop/);
  assert.match(problems(sub('a', ['src']), sub('b', ['SRC\\b.js'])), /same time/);
  assert.match(problems(sub('a', ['../a'])), /outside/);
  assert.match(problems(sub('a', ['C:\\a'])), /outside/);
  assert.match(problems(sub('a', [])), /no files/);
  assert.match(problems(sub('a', ['a'], [], { agent: 'bob' })), /unknown agent/);
});
test('path overlap', () => {
  assert.ok(pathsOverlap('src/**/*.js', 'src/deep/a.js'));
  assert.ok(pathsOverlap('src/a*.js', 'src/abc.js'));
  assert.ok(pathsOverlap('./', 'x'));
  assert.ok(!pathsOverlap('src/a', 'src/ab.js'));
  assert.ok(!pathsOverlap('app/[id]/page.tsx', 'app/about/page.tsx'));
});
test('versions compare as numbers', () => assert.ok(compareVersions('0.164.0', '0.99.9') > 0));
test('session settings are dropped only inside a Claude session', () => {
  const env = { CLAUDE_CODE_X: '1', ANTHROPIC_BASE_URL: 'u', PATH: 'p', CLAUDE_CONFIG_DIR: 'c' };
  assert.deepEqual(agentEnv({ ...env, CLAUDECODE: '1' }), { PATH: 'p', CLAUDE_CONFIG_DIR: 'c' });
  assert.deepEqual(agentEnv(env), env);
});
