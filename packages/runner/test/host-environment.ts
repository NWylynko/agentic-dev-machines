// Shared by runner tests (TASK-123). Every ADM workspace Pod sets
// ADM_LIFECYCLE_URL, ADM_POD_UID and friends, and the runner reads them. A
// runner (or helper) under test must never inherit them, or running the tests
// inside a workspace opens the Pod's own workspace instead of the fixture's.
export function withoutHostAdmEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(environment).filter(([name]) => !name.startsWith("ADM_")),
  );
}
