/**
 * The skills-sync manifest keeps two columns nothing writes, accepted until the next schema bump.
 *
 * Reads the schema lock and the table contract. While the lock is at the version the acceptance
 * was written for, both entries stand. Once the lock moves past it they must be gone, and the
 * phantom-column gate allows that only when the columns were dropped or gained a writer.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from '@jest/globals';

import { TABLE_CONTRACTS } from '../../../../src/infra/database/table-contracts.js';

const SCHEMA_AT_ACCEPTANCE = 36;

describe("the manifest's unwritten version stamp", () => {
  it('is accepted only until the schema moves past the version it was accepted at', () => {
    const lock = JSON.parse(
      readFileSync(path.join(process.cwd(), 'src/infra/database/durable-schema.lock.json'), 'utf8')
    ) as { schemaVersion: number };
    const accepted = (
      TABLE_CONTRACTS.find((contract) => contract.table === 'skills_sync_manifests')
        ?.acceptedPhantomColumns ?? []
    ).map((exception) => exception.subject);

    const expected = lock.schemaVersion > SCHEMA_AT_ACCEPTANCE ? [] : ['version', 'version_date'];
    expect(accepted).toEqual(expected);
  });
});
