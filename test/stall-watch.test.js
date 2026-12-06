const test = require('node:test');
const assert = require('node:assert/strict');
const stallWatch = require('../src/stall-watch');

test('stall-watch: un bloqueo del hilo principal va al log con lo que estaba en curso', async () => {
  const warns = [];
  const timer = stallWatch.start({ everyMs: 20, warnMs: 150, log: { warn: (m) => warns.push(m) } });
  const end = stallWatch.begin('FISCAL_STATUS COM3');
  await new Promise((r) => setTimeout(r, 30));
  const until = Date.now() + 300;
  while (Date.now() < until) { /* bloquea el hilo como una llamada síncrona lenta */ }
  await new Promise((r) => setTimeout(r, 60));
  end();
  clearInterval(timer);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /hilo principal trabado \d+ ms \(en curso: FISCAL_STATUS COM3 \(\d+ ms\)\)/);
});

test('stall-watch: sin bloqueos no escribe nada', async () => {
  const warns = [];
  const timer = stallWatch.start({ everyMs: 20, warnMs: 150, log: { warn: (m) => warns.push(m) } });
  await new Promise((r) => setTimeout(r, 120));
  clearInterval(timer);
  assert.equal(warns.length, 0);
});
