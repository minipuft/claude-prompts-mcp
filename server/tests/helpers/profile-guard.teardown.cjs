const { closeRun } = require('./profile-guard.cjs');

/** Fails the run if a test file touched the profile it inherited. See profile-guard.cjs. */
module.exports = function globalTeardown() {
  closeRun();
};
