// Jest takes one `globalTeardown`. Both guards run and both report: one failing must not hide the
// other.
const profileGuard = require('./profile-guard.teardown.cjs');
const treeStateGuard = require('./tree-state-guard.teardown.cjs');

module.exports = function globalTeardown() {
  const failures = [];
  for (const guard of [profileGuard, treeStateGuard]) {
    try {
      guard();
    } catch (error) {
      failures.push(error.message);
    }
  }
  if (failures.length > 0) throw new Error(failures.join('\n\n'));
};
