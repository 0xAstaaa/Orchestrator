setInterval(() => postMessage(0), 4000); // page timers slow down in background tabs, a worker's do not
