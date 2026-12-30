import fs from 'node:fs';
import path from 'node:path';

const sum = (list) => list.reduce((a, b) => a + b, 0);
/** What the parts of one task cost. Only parts that were finished say anything about the next one. */
export function readCosts(events) {
  const run = events.find((e) => e.type === 'run');
  if (!run || run.question || run.compare) return null;
  const lanes = new Map(), ended = new Map();
  let checks = 0;
  for (const e of events) {
    if (e.type === 'lane' && !['working', 'idle', 'left'].includes(e.state)) ended.set(e.id, e.state);
    if (e.type !== 'usage') continue;
    const tokens = (e.input ?? 0) + (e.output ?? 0);
    if (e.kind === 'work') { const l = lanes.get(e.lane) ?? {}; l[e.agent] = (l[e.agent] ?? 0) + tokens; lanes.set(e.lane, l); }
    if (e.lane === 'supervisor') checks += tokens;
  }
  const parts = [...lanes].filter(([id]) => ['done', 'no-changes'].includes(ended.get(id)) && !/^(fix|clash)-/.test(id)).map(([, l]) => ({ agent: Object.entries(l).sort((a, b) => b[1] - a[1])[0][0], tokens: sum(Object.values(l)) })).filter((p) => p.tokens > 0);
  return { parts, check: run.supervise && lanes.size && checks ? checks / lanes.size : null };
}

const at = (sorted, q) => { const i = (sorted.length - 1) * q, low = Math.floor(i); return sorted[low] + (sorted[Math.ceil(i)] - sorted[low]) * (i - low); };
/** What is usual, and from where to where. One or two examples say little, so then the range is wide. */
function usual(list) {
  const s = [...list].sort((a, b) => a - b), mid = at(s, 0.5);
  return s.length < 3 ? { low: s[0] / 2, mid, high: s.at(-1) * 2 } : { low: at(s, 0.25), mid, high: at(s, 0.75) };
}

/**
 * What a plan will probably use. `parts` is the agent of each part, `costs` what earlier tasks used, `boss` who supervises, if anybody.
 * `rate(agent, window)` is how much of a plan one token takes, when that is known; `windows(agent)` how full each is now.
 * Returns [{ agent, parts, low, mid, high, guess, windows: [{ name, used, adds, resets }] }], or null without any earlier task.
 */
export function forecast({ parts, costs, boss, rate = () => null, windows = () => [] }) {
  const all = costs.flatMap((c) => c.parts), checks = costs.map((c) => c.check).filter(Boolean);
  if (!all.length) return null;
  const agents = new Map();
  const add = (agent, u, n, guess) => { const a = agents.get(agent) ?? { agent, parts: 0, low: 0, mid: 0, high: 0, guess: false }; for (const k of ['low', 'mid', 'high']) a[k] += Math.round(u[k] * n); a.guess ||= guess; agents.set(agent, a); return a; };
  for (const agent of new Set(parts)) {
    const own = all.filter((p) => p.agent === agent), n = parts.filter((p) => p === agent).length;
    add(agent, usual((own.length ? own : all).map((p) => p.tokens)), n, !own.length).parts = n;
  }
  if (boss && checks.length) add(boss, usual(checks), parts.length, false);
  return [...agents.values()].map((a) => ({ ...a, windows: windows(a.agent).flatMap((w) => { const r = rate(a.agent, w.name); return r ? [{ name: w.name, used: w.used, resets: w.resets, adds: Math.round(a.mid * r) }] : []; }) }));
}

/** How much of each plan earlier tasks took, seen from how full it was before and after. */
export function openRates(home) {
  const file = path.join(home, 'usage.json');
  const list = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; } };
  return {
    /** A window that started anew in between says nothing. */
    note(account, before = [], after = [], tokens) {
      const seen = !tokens ? [] : before.flatMap((b) => { const a = after.find((x) => x.name === b.name); return a && a.resets === b.resets && a.used >= b.used ? [{ account, window: b.name, tokens, percent: a.used - b.used, at: Date.now() }] : []; });
      if (!seen.length) return;
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(`${file}.new`, JSON.stringify([...list(), ...seen].slice(-300)));
      fs.renameSync(`${file}.new`, file);
    },
    /** Percent per token. Plans are shown in whole percents, so a few of them are needed before it means anything. */
    rate(account, window) {
      const mine = list().filter((x) => x.account === account && x.window === window).slice(-20), percent = sum(mine.map((x) => x.percent));
      return percent >= 3 ? percent / sum(mine.map((x) => x.tokens)) : null;
    },
  };
}
