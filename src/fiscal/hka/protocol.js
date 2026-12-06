/**
 * HKA protocol state machine over a byte transport (see ../transport.js for the interface).
 *
 * Rules from the manual (§9.1 of the plan):
 *  - ACK = frame and command accepted; NAK = bad LRC or command not valid in the current state.
 *  - SILENCE = printer busy (printing). It is NOT an error and the command must NOT be re-sent
 *    (it could duplicate a line): poll with ENQ until the printer is ready instead.
 *  - Data answers come as STX DATA ETX LRC, or as several STX DATA ETB LRC blocks that the host ACKs
 *    one by one, ending with EOT.
 */
const { STX, ETX, EOT, ENQ, ACK, NAK, ETB, buildFrame, parseFrame, decodeText } = require('./frame');
const { decodeStatus } = require('./status');
const { parseS1, parseS3, parseSV } = require('./parsers');
const { findModel } = require('./models');
const logger = require('../../logger');

const DEFAULTS = {
  ackTimeoutMs: 1500, // time to wait for ACK/NAK after a command before calling it "busy"
  frameTimeoutMs: 3000, // time to wait for a complete data frame
  readyTimeoutMs: 20000, // waitReady: max time polling ENQ
  pollMs: 250,
  // After a report the printer keeps printing (v8.5, Tabla 59): ~3 s after X, ~20 s after Z ("reporte de
  // estado de transmisión") before the next command
  xSettleMs: 3000,
  zSettleMs: 20000,
  // Status/report queries are read-only: one that gets no answer in time is asked again (after the printer
  // answers ENQ). The PP9-PLUS of Grilluos took more than 3 s right after printing or after another query.
  queryAttempts: 3,
  // Right after printing (a report, an invoice) the PP9-PLUS answers ENQ as "ready" but not the queries until
  // the paper is out (more than 9 s after an X): the reads that confirm what was printed keep asking this long
  afterPrintMs: 60000,
  drainMs: 100, // before a query, bytes that keep arriving (a late answer to an earlier one) are thrown away
};

/** Echo that starts the answer of each query: an answer that starts with another one is a late, stale answer */
const ANSWER_TAGS = ['U0X', 'U0Z', 'S1', 'S2', 'S3', 'S5', 'SV'];
const staleFor = (text, answer) => {
  const tag = ANSWER_TAGS.find((t) => answer.startsWith(t));
  return !!tag && !text.startsWith(tag);
};

class FiscalProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

class HkaProtocol {
  /**
   * @param {import('../transport').Transport} transport
   * @param {Partial<typeof DEFAULTS>} [opts]
   */
  constructor(transport, opts = {}) {
    this.t = transport;
    this.opts = { ...DEFAULTS, ...opts };
  }

  /** Reads until a complete frame arrives (or times out). Leading ACK/noise bytes are skipped. */
  async readFrame(timeoutMs = this.opts.frameTimeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let buf = Buffer.alloc(0);
    while (Date.now() < deadline) {
      const chunk = await this.t.read(Math.max(1, deadline - Date.now()));
      if (chunk && chunk.length) buf = Buffer.concat([buf, chunk]);
      if (buf.length === 1 && buf[0] === EOT) return { eot: true };
      const f = parseFrame(buf);
      if (f) return f;
    }
    throw new FiscalProtocolError('timeout', 'La impresora fiscal no respondió a tiempo');
  }

  /** Quick status. */
  async enq() {
    await this.t.write(Buffer.from([ENQ]));
    const f = await this.readFrame();
    // The late answer of a query that timed out is not a status: count it as no answer yet (waitReady asks again)
    if (!f.eot && f.data.length > 2 && staleFor('ENQ', decodeText(f.data))) throw new FiscalProtocolError('timeout', 'Llegó una respuesta atrasada en lugar del estado');
    if (f.eot || f.data.length < 2) throw new FiscalProtocolError('bad_status', 'Respuesta de estado inválida');
    if (!f.valid) throw new FiscalProtocolError('bad_lrc', 'Respuesta de estado con LRC inválido');
    return decodeStatus(f.data[0], f.data[1]);
  }

  /**
   * Polls ENQ while the printer is busy (it does not answer while printing) and returns its status as soon
   * as it answers. The caller checks `ready`: an error (no paper…) or an open document will not clear by
   * waiting, so they are returned right away instead of polling until the timeout.
   */
  async waitReady(timeoutMs = this.opts.readyTimeoutMs) {
    const start = Date.now();
    const deadline = start + timeoutMs;
    for (let tries = 1; Date.now() < deadline; tries++) {
      try {
        const st = await this.enq();
        if (tries > 1) logger.info(`[fiscal] ENQ: lista tras ${tries} intentos (${Date.now() - start} ms)`);
        return st;
      } catch (e) {
        if (e.code !== 'timeout') throw e;
      }
      await new Promise(r => setTimeout(r, this.opts.pollMs));
    }
    logger.warn(`[fiscal] ENQ: sin respuesta en ${Date.now() - start} ms`);
    throw new FiscalProtocolError('busy', 'La impresora fiscal sigue ocupada');
  }

  /**
   * Sends a command that only answers ACK/NAK (items, payments, reports…).
   * @returns {Promise<'ack' | 'nak' | 'busy'>}  'busy' = no answer: do NOT re-send, poll with waitReady().
   */
  async command(text) {
    const start = Date.now();
    const r = await this._commandOnce(text);
    // Only the first 3 characters (no customer names or RIFs in the log)
    logger.info(`[fiscal] ${String(text).slice(0, 3)}: ${r} en ${Date.now() - start} ms`);
    return r;
  }

