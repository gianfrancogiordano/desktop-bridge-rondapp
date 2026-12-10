const test = require('node:test');
const assert = require('node:assert/strict');
const { readFiscalStatus, runFiscalReport, withPort } = require('../../src/fiscal');
const { toPorts, usbIds } = require('../../src/fiscal/ports');
const { HkaSimulator } = require('../../src/fiscal/hka/simulator');

test('readFiscalStatus con el simulador: datos para configurar la impresora en el POS', async () => {
  const sim = new HkaSimulator({ lastInvoice: 7 });
  let closed = false;
  sim.close = async () => { closed = true; };
  const r = await readFiscalStatus({ port: 'COM3', openTransport: async () => sim });
  assert.equal(r.port, 'COM3');
  assert.equal(r.model, 'HKA-80');
  assert.equal(r.modelKnown, true);
  assert.equal(r.modelLimits.paymentMethods, 24);
  assert.equal(r.serial, 'Z1F1234567');
  assert.equal(r.lastInvoice, 7);
  assert.equal(r.status.ready, true);
  assert.ok(Array.isArray(r.raw.s1));
  assert.equal(closed, true); // el puerto se libera siempre
});

test('readFiscalStatus informa el modo IGTF de la máquina (flag 50), su tasa y el flag 63', async () => {
  const on = await readFiscalStatus({ port: 'COM3', openTransport: async () => new HkaSimulator({ igtfMode: true }) });
  assert.deepEqual(on.igtf, { mode: true, rate: 3 });
  assert.deepEqual(on.flags, { 21: '00', 50: '01', 63: '17' });
  const off = await readFiscalStatus({ port: 'COM3', openTransport: async () => new HkaSimulator({ igtfMode: false }) });
  assert.equal(off.igtf.mode, false);
  // Firmware que no informa los flags (formato v8.3): no se sabe
  const old = await readFiscalStatus({ port: 'COM3', openTransport: async () => new HkaSimulator() });
  assert.deepEqual(old.igtf, { mode: null, rate: null });
});

test('el puerto se libera aunque la máquina no responda', async () => {
  const sim = new HkaSimulator({ silent: true });
  let closed = false;
  sim.close = async () => { closed = true; };
  await assert.rejects(readFiscalStatus({ port: 'COM4', openTransport: async () => sim }));
  assert.equal(closed, true);
});

test('dos operaciones sobre el mismo puerto no se mezclan (una detrás de otra)', async () => {
  const order = [];
  const slow = (name, ms) => withPort('COM5', async () => { order.push(name + ':start'); await new Promise(r => setTimeout(r, ms)); order.push(name + ':end'); });
  await Promise.all([slow('a', 20), slow('b', 1)]);
  assert.deepEqual(order, ['a:start', 'a:end', 'b:start', 'b:end']);
  // si una falla, la siguiente igual corre
  await assert.rejects(withPort('COM5', async () => { throw new Error('x'); }));
  assert.equal(await withPort('COM5', async () => 'ok'), 'ok');
});

test('puertos COM: la HKA (VID_04D8&PID_000A) primero', () => {
  assert.deepEqual(usbIds('USB\\VID_04d8&PID_000a\\5&2A'), { vid: '04D8', pid: '000A' });
  const ports = toPorts([
    { Name: 'Puerto de comunicaciones (COM1)', PNPDeviceID: 'ACPI\\PNP0501\\0' },
    { Name: 'USB Serial Device (COM10)', PNPDeviceID: 'USB\\VID_04D8&PID_000A\\5&2A' },
    { Name: 'Bluetooth', PNPDeviceID: 'BTH\\X' },
    { Name: 'Otro (COM3)', PNPDeviceID: 'USB\\VID_1A86&PID_7523\\1' },
  ]);
  assert.deepEqual(ports.map(p => [p.port, p.likelyHka]), [['COM10', true], ['COM1', false], ['COM3', false]]);
});

test('modo simulador: el puerto SIM1 numera seguido entre operaciones y entre reinicios', async () => {
  const { execFileSync } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const state = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fiscal-sim-')), 'state.json');
  const run = () => JSON.parse(execFileSync(process.execPath, ['-e', `
    const f = require('./src/fiscal');
    (async () => {
      const doc = { items: [{ description: 'Café', quantity: 1, unitPrice: 50, taxRate: 16 }], payments: [{ code: '01', amount: 50 }] };
      const a = await f.emitFiscalInvoice({ port: 'SIM1', document: doc });
      const b = await f.emitFiscalInvoice({ port: 'SIM1', document: doc });
      const st = await f.readFiscalStatus({ port: 'SIM1' });
      const st2 = await f.readFiscalStatus({ port: 'SIM2' });
      console.log(JSON.stringify([a.number, b.number, st.lastInvoice, (await f.listSerialPorts())[0].port, st.serial, st2.serial]));
    })();
  `], { env: { ...process.env, RONDAPP_FISCAL_SIMULATOR: '1', RONDAPP_FISCAL_SIM_STATE: state }, cwd: path.join(__dirname, '../..') }).toString().trim().split('\n').pop()); // the result is the last line (the bridge logs before it)
  assert.deepEqual(run(), [1, 2, 2, 'SIM1', 'Z1F1234567', 'Z1F1234568']);
  // Un simulador reiniciado no repite números: el backend rechazaría la factura (número de control único)
  assert.deepEqual(run().slice(0, 3), [3, 4, 4]);
});

