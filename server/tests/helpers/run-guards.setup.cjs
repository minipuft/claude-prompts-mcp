// Jest takes one `globalSetup`; this is the server run's two guards behind it.
const profileGuard = require('./profile-guard.setup.cjs');
const treeStateGuard = require('./tree-state-guard.setup.cjs');

module.exports = function globalSetup() {
  treeStateGuard();
  profileGuard();
};
