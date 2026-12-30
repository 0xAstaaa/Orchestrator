import { UserError } from './git.mjs';

/** Settings that may travel. Nothing that gives an agent more rights, runs a command, skips the user, or names an account. */
const ON_OFF = ['review', 'fix', 'compare', 'supervise', 'askFirst', 'pictures', 'preview', 'autoSwitch', 'security', 'circles', 'changeAgent', 'critic', 'duel', 'autoSkills'];
const NUMBERS = ['maxTokens', 'partTokens'];
const line = (v, max) => String(v ?? '').replace(/[\s\p{C}]+/gu, ' ').trim().slice(0, max), words = (v, max) => String(v ?? '').replace(/\r/g, '').trim().slice(0, max);
const list = (v, max) => (Array.isArray(v) ? v : []).slice(0, max);

/** Everything a recipe can hold, cleaned. Used for one that is made here and for one that comes from somebody else. */
export function cleanRecipe(r) {
  if (!r || typeof r !== 'object' || r.orchestrator !== 1) throw new UserError('That is not a recipe of Orchestrator.');
  const name = line(r.name, 60), task = words(r.task, 20000);
  if (!name || !task) throw new UserError('This recipe has no name or no task.');
  const options = {};
  for (const k of ON_OFF) if (typeof r.options?.[k] === 'boolean') options[k] = r.options[k];
  for (const k of NUMBERS) if (Number.isFinite(r.options?.[k]) && r.options[k] >= 0) options[k] = Math.min(1e10, Math.round(r.options[k]));
  const rules = { locked: list(r.rules?.locked, 100).map((x) => line(x, 300)).filter(Boolean), sites: list(r.rules?.sites, 100).map((x) => line(x, 200)).filter(Boolean), most: ['safe', 'commands'].includes(r.rules?.most) ? r.rules.most : 'full', words: words(r.rules?.words, 4000) };
  return {
    orchestrator: 1, name, about: line(r.about, 400), task, options, rules,
    notes: list(r.notes, 40).map((n) => line(n, 400)).filter(Boolean),
    skills: list(r.skills, 10).map((s) => ({ name: line(s?.name, 60), description: line(s?.description, 600), text: words(s?.text, 30000) })).filter((s) => s.name && s.description && s.text),
  };
}
export function readRecipe(text) {
  let r;
  try { r = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch { throw new UserError('This file is not a recipe, or it is damaged.'); }
  return cleanRecipe(r);
}
/** Rules that come with a recipe are added to the ones that are there. They can only make them stricter. */
export function stricter(mine, given) {
  const rank = ['safe', 'commands', 'full'], union = (a, b) => [...new Set([...a, ...b])];
  // An empty list of websites means "all", so another list may only be put in place of that.
  return { locked: union(mine.locked, given.locked), sites: mine.sites.length ? mine.sites : given.sites, most: rank[Math.min(rank.indexOf(mine.most), rank.indexOf(given.most))], words: union(mine.words.split('\n'), given.words.split('\n')).filter((l) => l.trim()).join('\n') };
}