test('readFiscalStatus: el último Z sale bien aunque el firmware tenga el orden de S1 del manual v8.3', async () => {
  const r = await readFiscalStatus({ port: 'COM3', openTransport: async () => new HkaSimulator({ zReports: 12, s1Order: 'v83' }) });
  assert.equal(r.zReports, 12);
  assert.equal(r.model, 'HKA-80');
});

test('máquina que no responde U0X (PP9-PLUS de Opa): tras 2 silencios seguidos el puerto deja de preguntarlo', async () => {
  const sim = new HkaSimulator({ noU0X: true });
  let asked = 0;
  const write = sim.write.bind(sim);
  sim.write = (bytes) => { if (Buffer.from(bytes).includes('U0X')) asked++; return write(bytes); };
  const protocolOpts = { ackTimeoutMs: 40, frameTimeoutMs: 60, readyTimeoutMs: 400, pollMs: 5 };
  for (let i = 0; i < 4; i++) {
    const r = await readFiscalStatus({ port: 'COM41', protocolOpts, openTransport: async () => sim });
    assert.equal(r.serial, 'Z1F1234567');
  }
  assert.equal(asked, 2);
  // Otro puerto pregunta de nuevo
  await readFiscalStatus({ port: 'COM42', protocolOpts, openTransport: async () => sim });
  assert.equal(asked, 3);
});

test('una máquina que sí responde U0X se sigue preguntando', async () => {
  const sim = new HkaSimulator();
  let asked = 0;
  const write = sim.write.bind(sim);
  sim.write = (bytes) => { if (Buffer.from(bytes).includes('U0X')) asked++; return write(bytes); };
  for (let i = 0; i < 3; i++) await readFiscalStatus({ port: 'COM43', openTransport: async () => sim });
  assert.equal(asked, 3);
});

test('PP9-PLUS (u0: false): no se pregunta U0X ni una vez, desde la primera lectura', async () => {
  const sim = new HkaSimulator({ model: 'ZZP', noU0X: true });
  let asked = 0;
  const write = sim.write.bind(sim);
  sim.write = (bytes) => { if (Buffer.from(bytes).includes('U0')) asked++; return write(bytes); };
  const protocolOpts = { ackTimeoutMs: 40, frameTimeoutMs: 60, readyTimeoutMs: 400, pollMs: 5 };
  for (let i = 0; i < 2; i++) {
    const r = await readFiscalStatus({ port: 'COM44', protocolOpts, openTransport: async () => sim });
    assert.equal(r.model, 'PP9-PLUS');
  }
  assert.equal(asked, 0);
});

test('PP9-PLUS: el primer Z tras arrancar el bridge no pregunta U0Z (y se confirma con S1)', async () => {
  const sim = new HkaSimulator({ model: 'ZZP', noU0X: true, zReports: 3 });
  let asked = 0;
  const write = sim.write.bind(sim);
  sim.write = (bytes) => { if (Buffer.from(bytes).includes('U0')) asked++; return write(bytes); };
  const protocolOpts = { ackTimeoutMs: 40, frameTimeoutMs: 60, readyTimeoutMs: 400, pollMs: 5, zSettleMs: 0, xSettleMs: 0 };
  const r = await runFiscalReport({ port: 'COM45', kind: 'Z', protocolOpts, openTransport: async () => sim });
  assert.equal(asked, 0);
  assert.equal(r.number, 4);
});

test('PP9-PLUS con el orden real de S1 (v8.3): «Leer la máquina» muestra el último Z sin U0X', async () => {
  const sim = new HkaSimulator({ model: 'ZZP', noU0X: true, s1Order: 'v83', zReports: 7, fiscalMemoryReports: 0 });
  const protocolOpts = { ackTimeoutMs: 40, frameTimeoutMs: 60, readyTimeoutMs: 400, pollMs: 5 };
  const r = await readFiscalStatus({ port: 'COM47', protocolOpts, openTransport: async () => sim });
  assert.equal(r.model, 'PP9-PLUS');
  assert.equal(r.zReports, 7);
});

test('PP9-PLUS con el orden real de S1 (v8.3): el Z se confirma con el contador correcto', async () => {
  const sim = new HkaSimulator({ model: 'ZZP', noU0X: true, s1Order: 'v83', zReports: 7, fiscalMemoryReports: 0 });
  const protocolOpts = { ackTimeoutMs: 40, frameTimeoutMs: 60, readyTimeoutMs: 400, pollMs: 5, zSettleMs: 0, xSettleMs: 0 };
  // Con el modelo ya conocido (una lectura antes) y sin conocerlo (puerto nuevo: pregunta SV)
  await readFiscalStatus({ port: 'COM48', protocolOpts, openTransport: async () => sim });
  const r1 = await runFiscalReport({ port: 'COM48', kind: 'Z', protocolOpts, openTransport: async () => sim });
  assert.deepEqual([r1.previous, r1.number], [7, 8]);
  const r2 = await runFiscalReport({ port: 'COM49', kind: 'Z', protocolOpts, openTransport: async () => sim });
  assert.deepEqual([r2.previous, r2.number], [8, 9]);
});

test('otro modelo (HKA-80) sigue preguntando U0X', async () => {
  const sim = new HkaSimulator();
  let asked = 0;
  const write = sim.write.bind(sim);
  sim.write = (bytes) => { if (Buffer.from(bytes).includes('U0X')) asked++; return write(bytes); };
  await runFiscalReport({ port: 'COM46', kind: 'X', protocolOpts: { zSettleMs: 0, xSettleMs: 0 }, openTransport: async () => sim });
  assert.equal(asked, 1);
});
