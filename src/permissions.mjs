/**
 * What an agent may do while it works on its part. Planning and cross-checks can only ever read.
 * `safe` is the standard. The user can raise it for one task, or for good in the config.
 */
export const LEVELS = ['safe', 'commands', 'full'];
const NAMES = { safe: 'Safe', commands: 'Commands and internet', full: 'Full access', container: 'In a container' };

// Measured on Windows: Codex's sandbox keeps files in, but only programs that follow its proxy setting stay off the internet,
// and programs that use Windows' own encryption cannot connect from inside it.
const onWindows = process.platform === 'win32';
const can = (files, commands, internet) => ({ files, commands, internet });
const TEXT = {
  claude: {
    safe: can('Changes only its own copy of the project', 'No', 'No'),
    commands: can('Commands can reach every file you can', 'Yes, any command, without asking', 'Yes'),
    full: can('Every file you can change', 'Yes, every tool, without asking', 'Yes'),
  },
  codex: {
    safe: can('Changes only its own copy of the project', 'Yes, inside Codex\u2019s sandbox', onWindows ? 'Blocked for most programs, but not for all' : 'No'),
    commands: can('Changes only its own copy of the project', 'Yes, inside Codex\u2019s sandbox', onWindows ? 'Yes for npm, Node and Python, but not for curl, git or PowerShell' : 'Yes'),
    full: can('Every file you can change', 'Yes, without a sandbox or asking', 'Yes'),
  },
  command: {
    full: can('Every file you can change, unless its own rules stop it', 'Yes, as its own rules allow', 'Yes'),
    container: can('Only a copy of its own part', 'Yes, inside the container', 'Yes'),
  },
};

/**
 * The levels an agent can have in a task, each with what it means. Other programs decide by themselves, so they have one.
 * With `all`, also the ones that its config could give it.
 */
export function levelsOf(def, all = false) {
  const ids = def.engine !== 'command' ? LEVELS : all ? ['container', 'full'] : [def.sandbox ? 'container' : 'full'];
  return ids.map((id) => ({ id, name: NAMES[id], ...TEXT[def.engine][id] }));
}
/** The level that applies: the one asked for when the agent has it, or else its own. */
export function levelOf(def, asked) {
  const ids = levelsOf(def).map((l) => l.id);
  return [asked, def.permissions, ids[0]].find((x) => ids.includes(x));
}

/** The words that give Claude's program its level. */
export const claudeWords = (level) => ({
  safe: ['--permission-mode', 'acceptEdits', '--tools', 'Read,Glob,Grep,Edit,Write'],
  commands: ['--permission-mode', 'acceptEdits', '--tools', 'Read,Glob,Grep,Edit,Write,Bash,WebFetch,WebSearch'],
  full: ['--dangerously-skip-permissions', '--tools', 'default'],
}[level]);
/** With `sites`, its web tool opens only those, and it cannot search. Commands are not held back by this. */
export const claudeAllowed = (level, sites = []) => (level !== 'commands' ? [] : sites.length ? ['Bash', ...sites.map((s) => `WebFetch(domain:${s})`)] : ['Bash', 'WebFetch', 'WebSearch']);
export const codexWords = (level) => ({
  safe: ['-s', 'workspace-write'],
  commands: ['-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true'],
  full: ['--dangerously-bypass-approvals-and-sandbox'],
}[level]);
