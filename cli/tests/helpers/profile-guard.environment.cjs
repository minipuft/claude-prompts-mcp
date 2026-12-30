// The CLI suites' jest environment: node, with a stand-in profile per test file. The guard is the
// server's; the environment it wraps is resolved from here, beside the runner that loads it.
const { TestEnvironment } = require('jest-environment-node');

const { withStandInProfile } = require('../../../server/tests/helpers/profile-guard.cjs');

module.exports = withStandInProfile(TestEnvironment);
