import fs from 'node:fs';
import path from 'node:path';
import { run } from './proc.mjs';
import { missingKey } from './config.mjs';
import { identityEnv } from './git.mjs';
import { claudeAllowed, claudeWords, codexWords, levelOf } from './permissions.mjs';
import { runInSandbox } from './sandbox.mjs';

const HOOK = path.join(import.meta.dirname, 'git-hook.mjs');
const COMMIT_TOOL = path.join(import.meta.dirname, 'commit-tool.mjs');

/** When started from inside a Claude Code session, drop that session's private settings. */
export function agentEnv(source = process.env) {
  if (!source.CLAUDECODE) return { ...source };
  return Object.fromEntries(Object.entries(source)
    .filter(([k]) => k === 'CLAUDE_CONFIG_DIR' || !/^(CLAUDE|ANTHROPIC_BASE_URL$)/i.test(k)));
}

const clip = (s, n = 4000) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}\n(cut short)` : t; };
const lines = (s, mark) => String(s ?? '').replace(/\n$/, '').split('\n').map((l) => mark + l).join('\n');

/** "C:\...\powershell.exe" -Command "npm test"  ->  npm test */
export function plainCommand(command) {
  const m = String(command).match(/^"?[^"]*?(?:powershell|pwsh|bash|sh|cmd)(?:\.exe)?"?\s+(?:-NoProfile\s+)?(?:-Command|-lc|-c|\/c)\s+([\s\S]*)$/i);
  if (!m) return String(command);
  const inner = m[1].trim();
  const quoted = inner.match(/^(["'])([\s\S]*)\1$/);
  return (quoted ? quoted[2] : inner).replace(/\\"/g, '"');
}

const argOf = (input, ...names) => { for (const n of names) if (typeof input?.[n] === 'string') return input[n]; return ''; };
/** What a tool call of any program is about, judged by the tool's name and input. */
function describeTool(name, input, rel) {
  const n = String(name).toLowerCase(), file = argOf(input, 'file_path', 'filePath', 'path', 'absolute_path', 'filename', 'file');
  const command = argOf(input, 'command', 'cmd', 'script');
  if (command || /bash|shell|exec|terminal|run_command/.test(n)) return { kind: 'command', text: clip(command || name, 1500) };
  if (/write|edit|replace|patch|create/.test(n)) {
    const before = argOf(input, 'old_string', 'oldString'), after = argOf(input, 'new_string', 'newString', 'content');
    return { kind: 'edit', text: file ? rel(file) : name, detail: after || before ? clip([before && lines(before, '-'), after && lines(after, '+')].filter(Boolean).join('\n')) : undefined };
  }
  if (/grep|glob|search|find/.test(n)) return { kind: 'search', text: argOf(input, 'pattern', 'query', 'regex', 'glob') || file || name };
  if (/read|view|open|list|ls|cat/.test(n)) return { kind: 'read', text: file ? rel(file) : name };
  return null;
}

/**
 * Reads the output of any other program: JSON lines in the shapes that agents commonly print, or plain text.
 * `text()` returns its last answer.
 */
export function makeLooseReader({ cwd, act, hideJson }) {
  const rel = (p) => { const r = path.relative(cwd, path.resolve(cwd, String(p))); return (r && !r.startsWith('..') ? r : String(p)).replace(/\\/g, '/'); };
  const open = new Map();
  let last = '', part = '', plain = [], error, usage;
  const count = (input, output, cached = 0) => { if (input || output) usage = { input: (usage?.input ?? 0) + (input ?? 0), output: (usage?.output ?? 0) + (output ?? 0), cached: (usage?.cached ?? 0) + cached }; };
  const say = (t) => { const x = String(t ?? '').trim(); if (!x) return; last = x; if (!(hideJson && /^[{`]/.test(x))) act({ kind: 'say', text: clip(x) }); };
  const flush = () => { const t = part || plain.join('\n'); part = ''; plain = []; say(t); };
  const tool = (id, name, input) => {
    let i = input;
    if (typeof i === 'string') try { i = JSON.parse(i); } catch { i = { command: i }; }
    const d = describeTool(name, i, rel);
    if (!d) return;
    if (d.kind === 'command' && id) { open.set(id, d); act({ ...d, id, state: 'running', exit: null }); } else act(d.kind === 'command' ? { ...d, state: 'done', exit: 0 } : d);
  };
  const result = (id, output, failed) => {
    const d = open.get(id), text = typeof output === 'string' ? output : Array.isArray(output) ? output.map((c) => c.text ?? '').join('\n') : '';
    if (d) { open.delete(id); act({ ...d, id, state: 'done', exit: failed ? 1 : 0, detail: clip(text.trim()) }); } else if (failed) act({ kind: 'problem', text: clip(text, 600) });
  };
  const line = (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { m = null; }
    if (!m || typeof m !== 'object') { if (raw.trim()) plain.push(raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trimEnd()); else flush(); return; }
    if (m.part?.tokens) { const k = m.part.tokens; count((k.input ?? 0) + (k.cache?.read ?? 0) + (k.cache?.write ?? 0), (k.output ?? 0) + (k.reasoning ?? 0), k.cache?.read); }
    if (m.type === 'result') { const k = m.stats ?? m.usage ?? {}; count((k.input_tokens ?? 0) + (m.usage ? (k.cache_read_input_tokens ?? 0) + (k.cache_creation_input_tokens ?? 0) : 0), k.output_tokens, k.cached ?? k.cache_read_input_tokens); }
    // Text that arrives in pieces belongs together until something else happens.
    if (m.type === 'message' && m.role === 'assistant' && m.delta) { part += m.content ?? ''; return; }
    flush();
    const blocks = Array.isArray(m.message?.content) ? m.message.content : Array.isArray(m.content) ? m.content : [];
    if (m.role === 'assistant' || m.type === 'assistant' || (m.type === 'message' && m.role === 'assistant')) {
      if (typeof m.content === 'string') say(m.content);
      for (const b of blocks) if (b.type === 'text') say(b.text); else if (b.type === 'tool_use') tool(b.id, b.name, b.input);
      for (const c of m.tool_calls ?? []) tool(c.id, c.function?.name ?? c.name, c.function?.arguments ?? c.arguments);
    } else if (m.role === 'tool') result(m.tool_call_id, m.content, m.is_error);
    else if (m.type === 'user') for (const b of blocks) { if (b.type === 'tool_result') result(b.tool_use_id, b.content, b.is_error); }
    else if (m.type === 'text') say(m.part?.text ?? m.text);
    else if (m.type === 'tool_use') {
      const p = m.part, id = p?.callID ?? m.tool_id ?? m.id;
      tool(id, p?.tool ?? m.tool_name ?? m.name, p?.state?.input ?? m.parameters ?? m.input);
      if (p?.state && p.state.status !== 'running') result(id, p.state.output ?? p.state.error, p.state.status === 'error');
    } else if (m.type === 'tool_result') result(m.tool_id ?? m.tool_use_id, m.output ?? m.content, m.status === 'error' || m.is_error);
    else if (m.type === 'result') { if (typeof m.result === 'string' && m.result.trim()) last = m.result.trim(); if (m.is_error || m.status === 'error') error = m.error?.message ?? m.result ?? 'it reported an error'; }
    else if (m.type === 'error') {
      const text = m.error?.data?.message ?? m.error?.message ?? m.message ?? 'it reported an error';
      error ??= text; // the first one is the cause, and later ones only say that something went wrong
      act({ kind: 'problem', text: clip(text, 600) });
    }
  };
  return { line, text: () => { flush(); return last; }, error: () => error, usage: () => usage };
}

