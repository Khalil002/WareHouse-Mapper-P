// Warehouse data in PostgreSQL.
//
// The whole state is also kept in memory, because the shared model works on it and every read is
// served from it. A change runs on a copy; the rows that differ are written in one transaction,
// and only after the commit does the copy become the current state. Changes run one at a time.
import { demoState, emptyState, clone, checkIntegrity, ModelError, SCHEMA_VERSION } from '../public/shared/model.js';
import { transaction } from './pg.js';

const snake = (k) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const TIMES = new Set(['createdAt', 'updatedAt', 'ts']);
const BLANK_AS_NULL = new Set(['boxTypeId', 'externalId']); // '' in the model, NULL in the database

/** One table: which model fields it holds and, where it isn't just snake_case, the column name. */
function table(name, fields, columns = {}) {
  const cols = fields.split(' ').map((f) => [f, columns[f] || snake(f)]);
  const names = cols.map(([, c]) => c).join(', ');
  const source = `FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY e(v, n), jsonb_populate_record(NULL::${name}, e.v) r ORDER BY e.n`;
  const insert = `INSERT INTO ${name} (${names}) SELECT ${cols.map(([, c]) => `r.${c}`).join(', ')} ${source}`;
  const updates = cols.filter(([, c]) => c !== 'id').map(([, c]) => `${c} = EXCLUDED.${c}`).join(', ');
  return {
    name,
    insert,
    upsert: `${insert} ON CONFLICT (id) DO UPDATE SET ${updates}`,
    toRow: (o) => Object.fromEntries(cols.map(([f, c]) => {
      const v = o[f];
      if (TIMES.has(f)) {
        const d = new Date(v);
        if (Number.isNaN(d.getTime())) throw new ModelError(`${f} is not a valid date`);
        return [c, d.toISOString()];
      }
      return [c, v === undefined || (v === '' && BLANK_AS_NULL.has(f)) ? null : v];
    })),
    fromRow: (r) => Object.fromEntries(cols.map(([f, c]) => {
      if (TIMES.has(f)) return [f, r[c].toISOString()];
      return [f, r[c] === null && BLANK_AS_NULL.has(f) ? '' : r[c]];
    })),
  };
}

const T = {
  boxTypes: table('box_types', 'id name width depth height color'),
  products: table('products', 'id code description barcode category unitsPerBox boxTypeId weightKg reorderPoint color notes createdAt updatedAt'),
  warehouses: table('warehouses', 'id code name width length createdAt'),
  floors: table('floors', 'id warehouseId level name height width length'),
  placements: table('placements', 'id warehouseId floorId label x y boxTypeId boxWidth boxDepth boxHeight width depth productId boxes note createdAt updatedAt'),
  doors: table('doors', 'id warehouseId floorId label x y width depth height note'),
};
const MOVEMENTS = table('movements', 'seq id ts type productId productCode qty units from fromCode fromWarehouseId to toCode toWarehouseId reference externalId note user removedAreas', { from: 'from_id', to: 'to_id', user: 'user_name' });
const PARENTS_FIRST = Object.keys(T);

const itemsOf = (s, key) => (key === 'floors' ? s.warehouses.flatMap((w) => w.floors.map((f) => ({ ...f, warehouseId: w.id }))) : s[key] || []);
const rowsOf = (s, key) => new Map(itemsOf(s, key).map((o) => { const row = T[key].toRow(o); return [row.id, row]; }));
const write = (c, sql, rows) => (rows.length ? c.query(sql, [JSON.stringify(rows)]) : null);

