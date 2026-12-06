/**
 * Watches the main thread: a timer that fires late means something blocked it (a synchronous call, a driver).
 * While blocked the bridge answers nothing — fiscal reads look slow and pings fail ("no hay bridge"). Each stall
 * goes to the log with what was running, so the cause shows up there (Opa, 2026-12-06: S1 tardó 22 s en un intento).
 */
const logger = require('./logger');

const running = new Map();
let seq = 0;

/** Marks `label` as running until the returned function is called */
function begin(label) {
  const id = ++seq;
  running.set(id, { label, at: Date.now() });
  return () => running.delete(id);
}

function describe(now) {
  if (!running.size) return 'nada';
  return [...running.values()].map((r) => `${r.label} (${now - r.at} ms)`).join(', ');
}

/** Starts the watchdog. Returns the timer (tests stop it with clearInterval). */
function start({ everyMs = 250, warnMs = 500, log = logger } = {}) {
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    const lag = now - last - everyMs;
    last = now;
    if (lag >= warnMs) log.warn(`[bridge] hilo principal trabado ${lag} ms (en curso: ${describe(now)})`);
  }, everyMs);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = { begin, start };
