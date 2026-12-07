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

test('stall-watch: una llamada síncrona que trabó el hilo y ya terminó se nombra como «terminó»', async () => {
  const warns = [];
  const timer = stallWatch.start({ everyMs: 20, warnMs: 150, log: { warn: (m) => warns.push(m) } });
  await new Promise((r) => setTimeout(r, 30));
  const end = stallWatch.begin('listar impresoras (bandeja)');
  const until = Date.now() + 300;
  while (Date.now() < until) { /* EnumPrinters lento: empieza y termina dentro del bloqueo */ }
  end();
  await new Promise((r) => setTimeout(r, 60));
  clearInterval(timer);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /en curso: terminó: listar impresoras \(bandeja\) \(\d+ ms\)\)/);
});

test('stall-watch: una operación lenta que no trabó el hilo no aparece en el bloqueo siguiente', async () => {
  const warns = [];
  const timer = stallWatch.start({ everyMs: 20, warnMs: 150, log: { warn: (m) => warns.push(m) } });
  const end = stallWatch.begin('FISCAL_INVOICE COM3');
  await new Promise((r) => setTimeout(r, 200)); // asíncrona: el hilo sigue libre
  end();
  await new Promise((r) => setTimeout(r, 60));
  const until = Date.now() + 300;
  while (Date.now() < until) { /* bloqueo sin relación */ }
  await new Promise((r) => setTimeout(r, 60));
  clearInterval(timer);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /en curso: nada\)/);
});
