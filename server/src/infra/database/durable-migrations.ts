// @lifecycle canonical - Plans and applies durable-table migration steps as pure transforms over the snapshot rows
/**
 * Durable Migrations — what happens to the rows of a durable table when the schema moves on.
 *
 * `SqliteEngine` upgrades a database by snapshotting the durable tables, recreating the schema and
 * restoring the rows by column NAME, and it refuses the upgrade when a snapshot column has no
 * place in the new schema. A migration step is how a schema change says what happens instead: a
 * pure transform over the snapshot rows (never SQL), run between the snapshot and the restore, so
 * a rename is carried, and a removal declared in `droppedColumns`, rather than refused.
 *
 * The registered steps live here too (`DURABLE_MIGRATIONS`), each one a frozen description of the
 * rows as they were at the version it upgrades from.
 *
 * This module decides three things and does no I/O: which steps apply to an upgrade
 * (`planDurableMigrations`), what the snapshot looks like after they ran
 * (`applyDurableMigrations`), and which snapshot columns would be lost without any step having
 * declared the loss (`undeclaredColumnLoss`).
 */

import { LEGACY_WORKSPACE_PREFIX } from '#shared/utils/request-identity-scope.js';

/**
 * One snapshot row. Values are `unknown` because that is what the engine's `SELECT *` yields and
 * what its restore binds, so snapshot rows pass through without a cast.
 */
export type DurableRow = Readonly<Record<string, unknown>>;

/** Rows of each durable table carried across a schema recreate, keyed by table name. */
export type DurableSnapshot = ReadonlyMap<string, readonly DurableRow[]>;

export interface DurableMigration {
  /** Runs when upgrading across `toVersion - 1` -> `toVersion`. */
  readonly toVersion: number;
  /** Durable tables this step rewrites. */
  readonly tables: readonly string[];
  /** Columns this step deliberately removes, per table; anything else missing is undeclared loss. */
  readonly droppedColumns?: Readonly<Record<string, readonly string[]>>;
  readonly summary: string;
  /** Must not mutate its input. */
  migrate(snapshot: DurableSnapshot): DurableSnapshot;
}

/** Oldest schema version a migration path exists from; an older database is refused, not upgraded. */
export const MIGRATION_FLOOR = 35;

// v35–v37 stored the isolating key in tenant_id. A config file has a stable location,
// but a folder name cannot identify a checkout, so preserve it for explicit legacy reads.
function rekeyWorkspace(table: string, row: DurableRow): DurableRow {
  const tenant = row['tenant_id'];
  if (typeof tenant !== 'string' || tenant === '') {
    throw new Error(
      `Durable table ${table}: a row has no tenant_id (${String(tenant)}), so the v38 step cannot ` +
        'determine its workspace. The upgrade was rolled back.'
    );
  }
  // An experimental v36 used the new keys already. Re-keying those rows from their
  // owner would combine unrelated projects under legacy:local, even for history without objects.
  const alreadyScoped =
    table === 'version_history' ? !('organization_id' in row) : 'workspace_id' in row;
  if (alreadyScoped) {
    throw new Error(
      `Durable table ${table} is already workspace-scoped. Refusing to overwrite its workspace ids. ` +
        'Restore the database backup from before the experimental workspace upgrade.'
    );
  }
  const workspace = tenant.startsWith('config:') ? tenant : `${LEGACY_WORKSPACE_PREFIX}${tenant}`;
  return { ...row, tenant_id: 'local', workspace_id: workspace };
}

const V38_REKEYED_TABLES = ['version_history', 'objects', 'version_entries'] as const;

const V38_WORKSPACE_SCOPE: DurableMigration = {
  toVersion: 38,
  tables: V38_REKEYED_TABLES,
  droppedColumns: { version_history: ['organization_id'] },
  summary:
    "Set tenant_id to 'local' and workspace_id to the config location or the prefixed prior scope. " +
    'Drop organization_id from version_history.',
  migrate(snapshot) {
    const next = new Map(snapshot);
    for (const table of V38_REKEYED_TABLES) {
      const rows = snapshot.get(table);
      if (rows !== undefined) {
        next.set(
          table,
          rows.map((row) => rekeyWorkspace(table, row))
        );
      }
    }
    return next;
  },
};

