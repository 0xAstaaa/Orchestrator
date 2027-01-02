// Stands in for the GitHub program. Nothing leaves this computer.
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, `${JSON.stringify(args)}\n`);
const EMPTY_GQL = '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]},"comments":{"nodes":[]}}}}}';
if (args[0] === 'pr' && args[1] === 'create') { fs.appendFileSync(process.env.FAKE_GH_LOG, fs.readFileSync(0, 'utf8')); console.log('https://github.com/me/x/pull/1'); }
else if (args[0] === 'pr' && args[1] === 'list') console.log(process.env.FAKE_GH_PRS ?? '[]');
else if (args[0] === 'issue') console.log(JSON.stringify([{ number: 12, title: 'It crashes', body: 'When I click save.', url: 'https://github.com/me/x/issues/12', author: { login: 'someone' }, labels: [{ name: 'bug' }] }]));
else if (args[0] === 'api' && args[1] === 'graphql') console.log(process.env.FAKE_GH_GQL ?? EMPTY_GQL);
else if (args[0] === 'api') console.log(process.env.FAKE_GH_COMMENTS ?? '[]'); // issue or pull-request REST comments
else if (args[0] === 'run' && args[1] === 'list') console.log(process.env.FAKE_GH_RUNS ?? '[]');
else if (args[0] === 'run' && args[1] === 'view') console.log(['test (linux)\tRun npm test\t2026-12-27T10:00:00.123Z ok 1', 'test (linux)\tRun npm test\t2026-12-27T10:00:01.123Z \u001b[31mnot ok 2 adds numbers\u001b[0m', 'test (linux)\tRun npm test\t2026-12-27T10:00:02.123Z ##[error]Process completed with exit code 1.'].join('\n'));
else if (args[0] === 'repo') { console.error('told to fail'); process.exit(1); }
