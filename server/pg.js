// PostgreSQL connection: pool, transactions, migrations and error translation.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { ModelError } from '../public/shared/model.js';

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
const MIGRATION_LOCK = 7301; // any fixed number: makes servers that start together take turns
const STARTING_UP = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', '57P03']);

// Box counts and sequence numbers stay far below 2^53, so plain numbers are safe.
const getTypeParser = (oid, format) => (oid === pg.types.builtins.INT8 ? Number : pg.types.getTypeParser(oid, format));

/** Without `databaseUrl`, the standard PGHOST, PGUSER, PGPASSWORD and PGDATABASE variables apply. */
export async function openPool({ databaseUrl, waitSeconds = 30 }) {
  const pool = new pg.Pool({ connectionString: databaseUrl || undefined, types: { getTypeParser }, connectionTimeoutMillis: 5000 });
  pool.on('error', (e) => console.warn(`[pg] idle connection lost: ${e.message}`));
  try {
    for (const deadline = Date.now() + waitSeconds * 1000; ;) {
      try { await pool.query('SELECT 1'); break; } catch (e) {
        if (!STARTING_UP.has(e.code) || Date.now() > deadline) throw new Error(`Can't connect to PostgreSQL (check DATABASE_URL): ${e.message || e.code}`, { cause: e });
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    await migrate(pool);
  } catch (e) { await pool.end(); throw e; }
  return pool;
}

/** Runs `fn(client)` in one transaction: everything is committed, or nothing. */
export async function transaction(pool, fn, begin = 'BEGIN') {
  const client = await pool.connect();
  const ignore = () => {}; // a lost connection also rejects the running query, which is handled below
  client.on('error', ignore);
  let broken;
  try {
    await client.query(begin);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch((err) => { broken = err; });
    throw e;
  } finally {
    client.off('error', ignore);
    client.release(broken);
  }
}

async function migrate(pool) {
  const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
  await transaction(pool, async (c) => {
    await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await c.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const unknown = [...done].filter((n) => !files.includes(n));
    if (unknown.length) throw new Error(`The database is newer than this version of the app (${unknown.join(', ')})`);
    for (const f of files) {
      if (done.has(f)) continue;
      await c.query(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'));
      await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
    }
  });
}

/** Turns a database error into the API error the caller should see; null if it is a real bug. */
export function toApiError(e) {
  const code = String(e?.code || '');
  if (code === '23505') return new ModelError('That id, code or label is already in use', 409, 'conflict');
  if (/^23...$/.test(code)) return new ModelError('The change conflicts with other data', 409, 'conflict');
  if (/^22...$/.test(code)) return new ModelError('The request contains a value that can\'t be stored', 400, 'invalid_request');
  const lost = /^(08|53|57P)/.test(code) || /^E[A-Z]+$/.test(code) || /connection terminated|timeout exceeded when trying to connect|not queryable/i.test(e?.message || '');
  return lost ? new ModelError('The database is not available right now. Try again shortly.', 503, 'database_unavailable') : null;
}