  async _commandOnce(text) {
    await this.t.write(buildFrame(text));
    const deadline = Date.now() + this.opts.ackTimeoutMs;
    while (Date.now() < deadline) {
      const chunk = await this.t.read(Math.max(1, deadline - Date.now()));
      if (!chunk || !chunk.length) continue;
      if (chunk.includes(ACK)) return 'ack';
      if (chunk.includes(NAK)) {
        await this._logNak(text);
        return 'nak';
      }
    }
    return 'busy';
  }

  /**
   * After a NAK the printer's STS2 says why (invalid command, invalid value, no paper…): log it. Only the
   * first 3 characters of the command go to the log (enough to identify it; no customer names or RIFs).
   */
  async _logNak(text) {
    const cmd = String(text).slice(0, 3);
    try {
      const st = await this.enq();
      const hex = (n) => '0x' + n.toString(16).padStart(2, '0');
      logger.warn(`[fiscal] NAK a «${cmd}»: STS1=${hex(st.sts1)} (${st.mode}/${st.state}) STS2=${hex(st.sts2)} (${st.error.message})`);
    } catch (e) {
      logger.warn(`[fiscal] NAK a «${cmd}»; no se pudo leer el estado: ${e.message}`);
    }
  }

  /** Throws away whatever the printer is still sending (a late answer to an earlier query). */
  async drain() {
    for (;;) {
      const chunk = await this.t.read(this.opts.drainMs);
      if (!chunk || !chunk.length) return;
    }
  }

  /**
   * Sends a status/report query and returns the text of its answer (all blocks joined). Queries never print or
   * change anything, so one that times out (or gets the late answer of another query) is asked again, after the
   * printer answers ENQ. Fiscal commands go through command(), which never re-sends.
   * @param {{ attempts?: number, afterPrint?: boolean }} [opts]  attempts: 1 for optional reads that may not
   *   exist on every firmware. afterPrint: the read right after printing; it keeps asking until afterPrintMs.
   */
  async query(text, { attempts = this.opts.queryAttempts, afterPrint = false } = {}) {
    const deadline = afterPrint ? Date.now() + this.opts.afterPrintMs : 0;
    const more = (attempt) => (afterPrint ? Date.now() < deadline : attempt < attempts);
    const of = afterPrint ? '' : ` de ${attempts}`;
    const start = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        await this.drain();
        const answer = await this._queryOnce(text);
        if (!staleFor(text, answer)) {
          logger.info(`[fiscal] ${text}: ${Date.now() - start} ms${attempt > 1 ? ` (intento ${attempt})` : ''}`);
          return answer;
        }
        if (!more(attempt)) throw new FiscalProtocolError('stale', `Respuesta a ${text} fuera de orden`);
        logger.warn(`[fiscal] ${text}: llegó la respuesta atrasada de otra consulta, se pregunta de nuevo`);
      } catch (e) {
        if (e.code !== 'timeout' || !more(attempt)) {
          logger.warn(`[fiscal] ${text}: falló tras ${Date.now() - start} ms (${e.message})`);
          throw e;
        }
        logger.warn(`[fiscal] ${text} no respondió a tiempo (intento ${attempt}${of}), se pregunta de nuevo`);
        await this.waitReady().catch(() => {}); // busy: the next attempt's timeout decides
      }
    }
  }

  /**
   * A read not every firmware answers (U0X / U0Z): asked once. When the printer left it unanswered twice in a row,
   * the port stops asking for it until the bridge restarts (`opts.silent`, a Map shared by the operations on that
   * port): the PP9-PLUS of Opa never answers U0X, and each try cost 3 s plus retries of the S1 that came next.
   */
  async optionalQuery(text) {
    const silent = this.opts.silent;
    const key = text.slice(0, 2); // U0X and U0Z: a printer that ignores one ignores the other
    if (silent && (silent.get(key) || 0) >= 2) throw new FiscalProtocolError('skipped', `${text}: la máquina no lo responde`);
    try {
      const answer = await this.query(text, { attempts: 1 });
      silent?.delete(key);
      return answer;
    } catch (e) {
      if (silent && e.code === 'timeout') {
        const misses = (silent.get(key) || 0) + 1;
        silent.set(key, misses);
        if (misses === 2) logger.info(`[fiscal] ${text}: la máquina no lo responde, no se pregunta más hasta reiniciar el bridge`);
      }
      throw e;
    }
  }

  async _queryOnce(text) {
    await this.t.write(buildFrame(text));
    const parts = [];
    for (;;) {
      const f = await this.readFrame();
      if (f.eot) break;
      if (!f.valid) {
        await this.t.write(Buffer.from([NAK]));
        throw new FiscalProtocolError('bad_lrc', `Respuesta a ${text} con LRC inválido`);
      }
      parts.push(decodeText(f.data));
      if (f.terminator === ETX) break;
      await this.t.write(Buffer.from([ACK])); // ETB: ask for the next block
    }
    return parts.join('');
  }

  /**
   * Everything the plan asks to read when connecting (§9.3), with no fiscal side effects:
   * quick status, model (SV), counters/RIF/serial (S1) and tax rates (S3). S5 is kept raw.
   */
  async readInfo() {
    const status = await this.enq();
    const sv = parseSV(await this.query('SV'));
    const s1 = parseS1(await this.query('S1'));
    const s3 = parseS3(await this.query('S3'));
    let s5Raw = null;
    try {
      s5Raw = await this.query('S5', { attempts: 1 });
    } catch (e) {
      s5Raw = null; // optional: not every firmware answers S5
    }
    const model = findModel(sv.model);
    return { status, sv, model, s1, s3, s5Raw };
  }
}

module.exports = { HkaProtocol, FiscalProtocolError, DEFAULTS, STX, ETX };
