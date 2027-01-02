import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { nextStep, readRun } from '../src/orchestrate.mjs';
import { editedPlan, planProblems } from '../src/plan.mjs';
import { listSkills, readHead, readSkill, removeSkill, saveSkill } from '../src/skills.mjs';
import { setup, sub, plan, two } from './helpers.mjs';

const options = {}; // its presence marks a run that can be continued
const yesExcept = (x, answers) => async (kind) => { x.asked.push(kind); return kind in answers ? answers[kind]() : true; };

describe('features', { concurrency: 3 }, () => {
  it('fixes failing tests by itself, then checks again', async (t) => {
    const x = setup(t);
    const test = 'node -e "if(!require(\'fs\').existsSync(\'fixed.txt\')){console.log(\'\\nWRITE fixed.txt yes\');process.exit(1)}"';
    const r = await x.go(two, { test, fix: true });
    assert.equal(r.status, 'merged');
    assert.equal(x.read('fixed.txt'), 'yes');
    assert.deepEqual(x.of('test').filter((e) => e.state !== 'running').map((e) => e.state), ['failed', 'passed']);
    assert.equal(x.of('part')[0].sub.agent, 'codex');
    assert.deepEqual(x.of('changes')[0].warnings, []);
  });
  it('repairs what the cross-check finds, and reports only what is still open', async (t) => {
    const x = setup(t);
    const p = (more) => plan(sub('a', 'claude', ['.'], `WRITE a.txt A${more}`));
    await x.go(p(''), { review: true, fix: true, ask: yesExcept(x, { merge: () => false }) });
    // This fixer has nothing to do, so the problem stays open.
    assert.equal(x.of('part').length, 1);
    assert.deepEqual(x.of('changes')[0].issues, ['checked by codex']);
    assert.match(x.of('changes')[0].warnings.join(), /cross-check found/);
    const y = setup(t);
    const r = await y.go(p(''), { review: true, fix: true, test: 'node -e "if(!require(\'fs\').existsSync(\'ok.txt\')){console.log(\'\\nWRITE ok.txt yes\');process.exit(1)}"' });
    assert.equal(r.status, 'merged');
    assert.equal(y.of('part').length, 1);
    assert.deepEqual(y.of('changes')[0].issues, []);
    assert.deepEqual(y.of('changes')[0].warnings, []);
  });
  it('runs setup again when it did not finish the first time', async (t) => {
    const x = setup(t);
    const p = plan(sub('a', 'claude', ['a.txt'], 'NEEDS ../ready\nWRITE a.txt A'));
    const command = 'node -e "const f=require(\'fs\');if(!f.existsSync(\'../tried\')){f.writeFileSync(\'../tried\',\'\');process.exit(1)}f.writeFileSync(\'../ready\',\'\')"';
    const first = await x.go(p, { options, setup: command });
    assert.equal(first.status, 'failed');
    assert.equal((await x.go(p, { options, setup: command, runId: first.runId, resume: true })).status, 'merged');
  });
  it('goes back to where it was when the user cancels a continued task', async (t) => {
    const x = setup(t);
    const first = await x.go(two, { options, ask: yesExcept(x, { merge: () => false }) });
    x.write('unsaved.txt', 'x');
    const r = await x.go(two, { options, runId: first.runId, resume: true, ask: async () => false });
    assert.equal(r.status, 'kept');
    assert.match(r.branch, /^combined-/);
    assert.equal(nextStep(readRun(first.runId, x.home)), 'merge');
  });
  it('gives up fixing after two rounds and says what is left', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A')), { test: 'node -e "console.log(\'\\nWRITE n\'+Date.now()+\'.txt x\');process.exit(1)"', fix: true });
    assert.equal(r.status, 'merged');
    assert.equal(x.of('part').length, 2);
    assert.match(x.of('changes')[0].warnings.join(), /tests failed/);
  });
  it('continues a stopped task without redoing finished parts', async (t) => {
    const x = setup(t), control = new AbortController();
    const p = plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A\nCOMMIT Add a | First.'), sub('b', 'codex', ['b.txt'], 'WRITE half.txt H\nCOMMIT Half | Half done.\nONCE stop\nSAY ready\nSLEEP 60000', ['a']));
    const first = await x.go(p, { options, signal: control.signal, emit: (e) => { x.events.push(e); if (e.text === 'ready') control.abort(); } });
    assert.equal(first.status, 'stopped');
    assert.equal(nextStep(readRun(first.runId, x.home)), 'continue');
    const n = x.events.at(-1).n, before = x.events.length;
    const r = await x.go(p, { options, runId: first.runId, resume: true });
    assert.equal(r.status, 'merged');
    assert.deepEqual(x.asked, ['plan', 'merge']);
    const later = x.events.slice(before);
    assert.equal(later[0].type, 'resume');
    assert.equal(later[0].n, n + 1);
    assert.deepEqual(later.filter((e) => e.type === 'lane' && e.state === 'working').map((e) => e.id), ['b']);
    assert.equal(x.of('commit').filter((c) => c.subject === 'Half').length, 1);
    assert.ok(x.has('a.txt') && x.has('half.txt'));
  });
  it('can merge kept work later, together with newer commits', async (t) => {
    const x = setup(t);
    const first = await x.go(two, { options, ask: yesExcept(x, { merge: () => false }) });
    assert.equal(first.status, 'kept');
    assert.equal(nextStep(readRun(first.runId, x.home)), 'merge');
    x.write('mine.txt', 'mine'); x.g('add', '-A'); x.g('commit', '-qm', 'mine');
    const before = x.of('lane').length;
    const r = await x.go(two, { options, runId: first.runId, resume: true });
    assert.equal(r.status, 'merged');
    assert.equal(x.of('lane').length, before);
    assert.ok(x.has('mine.txt') && x.has('a.txt') && x.has('b.txt'));
  });
  it('follows up on unmerged work, and tells the planner what happened', async (t) => {
    const x = setup(t), log = path.join(x.home, '..', 'prompts');
    const first = await x.go(two, { options, review: true, ask: yesExcept(x, { merge: () => false }) });
    const env = { ...process.env, FAKE_PROMPTS: log };
    const r = await x.go(plan(sub('c', 'claude', ['c.txt'], 'NEEDS a.txt\nWRITE c.txt C')), { parent: first.runId, accounts: { claude: { env }, codex: { env } } });
    assert.equal(r.status, 'merged');
    assert.ok(x.has('a.txt') && x.has('b.txt') && x.has('c.txt'));
    assert.match(fs.readFileSync(log, 'utf8'), /What happened before:[\s\S]*What was done:[\s\S]*- do a: finished[\s\S]*not fixed yet:\n- checked by/);
  });
  it('uses the plan as the user edited it', async (t) => {
    const x = setup(t);
    const mine = structuredClone(two);
    mine.subtasks = [{ ...mine.subtasks[1], agent: 'claude', prompt: 'WRITE b.txt EDITED', depends_on: ['a'] }];
    const r = await x.go(two, { ask: yesExcept(x, { plan: () => ({ plan: mine }) }) });
    assert.equal(r.status, 'merged');
    assert.equal(x.read('b.txt'), 'EDITED');
    assert.ok(!x.has('a.txt'));
    assert.equal(r.results[0].agent, 'claude');
  });
  it('makes another plan when asked', async (t) => {
    const x = setup(t);
    let times = 0;
    const other = plan(sub('z', 'codex', ['z.txt'], 'WRITE z.txt Z'));
    const r = await x.go([two, other], { ask: yesExcept(x, { plan: () => (times++ ? true : { change: 'only z' }) }) });
    assert.equal(r.status, 'merged');
    assert.deepEqual(x.asked, ['plan', 'plan', 'merge']);
    assert.ok(x.has('z.txt') && !x.has('a.txt'));
  });
  it('delivers a message with the next commit, or in an extra turn', async (t) => {
    const x = setup(t), control = {};
    const r = await x.go(plan(sub('a', 'claude', ['a.txt', 'm.txt'], 'SAY one\nWAIT ../../../go1\nWRITE a.txt A\nCOMMIT One | First.'), sub('b', 'codex', ['b.txt'], 'WRITE b.txt B\nCOMMIT B | B.\nSAY two\nWAIT ../../../go2')), {
      control, emit: (e) => {
        x.events.push(e);
        if (e.text === 'one') { control.message('a', 'WRITE m.txt M'); fs.writeFileSync(path.join(x.home, 'go1'), ''); }
        if (e.text === 'two' && !x.of('message').some((m) => m.lane === 'b')) { control.message('b', 'WRITE late.txt L'); fs.writeFileSync(path.join(x.home, 'go2'), ''); }
      },
    });
    assert.equal(r.status, 'merged');
    assert.equal(x.read('m.txt'), 'M');
    assert.equal(x.read('late.txt'), 'L');
    assert.deepEqual(x.of('delivered').map((e) => e.lane).sort(), ['a', 'b']);
    assert.throws(() => control.message('a', 'too late'), /not being worked on/);
  });
  it('delivers a message now, stopping the step, and the same agent carries on', async (t) => {
    const x = setup(t), control = {};
    const r = await x.go(plan(sub('a', 'claude', ['a.txt'], 'SAY one\nWRITE a.txt A\nONCE ../../../first\nHANG claude'), sub('b', 'codex', ['b.txt'], 'WRITE b.txt B')), {
      control, emit: (e) => {
        x.events.push(e);
        if (e.text === 'one' && !x.of('message').some((m) => m.lane === 'a')) control.message('a', 'keep it simple', true);
      },
    });
    assert.equal(r.status, 'merged', r.error);
    assert.ok(x.has('a.txt')); // its uncommitted work survived the interruption
    assert.equal(x.of('message').find((m) => m.lane === 'a').now, true);
    assert.ok(x.of('delivered').some((e) => e.lane === 'a')); // it read the message
    assert.ok(!x.of('handover').some((e) => e.lane === 'a')); // the same agent carried on: no handover
  });
  it('hands chosen skills to the agent, readable but not writable', async (t) => {
    const x = setup(t);
    saveSkill(x.home, { name: 'House style', description: 'How we write', text: 'Be brief.' });
    const p = plan({ ...sub('a', 'claude', ['a.txt'], 'ARGS a.txt'), skills: ['house-style', 'unknown'] });
    await x.go(p, { skills: { chosen: ['house-style'] }, userHome: x.home });
    assert.deepEqual(x.of('plan')[0].plan.subtasks[0].skills, ['house-style']);
    assert.match(x.read('a.txt'), /--settings \{"permissions":\{"allow":\["Read\(\/\/.*\/skills\/house-style\/\*\*\)"\]\}\}/);
  });
});

