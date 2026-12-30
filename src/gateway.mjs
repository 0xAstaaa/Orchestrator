/**
 * Hears which buttons were pressed in Discord. A bot keeps one connection open for that, so no address on the internet is needed.
 * It asks for no other events: it cannot read what people write.
 * `onPress(interaction)` gets each press. `onState(problem, final)` hears when the connection is lost for good or works again.
 */
export function openGateway({ token, onPress, onState = () => {}, socket = (url) => new WebSocket(url), url = 'wss://gateway.discord.gg/?v=10&encoding=json', retryMs = 5000 }) {
  let ws, beat, seq = null, session = null, again = null, heard = true, closed = false, retry, tries = 0;
  const FINAL = { 4004: 'Discord does not accept the token of the bot. Copy it again.', 4013: 'Discord refused the bot.', 4014: 'Discord refused the bot.' };
  const say = (op, d) => { try { ws.send(JSON.stringify({ op, d })); } catch { /* it is closing */ } };
  const open = () => {
    if (closed) return;
    const mine = ws = socket(session && again ? `${again}/?v=10&encoding=json` : url);
    heard = true;
    mine.onmessage = ({ data }) => {
      if (mine !== ws) return;
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (m.s) seq = m.s;
      if (m.op === 10) {
        clearInterval(beat);
        beat = setInterval(() => { if (!heard) { mine.close(4000); return; } heard = false; say(1, seq); }, m.d.heartbeat_interval);
        beat.unref?.();
        if (session) say(6, { token, session_id: session, seq }); else say(2, { token, intents: 0, properties: { os: process.platform, browser: 'orchestrator', device: 'orchestrator' } });
      } else if (m.op === 11) heard = true;
      else if (m.op === 1) say(1, seq);
      else if (m.op === 7) mine.close(4000);
      else if (m.op === 9) { if (!m.d) session = null; mine.close(4000); } else if (m.op === 0) {
        if (m.t === 'READY') { session = m.d.session_id; again = m.d.resume_gateway_url; }
        if (m.t === 'READY' || m.t === 'RESUMED') { tries = 0; onState(undefined); }
        if (m.t === 'INTERACTION_CREATE') onPress(m.d);
      }
    };
    mine.onerror = () => { /* onclose follows */ };
    mine.onclose = ({ code }) => {
      if (mine !== ws) return;
      clearInterval(beat);
      if (closed) return;
      if (FINAL[code]) { closed = true; onState(FINAL[code], true); return; }
      if ([4007, 4009].includes(code)) session = null;
      if (++tries > 2) onState('The connection for the buttons is lost. It is tried again.');
      retry = setTimeout(open, Math.min(300000, retryMs * 2 ** Math.min(tries - 1, 6)));
      retry.unref?.();
    };
  };
  open();
  return { close() { closed = true; clearInterval(beat); clearTimeout(retry); try { ws.close(1000); } catch { /* never opened */ } } };
}