export const DURABLE_MIGRATIONS: readonly DurableMigration[] = [
  {
    toVersion: 37,
    tables: ['skills_sync_manifests'],
    droppedColumns: { skills_sync_manifests: ['version', 'version_date'] },
    summary: 'skills_sync_manifests drops the version stamp nothing read',
    // The restore leaves a declared dropped column behind, so the rows need no rewrite.
    migrate: (snapshot) => snapshot,
  },
  V38_WORKSPACE_SCOPE,
];

export type MigrationPlan =
  | { kind: 'steps'; steps: readonly DurableMigration[] }
  | { kind: 'below-floor'; from: number; floor: number };

/**
 * Select the steps that carry a database at version `from` up to `to`, ascending by `toVersion`.
 *
 * A malformed registry (duplicate `toVersion`, or a step at or below the floor) throws: it is a
 * programmer error, and carrying on would run steps in an order nobody declared.
 */
export function planDurableMigrations(
  from: number,
  to: number,
  registry: readonly DurableMigration[] = DURABLE_MIGRATIONS
): MigrationPlan {
  if (from > to) {
    throw new Error(`Cannot plan a durable migration downward: from v${from} to v${to}.`);
  }
  assertRegistryWellFormed(registry);
  if (from < MIGRATION_FLOOR) {
    return { kind: 'below-floor', from, floor: MIGRATION_FLOOR };
  }
  const steps = registry
    .filter((step) => step.toVersion > from && step.toVersion <= to)
    .sort((left, right) => left.toVersion - right.toVersion);
  return { kind: 'steps', steps };
}

/** Fold the steps over the snapshot in the order given; the input snapshot is left untouched. */
export function applyDurableMigrations(
  snapshot: DurableSnapshot,
  steps: readonly DurableMigration[]
): DurableSnapshot {
  return steps.reduce<DurableSnapshot>((current, step) => step.migrate(current), snapshot);
}

/**
 * Every column any snapshot row carries, in first-seen order. The union rather than the first
 * row's keys: a migration step may give some rows a key others lack, and a column only the later
 * rows carry would otherwise be dropped without being counted as a loss.
 */
export function snapshotColumns(rows: readonly DurableRow[]): string[] {
  const columns = new Set<string>();
  for (const row of rows) {
    for (const column of Object.keys(row)) {
      columns.add(column);
    }
  }
  return [...columns];
}

/**
 * Snapshot columns of `table` that are absent from the new schema and that no step declared in
 * `droppedColumns[table]`. Sorted so the message an operator reads is stable.
 */
export function undeclaredColumnLoss(
  table: string,
  snapshotColumns: readonly string[],
  newColumns: ReadonlySet<string>,
  steps: readonly DurableMigration[]
): string[] {
  const declared = declaredDroppedColumns(table, steps);
  return snapshotColumns
    .filter((column) => !newColumns.has(column) && !declared.has(column))
    .sort();
}

/** Every column of `table` that some step declares in `droppedColumns`. */
export function declaredDroppedColumns(
  table: string,
  steps: readonly DurableMigration[]
): ReadonlySet<string> {
  return new Set(steps.flatMap((step) => step.droppedColumns?.[table] ?? []));
}

function assertRegistryWellFormed(registry: readonly DurableMigration[]): void {
  const seen = new Set<number>();
  for (const step of registry) {
    if (step.toVersion <= MIGRATION_FLOOR) {
      throw new Error(
        `Durable migration to v${step.toVersion} is at or below the floor v${MIGRATION_FLOOR}: ` +
          'a database that old is refused at startup rather than upgraded, so the step could ' +
          'never run.'
      );
    }
    if (seen.has(step.toVersion)) {
      throw new Error(`Two durable migrations declare toVersion v${step.toVersion}.`);
    }
    seen.add(step.toVersion);
  }
}
