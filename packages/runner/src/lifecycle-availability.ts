let unavailable: Error | undefined;
let terminalError: Error | undefined;
const waiters = new Set<{
  signal?: AbortSignal;
  resolve: () => void;
  reject: (error: Error) => void;
  abort?: () => void;
}>();

export function lifecycleAvailabilityError() {
  return terminalError ?? unavailable;
}

export function suspendLifecycleAvailability(cause: unknown) {
  if (terminalError || unavailable) return;
  unavailable = cause instanceof Error ? cause : new Error(String(cause));
}

const reconnectListeners = new Set<() => void>();
let reconnects = 0;

/** How many times the lifecycle came back after being unavailable. */
export function lifecycleReconnects() {
  return reconnects;
}

/**
 * Calls `listener` each time the lifecycle is reachable again after a call
 * found it unavailable: the runner's "lifecycle reconnected" event (ADM-195).
 */
export function onLifecycleReconnected(listener: () => void) {
  reconnectListeners.add(listener);
  return () => reconnectListeners.delete(listener);
}

export function restoreLifecycleAvailability() {
  if (terminalError) return;
  const reconnected = unavailable !== undefined;
  unavailable = undefined;
  if (reconnected) {
    reconnects += 1;
    for (const listener of reconnectListeners) listener();
  }
  for (const waiter of waiters) {
    waiter.signal?.removeEventListener("abort", waiter.abort!);
    waiter.resolve();
  }
  waiters.clear();
}

export function failLifecycleAvailability(cause: unknown) {
  terminalError = cause instanceof Error ? cause : new Error(String(cause));
  for (const waiter of waiters) {
    waiter.signal?.removeEventListener("abort", waiter.abort!);
    waiter.reject(terminalError);
  }
  waiters.clear();
}

export async function waitForLifecycleAvailability(signal?: AbortSignal) {
  if (terminalError) throw terminalError;
  if (signal?.aborted)
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  if (!unavailable) return;
  return new Promise<void>((resolve, reject) => {
    const waiter = {
      signal,
      resolve,
      reject,
      abort: undefined as (() => void) | undefined,
    };
    if (signal) {
      waiter.abort = () => {
        waiters.delete(waiter);
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      };
      signal.addEventListener("abort", waiter.abort, { once: true });
    }
    waiters.add(waiter);
  });
}