async function load(pool) {
  return transaction(pool, async (c) => {
    const meta = (await c.query('SELECT * FROM app_state')).rows[0];
    if (!meta) return null;
    if (meta.schema_version !== SCHEMA_VERSION) throw new Error(`Unsupported data version ${meta.schema_version} (expected ${SCHEMA_VERSION})`);
    const s = { ...emptyState(), revision: meta.revision, lastSeq: meta.last_seq, settings: { doorColor: meta.door_color } };
    const read = async (t, order) => (await c.query(`SELECT * FROM ${t.name} ORDER BY ${order}`)).rows.map(t.fromRow);
    for (const key of PARENTS_FIRST) if (key !== 'floors') s[key] = await read(T[key], 'ord');
    const floors = await read(T.floors, 'ord');
    for (const w of s.warehouses) w.floors = floors.filter((f) => f.warehouseId === w.id).map(({ warehouseId, ...f }) => f);
    s.movements = (await read(MOVEMENTS, 'seq')).map(({ removedAreas, ...m }) => (removedAreas ? { ...m, removedAreas } : m));
    return s;
  }, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
}

/** Writes only what changed between two states. */
async function saveChanges(c, prev, next) {
  const before = {};
  const after = {};
  for (const key of PARENTS_FIRST) { before[key] = rowsOf(prev, key); after[key] = rowsOf(next, key); }
  for (const key of [...PARENTS_FIRST].reverse()) {
    const gone = [...before[key].keys()].filter((id) => !after[key].has(id));
    if (gone.length) await c.query(`DELETE FROM ${T[key].name} WHERE id = ANY($1)`, [gone]);
  }
  for (const key of PARENTS_FIRST) {
    const changed = [...after[key].values()].filter((r) => JSON.stringify(r) !== JSON.stringify(before[key].get(r.id)));
    await write(c, T[key].upsert, changed);
  }
  await write(c, MOVEMENTS.insert, next.movements.slice(prev.movements.length).map(MOVEMENTS.toRow));
}

/** Replaces everything (first start, import, reset). */
async function saveAll(c, next) {
  await c.query(`TRUNCATE ${[...PARENTS_FIRST.map((k) => T[k].name), 'movements'].join(', ')} RESTART IDENTITY`);
  for (const key of PARENTS_FIRST) await write(c, T[key].insert, itemsOf(next, key).map(T[key].toRow));
  await write(c, MOVEMENTS.insert, next.movements.map(MOVEMENTS.toRow));
}

export async function openDb(pool, { seedDemo = false } = {}) {
  let state = await load(pool);
  if (!state) {
    const first = seedDemo ? demoState() : emptyState();
    await transaction(pool, async (c) => {
      // If two servers start on an empty database, the second waits here and then uses the first one's data.
      const r = await c.query('INSERT INTO app_state (schema_version, revision, last_seq, door_color) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [SCHEMA_VERSION, first.revision, first.lastSeq, first.settings.doorColor]);
      if (r.rowCount) await saveAll(c, first);
    });
    state = await load(pool);
  }
  const problems = checkIntegrity(state);
  if (problems.length) console.warn(`[db] integrity warnings:\n  ${problems.join('\n  ')}`);

  let queue = Promise.resolve();
  const inTurn = (fn) => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };

  /** False if the database no longer holds the revision we started from. */
  const commit = (next, save) => transaction(pool, async (c) => {
    const r = await c.query('UPDATE app_state SET revision = $1, last_seq = $2, door_color = $3 WHERE revision = $4', [next.revision, next.lastSeq, next.settings.doorColor, state.revision]);
    if (!r.rowCount) return false;
    await save(c, next);
    return true;
  });

  const change = (make, save, committed) => inTurn(async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { next, result } = make();
      // A change that alters nothing (such as a repeated movement) needs no write.
      if (next.revision === state.revision) return result;
      if (await commit(next, save)) {
        state = next;
        committed?.();
        return result;
      }
      state = await load(pool); // e.g. the connection dropped during an earlier commit: catch up and redo
    }
    throw new ModelError('The data is being changed by another server. Try again.', 409, 'conflict');
  });

  return {
    get state() { return state; },

    /** Runs `fn` on a draft and saves it, all or nothing. `committed` runs right after the save. */
    mutate: (fn, committed) => change(() => {
      const next = clone(state);
      const result = fn(next);
      return { next, result };
    }, (c, next) => saveChanges(c, state, next), committed),

    /** Replaces the whole state (import, reset). Returns the new state. */
    replace: (build, committed) => change(() => {
      const next = { ...build(), revision: state.revision + 1 };
      return { next, result: next };
    }, saveAll, committed),

    ping: () => pool.query('SELECT 1'),
    /** Resolves when the changes in progress are done. */
    idle: () => queue,
  };
}
