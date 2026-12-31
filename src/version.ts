/**
 * The one version string. `package.json` carries the same value and
 * `tests/version.test.ts` fails when they drift — a compiled binary cannot
 * read package.json, so a constant plus a test is the only honest single
 * source.
 */
export const VERSION = "0.3.0";
