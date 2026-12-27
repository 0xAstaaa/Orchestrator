const plain = (s) => String(s ?? '').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 400);
const short = (s) => { const line = String(s ?? '').split('\n').find((l) => l.trim())?.trim() ?? ''; return line.length > 90 ? `${line.slice(0, 90)}...` : line; };
/**
 * Notices when an agent goes in circles. A commit is progress, and starts the count anew.
 * In real tasks, a command failed at most 2 times between two commits, 3 commands failed in a row, the same thing was
 * looked at 7 times, and a commit came after at most 147 steps. The limits are well above that, so hard work is no alarm.
 */
export const LIMITS = { same: 5, row: 10, looks: 20, steps: 250 };
export function watchForCircles(limits = LIMITS) {
  let more = 1, failed, seen, row, steps;
  const progress = () => { failed = new Map(); seen = new Map(); row = 0; steps = 0; };
  const count = (map, key) => { const n = (map.get(key) ?? 0) + 1; map.set(key, n); return n; };
  progress();
  return {
    progress,
    /** The user wants it to go on like this: be more patient from here. */
    allow() { more *= 2; progress(); },
    /** Returns what is wrong, in words, or null. */
    step(e) {
      if (e.kind === 'say' || e.state === 'running') return null;
      steps++;
      if (e.kind === 'command') {
        if (!e.exit) row = 0; else {
          row++;
          const n = count(failed, plain(e.text));
          if (n >= limits.same * more) return `The same command failed ${n} times without a commit in between: ${short(e.text)}`;
          if (row >= limits.row * more) return `${row} commands failed one after another. The last one: ${short(e.text)}`;
        }
      }
      // A lost connection is nobody's circle.
      if (e.kind === 'problem' && !/reconnect|stream disconnected/i.test(e.text) && count(failed, `! ${plain(e.text)}`) >= limits.same * more) return `It ran into the same problem ${limits.same * more} times without a commit in between: ${short(e.text)}`;
      // Changing one file many times is how work is done, so edits are left out here.
      if (['read', 'search', 'command'].includes(e.kind) && count(seen, `${e.kind} ${plain(e.text)}`) >= limits.looks * more) return `It did the same thing ${limits.looks * more} times without a commit in between: ${short(e.text)}`;
      return steps >= limits.steps * more ? `It took ${steps} steps without a single commit.` : null;
    },
  };
}
