// A tiny MCP server with one tool: save the agent's work so far as a described git commit.
// It runs outside the agent's sandbox, but can only commit the one copy named in its settings file.
import fs from 'node:fs';
import readline from 'node:readline';
import { checkLink, commitAll } from './git.mjs';
import { takeMessages } from './inbox.mjs';
import { restoreLocked } from './rules.mjs';

const { tree, author, inbox, locked } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const send = (id, body) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
const tool = {
  name: 'commit',
  description: 'Save everything you have changed so far as one git commit. Call it after each finished step.',
  inputSchema: {
    type: 'object',
    properties: {
      subject: { type: 'string', description: 'What this step does, in under 70 characters, e.g. "Add dark mode toggle"' },
      description: { type: 'string', description: 'One to three plain sentences: what changed and why' },
    },
    required: ['subject', 'description'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
};

let queue = Promise.resolve();
async function handle(m) {
  if (m.id === undefined) return; // a notification needs no answer
  if (m.method === 'initialize') return send(m.id, { result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'work', version: '1.0.0' } } });
  if (m.method === 'ping') return send(m.id, { result: {} });
  if (m.method === 'tools/list') return send(m.id, { result: { tools: [tool] } });
  if (m.method !== 'tools/call') return send(m.id, { error: { code: -32601, message: 'Unknown method' } });
  const say = (text, isError = false) => send(m.id, { result: { content: [{ type: 'text', text }], isError } });
  try {
    const subject = String(m.params.arguments?.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!subject) return say('Give the commit a subject.', true);
    checkLink(tree);
    const back = await restoreLocked(tree.dir, locked);
    const hash = await commitAll(tree, `${subject}\n\n${String(m.params.arguments.description ?? '').trim()}`, author);
    const message = inbox ? takeMessages(inbox) : '';
    say((hash ? `Committed as ${hash.slice(0, 8)}.` : 'There was nothing new to commit.') + (back.length ? `\nThe rules of this project do not allow changes to ${back.join(', ')}, so they were put back as they were.` : '') + (message && `\n\n${message}`));
  } catch (e) { say(e.message, true); }
}
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  queue = queue.then(() => handle(m));
});
