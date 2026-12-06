/**
 * Windows PowerShell, or the fallback when it is missing.
 *
 * Since 2.5.0 the Windows API (./winapi.js) is the default for printers, COM ports and the fiscal printer.
 * Each PowerShell call starts a new process, and Windows PowerShell checks certificates online when it starts:
 * with the LAN up and the internet down that check waits for its timeouts (tens of seconds). Opa, 2026-12-05:
 * the fiscal port did not open in time, the late PowerShell kept COM3 and every invoice after it failed. The
 * Windows API path is the one Grilluos has used since 2026-11-17 (no PowerShell on that PC).
 *
 * PowerShell remains the fallback when the Windows API cannot be loaded. Some PCs have a broken PATH (missing
 * System32\WindowsPowerShell\v1.0), so it is launched by its absolute path.
 *
 * RONDAPP_WIN_POWERSHELL=1 forces PowerShell; RONDAPP_WIN_NATIVE=1 forces the Windows API.
 */
const fs = require('fs');
const path = require('path');
const logger = require('./logger');

const IS_WIN = process.platform === 'win32';

function resolvePowerShell() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const full = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try { return fs.existsSync(full) ? full : null; } catch (_) { return null; }
}

const POWERSHELL = IS_WIN ? resolvePowerShell() : null;

/** null until the first call: loading the Windows API is lazy (it needs koffi, only on Windows) */
let usePowerShell = null;

function choosePowerShell() {
  if (!IS_WIN || !POWERSHELL) return false;
  if (process.env.RONDAPP_WIN_NATIVE === '1') return false;
  if (process.env.RONDAPP_WIN_POWERSHELL === '1') return true;
  try {
    require('./winapi').load();
    return false;
  } catch (err) {
    logger.warn(`No se pudo cargar la API de Windows (${err.message}): se usa PowerShell`);
    return true;
  }
}

/** true → use PowerShell; false → use ./winapi.js */
function powerShellAvailable() {
  if (usePowerShell === null) usePowerShell = choosePowerShell();
  return usePowerShell;
}

/**
 * If `err` means PowerShell could not be launched at all (missing, blocked), switch to the Windows API for
 * the rest of the session and return true so the caller retries that way. Errors from inside a script → false.
 */
function fallBackIfUnlaunchable(err) {
  const code = err && err.code;
  if (!powerShellAvailable() || !['ENOENT', 'EACCES', 'EPERM', 'UNKNOWN'].includes(code)) return false;
  usePowerShell = false;
  logger.warn(`No se pudo ejecutar PowerShell (${code}): se usa la API de Windows desde ahora`);
  return true;
}

function describeBackend() {
  if (!IS_WIN) return 'CUPS';
  return powerShellAvailable() ? `PowerShell (${POWERSHELL})` : 'API de Windows (sin PowerShell)';
}

module.exports = { POWERSHELL, powerShellAvailable, fallBackIfUnlaunchable, describeBackend };
