/**
 * Splits `--shard=i/n` by test file size, so CI's sharded e2e legs finish together.
 *
 * Jest's default `shard` assigns each file by a hash of its path. On the e2e suite that put
 * 275 s of measured runtime on one of two shards and 134 s on the other (CI run 48250479963,
 * Node 24), so the slower shard set the job's length. Assigning the largest files first,
 * each to the shard with the fewest bytes so far, gave 196 s and 213 s for the same files.
 * File size stands in for runtime because CI keeps no timing cache between runs.
 *
 * Every shard computes the same split: sizes come from the checked-out files, and equal sizes
 * are ordered by path. Without `--shard`, Jest never calls this method, so local runs are
 * unchanged. Ordering within a shard stays with the default `sort`.
 */
const fs = require('node:fs');
const Sequencer = require('@jest/test-sequencer').default;

class SizeBalancedSequencer extends Sequencer {
  shard(tests, { shardIndex, shardCount }) {
    const bins = Array.from({ length: shardCount }, () => ({ bytes: 0, tests: [] }));
    const bySizeDescending = tests
      .map((test) => ({ test, bytes: fs.statSync(test.path).size }))
      .sort((a, b) => b.bytes - a.bytes || (a.test.path < b.test.path ? -1 : 1));
    for (const entry of bySizeDescending) {
      const lightest = bins.reduce((min, bin) => (bin.bytes < min.bytes ? bin : min));
      lightest.bytes += entry.bytes;
      lightest.tests.push(entry.test);
    }
    return bins[shardIndex - 1].tests;
  }
}

module.exports = SizeBalancedSequencer;