/** The JSON object inside an answer that may have other words around it. */
export function jsonIn(text) {
  const t = String(text), tries = [t, ...[...t.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]).reverse(), t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)];
  for (const x of tries) try { const v = JSON.parse(x); if (v && typeof v === 'object') return v; } catch { /* the next one */ }
  return undefined;
}

/**
 * Turn one line of an agent's output into things a person can follow:
 * { kind: say | read | search | edit | command | problem, text, detail?, id?, state?, exit? }
 * `committed` is called when the agent's commit tool has finished.
 */
export function makeReader(engine, { cwd, act, committed, hideJson }) {
  const rel = (p) => { const r = path.relative(cwd, path.resolve(cwd, String(p ?? ''))); return (r && !r.startsWith('..') ? r : String(p ?? '')).replace(/\\/g, '/'); };
  const commits = new Set(), shell = new Map(); // running commands of Claude: id -> what was typed
  const say = (text) => { const t = String(text ?? '').trim(); if (t && !(hideJson && t.startsWith('{'))) act({ kind: 'say', text: clip(t) }); };

  /** Claude's own notes about a refused or missed step are written for Claude. Say in a few words what matters to a person. */
  const problem = (raw) => {
    const text = String(raw ?? ''), refused = text.match(/requested permissions? to (.+?)(?:, but|\.\s|\n|$)/i)?.[1];
    if (refused || /Permission for this tool use was denied/i.test(text)) act({ kind: 'problem', text: `Not allowed here: ${refused ?? 'this step'}. It goes on without it.` });
    // Looking for a file that is not there, or trying an edit again, is ordinary work.
    else if (!/does not exist|String to replace not found|has not been read yet|modified since read|No files found/i.test(text)) act({ kind: 'problem', text: clip(text, 600) });
  };
  const claude = (m) => {
    const blocks = Array.isArray(m.message?.content) ? m.message.content : [];
    for (const b of blocks) {
      if (m.type === 'assistant' && b.type === 'text') say(b.text);
      else if (m.type === 'assistant' && b.type === 'thinking') say(b.thinking);
      else if (m.type === 'assistant' && b.type === 'tool_use') {
        const i = b.input ?? {};
        if (b.name === 'Read') act({ kind: 'read', text: rel(i.file_path) });
        else if (b.name === 'Glob' || b.name === 'Grep') act({ kind: 'search', text: `${i.pattern ?? ''}${i.path ? ` in ${rel(i.path)}` : i.glob ? ` in ${i.glob}` : ''}` });
        else if (b.name === 'Edit') act({ kind: 'edit', text: rel(i.file_path), detail: clip(`${lines(i.old_string, '-')}\n${lines(i.new_string, '+')}`) });
        else if (b.name === 'Write') act({ kind: 'edit', text: rel(i.file_path), detail: clip(lines(i.content, '+')) });
        else if (b.name === 'Bash' || b.name === 'PowerShell') { const text = clip(i.command, 1500); shell.set(b.id, text); act({ kind: 'command', id: b.id, text, state: 'running', exit: null }); }
        else if (b.name === 'mcp__work__commit') commits.add(b.id);
      } else if (m.type === 'user' && b.type === 'tool_result') {
        if (commits.has(b.tool_use_id)) committed();
        else {
          const said = typeof b.content === 'string' ? b.content : (b.content ?? []).map((c) => c.text ?? '').join('\n'), typed = shell.get(b.tool_use_id);
          if (typed !== undefined) { shell.delete(b.tool_use_id); act({ kind: 'command', id: b.tool_use_id, text: typed, state: 'done', exit: b.is_error ? 1 : 0, detail: clip(said.trim()) }); }
          if (b.is_error && (typed === undefined || /requested permissions? to|Permission for this tool use was denied/i.test(said))) problem(said);
        }
      }
    }
  };
  const codex = (m) => {
    const i = m.item;
    if (m.type === 'turn.failed' || m.type === 'error') act({ kind: 'problem', text: clip(m.error?.message ?? m.message, 600) });
    if (!i) return;
    const done = m.type === 'item.completed';
    if (i.type === 'command_execution') act({ kind: 'command', id: i.id, text: clip(plainCommand(i.command), 1500), state: done ? 'done' : 'running', exit: i.exit_code ?? null, detail: clip(i.aggregated_output?.trim()) });
    else if (!done) return;
    else if (i.type === 'agent_message') say(i.text);
    else if (i.type === 'file_change') for (const c of i.changes ?? []) act({ kind: 'edit', text: rel(c.path) });
    else if (i.type === 'web_search') act({ kind: 'search', text: String(i.query ?? '') });
    else if (i.type === 'mcp_tool_call' && i.tool === 'commit') committed();
  };
  return (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    (engine === 'claude' ? claude : codex)(m);
  };
}

