/**
 * Turns an async check into a trigger that never piles up (TASK-244): while
 * a check runs, any number of triggers only mark it dirty, and one more check
 * runs when it ends. So at most one check runs and at most one is queued,
 * however fast the triggers (Durable commits) come.
 */
export function coalesced(
  check: () => Promise<void>,
  failed: (error: unknown) => void,
) {
  let running = false;
  let dirty = false;
  const run = () => {
    running = true;
    dirty = false;
    check().then(
      () => {
        running = false;
        if (dirty) run();
      },
      (error) => {
        running = false;
        failed(error);
      },
    );
  };
  return () => {
    if (running) dirty = true;
    else run();
  };
}
