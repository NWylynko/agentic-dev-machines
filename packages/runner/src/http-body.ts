import type { IncomingMessage } from "node:http";

/** What a server answers to a body it can't take: its own error codes and words. */
export type JsonBodyErrors = {
  tooLarge: () => Error;
  notJson: () => Error;
  /**
   * For any JSON but an object. Without it only `null` is refused, and a
   * list, a text or a number has none of the fields that a route asks for.
   */
  notAnObject?: () => Error;
  /** A route that takes no fields may be sent no body, which counts as `{}` unless this is false. */
  emptyIsObject?: boolean;
};

/**
 * The only place that reads a request's body (ADM-169). It counts bytes as
 * they come, so one over the limit is refused without waiting for the rest, and
 * decodes them together, because a character may be split across two chunks.
 * What JSON.parse says never goes on: it quotes the body, which may hold a login.
 */
export function jsonBodyReader(errors: JsonBodyErrors, defaultLimit: number) {
  return async (
    request: IncomingMessage,
    limit = defaultLimit,
  ): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > limit) throw errors.tooLarge();
      chunks.push(chunk);
    }
    if (!size && errors.emptyIsObject !== false) return {};
    let value: unknown;
    try {
      value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw errors.notJson();
    }
    if (errors.notAnObject) {
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw errors.notAnObject();
    } else if (value === null)
      throw new Error("request body must be a JSON object");
    return value as Record<string, unknown>;
  };
}

export type StreamBodyOptions = {
  limit: number;
  /**
   * Called for each chunk within `limit`. Return `false` to pause the incoming
   * request stream until `resume()` is invoked (back-pressure).
   */
  onChunk: (chunk: Buffer, resume: () => void) => boolean | void;
  /** Stops reading immediately without destroying the underlying socket. */
  signal?: AbortSignal;
};

export type StreamBodyResult =
  | { status: "end"; bytes: number }
  | { status: "too_large"; bytes: number }
  | { status: "aborted"; bytes: number }
  | { status: "stopped"; bytes: number };

/**
 * Streams a raw incoming request body with a hard byte limit and explicit
 * back-pressure, stopping as soon as a chunk crosses `limit`.
 */
export function streamRequestBody(
  request: IncomingMessage,
  options: StreamBodyOptions,
): Promise<StreamBodyResult> {
  if (options.signal?.aborted)
    return Promise.resolve({ status: "stopped", bytes: 0 });
  if (request.readableEnded)
    return Promise.resolve({ status: "end", bytes: 0 });
  if (request.destroyed)
    return Promise.resolve({ status: "aborted", bytes: 0 });

  return new Promise((resolve) => {
    let bytes = 0;
    let settled = false;
    let paused = false;

    const cleanup = () => {
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("close", onClose);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (status: StreamBodyResult["status"]) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ status, bytes });
    };

    const resume = () => {
      if (settled || !paused) return;
      paused = false;
      request.resume();
    };

    const onData = (raw: Buffer | string) => {
      if (settled) return;
      const chunk = typeof raw === "string" ? Buffer.from(raw) : raw;
      bytes += chunk.length;
      if (bytes > options.limit) {
        request.pause();
        finish("too_large");
        return;
      }
      let resumedSync = false;
      const localResume = () => {
        resumedSync = true;
        resume();
      };
      if (
        options.onChunk(chunk, localResume) === false &&
        !settled &&
        !resumedSync
      ) {
        paused = true;
        request.pause();
      }
    };

    const onEnd = () => finish("end");
    const onError = () => finish("aborted");
    const onClose = () => {
      if (!settled) finish(request.readableEnded ? "end" : "aborted");
    };
    const onAbort = () => {
      request.pause();
      finish("stopped");
    };

    request.on("data", onData);
    request.on("end", onEnd);
    request.on("error", onError);
    request.on("close", onClose);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    request.resume();
  });
}