/**
 * Ask one agent to do one thing.
 * With `tree` it may edit that copy and commit to it; otherwise it can only read.
 * With a schema, `data` holds the parsed JSON answer.
 */
export async function callAgent(def, { command, author, cwd, prompt, tree, inbox, locked = [], files = [], readable = [], schema, model, effort, env: accountEnv, timeoutMs, idleMs, workDir, name, act = () => {}, committed = () => {}, spending = () => {}, signal }) {
  const [file, ...prefix] = command;
  const logFile = path.join(workDir, `${name}.log`);
  const env = { ...(accountEnv ?? agentEnv()) };
  const { engine } = def, level = levelOf(def);
  if (engine === 'command') {
    const first = await callOther();
    // Some programs stop early when something is refused. An unusable answer gets one more try.
    return schema && !first.ok && !first.limit && /requested format/.test(first.error) ? callOther() : first;
  }
  const seen = new Map(); // answer id -> its tokens so far
  const read = makeReader(engine, { cwd, act, committed, hideJson: Boolean(schema) });
  let resetsAt, blocked = false, complaint, usage;
  const onLine = (line) => {
    read(line);
    if (engine === 'claude' && line.includes('"usage"')) try {
      const m = JSON.parse(line), u = m.type === 'assistant' && m.message?.usage;
      if (u) { seen.set(m.message.id, (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0)); spending([...seen.values()].reduce((a, b) => a + b, 0)); }
    } catch { /* not a message */ }
    if (!/rate_limit_event|"error"|turn\.(failed|completed)/.test(line)) return;
    try {
      const m = JSON.parse(line);
      if (m.type === 'turn.completed' && m.usage) usage = { input: (usage?.input ?? 0) + (m.usage.input_tokens ?? 0), output: (usage?.output ?? 0) + (m.usage.output_tokens ?? 0), cached: (usage?.cached ?? 0) + (m.usage.cached_input_tokens ?? 0) };
      const limit = m.type === 'rate_limit_event' && m.rate_limit_info;
      if (limit?.status === 'rejected') { blocked = true; resetsAt = limit.resetsAt * 1000; }
      if (m.type === 'turn.failed' || m.type === 'error') complaint = m.error?.message ?? m.message ?? complaint;
    } catch { /* not a message */ }
  };
  let tool;
  if (tree) {
    const settings = path.join(workDir, `${name}.tool.json`);
    fs.writeFileSync(settings, JSON.stringify({ tree, author, inbox, locked }));
    tool = { command: process.execPath, args: [COMMIT_TOOL, settings] };
  }
  let r, text = '', data, error;

  if (engine === 'claude') {
    // Normally no shell access: Claude has no operating-system sandbox on Windows.
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config',
      '--setting-sources', 'user', '--permission-prompts', 'none',
      ...(tree ? claudeWords(level) : ['--permission-mode', 'default', '--tools', 'Read,Glob,Grep'])];
    if (tool) args.push('--mcp-config', JSON.stringify({ mcpServers: { work: tool } }), '--allowedTools', 'mcp__work__commit', ...claudeAllowed(level, def.sites));
    // Skills live outside the project: reading them is allowed, changing them is not.
    if (readable.length) args.push('--settings', JSON.stringify({ permissions: { allow: readable.map((d) => `Read(/${path.resolve(d).replace(/^([A-Za-z]):/, (_, l) => `/${l.toLowerCase()}`).replaceAll('\\', '/')}/**)`) } }));
    if (schema) args.push('--json-schema', JSON.stringify(schema));
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    r = await run(file, [...prefix, ...args], { cwd, env, input: prompt, timeoutMs, idleMs, logFile, onLine, signal });
    let reply;
    for (const line of r.stdout.split('\n')) try { const m = JSON.parse(line); if (m.type === 'result') reply = m; } catch { /* not a message */ }
    text = reply?.result ?? '';
    data = reply?.structured_output;
    const u = reply?.usage;
    if (u) usage = { input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0), output: u.output_tokens ?? 0, cached: u.cache_read_input_tokens ?? 0 };
    if (!reply) error = 'Claude gave no final answer';
    else if (reply.is_error) error = text || 'Claude reported an error';
    // A refused request can also arrive as an ordinary answer.
    else if (reply.stop_reason === 'refusal' || (/^API Error\b/.test(text) && FLAGGED.test(text))) error = `the safety check of the service refused this${text ? `: ${text}` : ''}`;
  } else {
    const answerFile = path.join(workDir, `${name}.answer.txt`);
    fs.rmSync(answerFile, { force: true }); // from an earlier try
    // Codex may write to its temp folder, so give it a private one instead of the real one.
    const tmp = path.join(workDir, `${name}.tmp`);
    fs.mkdirSync(tmp, { recursive: true });
    // npm needs a cache it may write to.
    Object.assign(env, { TEMP: tmp, TMP: tmp, TMPDIR: tmp, npm_config_cache: path.join(tmp, 'npm') });
    const args = ['exec', '-C', cwd, ...(tree ? codexWords(level) : ['-s', 'read-only']), '--ephemeral', '--skip-git-repo-check',
      '--ignore-user-config', ...files.filter((f) => f.image).map((f) => `--image=${f.path}`), '-c', 'sandbox_workspace_write.exclude_slash_tmp=true', '--json', '-o', answerFile];
    if (process.platform === 'win32') args.push('-c', 'windows.sandbox="unelevated"');
    if (tool) {
      args.push('-c', `mcp_servers.work.command=${JSON.stringify(tool.command)}`, '-c', `mcp_servers.work.args=${JSON.stringify(tool.args)}`,
        '-c', 'mcp_servers.work.default_tools_approval_mode="approve"');
    }
    if (schema) {
      const schemaFile = path.join(workDir, `${name}.schema.json`);
      fs.writeFileSync(schemaFile, JSON.stringify(schema));
      args.push('--output-schema', schemaFile);
    }
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
    r = await run(file, [...prefix, ...args, '-'], { cwd, env, input: prompt, timeoutMs, idleMs, logFile, onLine, signal });
    if (fs.existsSync(answerFile)) text = fs.readFileSync(answerFile, 'utf8');
    if (schema) try { data = JSON.parse(text); } catch { /* reported below */ }
    if (!text) error = complaint ?? 'Codex gave no final answer';
  }

  const cause = String(error ?? complaint ?? r.stderr);
  if (r.stopped) error = 'stopped';
  else if (r.timedOut) error = late(r);
  else if (r.code !== 0) error = `exited with code ${r.code}: ${cause.trim().slice(-400)}`;
  else if (!error && schema && !data) error = 'the reply did not match the requested format';
  // Used up the plan's allowance: the caller can pause instead of failing.
  return { ok: !error, error, limit: isLimit(error, r, blocked), flagged: isFlagged(error, r, cause), timedOut: r.timedOut, resetsAt, text, data, usage, ms: r.ms, logFile };

  /** Any other program: started with the words from its settings, and it makes its own commits. */
  async function callOther() {
    const reader = makeLooseReader({ cwd, act, hideJson: Boolean(schema) });
    const words = schema ? `${prompt}\n\nYou can only read here. Never run a shell command, not even ls or git, because that ends your work at once: use only your tools for reading and searching files.\nAnswer with one JSON object and nothing else. It must match this schema:\n${JSON.stringify(schema)}` : prompt;
    const promptFile = path.join(workDir, `${name}.prompt.md`);
    fs.writeFileSync(promptFile, words);
    const base = (tree ? def.args : def.readArgs ?? def.args) ?? [];
    const usesFile = base.some((a) => /\{prompt(File)?\}/.test(a));
    const raw = [...base, ...(model ? def.modelArgs ?? [] : []), ...(effort ? def.effortArgs ?? [] : [])].map((a) => a.replaceAll('{model}', model ?? '').replaceAll('{effort}', effort ?? ''));
    const args = raw.map((a) => a.replaceAll('{promptFile}', promptFile).replaceAll('{folder}', cwd).replaceAll('{prompt}', () => words));
    if (tree && !def.sandbox) {
      const hooks = path.join(workDir, 'hooks');
      fs.mkdirSync(hooks, { recursive: true });
      for (const stage of ['commit-msg', 'post-commit']) fs.writeFileSync(path.join(hooks, stage), `#!/bin/sh\nexec "$ORCH_NODE" "$ORCH_HOOK" ${stage} "$1"\n`, { mode: 0o755 });
      const slash = (p) => p.replaceAll('\\', '/');
      Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: slash(hooks), ORCH_NODE: slash(process.execPath), ORCH_HOOK: slash(HOOK), ORCH_INBOX: inbox ?? path.join(workDir, `${name}.inbox`) });
      if (author) Object.assign(env, { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email });
    }
    // It has no way to tell when it commits, so look now and then.
    const timer = tree && !def.sandbox && setInterval(committed, 3000);
    const r = def.sandbox ? await runInSandbox(def, { args: raw, words, usesFile, cwd, tree, readable, workDir, name, inbox, committed, identity: tree ? await identityEnv(tree.dir, author) : {}, env: Object.fromEntries(Object.keys(def.env ?? {}).map((k) => [k, env[k] ?? ''])), timeoutMs, idleMs, logFile, onLine: (l) => { reader.line(l); const u = reader.usage(); if (u) spending(u.input + u.output); }, signal }) : await run(file, [...prefix, ...args], { cwd, env, input: usesFile ? '' : words, timeoutMs, idleMs, logFile, onLine: (l) => { reader.line(l); const u = reader.usage(); if (u) spending(u.input + u.output); }, signal });
    clearInterval(timer);
    const tail = r.stdout.split('\n').at(-1);
    if (tail) reader.line(tail);
    const text = reader.text(), data = schema ? jsonIn(text) : undefined;
    let error = reader.error();
    const cause = String(error ?? r.stderr);
    if (r.stopped) error = 'stopped';
    else if (r.timedOut) error = late(r);
    else if (r.code !== 0) error = `exited with code ${r.code}: ${(error ?? (r.stderr.trim() || text)).trim().slice(-400)}`;
    else if (!error && schema && !data) error = 'the reply did not match the requested format';
    else if (!error && !text && !tree) error = `${def.name} gave no answer`;
    return { ok: !error, error, limit: isLimit(error, r), flagged: isFlagged(error, r, cause), timedOut: r.timedOut, text, data, usage: reader.usage(), ms: r.ms, logFile };
  }
}
const minutes = (ms) => (ms < 90000 ? `${Math.round(ms / 1000)} seconds` : `${Math.round(ms / 60000)} minutes`);
const late = (r) => (r.idle ? `timed out: it gave no sign of life, ${minutes(r.ms)} after it started` : `timed out after ${minutes(r.ms)}`);
const isLimit = (error, r, blocked = false) => Boolean(error) && !r.stopped && !r.timedOut && (blocked || /(usage|session|weekly|5-hour|rate) limit|hit your .{0,20}limit|out of .{0,20}usage|quota|insufficient balance/i.test(error));

/** How the services say that their safety check refused the work. Only compared with their errors, never with what an agent says. */
const FLAGGED = /\bflagged (?:for|as|by)\b|violat\w* (?:of )?(?:our|the|\w+['\u2019]s)? ?(?:usage|content|acceptable use) polic|content[ _](?:management )?policy|content[ _]filter|content exists risk|data_inspection_failed|prohibited_content|stop_reason\W+refusal|safety check of the service refused/i;
const isFlagged = (error, r, cause) => Boolean(error) && !r.stopped && !r.timedOut && FLAGGED.test(cause);

/** Whether an agent can be used now. Programs without a known check are taken at their word. */
export async function loginStatus(def, command, env = agentEnv()) {
  if (missingKey(def)) return false;
  if (def.key || def.engine === 'command') return true;
  const [file, ...prefix] = command;
  const args = def.engine === 'claude' ? ['auth', 'status'] : ['login', 'status'];
  return (await run(file, [...prefix, ...args], { env, timeoutMs: 30000 })).code === 0;
}
