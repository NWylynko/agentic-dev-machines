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
