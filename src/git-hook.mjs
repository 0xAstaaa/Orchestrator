// Runs inside git for agents that make their own commits: keeps credit lines out, and hands over the user's messages.
import fs from 'node:fs';
import { cleanMessage } from './git.mjs';
import { takeMessages } from './inbox.mjs';

const [stage, file] = process.argv.slice(2);
if (stage === 'commit-msg') fs.writeFileSync(file, `${cleanMessage(fs.readFileSync(file, 'utf8'))}\n`);
else {
  const text = takeMessages(process.env.ORCH_INBOX);
  if (text) console.log(text);
}
