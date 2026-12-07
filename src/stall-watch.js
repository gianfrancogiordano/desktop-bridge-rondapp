/**
 * Watches the main thread: a timer that fires late means something blocked it (a synchronous call, a driver).
 * While blocked the bridge answers nothing — fiscal reads look slow and pings fail ("no hay bridge"). Each stall
 * goes to the log with what was running, so the cause shows up there (Opa, 2026-12-06: S1 tardó 22 s en un intento).
 *
 * A synchronous call starts and ends INSIDE the stall, so by the time the late timer fires it is no longer running
 * (Opa, 2026-12-07: every stall said "en curso: nada"). Operations that ended slow are kept for a moment and the
 * stall names them as "terminó". Time is monotonic: a wall-clock jump (Windows syncing the clock at boot) is not a stall.
 */
const logger = require('./logger');

const running = new Map();
/** Slow operations that just ended: { label, ms, endedAt } */
let recent = [];
let seq = 0;
/** An operation this slow is kept to explain a stall (set by start) */
let slowMs = 500;

const nowMs = () => Number(process.hrtime.bigint() / 1000000n);

/** Marks `label` as running until the returned function is called */
function begin(label) {
  const id = ++seq;
  const at = nowMs();
  running.set(id, { label, at });
  return () => {
    if (!running.delete(id)) return;
    const endedAt = nowMs();
    if (endedAt - at >= slowMs) recent.push({ label, ms: endedAt - at, endedAt });
  };
}

function describe(now, since) {
  const parts = [...running.values()].map((r) => `${r.label} (${now - r.at} ms)`);
  // Ended while the thread was blocked (or right before): the likely culprit of a synchronous stall
  for (const r of recent) if (r.endedAt >= since) parts.push(`terminó: ${r.label} (${r.ms} ms)`);
  return parts.length ? parts.join(', ') : 'nada';
}

/** Starts the watchdog. Returns the timer (tests stop it with clearInterval). */
function start({ everyMs = 250, warnMs = 500, log = logger } = {}) {
  slowMs = warnMs;
  let last = nowMs();
  const timer = setInterval(() => {
    const now = nowMs();
    const lag = now - last - everyMs;
    if (lag >= warnMs) log.warn(`[bridge] hilo principal trabado ${lag} ms (en curso: ${describe(now, last)})`);
    last = now;
    recent = recent.filter((r) => r.endedAt >= now); // explained (or not related): forget them
  }, everyMs);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = { begin, start };