it('finds, writes, renames and deletes skills', (t) => {
  const x = setup(t, { git: false });
  const put = (dir, text) => { fs.mkdirSync(path.join(x.repo, dir), { recursive: true }); fs.writeFileSync(path.join(x.repo, dir, 'SKILL.md'), text); };
  put('.claude/skills/one', '---\nname: one\ndescription: >\n  Folded\n  text\n---\nBody');
  put('.codex/skills/two', '---\r\nname: "two"\r\ndescription: \'Quoted: yes\'\r\n---\r\nBody');
  put('.agents/skills/one', '---\nname: one\ndescription: other\n---');
  const look = () => listSkills({ home: x.home, userHome: x.repo }).map((s) => [s.id, s.description, s.from]);
  assert.deepEqual(look(), [['one', 'Folded text', 'Claude'], ['two', 'Quoted: yes', 'Codex']]);
  const { id } = saveSkill(x.home, { name: 'One', description: 'Mine: "best"', text: 'Do it.' });
  assert.deepEqual(look()[0], ['one', 'Mine: "best"', 'Yours']);
  assert.throws(() => saveSkill(x.home, { name: 'one', description: 'x', text: 'y' }), /already have/);
  assert.equal(readSkill(x.home, id).text.trim(), 'Do it.');
  saveSkill(x.home, { id, name: 'renamed', description: 'x', text: 'y' });
  assert.throws(() => readSkill(x.home, '../../repo'), /not one of your skills/);
  removeSkill(x.home, 'renamed');
  assert.equal(look().length, 2);
  assert.deepEqual(readHead('no head'), {});
});
it('cleans an edited plan and still refuses a broken one', () => {
  const p = editedPlan({ rewritten_task: 'kept' }, { rewritten_task: 'no', subtasks: [{ ...two.subtasks[0], depends_on: ['gone'], extra: 1 }] });
  assert.equal(p.rewritten_task, 'kept');
  assert.deepEqual(p.subtasks[0].depends_on, []);
  assert.deepEqual(planProblems(p, ['claude']), []);
  assert.ok(planProblems(editedPlan({}, { subtasks: [] }), ['claude']).length);
  assert.ok(planProblems(editedPlan({}, { subtasks: [{ ...two.subtasks[0], files: ['../x'] }] }), ['claude']).length);
});
