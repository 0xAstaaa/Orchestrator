/**
 * A quick look for what must not get into a project by accident: keys and passwords, well-known unsafe code, and new packages.
 * It only reads the lines that were added, runs here, and costs nothing.
 */
const KEYS = [
  [/-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/, 'a private key'], [/\bAKIA[0-9A-Z]{16}\b/, 'an Amazon key'], [/\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}/, 'a GitHub token'],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}/, 'an AI service key'], [/\b[sr]k_live_[0-9A-Za-z]{20,}/, 'a Stripe key'], [/\bxox[abprs]-[0-9A-Za-z-]{20,}/, 'a Slack token'], [/\bAIza[0-9A-Za-z_-]{35}\b/, 'a Google key'],
];
const NAMED = /(?:password|passwd|secret|api_?key|access_?key|auth_?token|access_?token)["']?\s*[:=]\s*(["'`])([^"'`\s]{10,200})\1/i;
const MADE_UP = /example|sample|placeholder|your|change|dummy|fake|test|demo|xxx|\*\*\*|123456|<|\$\{|\{\{|process\.env|localhost/i;
const SECRET_FILE = /(?:^|\/)(?:\.env(?:\.(?!example|sample|template|dist)[\w-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]+\.(?:pem|p12|pfx|keystore|jks))$/i;
const JS = /\.(?:[cm]?[jt]sx?|vue|svelte|html?)$/i, PY = /\.py$/i, CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|html?|py|php|rb|java|kt|cs|go|rs|sh|ps1)$/i;
const RISKS = [
  [JS, /(?<![\w.])eval\(|\bnew Function\(/, 'runs text as code'], [JS, /\.(?:innerHTML|outerHTML)\s*\+?=(?!=)(?!\s*["'][^"']*["'];?\s*$)|dangerouslySetInnerHTML|document\.write\(/, 'puts text into the page as HTML, so it must never come from a visitor'],
  [JS, /\bexec(?:Sync)?\(\s*(?:`[^`]*\$\{|["'][^"']*["']\s*\+)/, 'builds a command from text, which can let a visitor run their own'], [JS, /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED/, 'switches off the check of secure connections'],
  [PY, /\bshell\s*=\s*True|\bos\.system\(/, 'runs a command through the shell'], [PY, /\bpickle\.loads?\(|\byaml\.load\((?!.*Safe)/, 'loads data in a way that can run code'], [PY, /\bverify\s*=\s*False/, 'switches off the check of secure connections'], [PY, /(?<![\w.])(?:eval|exec)\(/, 'runs text as code'],
  [CODE, /["'`](?:SELECT\s.+\sFROM|INSERT\s+INTO|UPDATE\s.+\sSET|DELETE\s+FROM)\s[^;]*(?:\$\{|["']\s*(?:\+|\.|%)\s*\w|\{\w+\}["'])/i, 'builds a database command from text, which can let a visitor change it'],
  [CODE, /\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/, 'downloads a program and runs it unseen'],
];
const SKIP = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|composer\.lock|go\.sum|node_modules\/.*|vendor\/.*)$|\.min\.(?:js|css)$|\.(?:svg|map|snap)$/i;
const MOST = 40;

/** `diff` is the output of git diff. Returns [{ kind: 'key' | 'code' | 'package', file, line, text }]. A key itself is never repeated. */
export function quickScan(diff) {
  const found = [], seen = new Set();
  let file = '', n = 0, section = '', head = true;
  const add = (kind, text) => { const id = `${kind}${file}${text}`; if (seen.has(id)) return; seen.add(id); found.push({ kind, file, line: n, text }); };
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('diff --git ')) { file = ''; section = ''; head = true; continue; }
    if (head && raw.startsWith('+++ ')) {
      file = raw.slice(4).replace(/^"(.*)"$/, '$1').replace(/^b\//, '').trim();
      n = 1;
      if (file !== '/dev/null' && SECRET_FILE.test(file)) add('key', 'This kind of file usually holds passwords or keys, and should not be in a project.');
      continue;
    }
    const hunk = raw.match(/^@@ -\S+ \+(\d+)[^@]*@@(.*)/);
    if (hunk) { head = false; n = Number(hunk[1]); section = hunk[2]; continue; }
    if (head || raw[0] === '-' || raw[0] === '\\') continue;
    const line = raw.slice(1, 1001);
    const part = line.match(/^\s*(?:"(\w*[dD]ependencies)"\s*:|\[(.+)\]\s*$)/);
    if (part) section = part[1] ?? part[2]; else if (/^\s*\}/.test(line)) section = '';
    if (raw[0] === '+' && !SKIP.test(file)) {
      for (const [form, what] of KEYS) if (form.test(line)) add('key', `This line looks like it holds ${what}.`);
      const named = line.match(NAMED);
      if (named && !MADE_UP.test(named[2]) && /\d/.test(named[2]) && /[a-z]/i.test(named[2])) add('key', 'This line looks like it holds a password or a key.');
      if (!/^\s*(?:\/\/|#|\*|<!--)/.test(line)) for (const [files, form, what] of RISKS) if (files.test(file) && form.test(line)) add('code', `This ${what}.`);
      const pack = /(?:^|\/)package\.json$/.test(file) ? /dependencies/i.test(section) && line.match(/^\s*"([^"]+)"\s*:\s*"[^"]*"/)?.[1]
        : /(?:^|\/)requirements[^/]*\.txt$/.test(file) ? line.match(/^\s*([A-Za-z][\w.-]*)/)?.[1] : /(?:^|\/)Cargo\.toml$/.test(file) ? /dependencies/.test(section) && line.match(/^\s*([\w-]+)\s*=/)?.[1] : null;
      if (pack) add('package', pack);
    }
    if (raw[0] === '+' || raw[0] === ' ') n++;
  }
  // The worst first, so nothing important is cut off.
  const order = ['key', 'code', 'package'];
  return found.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind)).slice(0, MOST);
}
