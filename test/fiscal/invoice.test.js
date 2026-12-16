const test = require('node:test');
const assert = require('node:assert/strict');
const { HkaProtocol } = require('../../src/fiscal/hka/protocol');
const { HkaSimulator } = require('../../src/fiscal/hka/simulator');
const { emitInvoice } = require('../../src/fiscal/hka/invoice');
const { emitFiscalInvoice, runFiscalReport } = require('../../src/fiscal');
const { findModel } = require('../../src/fiscal/hka/models');

const FAST = { ackTimeoutMs: 40, frameTimeoutMs: 60, readyTimeoutMs: 400, pollMs: 5 };
const NO_WAIT = { xSettleMs: 0, zSettleMs: 0 };
const HKA80 = findModel('HKA80');
const DOC = {
  client: { rif: 'V-12345678', name: 'José Pérez' },
  items: [{ description: 'Hamburguesa', quantity: 2, unitPrice: 520.5, taxRate: 16 }, { description: 'Agua', quantity: 1, unitPrice: 100, taxRate: null }],
  payments: [{ code: '20', amount: 700 }, { code: '01', amount: 441 }],
};
const run = (sim, doc = DOC) => emitInvoice(new HkaProtocol(sim, FAST), doc, HKA80);

test('factura normal: el número es el siguiente de la máquina', async () => {
  const sim = new HkaSimulator({ lastInvoice: 41 });
  const r = await run(sim);
  assert.equal(r.number, 42);
  assert.equal(r.previous, 41);
  assert.equal(r.serial, 'Z1F1234567');
  assert.equal(sim.printed.length, 1);
  assert.ok(sim.printed[0].lines.includes('!000005205000002000Hamburguesa'));
});

test('documento abierto de antes (corte de luz): se anula primero y luego se factura', async () => {
  const sim = new HkaSimulator({ lastInvoice: 10 });
  await new HkaProtocol(sim, FAST).command('!000000100000001000Viejo'); // quedó abierto
  const r = await run(sim);
  assert.equal(r.annulledOpenDocument, true);
  assert.equal(r.number, 12); // el 11 se usó en la anulación
  assert.deepEqual(sim.printed.map(d => d.lines.at(-1)), ['ANULADA', '120']);
});

test('sin papel: no se manda nada y es seguro reintentar', async () => {
  const sim = new HkaSimulator({ paperOut: true });
  await assert.rejects(run(sim), (e) => e.code === 'not_ready' && e.emitted === false);
  assert.ok(!sim.received.some(c => c.startsWith('!')));
});

test('tasa no programada: error claro antes de mandar nada', async () => {
  const sim = new HkaSimulator({ taxes: ['20800', '20800', '20800'] });
  await assert.rejects(run(sim), (e) => e.code === 'tax_not_programmed' && e.emitted === false);
  assert.equal(sim.printed.length, 0);
});

test('línea rechazada (NAK) con el documento abierto: se anula y no se emitió', async () => {
  const sim = new HkaSimulator({ lastInvoice: 5, nakMatch: /^ 0/ }); // rechaza el ítem exento
  await assert.rejects(run(sim), (e) => e.code === 'rejected' && e.emitted === false && e.annulled === true);
  assert.deepEqual(sim.printed.map(d => d.lines.at(-1)), ['ANULADA']);
});

test('datos del cliente rechazados (nada abierto todavía): no se emitió y no se anula nada', async () => {
  const sim = new HkaSimulator({ nakMatch: /^iR\*/ });
  await assert.rejects(run(sim), (e) => e.code === 'rejected' && e.emitted === false && e.annulled === false);
  assert.equal(sim.printed.length, 0);
});

test('se pierde el ACK del pago final pero la factura SÍ salió: se reconoce, nunca se anula', async () => {
  const sim = new HkaSimulator({ lastInvoice: 41, cutAfter: /^120$/ });
  const r = await run(sim);
  assert.equal(r.number, 42);
  assert.equal(r.recovered, true);
  assert.equal(sim.printed.length, 1);
  assert.notEqual(sim.printed[0].lines.at(-1), 'ANULADA');
});

