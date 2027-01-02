// @lifecycle canonical - SQLite-based state store with continuity-scope isolation.
/**
 * SQLite State Store
 *
 * Implements StateStore using native node:sqlite (via SqliteEngine).
 * Isolates rows on `workspace_id`; `tenant_id` records the owner and is never a filter.
 *
 * Features:
 * - ACID transactions for data integrity
 * - Continuity scope isolation by default
 * - Queryable state (vs opaque JSON files)
 * - Automatic table creation and schema management
 * - File-backed natively (no manual persist() needed)
 *
 * Prerequisites:
 * - SqliteEngine must be initialized before using this store
 * - Table schema is defined in SqliteEngine's embedded schema
 */

import type { DatabasePort, StateStore, StateStoreOptions } from '#shared/types/persistence.js';
import type { SqliteStateStoreConfig } from './interface.js';
import type { Logger } from '../../logging/index.js';

import { resolveContinuityScopeId, resolveTenantId } from '#shared/utils/request-identity-scope.js';

type ResolvedStateScope = {
  /** Where the row lives: the `workspace_id` every read and delete filters on. */
  workspaceId: string;
  /** Who owns the row: the `tenant_id` a write records, never filtered on. */
  tenantId: string;
};

export class SqliteStateStore<T> implements StateStore<T> {
  private readonly tableName: string;
  private readonly stateColumn: string;
  private readonly discriminatorKey?: string;
  private readonly defaultState: () => T;
  private readonly logger?: Logger;
  private readonly db: DatabasePort;

  constructor(db: DatabasePort, config: SqliteStateStoreConfig, logger?: Logger) {
    this.db = db;
    this.tableName = config.tableName;
    this.stateColumn = config.stateColumn ?? 'state';
    this.discriminatorKey = config.key;
    this.defaultState = config.defaultState as () => T;
    this.logger = logger;
  }

  async ensureInitialized(): Promise<void> {
    // SqliteEngine handles initialization and schema creation
    if (!this.db.isInitialized()) {
      throw new Error(
        `[SqliteStateStore] SqliteEngine not initialized. Call SqliteEngine.initialize() first.`
      );
    }
    this.logger?.debug?.(`[SqliteStateStore] Store ready for table: ${this.tableName}`);
  }

  async load(options?: StateStoreOptions): Promise<T> {
    const scope = this.resolveScope(options);

    try {
      const result = this.findRowByScope(scope);

      if (!result) {
        this.logger?.debug?.(
          `[SqliteStateStore] No state found for scope ${scope.workspaceId} in ${this.tableName}, using default`
        );
        return this.defaultState();
      }

      const stateData = result[this.stateColumn];
      if (typeof stateData === 'string') {
        return JSON.parse(stateData) as T;
      }

      // State might already be parsed (depending on SQLite driver behavior)
      return stateData as T;
    } catch (error) {
      this.logger?.warn?.(
        `[SqliteStateStore] Failed to load state: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return this.defaultState();
    }
  }

  async save(state: T, options?: StateStoreOptions): Promise<void> {
    const scope = this.resolveScope(options);

    try {
      const stateJson = JSON.stringify(state);
      const now = new Date().toISOString();
      this.db.run(
        `INSERT OR REPLACE INTO ${this.tableName}
           (tenant_id, workspace_id, key, ${this.stateColumn}, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        [scope.tenantId, scope.workspaceId, this.slotKey(), stateJson, now]
      );

      this.logger?.debug?.(
        `[SqliteStateStore] Persisted state for scope ${scope.workspaceId} in ${this.tableName}`
      );
    } catch (error) {
      this.logger?.error?.(
        `[SqliteStateStore] Failed to persist state: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      throw error;
    }
  }

  async exists(options?: StateStoreOptions): Promise<boolean> {
    const scope = this.resolveScope(options);

    try {
      return this.findRowByScope(scope) != null;
    } catch {
      return false;
    }
  }

  async delete(options?: StateStoreOptions): Promise<void> {
    const scope = this.resolveScope(options);

    try {
      this.db.run(`DELETE FROM ${this.tableName} WHERE workspace_id = ? AND key = ?`, [
        scope.workspaceId,
        this.slotKey(),
      ]);
      this.logger?.debug?.(
        `[SqliteStateStore] Deleted state for scope ${scope.workspaceId} from ${this.tableName}`
      );
    } catch (error) {
      this.logger?.error?.(
        `[SqliteStateStore] Failed to delete state: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      throw error;
    }
  }

  /**
   * Get the table name (for debugging/testing)
   */
  getTableName(): string {
    return this.tableName;
  }

  /**
   * Execute a custom query on this store's table
   * Useful for domain-specific queries beyond simple CRUD
   */
  query<R>(sql: string, params?: unknown[]): R[] {
    return this.db.query<R>(sql, params);
  }

  /** The discriminator a row is stored under. A store with none claims the empty slot. */
  private slotKey(): string {
    return this.discriminatorKey ?? '';
  }

  private resolveScope(options?: StateStoreOptions): ResolvedStateScope {
    return {
      workspaceId: resolveContinuityScopeId(options),
      tenantId: resolveTenantId(options),
    };
  }

  private findRowByScope(scope: ResolvedStateScope): Record<string, unknown> | null {
    return this.db.queryOne<Record<string, unknown>>(
      `SELECT ${this.stateColumn} FROM ${this.tableName}
       WHERE workspace_id = ? AND key = ?`,
      [scope.workspaceId, this.slotKey()]
    );
  }
}
