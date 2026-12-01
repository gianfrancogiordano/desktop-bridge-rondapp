const test = require('node:test');
const assert = require('node:assert/strict');
const { HkaProtocol } = require('../../src/fiscal/hka/protocol');
const { HkaSimulator } = require('../../src/fiscal/hka/simulator');

const FAST = { ackTimeoutMs: 60, frameTimeoutMs: 80, readyTimeoutMs: 300, pollMs: 5 };

test('readInfo: estado, modelo, serial, RIF, última factura y tasas', async () => {
  const sim = new HkaSimulator({ lastInvoice: 41 });
  const info = await new HkaProtocol(sim, FAST).readInfo();
  assert.equal(info.status.ready, true);
  assert.equal(info.model.id, 'HKA-80');
  assert.equal(info.s1.serial, 'Z1F1234567');
  assert.equal(info.s1.rif, 'J123456789');
  assert.equal(info.s1.lastInvoice, 41);
  assert.deepEqual(info.s3.taxes.map(t => t.rate), [16, 8, 31]);
  assert.deepEqual(sim.received, ['SV', 'S1', 'S3', 'S5']); // solo consultas: nada fiscal
});

test('respuesta en varios bloques (ETB + ACK + ETX) se une completa', async () => {
  const sim = new HkaSimulator({ multiBlock: true });
  const info = await new HkaProtocol(sim, FAST).readInfo();
  assert.equal(info.s1.serial, 'Z1F1234567');
  assert.equal(info.s1.lastInvoice, 41);
});

test('comando: ACK, NAK y silencio = ocupada (sin reenviar)', async () => {
  const sim = new HkaSimulator({ nak: ['I0X'] });
  const p = new HkaProtocol(sim, FAST);
  assert.equal(await p.command('I0Z'), 'ack');
  assert.equal(await p.command('I0X'), 'nak');
  sim.busyFor = 1;
  assert.equal(await p.command('I0Z'), 'busy');
  assert.equal(sim.received.filter(c => c === 'I0Z').length, 2); // no se reenvió solo
});

test('waitReady: espera mientras está ocupada y devuelve el estado cuando contesta', async () => {
  const sim = new HkaSimulator();
  sim.busyFor = 3; // no contesta a los primeros 3 ENQ
  const st = await new HkaProtocol(sim, FAST).waitReady();
  assert.equal(st.ready, true);
});

test('waitReady: documento abierto o sin papel se informan de inmediato', async () => {
  const sim = new HkaSimulator({ paperOut: true });
  const st = await new HkaProtocol(sim, FAST).waitReady();
  assert.equal(st.ready, false);
  assert.equal(st.error.code, 'paper_out');

  const sim2 = new HkaSimulator();
  const p2 = new HkaProtocol(sim2, FAST);
  assert.equal(await p2.command('!000000010000001000Arroz'), 'ack');
  const open = await p2.enq();
  assert.equal(open.state, 'fiscal_document_open');
  assert.equal(await p2.command('7'), 'ack'); // anular deja la máquina libre y consume un número
  assert.equal((await p2.enq()).ready, true);
  assert.equal(sim2.lastInvoice, 42);
});

test('máquina desconectada: timeout claro, nunca se cuelga', async () => {
  const sim = new HkaSimulator({ silent: true });
  await assert.rejects(new HkaProtocol(sim, FAST).enq(), (e) => e.code === 'timeout');
  await assert.rejects(new HkaProtocol(sim, FAST).waitReady(), (e) => e.code === 'busy');
});

test('NAK: el log trae el estado (STS1/STS2) y solo el inicio del comando', async (t) => {
  const logger = require('../../src/logger');
  const warn = t.mock.method(logger, 'warn', () => {});
  const sim = new HkaSimulator({ nakMatch: /^iR\*/ });
  assert.equal(await new HkaProtocol(sim, FAST).command('iR*V123456789'), 'nak');
  assert.equal(warn.mock.callCount(), 1);
  const line = warn.mock.calls[0].arguments[0];
  assert.match(line, /NAK a «iR\*»: STS1=0x60 \(fiscal\/idle\) STS2=0x40 \(Sin error\)/);
  assert.doesNotMatch(line, /123456789/);
});

test('consulta sin respuesta a tiempo: se pregunta de nuevo y la respuesta atrasada se descarta', async () => {
  const sim = new HkaSimulator({ lateQueries: { SV: 1 } });
  const p = new HkaProtocol(sim, FAST);
  const sv = await p.query('SV');
  assert.match(sv, /^SV/);
  assert.equal(sim.received.filter(c => c === 'SV').length, 2);
  // la respuesta atrasada del primer SV no se confunde con la siguiente consulta
  const s1 = await p.query('S1');
  assert.match(s1, /^S1/);
});

test('respuesta atrasada de otra consulta (U0X opcional): la siguiente no la toma como suya', async () => {
  const sim = new HkaSimulator({ lateQueries: { S5: 1 } });
  const p = new HkaProtocol(sim, FAST);
  await assert.rejects(p.query('S5', { attempts: 1 }), (e) => e.code === 'timeout');
  const s1 = await p.query('S1');
  assert.match(s1, /^S1/);
  const st = await p.waitReady();
  assert.equal(st.ready, true);
});

test('consulta que nunca contesta: después de los intentos, timeout', async () => {
  const sim = new HkaSimulator({ lateQueries: { SV: 99 } });
  await assert.rejects(new HkaProtocol(sim, FAST).query('SV'), (e) => e.code === 'timeout' || e.code === 'stale');
  assert.equal(sim.received.filter(c => c === 'SV').length, 3);
});
