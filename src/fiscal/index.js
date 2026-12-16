/**
 * Fiscal printers in the bridge (PROVIDENCIA_00093_ANALISIS_Y_PLAN.md §4.1, Fase 2B).
 * List COM ports, read the printer status/identity (read-only), emit invoices and run the X/Z reports.
 * One operation per port at a time: a serial port cannot be shared and HKA commands must not interleave.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { HkaProtocol, FiscalProtocolError } = require('./hka/protocol');
const { emitInvoice, emitCreditNote, FiscalEmitError } = require('./hka/invoice');
const { parseSV, parseS1, parseU0X, igtfModeOf, withZCounter, swapZ } = require('./hka/parsers');
const { findModel } = require('./hka/models');
const { PowerShellSerialTransport } = require('./serial-powershell');
const { powerShellAvailable, fallBackIfUnlaunchable } = require('../powershell');
const ports = require('./ports');
const { HkaSimulator } = require('./hka/simulator');
const logger = require('../logger');

/**
 * Simulator mode (RONDAPP_FISCAL_SIMULATOR=1): the bridge offers "SIM1" (an HKA-80 without IGTF, flag 50 =
 * 00) and "SIM2" (in IGTF mode, flag 50 = 01: foreign-currency payments 20–24 charge 3 %, documents close
 * with 199) that behave like the printer in memory, so the whole flow (POS → extension → bridge → backend)
 * can be tested without a printer, on any OS. Each simulated printer has its own serial and its counters are
 * saved in RONDAPP_FISCAL_SIM_STATE (default ~/.rondapp-fiscal-sim.json): a real printer never repeats a number,
 * and a restarted simulator that did would collide with the invoices the backend already registered.
 */
const SIMULATOR = process.env.RONDAPP_FISCAL_SIMULATOR === '1';
const SIM_STATE_FILE = process.env.RONDAPP_FISCAL_SIM_STATE || path.join(os.homedir(), '.rondapp-fiscal-sim.json');
const SIM_SERIALS = { SIM1: 'Z1F1234567', SIM2: 'Z1F1234568' };
const simulators = new Map();

function readSimState() {
  try { return JSON.parse(fs.readFileSync(SIM_STATE_FILE, 'utf8')) || {}; } catch { return {}; }
}

function saveSimState() {
  const state = {};
  for (const [port, sim] of simulators) state[port] = { lastInvoice: sim.lastInvoice, lastCreditNote: sim.lastCreditNote };
  try { fs.writeFileSync(SIM_STATE_FILE, JSON.stringify({ ...readSimState(), ...state }, null, 2)); } catch { /* best effort */ }
}

function simulatorFor(port) {
  if (!simulators.has(port)) {
    const saved = readSimState()[port] || {};
    simulators.set(port, new HkaSimulator({
      serial: SIM_SERIALS[port] || `Z1F${String(port).replace(/\D/g, '').padStart(7, '0')}`,
      lastInvoice: saved.lastInvoice ?? 0,
      lastCreditNote: saved.lastCreditNote ?? 0,
      igtfMode: port === 'SIM2',
    }));
  }
  const sim = simulators.get(port);
  // The protocol closes the transport after each operation: the simulated printer (and its counters) must survive it
  return { write: (bytes) => sim.write(bytes), read: (ms) => sim.read(ms), close: async () => saveSimState() };
}
const isSimPort = (port) => SIMULATOR && /^SIM\d+$/i.test(String(port));

function listSerialPorts() {
  if (SIMULATOR) {
    return Promise.resolve([
      { port: 'SIM1', name: 'Simulador HKA-80 (sin máquina)', vid: null, pid: null, likelyHka: true },
      { port: 'SIM2', name: 'Simulador HKA-80 en modo IGTF', vid: null, pid: null, likelyHka: true },
    ]);
  }
  return ports.listSerialPorts();
}

const locks = new Map();
/** Per port: optional reads the printer does not answer (HkaProtocol.optionalQuery) */
const silentReads = new Map();
const silentFor = (port) => {
  const key = String(port).toUpperCase();
  if (!silentReads.has(key)) silentReads.set(key, new Map());
  return silentReads.get(key);
};
/** Key of U0X / U0Z in the silent map (HkaProtocol.optionalQuery: 2 or more = not asked) */
const U0 = 'U0';
const skipsU0 = (port) => (silentFor(port).get(U0) || 0) >= 2;

