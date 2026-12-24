/** What one task's history says about each agent: parts, results, checks, time and tokens. */
export function readStats(events) {
  const agents = {};
  const of = (id) => (agents[id] ??= { parts: 0, failed: 0, checked: 0, clean: 0, tried: 0, picked: 0, ms: 0, input: 0, output: 0 });
  const plan = events.findLast((e) => e.type === 'plan')?.plan, owner = new Map(plan?.subtasks.map((s) => [s.id, s.agent]));
  const ended = new Map(), first = new Map();
  for (const e of events) {
    if (e.type === 'part') owner.set(e.sub.id, e.sub.agent);
    if (e.type === 'handover') owner.set(e.lane, e.agent);
    if (e.type === 'lane' && !['working', 'skipped'].includes(e.state)) ended.set(e.id, e.state);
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
export function addStats(all) {
  const total = {};
  for (const one of all) for (const [id, s] of Object.entries(one)) for (const [k, v] of Object.entries(s)) (total[id] ??= {})[k] = (total[id][k] ?? 0) + v;
  return total;
}
