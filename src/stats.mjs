/** What one task's history says about each agent: parts, results, checks, time and tokens. */
export function readStats(events) {
  const agents = {};
  const of = (id) => (agents[id] ??= { parts: 0, failed: 0, checked: 0, clean: 0, tried: 0, picked: 0, ms: 0, input: 0, output: 0 });
  const plan = events.findLast((e) => e.type === 'plan')?.plan, owner = new Map(plan?.subtasks.map((s) => [s.id, s.agent]));
  const ended = new Map(), first = new Map();
  for (const e of events) {
    if (e.type === 'part') owner.set(e.sub.id, e.sub.agent);
    if (e.type === 'handover') owner.set(e.lane, e.agent);
    if (e.type === 'lane' && !['working', 'skipped', 'idle', 'left'].includes(e.state)) ended.set(e.id, e.state);
    if (e.type === 'review' && e.state === 'done' && e.verdict !== 'failed' && !first.has(e.lane)) first.set(e.lane, e.verdict === 'good');
    if (e.type === 'usage') { const a = of(e.agent); a.ms += e.ms ?? 0; a.input += e.input ?? 0; a.output += e.output ?? 0; }
  }
  const compared = events.findLast((e) => e.type === 'compare');
  const asked = new Set(events.filter((e) => e.type === 'ask' && e.kind === 'pick').map((e) => e.n)), picked = events.findLast((e) => e.type === 'answer' && asked.has(e.id))?.yes;
  for (const [id, state] of ended) {
    if (!owner.has(id)) continue;
    const a = of(owner.get(id));
    a.parts++;
    if (['failed', 'conflict'].includes(state)) a.failed++;
    if (compared?.options.some((o) => o.id === id)) { a.tried++; if (id === picked) a.picked++; }
    if (first.has(id)) { a.checked++; if (first.get(id)) a.clean++; }
  }
  return agents;
}
/**
 * Total tokens spent across tasks, bucketed by calendar period (local time):
 * today (since midnight), this week (since Monday), this month (since the 1st),
 * and all time. `usage` is a flat list of usage events, each with t, input, output.
 */
export function usageTotals(usage, now = Date.now()) {
  const d = new Date(now);
  const startDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const startWeek = startDay - ((d.getDay() + 6) % 7) * 86400000; // Monday as the week's start
  const startMonth = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  const out = { day: 0, week: 0, month: 0, all: 0, since: now };
  for (const e of Array.isArray(usage) ? usage : []) {
    const tok = (e?.input ?? 0) + (e?.output ?? 0);
    if (!tok) continue;
    const t = e.t ?? 0;
    out.all += tok;
    if (t >= startDay) out.day += tok;
    if (t >= startWeek) out.week += tok;
    if (t >= startMonth) out.month += tok;
    if (t && t < out.since) out.since = t;
  }
  return out;
}

export function addStats(all) {
  const total = {};
  for (const one of all) for (const [id, s] of Object.entries(one)) for (const [k, v] of Object.entries(s)) (total[id] ??= {})[k] = (total[id][k] ?? 0) + v;
  return total;
}

/** What a planner should know about how agents did. A few parts say nothing, so those are left out. */
export function recordText(stats, ids) {
  return ids.filter((id) => stats?.[id]?.parts >= 3).map((id) => {
    const s = stats[id], percent = (a, b) => `${Math.round((a / b) * 100)}%`;
    return `- "${id}": ${s.parts} parts, ${percent(s.failed, s.parts)} failed${s.checked >= 3 ? `, ${percent(s.clean, s.checked)} passed the first cross-check` : ''}${s.tried >= 3 ? `, picked in ${percent(s.picked, s.tried)} of comparisons` : ''}${s.ms ? `, ${Math.max(1, Math.round(s.ms / s.parts / 60000))} min per part` : ''}`;
  }).join('\n');
}
