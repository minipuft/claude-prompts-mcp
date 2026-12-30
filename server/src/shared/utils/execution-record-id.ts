// @lifecycle canonical - Mints the time-ordered ids of execution records.
//
// Lives in shared/utils/ (Layer 0), not beside the record store in modules/chains/, because
// stage 17 takes an id for a row it does not write, and engine/ may not value-import modules/.

import { decodeTime, monotonicFactory } from 'ulid';

/**
 * One factory for every record id: ids minted in the same millisecond still sort in the order they
 * were taken, including one taken early for a row appended later. A second factory would not.
 */
const ulid = monotonicFactory();

/** The next place in the ledger's order. */
export const nextExecutionId = (): string => ulid();

/** When an id was minted, to the millisecond: the time its row entered the ledger. PURE. */
export const mintedAt = (executionId: string): number => decodeTime(executionId);
