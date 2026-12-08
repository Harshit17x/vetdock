/**
 * Conventional test, fixture, mock, and story locations. Application-security
 * rules (VD-APP-002/003/004/005) skip these files because they are not deployed
 * request handlers, migrations, or production sinks; VD-APP-001 only reports
 * real-looking provider tokens there.
 *
 * Supply-chain rules (VD-MCP-*) keep scanning test paths for data-flow and
 * hidden-instruction checks, because a malicious package can hide a payload
 * under an innocuous-looking test path. Only VD-MCP-004's literal-string
 * heuristics (endpoint URLs, pipe-to-shell strings) skip them, since tests of
 * SSRF guards and sanitizers are full of exactly those literals.
 */
const TEST_DIR_RE = /(?:^|\/)(?:__tests__|__mocks__|__fixtures__|tests?|specs|e2e|cypress|fixtures)\//i;
const ROOT_TEST_DIR_RE = /^test\//i;
const TEST_FILE_RE = /\.(?:test|spec|e2e|stories)\.[cm]?[jt]sx?$/i;
/** pytest conventions: `test_*.py`, `*_test.py`, `conftest.py`. */
const PY_TEST_FILE_RE = /(?:^|\/)(?:test_[^/]*|[^/]*_test|conftest)\.py$/i;

export function isTestOrFixturePath(path: string): boolean {
  const posix = path.replace(/\\/g, "/");
  return (
    TEST_DIR_RE.test(posix) || ROOT_TEST_DIR_RE.test(posix) || TEST_FILE_RE.test(posix) || PY_TEST_FILE_RE.test(posix)
  );
}
