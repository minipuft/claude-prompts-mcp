// @lifecycle canonical - Whether this server can tell that a run's owning server is gone.
/**
 * A process number means something only inside one boot and one process-number space: a server in
 * another container cannot be looked up by number. Each run therefore records where its owner's
 * number was issued, and the next server states that a run's server stopped only when it can tell.
 */
import { readFileSync, readlinkSync } from 'node:fs';

/** This boot and this process-number space, as `<boot id>|pid:[n]`; `undefined` without `/proc`. */
export const PROCESS_SPACE: string | undefined = readProcessSpace();

function readProcessSpace(): string | undefined {
  try {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return `${boot}|${readlinkSync('/proc/self/ns/pid')}`;
  } catch {
    return undefined;
  }
}

/**
 * `recordedSpace` is `undefined` for a run written by a system without `/proc` or by a release that
 * did not record it; its number is then taken as one of ours. Every process of an earlier boot is
 * gone. Within one boot, another space cannot be looked into. A process that exists but refuses the
 * signal (another user's) answers `EPERM`, which is not gone.
 */
export function isOwnerKnownGone(
  ownerPid: string,
  recordedSpace: string | undefined,
  currentSpace: string | undefined = PROCESS_SPACE
): boolean {
  if (recordedSpace !== undefined && recordedSpace !== currentSpace) {
    if (currentSpace === undefined) return false;
    return bootOf(recordedSpace) !== bootOf(currentSpace);
  }
  try {
    process.kill(Number.parseInt(ownerPid, 10), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function bootOf(space: string): string {
  return space.slice(0, space.indexOf('|'));
}
