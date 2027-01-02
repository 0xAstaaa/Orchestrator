import fs from 'node:fs';
import path from 'node:path';
import { readRun, removeTrees, isRunId, defaultHome } from './orchestrate.mjs';

// Once a task is over, its working copies are no longer needed: the work is on its branches.
const DONE = ['planned', 'declined', 'failed', 'conflict', 'kept', 'merged', 'stopped', 'interrupted', 'undone', 'reported'];
// The automatic sweep is careful: it leaves "kept" (its combined copy is waiting for Try it / Merge) and "interrupted" (it can be continued from where it was) alone. The user can still free those by hand.
const AUTO = ['declined', 'failed', 'conflict', 'merged', 'stopped', 'undone', 'reported'];

/** The size of a folder in bytes, following no links. Slow for large trees, so callers cache it. */
export function dirSize(root) {
  let total = 0;
  const stack = [root];
  while (stack.length) {
    let entries;
    try { entries = fs.readdirSync(stack.pop(), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const f = path.join(e.parentPath ?? e.path ?? root, e.name);
      if (e.isDirectory()) stack.push(f);
      else try { total += fs.statSync(f).size; } catch { /* vanished */ }
    }
  }
  return total;
}

/** The working copies a run still has on disk. */
const treesOf = (info) => (info.trees ?? []).filter((d) => fs.existsSync(path.join(d, '.git')) || fs.existsSync(d));

/** Whether a run's copies can be freed by hand now: it is over and nothing is running it. */
export function canTrim(info, status, live) {
  return !live && DONE.includes(status) && !info.trimmed && treesOf(info).length > 0;
}
/** Whether the automatic sweep may free a run's copies: as canTrim, but it leaves kept and interrupted runs for the user. */
export function canTrimAuto(info, status, live) {
  return canTrim(info, status, live) && AUTO.includes(status);
}

/**
 * Free a finished run's working copies, keeping its history, events and branches.
 * The work stays on the branches, so the run can still be read, replayed, and continued (a continue reopens a copy from the branch).
 */
export async function trimRun(runId, home = defaultHome()) {
  if (!isRunId(runId)) return { freed: 0, busy: 0 };
  const info = readRun(runId, home), trees = treesOf(info);
  if (!trees.length) return { freed: 0, busy: 0 };
  const busy = await removeTrees(info.root, trees);
  const file = path.join(home, 'runs', runId, 'run.json');
  fs.writeFileSync(file, JSON.stringify({ ...info, trees: busy, trimmed: true }, null, 2));
  return { freed: trees.length - busy.length, busy: busy.length };
}
