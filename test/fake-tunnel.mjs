// Stands in for cloudflared: prints an address like it does, on stderr. FAKE_TUNNEL=dies|silent changes that.
import fs from 'node:fs';
const url = process.argv[process.argv.indexOf('--url') + 1];
if (process.env.FAKE_TUNNEL_LOG) fs.appendFileSync(process.env.FAKE_TUNNEL_LOG, `${process.pid} ${url}\n`);
if (process.env.FAKE_TUNNEL === 'dies') { console.error('2026-12-27T10:00:00Z ERR failed to request quick Tunnel'); process.exit(1); }
console.error('2026-12-27T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com... https://api.trycloudflare.com');
if (process.env.FAKE_TUNNEL !== 'silent') console.error('2026-12-27T10:00:01Z INF |  https://four-random-test-words.trycloudflare.com                                        |');
if (process.env.FAKE_TUNNEL !== 'silent') console.error('2026-12-27T10:00:02Z INF Registered tunnel connection connIndex=0');
setInterval(() => {}, 1000);