/** Per port: the last model SV told (its S1 order settles the Z counter when U0X does not answer) */
const portModels = new Map();

/**
 * Remembers the model of `port`. A model that never answers U0X / U0Z (`u0: false`): its port stops asking
 * them now, not after 2 silences.
 */
function noteModel(port, model) {
  if (model) portModels.set(String(port).toUpperCase(), model);
  if (model?.u0 !== false || skipsU0(port)) return;
  silentFor(port).set(U0, 2);
  logger.info(`[fiscal] ${model.id} en ${port}: no se pregunta U0X/U0Z (este modelo no lo responde)`);
}

/**
 * Runs `fn` with exclusive use of `port` (queued after any operation already running on it).
 * The queue tail never rejects: a failed operation must not leave an unhandled rejection nor block the next.
 */
function withPort(port, fn) {
  const key = String(port).toUpperCase();
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.then(() => fn());
  const tail = run.then(() => {}, () => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

/** Shape sent to the POS: what it needs to configure the printer and to check it before invoicing. */
function toStatusResult(port, info) {
  return {
    port,
    model: info.model.id,
    modelKnown: info.model.id !== 'unknown',
    modelLimits: info.model,
    reportedModel: info.sv.model,
    serial: info.s1.serial,
    rif: info.s1.rif,
    lastInvoice: info.s1.lastInvoice,
    lastCreditNote: info.s1.lastCreditNote,
    lastDebitNote: info.s1.lastDebitNote,
    zReports: info.s1.zReports,
    printerDateTime: info.s1.printerDateTime,
    taxes: info.s3.taxes,
    // IGTF (v8.5): flag 50 = 01 → la máquina lo cobra en los medios 20–24 (null = la máquina no lo informa)
    igtf: { mode: igtfModeOf(info.s3), rate: info.s3.igtf?.rate ?? null },
    flags: { 21: info.s3.flags?.[21] ?? null, 50: info.s3.flags?.[50] ?? null, 63: info.s3.flags?.[63] ?? null },
    status: info.status,
    // Raw answers: the layouts are not confirmed for every model (spike with the real printer)
    raw: { sv: info.sv.fields, s1: info.s1.fields, s3: info.s3.fields, s3Flags: info.s3.flags, s5: info.s5Raw },
  };
}

/** The simulated printers print instantly: no wait after the reports */
const NO_SETTLE = { xSettleMs: 0, zSettleMs: 0 };

/** Real COM port: PowerShell, or the Windows API when PowerShell is missing or blocked (../powershell.js). */
async function openSerial(port, workDir) {
  // Lazy: ../winapi needs koffi, only on Windows
  if (!powerShellAvailable()) return require('../winapi').NativeSerialTransport.open(port);
  try {
    return await PowerShellSerialTransport.open(port, workDir);
  } catch (err) {
    if (fallBackIfUnlaunchable(err)) return require('../winapi').NativeSerialTransport.open(port);
    throw err;
  }
}

/**
 * Opens the port (or the injected transport), runs `fn(protocol)` and always closes it. Logs how long the
 * operation waited for the port, how long opening it took and the total: the PP9-PLUS was slow at Opa and
 * Grilluos and the log is how we find out where the time goes.
 */
function onPort({ port, workDir, openTransport, protocolOpts, op = 'operación' }, fn) {
  const queuedAt = Date.now();
  return withPort(port, async () => {
    const startedAt = Date.now();
    let t;
    try {
      t = openTransport ? await openTransport(port)
        : isSimPort(port) ? simulatorFor(String(port).toUpperCase())
        : await openSerial(port, workDir);
    } catch (err) {
      logger.warn(`[fiscal] ${op} en ${port}: no abrió el puerto tras ${Date.now() - startedAt} ms (${err.message})`);
      throw err;
    }
    const openMs = Date.now() - startedAt;
    let ok = false;
    try {
      const r = await fn(new HkaProtocol(t, { silent: silentFor(port), ...(isSimPort(port) ? NO_SETTLE : {}), ...protocolOpts }));
      ok = true;
      return r;
    } finally {
      await t.close();
      logger.info(`[fiscal] ${op} en ${port}: ${ok ? 'OK' : 'falló'} en ${Date.now() - queuedAt} ms (cola ${startedAt - queuedAt} ms, abrir ${openMs} ms)`);
    }
  });
}

/**
 * Reads status + identity of the printer on `port`.
 * @param {{ port: string, workDir: string, openTransport?: (port: string) => Promise<import('./transport').Transport> }} args
 *        `openTransport` replaces the real COM port (tests use the simulator).
 */
function readFiscalStatus({ port, workDir, openTransport, protocolOpts }) {
  return onPort({ port, workDir, openTransport, protocolOpts, op: 'Leer la máquina' }, async (p) => {
    const info = await p.readInfo();
    noteModel(port, info.model);
    // Which S1 counter is the Z one (the manuals disagree): the next Z of U0X tells
    let nextZ = null;
    try { nextZ = parseU0X(await p.optionalQuery('U0X')).nextZ; } catch { nextZ = null; }
    return toStatusResult(port, { ...info, s1: withZCounter(info.s1, nextZ, info.model) });
  });
}


/**
 * Prints one invoice. Resolves `{ number, serial, printerDateTime, previous, model }`; rejects with a
 * FiscalEmitError whose `emitted` is false (safe to retry), true or 'unknown' (a person must check the paper).
 */
function emitFiscalInvoice({ port, document, workDir, openTransport, protocolOpts }) {
  return onPort({ port, workDir, openTransport, protocolOpts, op: 'Factura' }, async (p) => {
    const model = await modelOf(p);
    noteModel(port, model);
    const r = await emitInvoice(p, document, model);
    return { ...r, model: model.id };
  });
}

/**
 * Prints a credit note for an invoice (document.reference = number, date and serial of the invoice).
 * Resolves like emitFiscalInvoice plus `variant` (the reference syntax this printer took).
 */
function emitFiscalCreditNote({ port, document, variant, workDir, openTransport, protocolOpts }) {
  return onPort({ port, workDir, openTransport, protocolOpts, op: 'Nota de crédito' }, async (p) => {
    const model = await modelOf(p);
    noteModel(port, model);
    if (model.creditNote === false) {
      throw new FiscalEmitError('credit_note_unsupported', `RondApp todavía no hace notas de crédito en la ${model.id}: hazla en la máquina o con tu técnico. No se envió nada a la máquina.`, false);
    }
    const r = await emitCreditNote(p, document, model, variant);
    return { ...r, model: model.id };
  });
}

async function modelOf(p) {
  try {
    return findModel(parseSV(await p.query('SV')).model);
  } catch (e) {
    throw new FiscalEmitError(e.code || 'no_answer', `La impresora fiscal no responde: ${e.message}`, false);
  }
}

/**
 * Reporte X (lectura) o Z (cierre del día), or D (prints the printer's programming, nothing fiscal), or a copy
 * of an invoice / credit note / Z (kind "RF0000002" / "RC0000001" / "RZ0000008", see reprintDocument), or sets
 * the printer's clock (kind "H261216223000", see setPrinterClock).
 * Z with an open document is refused by the printer.
 * Before printing, the report's data is read without printing (U0X / U0Z: counters, bases, tax and IGTF of
 * the day) and returned as `data`, so the POS can keep the Z. For a Z the counter of S1 confirms it: it went
 * up by one → `number` is that Z. `data` is null if the printer did not answer U0X/U0Z (the report still prints).
 */
function runFiscalReport({ port, kind, workDir, openTransport, protocolOpts }) {
  const copy = /^R([FCZ])(\d{7})$/.exec(String(kind));
  if (copy) return reprintDocument({ port, mode: copy[1], number: Number(copy[2]), workDir, openTransport, protocolOpts });
  const clock = /^H(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(kind));
  if (clock) return setPrinterClock({ port, target: clock.slice(1), workDir, openTransport, protocolOpts });
  if (kind !== 'X' && kind !== 'Z' && kind !== 'D') return Promise.reject(new Error('Reporte inválido: use X, Z, D, R<F|C|Z><7 dígitos> o H<AAMMDDhhmmss>'));
  return onPort({ port, workDir, openTransport, protocolOpts, op: `Reporte ${kind}` }, async (p) => {
    const before = await p.waitReady();
    if (before.state === 'fiscal_document_open') throw new FiscalProtocolError('document_open', 'Hay un documento fiscal abierto: ciérralo o anúlalo antes del reporte');
    if (!before.ready) throw new FiscalProtocolError('not_ready', `La impresora fiscal no está lista: ${before.error.message}`);
    if (kind === 'D') {
      // "D" imprime la programación (tasas, cajero, nombres de los medios de pago, flags, firmware): no es fiscal.
      // Ningún status devuelve los nombres de los medios de pago, así que es la forma de verlos sin el técnico.
      if (await p.command('D') === 'nak') throw new FiscalProtocolError('rejected', 'La impresora rechazó imprimir la programación');
      return { kind, status: await p.waitReady(30000) };
    }
    // First report after starting the bridge: the model says whether to ask U0X/U0Z at all and the S1 order (SV, ~0,2 s)
    let model = portModels.get(String(port).toUpperCase());
    if (!model) {
      try { model = findModel(parseSV(await p.query('SV')).model); noteModel(port, model); } catch { /* unknown model: asks as before */ }
    }
    let data = null;
    try {
      data = parseU0X(await p.optionalQuery(kind === 'X' ? 'U0X' : 'U0Z'), kind === 'X' ? 'U0X' : 'U0Z');
    } catch {
      data = null;
    }
    const s1Before = withZCounter(parseS1(await p.query('S1')), data?.nextZ, model);
    const r = await p.command(kind === 'X' ? 'I0X' : 'I0Z');
    if (r === 'nak') throw new FiscalProtocolError('rejected', `La impresora rechazó el reporte ${kind}`);
    await new Promise((res) => setTimeout(res, kind === 'Z' ? p.opts.zSettleMs : p.opts.xSettleMs));
    const after = await p.waitReady(60000); // a Z report takes a while to print
    const s1Read = parseS1(await p.query('S1', { afterPrint: true }));
    const s1After = s1Before.zSwapped ? swapZ(s1Read) : s1Read;
    // Last documents per S1: the PP9-PLUS does not answer U0Z, and without them the Z has no range to reconcile
    const result = {
      kind, status: after, serial: s1After.serial || s1Before.serial, printerDateTime: s1After.printerDateTime, data,
      lastInvoice: s1After.lastInvoice ?? null, lastCreditNote: s1After.lastCreditNote ?? null, lastDebitNote: s1After.lastDebitNote ?? null,
    };
    if (kind === 'X') return result;
    let prev = s1Before.zReports;
    let now = s1After.zReports;
    // Which of the two S1 counters is the Z one differs between manuals and firmwares (the PP9-PLUS of
    // Grilluos follows v8.3: Z AFTER the fiscal-memory reports; U0X did not settle it). After a Z exactly one of
    // them goes up by one: that one is the Z
    if (prev !== null && now === prev && s1Before.fiscalMemoryReports !== null
      && s1After.fiscalMemoryReports === s1Before.fiscalMemoryReports + 1) {
      prev = s1Before.fiscalMemoryReports;
      now = s1After.fiscalMemoryReports;
    }
    if (prev !== null && now !== null && now !== prev + 1) {
      throw new FiscalProtocolError('z_not_done', `El contador de reportes Z pasó de ${prev} a ${now}: revisa el papel`);
    }
    return { ...result, number: now ?? data?.nextZ ?? null, previous: prev };
  });
}

/** The model of `port` (remembered, or one SV); null if the printer does not tell */
async function rememberedModel(p, port) {
  let model = portModels.get(String(port).toUpperCase());
  if (!model) {
    try { model = findModel(parseSV(await p.query('SV')).model); noteModel(port, model); } catch { model = null; }
  }
  return model;
}

/** Ready and with no fiscal document open, or throws saying why `what` cannot be done */
async function readyForCommand(p, what) {
  const before = await p.waitReady();
  if (before.state === 'fiscal_document_open') throw new FiscalProtocolError('document_open', `Hay un documento fiscal abierto: ciérralo o anúlalo antes de ${what}`);
  if (!before.ready) throw new FiscalProtocolError('not_ready', `La impresora fiscal no está lista: ${before.error.message}`);
}

const COPY_LABEL = { F: 'la factura', C: 'la nota de crédito', Z: 'el reporte Z' };

/**
 * Copia de una factura (F), nota de crédito (C) o reporte Z (Z) desde la memoria de auditoría (manual v8.3,
 * "Reimpresión por rango de número": R + modo + inicio + fin de 7 dígitos). Sale como COPIA: no es un
 * documento fiscal nuevo ni mueve contadores. Viaja como FISCAL_REPORT (kind "RF0000002") para no tener que
 * actualizar la extensión.
 */
function reprintDocument({ port, mode, number, workDir, openTransport, protocolOpts }) {
  const label = COPY_LABEL[mode];
  return onPort({ port, workDir, openTransport, protocolOpts, op: `Copia ${mode}${number}` }, async (p) => {
    await readyForCommand(p, 'reimprimir');
    // The Z counter of S1 depends on the model (withZCounter); the other two do not
    const model = mode === 'Z' ? await rememberedModel(p, port) : null;
    const s1 = mode === 'Z' ? withZCounter(parseS1(await p.query('S1')), null, model) : parseS1(await p.query('S1'));
    // Unknown model: which S1 counter is the Z one is a guess, so it does not block the copy
    const last = mode === 'F' ? s1.lastInvoice : mode === 'C' ? s1.lastCreditNote : (model && model.id !== 'unknown' ? s1.zReports : null);
    if (number < 1 || (last != null && number > last)) {
      throw new FiscalProtocolError('not_found', `Esta máquina no tiene ${label} ${number} (el último número es ${last ?? 0})`);
    }
    const n = String(number).padStart(7, '0');
    if (await p.command(`R${mode}${n}${n}`) === 'nak') throw new FiscalProtocolError('rejected', `La impresora rechazó reimprimir ${label} ${number}`);
    return { kind: `R${mode}`, number, serial: s1.serial, status: await p.waitReady(60000) };
  });
}

/**
 * Pone en hora la máquina (manual v8.3: PG DDMMYY fecha, PF HHMMSS hora). `target` = [AA, MM, DD, hh, mm, ss]
 * de la hora que manda el POS (la del servidor, en Caracas); lo que tarda el bridge en llegar a mandar PF se
 * suma, para que la máquina quede en la hora de ese momento y no unos segundos atrás. La fecha solo se manda si
 * cambia (no se puede retroceder a antes del último Z). La máquina solo lo acepta justo después de un Z, sin
 * documentos desde entonces: si no, contesta NAK y se dice eso.
 * Resolves { before, after } = printerDateTime de S1 antes y después.
 */
function setPrinterClock({ port, target, workDir, openTransport, protocolOpts }) {
  const receivedAt = Date.now();
  const [yy, mo, dd, hh, mi, ss] = target.map(Number);
  const targetMs = Date.UTC(2000 + yy, mo - 1, dd, hh, mi, ss); // "wall clock" de la máquina, sin zona
  if (Number.isNaN(targetMs) || mo < 1 || mo > 12 || dd < 1 || dd > 31 || hh > 23 || mi > 59 || ss > 59) {
    return Promise.reject(new FiscalProtocolError('bad_time', 'Hora inválida'));
  }
  const two = (n) => String(n).padStart(2, '0');
  const now = () => {
    const d = new Date(targetMs + (Date.now() - receivedAt));
    return { date: two(d.getUTCDate()) + two(d.getUTCMonth() + 1) + two(d.getUTCFullYear() % 100), time: two(d.getUTCHours()) + two(d.getUTCMinutes()) + two(d.getUTCSeconds()) };
  };
  const refused = 'La máquina no aceptó el cambio de hora: solo se puede justo después de un cierre Z, sin facturas desde entonces';
  return onPort({ port, workDir, openTransport, protocolOpts, op: 'Poner en hora' }, async (p) => {
    await readyForCommand(p, 'cambiar la hora');
    const s1 = parseS1(await p.query('S1'));
    const before = s1.printerDateTime;
    const machineDate = /^20(\d\d)-(\d\d)-(\d\d)T/.exec(before || '');
    if (!machineDate || `${machineDate[3]}${machineDate[2]}${machineDate[1]}` !== now().date) {
      if (await p.command('PG' + now().date) === 'nak') throw new FiscalProtocolError('rejected', refused);
    }
    if (await p.command('PF' + now().time) === 'nak') throw new FiscalProtocolError('rejected', refused);
    const after = parseS1(await p.query('S1', { afterPrint: true })).printerDateTime;
    logger.info(`[fiscal] hora de ${port}: ${before} → ${after}`);
    return { kind: 'H', before, after, serial: s1.serial };
  });
}

module.exports = { readFiscalStatus, emitFiscalInvoice, emitFiscalCreditNote, runFiscalReport, listSerialPorts, withPort, toStatusResult };
