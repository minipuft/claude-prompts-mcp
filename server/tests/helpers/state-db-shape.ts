/**
 * Read-only views of a `state.db` file for schema-upgrade tests: a connection opened only for one
 * read, and the file's schema SHAPE — every table's `PRAGMA table_info`, its indexes with their
 * columns, and the view names — so a migrated file can be compared with a freshly created one.
 */

import { DatabaseSync } from 'node:sqlite';

/** What `PRAGMA table_info` + `index_list` + `index_info` say about every table, and the views. */
export interface SchemaShape {
  readonly tables: Record<string, { columns: unknown[]; indexes: unknown[] }>;
  readonly views: string[];
}

/** Open `file` read-only for one read, closing it whatever `read` does. */
export function readOnly<T>(file: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

/** The schema shape of `file`, in name order so two files compare with `toEqual`. */
export function readShape(file: string): SchemaShape {
  return readOnly(file, (db) => {
    const names = (type: string): string[] =>
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT GLOB 'sqlite_*'")
          .all(type) as Array<{ name: string }>
      )
        .map((row) => row.name)
        .sort();
    const tables: SchemaShape['tables'] = {};
    for (const table of names('table')) {
      const indexes = (
        db.prepare(`PRAGMA index_list("${table}")`).all() as Array<
          { name: string } & Record<string, unknown>
        >
      )
        .sort((left, right) => left.name.localeCompare(right.name))
        .map((index) => ({
          ...index,
          columns: db.prepare(`PRAGMA index_info("${index.name}")`).all(),
        }));
      tables[table] = { columns: db.prepare(`PRAGMA table_info("${table}")`).all(), indexes };
    }
    return { tables, views: names('view') };
  });
}