test('se corta a mitad de los ítems: se anula lo abierto y no se emitió', async () => {
  const sim = new HkaSimulator({ lastInvoice: 41, cutBefore: /^ 0/ });
  await assert.rejects(run(sim), (e) => e.code === 'interrupted' && e.emitted === false && e.annulled === true);
  assert.deepEqual(sim.printed.map(d => d.lines.at(-1)), ['ANULADA']);
});

test('la máquina desaparece y no vuelve: "desconocido", hay que revisar el papel', async () => {
  const sim = new HkaSimulator({ lastInvoice: 41, cutAfter: /^ 0/, outageWrites: 100000 });
  await assert.rejects(run(sim), (e) => e.emitted === 'unknown');
});

test('emitFiscalInvoice por puerto: detecta el modelo y devuelve número y serial', async () => {
  const sim = new HkaSimulator({ lastInvoice: 99 });
  const r = await emitFiscalInvoice({ port: 'COM7', document: DOC, openTransport: async () => sim });
  assert.equal(r.number, 100);
  assert.equal(r.model, 'HKA-80');
});

test('reportes X y Z', async () => {
  const sim = new HkaSimulator();
  assert.equal((await runFiscalReport({ port: 'COM8', kind: 'Z', protocolOpts: NO_WAIT, openTransport: async () => sim })).kind, 'Z');
  assert.ok(sim.received.includes('I0Z'));
  await assert.rejects(runFiscalReport({ port: 'COM8', kind: 'Y', protocolOpts: NO_WAIT, openTransport: async () => sim }), /Reporte inválido/);
  assert.equal((await runFiscalReport({ port: 'COM8', kind: 'D', protocolOpts: NO_WAIT, openTransport: async () => sim })).kind, 'D');
  assert.equal(sim.programmingPrinted, 1);
  const paper = new HkaSimulator({ paperOut: true });
  await assert.rejects(runFiscalReport({ port: 'COM9', kind: 'X', protocolOpts: NO_WAIT, openTransport: async () => paper }), /no está lista/);
});

test('copia de una factura o nota de crédito desde la memoria de auditoría', async () => {
  const sim = new HkaSimulator({ lastInvoice: 41, lastCreditNote: 3 });
  const r = await runFiscalReport({ port: 'COM8', kind: 'RF0000002', protocolOpts: NO_WAIT, openTransport: async () => sim });
  assert.deepEqual([r.kind, r.number, r.serial], ['RF', 2, 'Z1F1234567']);
  await runFiscalReport({ port: 'COM8', kind: 'RC0000003', protocolOpts: NO_WAIT, openTransport: async () => sim });
  assert.deepEqual(sim.reprinted, ['RF00000020000002', 'RC00000030000003']);
  assert.equal(sim.lastInvoice, 41);
  await assert.rejects(runFiscalReport({ port: 'COM8', kind: 'RF0000042', protocolOpts: NO_WAIT, openTransport: async () => sim }), (e) => e.code === 'not_found' && /no tiene la factura 42 \(el último número es 41\)/.test(e.message));
  await assert.rejects(runFiscalReport({ port: 'COM8', kind: 'RX0000001', protocolOpts: NO_WAIT, openTransport: async () => sim }), /Reporte inválido/);
  assert.equal(sim.reprinted.length, 2);
});

test('copia de un reporte Z por número', async () => {
  const sim = new HkaSimulator({ zReports: 8 });
  const r = await runFiscalReport({ port: 'COM8', kind: 'RZ0000008', protocolOpts: NO_WAIT, openTransport: async () => sim });
  assert.deepEqual([r.kind, r.number], ['RZ', 8]);
  assert.deepEqual(sim.reprinted, ['RZ00000080000008']);
  assert.equal(sim.zReports, 8);
  await assert.rejects(runFiscalReport({ port: 'COM8', kind: 'RZ0000009', protocolOpts: NO_WAIT, openTransport: async () => sim }), (e) => e.code === 'not_found' && /el reporte Z 9/.test(e.message));
});

