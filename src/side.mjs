import fs from 'node:fs';
import path from 'node:path';
import { ANSWER_SCHEMA, sidePrompt } from './plan.mjs';
import { callAgent } from './agents.mjs';
import { UserError } from './git.mjs';

const cut = (v, max) => { const s = String(v ?? '').trim(); return s.length > max ? `${s.slice(0, max)} (cut short)` : s; };
const line = (v, max) => cut(String(v ?? '').replace(/\s+/g, ' '), max);

/** What has happened in a task until now, for somebody who was not there. The newest part is never left out. */
export function progressText(events, now = Date.now()) {
  const first = events.findLast((e) => e.type === 'plan')?.plan, parts = new Map((first?.subtasks ?? []).map((s) => [s.id, { ...s, state: 'not started', acts: [] }]));
  let status = 'planning', waiting;
  const told = [], t0 = events[0]?.t ?? now, since = (t) => { const m = Math.round((t - t0) / 6000) / 10; return `${m} min`; };
  for (const e of events) {
    if (e.type === 'part') parts.set(e.sub.id, { ...e.sub, state: 'not started', acts: [] });
    const p = parts.get(e.lane ?? e.id);
    if (e.type === 'status') { status = e.status + (e.error ? ` (${e.error})` : ''); }
    if (e.type === 'lane' && p) { p.state = e.state + (e.error ? ` (${e.error})` : ''); if (e.state === 'working') { p.from ??= e.t; p.to = undefined; } else p.to = e.t; if (e.summary) p.summary = e.summary; }
    if (e.type === 'handover' && p) p.agent = e.agent;
    if (e.type === 'changed') Object.assign(parts.get(e.sub.id) ?? {}, e.sub);
    if (e.type === 'dropped' && p?.state === 'not started') parts.delete(e.lane);
    if (e.type === 'talk') told.push(e.error ? `The planner could not answer the user: ${line(e.error, 300)}` : `The planner answered the user: ${line(e.text, 800)}`);
    if (e.type === 'act' && p && e.state !== 'running') p.acts.push(`${since(e.t)}, ${e.kind}: ${line(e.text, 300)}`);
    if (e.type === 'commit' && p) p.acts.push(`${since(e.t)}, commit: ${line(e.subject, 200)}. ${line(e.body, 400)} Files: ${e.files.slice(0, 15).map((f) => f.path).join(', ')}`);
    if (e.type === 'message') told.push(`The user wrote to ${p?.title ?? e.lane}: ${line(e.text, 500)}`);
    if (e.type === 'review' && e.state === 'done') told.push(`${e.by} checked "${p?.title ?? e.lane}": ${e.verdict}. ${(e.issues ?? []).map((i) => line(i, 500)).join(' ')}`);
    if (['test', 'check'].includes(e.type) && e.state !== 'running') told.push(`"${line(e.command, 200)}" ${e.state}${e.state === 'failed' ? `: ${line((e.output ?? '').slice(-800), 800)}` : ''}`);
    if (e.type === 'round') told.push(`The supervisor, after round ${e.round}: ${line(e.report, 1500)}`);
    if (e.type === 'note') told.push(line(e.text, 500));
    if (e.type === 'look') told.push(`${e.by} looked at pictures of the page: ${e.issues.length ? e.issues.map((i) => line(i, 300)).join(' ') : 'nothing broken'}`);
    if (e.type === 'changes') told.push(`The combined result changes ${e.files.length} files: ${e.files.slice(0, 60).map((f) => f.path).join(', ')}. ${(e.warnings ?? []).join(' ')}${e.report ? ` The supervisor's report: ${cut(e.report, 4000)}` : ''}`);
    if (e.type === 'ask') waiting = e.kind;
    if (e.type === 'answer') waiting = undefined;
  }
  return `Times are counted from the start of the task, ${new Date(t0).toLocaleString()}. It is now ${since(now)} after that.
State now: ${status}${waiting ? `. It waits for the user to answer a question (${waiting})` : ''}
${first ? `\nThe goal: ${cut(first.rewritten_task, 4000)}\nWhy it was split like this: ${cut(first.reasoning, 1500)}\n` : ''}
The parts:
${[...parts.values()].map((p) => `- "${p.title}"${p.agent ? `, by ${p.agent}` : ''}: ${p.state}${p.from ? `, from ${since(p.from)} to ${p.to ? since(p.to) : 'now'}` : ''}. Files: ${(p.files ?? []).join(', ')}\n  Asked: ${line(p.prompt, 1200)}${p.summary ? `\n  It says: ${line(p.summary, 2000)}` : ''}${p.acts.length ? `\n  Latest steps:\n${p.acts.slice(-25).map((a) => `    ${a}`).join('\n')}` : ''}`).join('\n') || 'none yet'}
${told.length ? `\nWhat else happened, oldest first:\n${told.slice(-40).map((t) => `- ${t}`).join('\n')}` : ''}`;
}

/**
 * Questions about a task, beside it. They are kept in their own file, never in the history of the task, and the
 * program that answers works outside the agents' copies, so nothing of the task waits for it or changes by it.
 */
export function openSide(runsDir) {
  const busy = new Map(); // run id -> { control, done }
  const fileOf = (id) => path.join(runsDir, id, 'side.json');
  const list = (id) => { try { return JSON.parse(fs.readFileSync(fileOf(id), 'utf8')); } catch { return []; } };
  const save = (id, talk) => { if (fs.existsSync(path.join(runsDir, id))) fs.writeFileSync(fileOf(id), JSON.stringify(talk, null, 2)); };
  return {
    list: (id) => ({ talk: list(id), busy: busy.has(id) }),
    /** Resolves when nothing of it runs or writes any more. */
    stop: async (id) => { const b = busy.get(id); b?.control.abort(); await b?.done; },
    stopAll: () => { for (const b of busy.values()) b.control.abort(); },
    /** Returns at once. `who` has { def, command, env, model, effort }; the answer is added to the list when it is there. */
    ask(id, { question, who, root, copies, info, events }) {
      const words = String(question ?? '').trim().slice(0, 4000);
      if (!words) throw new UserError('Write a question first.');
      if (busy.has(id)) throw new UserError('Wait for the answer first, or stop it.');
      const control = new AbortController(), before = list(id), at = Date.now(), workDir = path.join(runsDir, id, 'side');
      fs.mkdirSync(workDir, { recursive: true });
      const now = { control };
      busy.set(id, now);
      const one = { question: words, by: who.def.id, at };
      save(id, [...before, one]);
      now.done = callAgent(who.def, {
        command: who.command, env: who.env, model: who.model, effort: who.effort, cwd: root, readable: copies, schema: ANSWER_SCHEMA, workDir, name: 'side',
        timeoutMs: 10 * 60000, idleMs: 5 * 60000, signal: control.signal,
        prompt: sidePrompt({ info, progress: progressText(events), copies, talk: before.filter((t) => t.answer).slice(-10), question: words }),
      }).catch((e) => ({ ok: false, error: e.message })).then((r) => {
        busy.delete(id);
        if (r.ok) one.answer = String(r.data.answer ?? '').trim() || 'It gave no answer.'; else one.error = control.signal.aborted ? 'Stopped.' : r.limit ? `${who.def.name} has reached its usage limit. Choose another agent.` : `No answer: ${String(r.error).slice(0, 400)}`;
        if (r.usage) one.tokens = r.usage.input + r.usage.output;
        one.ms = Date.now() - at;
        save(id, [...before, one]);
      });
      return now.done;
    },
  };
}
