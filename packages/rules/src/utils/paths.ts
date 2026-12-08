/**
 * Conventional test, fixture, mock, and story locations. Application-security
 * rules (VD-APP-003/004/005) skip these files because they are not deployed
 * request handlers or production sinks.
 *
 * Supply-chain rules (VD-MCP-*) intentionally do NOT use this helper: a
 * malicious package can hide a payload under an innocuous-looking test path.
 */
const TEST_DIR_RE = /(?:^|\/)(?:__tests__|__mocks__|__fixtures__|tests|specs|e2e|cypress|fixtures)\//i;
const ROOT_TEST_DIR_RE = /^test\//i;
const TEST_FILE_RE = /\.(?:test|spec|e2e|stories)\.[cm]?[jt]sx?$/i;

export function isTestOrFixturePath(path: string): boolean {
  const posix = path.replace(/\\/g, "/");
  return TEST_DIR_RE.test(posix) || ROOT_TEST_DIR_RE.test(posix) || TEST_FILE_RE.test(posix);
}
