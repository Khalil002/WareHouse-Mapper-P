// Tiny JSON-file persistence with atomic writes. Zero dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { demoState, emptyState, checkIntegrity, removeEmptyAreas, SCHEMA_VERSION } from '../public/shared/model.js';

export function openDb(file, { seedDemo = true } = {}) {
  let state;
  if (fs.existsSync(file)) {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!state.schemaVersion || state.schemaVersion > SCHEMA_VERSION) {
      throw new Error(`${file}: unsupported schemaVersion ${state.schemaVersion}`);
    }
    const emptied = removeEmptyAreas(state);
    if (emptied.length) console.log(`[db] removed ${emptied.length} empty box areas`);
    const problems = checkIntegrity(state);
    if (problems.length) console.warn(`[db] integrity warnings:\n  ${problems.join('\n  ')}`);
  } else {
    state = seedDemo ? demoState() : emptyState();
  }

  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  if (!fs.existsSync(file)) save();

  return {
    get state() { return state; },
    /** Replace the whole state (import / reset). */
    replace(next) { state = next; save(); },
    save,
  };
}