test('poner en hora: justo después de un Z cambia fecha y hora; con facturas desde el Z la máquina no acepta', async () => {
  const sim = new HkaSimulator({ time: '153000', date: '041126' });
  const r = await runFiscalReport({ port: 'COM8', kind: 'H261216223000', protocolOpts: NO_WAIT, openTransport: async () => sim });
  assert.equal(r.before, '2026-11-04T15:30:00');
  assert.match(r.after, /^2026-12-16T22:30:0\d$/);
  assert.ok(sim.received.some((c) => c === 'PG161226'));
  // Misma fecha: solo la hora
  sim.received.length = 0;
  await runFiscalReport({ port: 'COM8', kind: 'H261216223100', protocolOpts: NO_WAIT, openTransport: async () => sim });
  assert.ok(!sim.received.some((c) => c.startsWith('PG')));
  assert.ok(sim.received.some((c) => /^PF2231\d\d$/.test(c)));

  const busy = new HkaSimulator({ docsSinceZ: true });
  await assert.rejects(runFiscalReport({ port: 'COM9', kind: 'H261216223000', protocolOpts: NO_WAIT, openTransport: async () => busy }), (e) => e.code === 'rejected' && /después de un cierre Z/.test(e.message));
  await assert.rejects(runFiscalReport({ port: 'COM9', kind: 'H261399223000', protocolOpts: NO_WAIT, openTransport: async () => busy }), /Hora inválida/);
});

test('la máquina totaliza menos que nosotros: un parcial cierra la factura y el pago final da NAK → emitida', async () => {
  // Máquina con total distinto al calculado (redondeo/programación): el parcial recortado igual la cierra
  const sim = new HkaSimulator({ lastInvoice: 41, totalFactor: 0.5 });
  const r = await run(sim, { items: [{ description: 'Café', quantity: 2, unitPrice: 100, taxRate: 16 }], payments: [{ code: '01', amount: 300 }, { code: '13', amount: 10 }] });
  assert.equal(r.number, 42);
  assert.equal(r.recovered, true);
  assert.equal(sim.printed.length, 1);
  assert.notEqual(sim.printed[0].lines.at(-1), 'ANULADA');
});

