// The code is behind the #, which browsers never send along with the address.
const code = location.hash.match(/^#([\w-]{32})$/)?.[1], text = document.getElementById('text');
if (code) history.replaceState(null, '', '/'); // it should not stay in the history
if (code) {
  text.textContent = 'Logging in';
  try {
    const res = await fetch('/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
    if (res.ok) location.reload(); else text.textContent = (await res.json()).error;
  } catch { text.textContent = 'There is no connection to your computer. Try again in a moment.'; }
}
