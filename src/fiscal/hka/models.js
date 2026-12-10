/**
 * HKA protocol family: per-model differences (PROVIDENCIA_00093_ANALISIS_Y_PLAN.md §4.2, from the manual's
 * character table). The driver trims texts to these lengths and offers 16 or 24 payment codes.
 * `status`: 'tested' once a real customer used it for invoice + credit note + Z; until then 'untested'.
 * `sv`: code the printer answers to SV (manual v8.5, Tabla 58: "Z7C" = HKA-80…); the serial starts with it too.
 * `s1`: layout of the S1 answer (v8.5, Tabla 45): 'large' (with debit notes, 16 fields) or 'small' (14 fields).
 * `creditNote: false`: RondApp must not send credit notes to it (none today: every credit note is checked with S2
 * right after its first item, see invoice.js).
 * `creditNoteVariants`: the only reference syntax to try (no fallback that would burn a number). The PP9-PLUS of
 * Grilluos ACKed and ignored the manual reference lines (iF*, iD*, iI*) three times (2026-12-01: invoice 370, voided
 * 371 and 372); a working HKA integration (KochP1/FiscalPrinter, through tfhkaif.dll) sends client first, then
 * iF:<8 digits>, iD:ddMMyy, iI:<serial>, and d0–d3 items with no comment line.
 * `creditNoteComment: false`: no "@" comment in its credit notes (on that PP9-PLUS the comment opened the invoice).
 * `u0: false`: never answers U0X / U0Z (PP9-PLUS of Opa and Grilluos). They are not asked from the first operation:
 * each unanswered one cost ~3 s, and 38 s before the Z of Opa (2026-12-07) after a restart of the bridge.
 * `s1Z: 'v83'`: S1 brings the Z counter AFTER the fiscal-memory reports one (manual v8.3 order). Used when U0X cannot
 * tell (models with `u0: false`): «Leer la máquina» of Opa said «Último Z: 0» with Z 7 done (2026-12-09).
 */
const MODELS = [
  { id: 'HKA-80', sv: 'Z7C', s1: 'large', maker: 'The Factory HKA', paymentMethods: 24, debitNote: true, rif: 40, name: 40, extraLines: 10, extraWidth: 40, comment: 40, description: 127, status: 'untested' },
  { id: 'HKA-112', sv: 'Z7A', s1: 'small', maker: 'The Factory HKA', paymentMethods: 16, debitNote: false, rif: 40, name: 40, extraLines: 10, extraWidth: 40, comment: 40, description: 116, status: 'untested' },
  { id: 'SRP-812', sv: 'Z1F', s1: 'large', maker: 'Bixolon', paymentMethods: 24, debitNote: true, rif: 40, name: 40, extraLines: 10, extraWidth: 40, comment: 40, description: 127, status: 'untested' },
  { id: 'SRP-350', sv: 'Z1B', s1: 'small', maker: 'Bixolon', paymentMethods: 16, debitNote: false, rif: 47, name: 43, extraLines: 10, extraWidth: 56, comment: 40, description: 37, status: 'untested' },
  { id: 'SRP-270', sv: 'Z1A', s1: 'small', maker: 'Bixolon', paymentMethods: 16, debitNote: false, rif: 35, name: 31, extraLines: 10, extraWidth: 40, comment: 40, description: 26, status: 'untested' },
  { id: 'SRP-280', sv: 'Z1E', s1: 'small', maker: 'Bixolon', paymentMethods: 16, debitNote: false, rif: 33, name: 40, extraLines: 10, extraWidth: 40, comment: 40, description: 120, status: 'untested' },
  { id: 'SPP-R200II', maker: 'Bixolon', paymentMethods: 24, debitNote: true, rif: 40, name: 40, extraLines: 10, extraWidth: 40, comment: 40, description: 127, status: 'untested' },
  { id: 'DT-230', sv: 'Z6B', s1: 'large', maker: 'Dascom', paymentMethods: 24, debitNote: true, rif: 40, name: 40, extraLines: 10, extraWidth: 40, comment: 40, description: 127, status: 'untested' },
  { id: 'TALLY-1125', sv: 'Z6A', s1: 'small', maker: 'Dascom', paymentMethods: 16, debitNote: false, rif: 29, name: 38, extraLines: 2, extraWidth: 38, comment: 39, description: 118, status: 'untested' },
  { id: 'TALLY-1140', sv: 'Z6C', s1: 'large', maker: 'Dascom', paymentMethods: 24, debitNote: true, rif: 40, name: 40, extraLines: 10, extraWidth: 40, comment: 40, description: 120, status: 'untested' },
  { id: 'PP9-PLUS', sv: 'ZZP', s1: 'large', maker: 'Aclas', paymentMethods: 24, debitNote: true, rif: 38, name: 34, extraLines: 10, extraWidth: 40, comment: 40, description: 120, creditNoteVariants: ['colon'], creditNoteComment: false, u0: false, s1Z: 'v83', status: 'tested' },
  { id: 'PP9', sv: 'ZZH', s1: 'large', maker: 'Aclas', paymentMethods: 24, debitNote: true, rif: 38, name: 34, extraLines: 10, extraWidth: 40, comment: 40, description: 120, creditNoteVariants: ['colon'], creditNoteComment: false, status: 'untested' },
  { id: 'PP1F3', maker: 'Aclas', paymentMethods: 16, debitNote: false, rif: 23, name: 19, extraLines: 10, extraWidth: 32, comment: 31, description: 33, status: 'untested' },
  { id: 'P3100DL', sv: 'ZYA', s1: 'large', maker: 'Pantum', paymentMethods: 24, debitNote: true, rif: 24, name: 20, extraLines: 2, extraWidth: 33, comment: 27, description: 127, status: 'untested' },
  { id: 'HSP7000', sv: 'ZPA', s1: 'small', maker: 'Star', paymentMethods: 16, debitNote: false, rif: 47, name: 43, extraLines: 10, extraWidth: 50, comment: 40, description: 120, status: 'untested' },
  { id: 'ML1120', maker: 'OKI', paymentMethods: 16, debitNote: false, rif: 30, name: 26, extraLines: 3, extraWidth: 39, comment: 40, description: 105, status: 'untested' },
  { id: 'KUBE', s1: 'small', maker: 'Custom', paymentMethods: 16, debitNote: false, rif: 47, name: 43, extraLines: 10, extraWidth: 56, comment: 40, description: 120, status: 'untested' },
];

/** The most restrictive limits of the family: used when the model is not recognised. */
const SAFE_DEFAULT = {
  id: 'unknown', maker: null, paymentMethods: 16, debitNote: false,
  rif: 23, name: 19, extraLines: 2, extraWidth: 32, comment: 27, description: 26, status: 'unknown',
};

const norm = (s) => String(s || '').toUpperCase().replace(/[\s_]/g, '').replace(/-/g, '');

/**
 * Model from the SV answer: the manual's code ("Z7C" = HKA-80) or, on older firmware, the name ("HKA80",
 * "SRP-812"; tolerant to dashes and spaces). Longer names first: "PP9-PLUS" must not be taken for "PP9".
 */
function findModel(svModel) {
  const n = norm(svModel);
  if (!n) return SAFE_DEFAULT;
  return MODELS.find(m => m.sv && n.startsWith(m.sv))
    || [...MODELS].sort((a, b) => norm(b.id).length - norm(a.id).length).find(m => n.includes(norm(m.id)))
    || SAFE_DEFAULT;
}

module.exports = { MODELS, SAFE_DEFAULT, findModel };
