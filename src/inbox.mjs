import fs from 'node:fs';

/** Messages from the user that wait for an agent. Moving the file first means none is lost or read twice. */
export function takeMessages(inbox) {
  const taken = `${inbox}.taken`;
  try { fs.renameSync(inbox, taken); } catch { return ''; }
  const texts = fs.readFileSync(taken, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return `The user sent you this message. Follow it, also where it differs from your instructions:\n${texts.map((t) => `- ${t}`).join('\n')}`;
}
