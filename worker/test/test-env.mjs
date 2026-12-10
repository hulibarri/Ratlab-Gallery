// Offline test defaults for Drop Watch V4.3 (Node only; never loaded by a deployment).
// V4.3 configuration fails CLOSED: with no DEPLOY_ENV / DELIVERY_MODE / PUBLIC_API_ORIGIN a Worker sends nothing. The
// earlier suites (GPT rounds 2-3, V4.1, V4.2) were written before those settings existed and build their own env objects,
// so this file supplies the values they implicitly assumed: a test environment, members delivery (approved fixture) and
// the production callback origin. A value a test sets itself always wins; GPT's files are run byte-for-byte unchanged with
//   node --import ./test/test-env.mjs test/gpt-round2.test.mjs
globalThis.DROPWATCH_TEST_ENV = {
  DEPLOY_ENV: 'test',
  DELIVERY_MODE: 'members',
  MEMBER_DELIVERY_APPROVED: 'test fixture',
  PUBLIC_API_ORIGIN: 'https://api.ratlabgolf.com',
  DISPATCH_ENABLED: '1',   // V4.3.1: sending needs an exact "1"; the old suites assumed sending was on
};
