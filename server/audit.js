// Append-only security log: sign-ins, account and token changes.
const clean = (v) => (typeof v === 'string' ? v.replaceAll('\0', '').toWellFormed() : v); // text PostgreSQL accepts

export function openAudit(pool) {
  return {
    /** Never fails the request it describes. */
    async log(event, details = {}) {
      const safe = Object.fromEntries(Object.entries(details).map(([k, v]) => [k, clean(v)]));
      try {
        await pool.query('INSERT INTO audit_log (event, details) VALUES ($1, $2)', [event, JSON.stringify(safe)]);
      } catch (e) { console.warn(`[audit] ${event} not recorded: ${e.message}`); }
    },
    /** The newest `limit` entries, newest first. */
    async tail(limit = 200) {
      const { rows } = await pool.query('SELECT ts, event, details FROM audit_log ORDER BY id DESC LIMIT $1', [limit]);
      return rows.map((r) => ({ ts: r.ts.toISOString(), event: r.event, ...r.details }));
    },
  };
}
