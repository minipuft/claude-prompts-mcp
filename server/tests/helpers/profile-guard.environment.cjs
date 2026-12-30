// The server suites' jest environment: node, with a stand-in profile per test file. See
// profile-guard.cjs. `jest-environment-node` is jest's own default environment, installed with
// jest; `knip.json` ignores it because it is not declared on its own.
const { TestEnvironment } = require('jest-environment-node');

const { withStandInProfile } = require('./profile-guard.cjs');

module.exports = withStandInProfile(TestEnvironment);
