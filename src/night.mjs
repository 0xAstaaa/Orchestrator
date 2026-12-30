import { UserError } from './git.mjs';
import { openStore } from './store.mjs';

export const JOBS = 30;
/**
 * A list of small jobs that are done one after another while nobody is there, within one budget of tokens.
 * `io` does the work: { ready(root), start(job, tokens), look(run) -> { live, status, tokens }, goOn(run), halt(run), ended(night) }.
 */
export function openNight(home, io) {
  const store = openStore(home, 'night.json', null);
  let busy = false;
  const used = (n) => n.jobs.reduce((sum, j) => sum + (j.tokens ?? 0), 0);
  const end = (n, state) => { n.state = state; n.ended = Date.now(); n.jobs.forEach((j) => { if (j.state === 'waiting') { j.state = 'skipped'; j.problem ??= state === 'stopped' ? 'You ended the night shift.' : 'The budget was used up.'; } }); store.write(n); io.ended(n); };
  async function step() {
    const n = store.read();
    if (!n || !['planned', 'working'].includes(n.state) || n.state === 'planned' && Date.now() < n.at) return false;
    if (n.state === 'planned') { n.state = 'working'; n.started = Date.now(); store.write(n); }
    const now = n.jobs.find((j) => j.state === 'working');
    if (now) {
      const r = io.look(now.run);
      if (r?.live) return false;
      if (r?.status === 'interrupted' && !now.again) { now.again = true; store.write(n); try { await io.goOn(now.run); return false; } catch { /* it counts as it is */ } }
      Object.assign(now, { state: 'done', status: r?.status ?? 'failed', tokens: r?.tokens ?? 0, ended: Date.now() });
      store.write(n);
      return true;
    }
    const next = n.jobs.find((j) => j.state === 'waiting'), left = n.budget - used(n);
    if (!next || left <= 0) { end(n, 'done'); return false; }
    if (!io.ready(n.root)) return false; // another task works there; it is this one's turn afterwards
    try {
      const run = await io.start({ task: next.task, root: n.root, options: n.options }, left);
      const fresh = store.read();
      if (fresh?.state !== 'working' || fresh.created !== n.created) { io.halt(run); return false; } // the user ended it while this was starting
      Object.assign(fresh.jobs[n.jobs.indexOf(next)], { state: 'working', run, problem: undefined, started: Date.now() });
      store.write(fresh);
      return false;
    } catch (e) {
      Object.assign(next, { state: 'skipped', problem: e instanceof UserError ? e.message : 'It could not be started.' });
      store.write(n);
      if (!(e instanceof UserError)) console.error(e);
      return true;
    }
  }
  return {
    view: () => { const n = store.read(); return n && { ...n, options: undefined, used: used(n) }; },
    /** Do what is due. Called now and then, and whenever a task has ended. */
    async tick() { if (busy) return; busy = true; try { while (await step()); } finally { busy = false; } },
    plan({ jobs, root, options, budget, at }) {
      const now = store.read(), tasks = (Array.isArray(jobs) ? jobs : []).map((j) => String(j ?? '').trim().slice(0, 20000)).filter(Boolean);
      if (now && ['planned', 'working'].includes(now.state)) throw new UserError('A night shift is planned already. End that one first.');
      if (!tasks.length) throw new UserError('Write at least one job.');
      if (tasks.length > JOBS) throw new UserError(`A night shift can have up to ${JOBS} jobs.`);
      if (!(budget > 0)) throw new UserError('Set a token budget first, because nobody watches at night.');
      store.write({ root, options, budget: Math.min(1e10, Math.round(budget)), at: Number(at) > Date.now() ? Math.min(Number(at), Date.now() + 86400000) : Date.now(), state: 'planned', created: Date.now(), jobs: tasks.map((task) => ({ task, state: 'waiting' })) });
    },
    /** Ends it. Returns the run that works now, if any. */
    stop() { const n = store.read(); if (!n || !['planned', 'working'].includes(n.state)) throw new UserError('No night shift is running.'); const now = n.jobs.find((j) => j.state === 'working'); if (now) Object.assign(now, { state: 'done', status: 'stopped', tokens: io.look(now.run)?.tokens ?? 0 }); end(n, 'stopped'); return now?.run; },
    clear() { const n = store.read(); if (n && ['planned', 'working'].includes(n.state)) throw new UserError('End the night shift first.'); store.write(null); },
  };
}
/** The next time the clock shows "HH:MM", or now. */
export function atClock(text, now = new Date()) {
  const m = String(text ?? '').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!m) return now.getTime();
  const d = new Date(now);
  d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (d <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}
