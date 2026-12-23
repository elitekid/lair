// Open lair.sqlite read-only and SELECT * from each table ordered by all primary key columns and rowid.
// Random UUID primary keys vary read order across runs. Apply sortDumpRows before comparing or recording.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

const quote = (name) => `"${String(name).replaceAll('"', '""')}"`;

/** Default to all user tables if tables is absent. Prefer calling after shutdown, though committed WAL changes remain visible while running. */
export function dumpTables(directory, tables) {
  const db = new DatabaseSync(join(directory, 'lair.sqlite'), { readOnly: true });
  try {
    const names = tables ?? db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
    const out = {};
    for (const name of names) {
      const info = db.prepare(`PRAGMA table_info(${quote(name)})`).all();
      const key = info.filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk).map(column => quote(column.name));
      let rows;
      try {
        rows = db.prepare(`SELECT * FROM ${quote(name)} ORDER BY ${[...key, 'rowid'].join(', ')}`).all();
      } catch {
        // Table without rowid.
        rows = db.prepare(`SELECT * FROM ${quote(name)}${key.length ? ` ORDER BY ${key.join(', ')}` : ''}`).all();
      }
      out[name] = rows.map(row => ({ ...row }));
    }
    return out;
  } finally {
    db.close();
  }
}

/**
 * Sort only dump rows by JSON string, preserving table name and response array order.
 * On normalized dumps, aliases established by earlier responses ensure consistent ordering for identical inputs.
 */
export function sortDumpRows(dump) {
  const out = {};
  for (const [name, rows] of Object.entries(dump)) {
    out[name] = rows.map(row => ({ text: JSON.stringify(row), row }))
      .sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0))
      .map(item => item.row);
  }
  return out;
}

/**
 * Call after a scenario edits turns directly in format 49.
 * Insert missing turn_details rows as '{}' because seeded turns lack all three fields. Remove orphan details. Skip legacy formats without this table.
 */
export function syncTurnDetails(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='turn_details'").get()) return;
  db.exec(`DELETE FROM turn_details WHERE NOT EXISTS (SELECT 1 FROM turns t WHERE t.session_id = turn_details.session_id AND t.position = turn_details.position AND t.id = turn_details.id);
    INSERT INTO turn_details (session_id, position, id, record) SELECT session_id, position, id, '{}' FROM turns t
      WHERE NOT EXISTS (SELECT 1 FROM turn_details d WHERE d.session_id = t.session_id AND d.position = t.position);`);
}
