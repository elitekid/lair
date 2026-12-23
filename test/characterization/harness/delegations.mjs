// Read and seed delegations across storage formats. Preserve array order without simulating normalization or trimming to 50 entries.
// Use table rows if sqlite_master lists delegations, otherwise use the delegations array in session header JSON (sessions.record).
// The caller owns and closes the database handle, such as node:sqlite DatabaseSync.

export const hasDelegationTable = (db) => db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='delegations'").get() !== undefined;

// Mode 'replace' (default) replaces session delegations with list. Mode 'append' adds list after existing entries.
export const injectDelegations = (db, sessionId, list, { mode = 'replace' } = {}) => {
  assertMode(mode);
  if (hasDelegationTable(db)) {
    if (mode === 'replace') db.prepare('DELETE FROM delegations WHERE session_id=?').run(sessionId);
    const top = db.prepare('SELECT MAX(seq) AS top FROM delegations WHERE session_id=?').get(sessionId);
    const first = top?.top === null || top?.top === undefined ? 0 : Number(top.top) + 1;
    const insert = db.prepare('INSERT INTO delegations (session_id, id, seq, record) VALUES (?, ?, ?, ?)');
    list.forEach((item, index) => insert.run(sessionId, item.id, first + index, JSON.stringify(item)));
    return;
  }
  const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId);
  if (!row) throw new Error(`대화 행이 있어야 해: ${sessionId}`);
  const head = JSON.parse(String(row.record));
  const next = mode === 'append' ? [...(head.delegations ?? []), ...list] : list;
  db.prepare('UPDATE sessions SET record=? WHERE id=?').run(JSON.stringify({ ...head, delegations: next }), sessionId);
};

// Read table rows in seq order and propagate errors. Without the table, return header delegations or an empty array.
export const readDelegationsRaw = (db, sessionId) => {
  if (hasDelegationTable(db)) {
    return db.prepare('SELECT record FROM delegations WHERE session_id=? ORDER BY seq').all(sessionId).map(item => JSON.parse(String(item.record)));
  }
  const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId);
  if (!row) return [];
  return JSON.parse(String(row.record)).delegations ?? [];
};

const assertMode = (mode) => {
  if (mode !== 'replace' && mode !== 'append') throw new Error(`알 수 없는 mode: ${mode}`);
};