test('lee los totales de la máquina (S2, S2E, S2n) antes del primer pago y los devuelve', async () => {
  const sim = new HkaSimulator({ lastInvoice: 41 });
  const r = await run(sim);
  assert.equal(r.number, 42);
  // Precios con IVA incluido: 2 × 520,50 = 1041 → base 897,41 + IVA 143,59; el agua es exenta
  assert.deepEqual(r.totals, {
    base: 997.41, tax: 143.59, exempt: 100, toPay: 1141, items: 2,
    rates: [
      { slot: 1, rate: 16, base: 897.41, tax: 143.59 },
      { slot: 2, rate: 8, base: 0, tax: 0 },
      { slot: 3, rate: 31, base: 0, tax: 0 },
    ],
  });
  const firstPayment = sim.received.findIndex(c => /^[12]\d\d/.test(c));
  const s2 = sim.received.indexOf('S2');
  const lastItem = sim.received.findLastIndex(c => /^[ !"#]\d{10}/.test(c));
  assert.ok(lastItem < s2 && s2 < firstPayment, 'S2 va después de los ítems y antes de los pagos');
});

test('tasas programadas como excluidas: la máquina suma el IVA encima del precio', async () => {
  const sim = new HkaSimulator({ pricesIncludeTax: false });
  const r = await run(sim, { ...DOC, items: [{ description: 'Pizza', quantity: 1, unitPrice: 100, taxRate: 16 }], payments: [{ code: '01', amount: 116 }] });
  assert.equal(r.totals.base, 100);
  assert.equal(r.totals.tax, 16);
  assert.equal(r.totals.toPay, 116);
});

test('si la máquina no contesta S2 la factura sale igual, sin totales', async () => {
  const sim = new HkaSimulator({ lastInvoice: 41, noS2: true });
  const r = await run(sim);
  assert.equal(r.number, 42);
  assert.equal(r.totals, null);
  assert.equal(sim.printed.length, 1);
});

test('modo IGTF (flag 50 = 01): la máquina cobra el 3 % de las divisas, cierra con 199 y devuelve su IGTF (U0X)', async () => {
  const sim = new HkaSimulator({ lastInvoice: 41, igtfMode: true });
  const doc = { items: [{ description: 'Pizza', quantity: 1, unitPrice: 116, taxRate: 16 }], payments: [{ code: '20', amount: 103 }, { code: '01', amount: 16 }] };
  const r = await run(sim, doc);
  assert.equal(r.number, 42);
  // Bs primero (16), la divisa paga el resto (100) y la máquina suma 3 Bs de IGTF
  assert.deepEqual(sim.printed[0].lines.slice(-3), ['201000000001600', '120', '199']);
  assert.equal(sim.printed[0].igtf, 3);
  assert.deepEqual(r.totals.igtf, { base: 100, amount: 3 });
  // Segunda factura: el IGTF es solo el de esa (diferencia de U0X)
  const r2 = await run(sim, { ...doc, payments: [{ code: '20', amount: 119.48 }] });
  assert.deepEqual(r2.totals.igtf, { base: 116, amount: 3.48 });
});

test('máquina sin modo IGTF (flag 50 = 00) y un pago con código de divisas: no se manda nada', async () => {
  const sim = new HkaSimulator({ igtfMode: false });
  await assert.rejects(run(sim), (e) => e.code === 'igtf_off' && e.emitted === false);
  assert.ok(!sim.received.some(c => /^[!" #]\d{10}/.test(c)));
  assert.equal(sim.printed.length, 0);
});

test('sin modo IGTF no se lee U0X ni sale IGTF en los totales', async () => {
  const sim = new HkaSimulator({ igtfMode: false });
  const r = await run(sim, { ...DOC, payments: [{ code: '01', amount: 1141 }] });
  assert.equal(r.number, 42);
  assert.equal(r.totals.igtf, undefined);
  assert.ok(!sim.received.includes('U0X'));
  assert.ok(!sim.received.includes('199'));
});

test('cierre Z: lee sus datos (U0Z) antes de imprimir, devuelve su número y deja el día en cero', async () => {
  const sim = new HkaSimulator({ lastInvoice: 41, zReports: 12, igtfMode: true });
  await run(sim, { items: [{ description: 'Pizza', quantity: 1, unitPrice: 116, taxRate: 16 }], payments: [{ code: '20', amount: 119.48 }] });
  await run(sim, { items: [{ description: 'Agua', quantity: 1, unitPrice: 10, taxRate: null }], payments: [{ code: '01', amount: 10 }] });
  const z = await runFiscalReport({ port: 'COM8', kind: 'Z', protocolOpts: NO_WAIT, openTransport: async () => sim });
  assert.equal(z.kind, 'Z');
  assert.equal(z.number, 13);
  assert.equal(z.previous, 12);
  assert.equal(z.serial, 'Z1F1234567');
  assert.equal(z.data.nextZ, 13);
  assert.equal(z.data.lastInvoice, 43);
  assert.equal(z.data.sales.exempt, 10);
  assert.deepEqual(z.data.sales.rates[0], { slot: 1, base: 100, tax: 16 });
  assert.deepEqual(z.data.igtf.invoices, { base: 116, igtf: 3.48 });
  // Después del Z el día arranca en cero
  const x = await runFiscalReport({ port: 'COM8', kind: 'X', protocolOpts: NO_WAIT, openTransport: async () => sim });
  assert.equal(x.data.sales.exempt, 0);
  assert.equal(x.data.igtf.invoices.igtf, 0);
});

test('cierre Z con un documento abierto: no se hace', async () => {
  const sim = new HkaSimulator();
  await new HkaProtocol(sim, FAST).command('!000000100000001000Abierto');
  await assert.rejects(runFiscalReport({ port: 'COM8', kind: 'Z', protocolOpts: NO_WAIT, openTransport: async () => sim }), (e) => e.code === 'document_open');
});

test('imprimir la programación (D) con un documento abierto: se rechaza sin tocar el documento', async () => {
  const sim = new HkaSimulator({ lastInvoice: 10 });
  await new HkaProtocol(sim, FAST).command('!000000100000001000Abierto');
  await assert.rejects(runFiscalReport({ port: 'COM8', kind: 'D', protocolOpts: NO_WAIT, openTransport: async () => sim }), /documento fiscal abierto/);
  assert.equal(sim.programmingPrinted, undefined);
});

test('flag 21 distinto de 00: no se manda nada a la máquina', async () => {
  const sim = new HkaSimulator({ lastInvoice: 41, igtfMode: false, flag21: '01' });
  await assert.rejects(run(sim), (e) => e.code === 'price_format' && e.emitted === false);
  assert.equal(sim.printed.length, 0);
  assert.ok(!sim.received.some((c) => /^[ !"#]\d{10}/.test(c)));
});

test('máquina en modo entrenamiento: no factura', async () => {
  const sim = new HkaSimulator({ lastInvoice: 41, training: true });
  await assert.rejects(run(sim), (e) => e.code === 'training_mode' && e.emitted === false);
  assert.equal(sim.printed.length, 0);
});

test('después de un pago parcial "7" no anula: el resultado queda "unknown", nunca "no se emitió"', async () => {
  // El pago final se rechaza: la factura queda abierta con un pago parcial y la máquina no deja anularla
  const sim = new HkaSimulator({ lastInvoice: 41, nakMatch: /^120$/ });
  await assert.rejects(run(sim), (e) => e.emitted === 'unknown' && e.annulled === false);
  assert.equal(sim.sts1, 0x61);
});

test('reporte Z con el orden de contadores del manual v8.3: se detecta con el próximo Z', async () => {
  const sim = new HkaSimulator({ lastInvoice: 41, zReports: 12, s1Order: 'v83' });
  const z = await runFiscalReport({ port: 'COM8', kind: 'Z', protocolOpts: NO_WAIT, openTransport: async () => sim });
  assert.equal(z.number, 13);
  assert.equal(z.previous, 12);
});

test('PP9-PLUS lenta: S1 y S3 contestan tarde y la factura sale igual, una sola vez', async () => {
  const sim = new HkaSimulator({ lastInvoice: 41, lateQueries: { S1: 2, S3: 1 } });
  const r = await run(sim);
  assert.equal(r.number, 42);
  assert.equal(sim.lastInvoice, 42);
  assert.equal(sim.printed.length, 1);
});

test('reporte X en una máquina lenta: imprime una vez y no da error falso (Grilluos, 2026-12-01)', async () => {
  const sim = new HkaSimulator({ lateQueries: { S1: 2 } });
  const r = await runFiscalReport({ port: 'COM8', kind: 'X', protocolOpts: { ...FAST, ...NO_WAIT }, openTransport: async () => sim });
  assert.equal(r.kind, 'X');
  assert.equal(sim.received.filter(c => c === 'I0X').length, 1);
});

test('factura con la máquina lenta al pedir el modelo (SV): sale igual', async () => {
  const sim = new HkaSimulator({ lastInvoice: 364, lateQueries: { SV: 1 } });
  const r = await emitFiscalInvoice({ port: 'COM8', document: DOC, protocolOpts: FAST, openTransport: async () => sim });
  assert.equal(r.number, 365);
  assert.equal(sim.printed.length, 1);
});

test('reporte X: tras imprimir, S1 tarda más de 3 intentos y se sigue preguntando hasta que contesta', async () => {
  const sim = new HkaSimulator({ lateAfterPrint: { S1: 6 } });
  const r = await runFiscalReport({ port: 'COM8', kind: 'X', protocolOpts: { ...FAST, ...NO_WAIT, afterPrintMs: 5000 }, openTransport: async () => sim });
  assert.equal(r.kind, 'X');
  assert.equal(sim.received.filter(c => c === 'I0X').length, 1);
  assert.ok(sim.received.filter(c => c === 'S1').length >= 7);
});

test('reporte X: si S1 nunca vuelve, el error llega al vencer el plazo (no se cuelga)', async () => {
  const sim = new HkaSimulator({ lateAfterPrint: { S1: 100000 } });
  await assert.rejects(
    runFiscalReport({ port: 'COM8', kind: 'X', protocolOpts: { ...FAST, ...NO_WAIT, afterPrintMs: 300 }, openTransport: async () => sim }),
    (e) => e.code === 'timeout' || e.code === 'stale',
  );
  assert.equal(sim.received.filter(c => c === 'I0X').length, 1);
});

test('factura: tras imprimirla, S1 tarda varios intentos y el número se confirma igual (no queda «revisar el papel»)', async () => {
  const sim = new HkaSimulator({ lastInvoice: 365, lateAfterPrint: { S1: 6 } });
  const r = await emitInvoice(new HkaProtocol(sim, { ...FAST, afterPrintMs: 5000 }), DOC, HKA80);
  assert.equal(r.number, 366);
  assert.equal(r.previous, 365);
  assert.equal(sim.printed.length, 1);
});

test('PP9-PLUS: tras el último pago el documento sigue «abierto» un rato; se espera a que cierre y NO se anula (Grilluos, factura 366)', async () => {
  const sim = new HkaSimulator({ lastInvoice: 365, closeAfterPolls: 8 });
  const r = await emitInvoice(new HkaProtocol(sim, { ...FAST, afterPrintMs: 5000 }), DOC, HKA80);
  assert.equal(r.number, 366);
  assert.equal(sim.printed.length, 1);
  assert.ok(!sim.received.includes('7')); // nunca se mandó anular
  assert.ok(r.totals); // los montos de la máquina llegan al POS
});

test('el documento no cierra nunca: pasado el plazo se informa «revisar» sin colgarse y sin inventar número', async () => {
  const sim = new HkaSimulator({ lastInvoice: 365, closeAfterPolls: 100000 });
  await assert.rejects(
    emitInvoice(new HkaProtocol(sim, { ...FAST, afterPrintMs: 300 }), DOC, HKA80),
    (e) => e.code === 'not_closed' && e.emitted === 'unknown',
  );
});

test('máquina que responde S2E / S2n con eco «S2»: los totales de la máquina llegan igual', async () => {
  const sim = new HkaSimulator({ lastInvoice: 369, shortS2Echo: true });
  const r = await run(sim);
  assert.ok(r.totals, 'totales leídos');
  assert.ok(r.totals.rates.length > 0);
});

test('Z en una máquina con los contadores de S1 al estilo v8.3 y sin U0Z (PP9-PLUS de Grilluos: Z 187 → 188)', async () => {
  const sim = new HkaSimulator({ s1Order: 'v83', noU0X: true, zReports: 187, fiscalMemoryReports: 2, lastInvoice: 374, lastCreditNote: 3 });
  const r = await runFiscalReport({ port: 'COM8', kind: 'Z', protocolOpts: { ...FAST, ...NO_WAIT, afterPrintMs: 2000 }, openTransport: async () => sim });
  assert.equal(r.number, 188);
  assert.equal(r.previous, 187);
  assert.equal(sim.zPrinted, 1);
  // Sin U0Z los datos del Z no llegan, pero sí las últimas facturas y NC (S1): el servidor arma el rango del Z
  assert.equal(r.data, null);
  assert.equal(r.lastInvoice, 374);
  assert.equal(r.lastCreditNote, 3);
});
