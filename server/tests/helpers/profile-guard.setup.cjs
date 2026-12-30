const { openRun } = require('./profile-guard.cjs');

/** Makes the folder the run's stand-in profiles live in. See profile-guard.cjs. */
module.exports = function globalSetup() {
  openRun();
};
