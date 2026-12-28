// Append-only security log (JSON lines): sign-ins, account and token changes.
import fs from 'node:fs';
import path from 'node:path';

export function openAudit(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return {
    log(event, details = {}) {
      const line = JSON.stringify({ ts: new Date().toISOString(), event, ...details });
      fs.appendFile(file, `${line}\n`, { mode: 0o600 }, (e) => { if (e) console.warn(`[audit] ${e.message}`); });
    },
    /** The newest `limit` entries, newest first. */
    tail(limit = 200) {
      if (!fs.existsSync(file)) return [];
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-limit).reverse().map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    },
  };
}
