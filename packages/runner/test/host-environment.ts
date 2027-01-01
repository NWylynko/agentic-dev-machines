// Shared by runner tests (TASK-123). Every ADM workspace Pod sets
// ADM_LIFECYCLE_URL, ADM_POD_UID and friends, and the runner reads them, both
// in child processes and in-process (src/credentials.ts, src/models.ts). Run
// inside a workspace, a test that inherits them opens the Pod's own workspace
// or waits on the cluster's real lifecycle instead of the fixture's.
//
// So importing this module removes them from process.env, the way
// image/claude-under-test.mjs removes TMUX. Every runner test file imports it
// first (`import "./host-environment.ts";`), which host-environment.test.mjs
// checks. Test controls such as ADM_BIN and ADM_REQUIRE_CLAUDE stay.
const POD_VARIABLES = [
  "ADM_LIFECYCLE_URL",
  "ADM_LIFECYCLE_NAMESPACE",
  "ADM_POD_UID",
  "ADM_GITHUB_API_URL",
  "ADM_INFISICAL_TOKEN_FROM_ADM",
  "ADM_AGY_GATEWAY_URL",
  "ADM_AGY_GATEWAY_TOKEN_FILE",
];
for (const name of POD_VARIABLES) delete process.env[name];

// The environment for a runner or Pod helper under test: no ADM_* at all, so
// only what the test passes explicitly reaches it.
export function withoutHostAdmEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(environment).filter(([name]) => !name.startsWith("ADM_")),
  );
}
