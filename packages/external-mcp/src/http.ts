// What every endpoint of the external MCP server shares.
import type { IncomingMessage, ServerResponse } from "node:http";

export type Lifecycle = (
  method: string,
  path: string,
  body?: unknown,
  options?: { timeoutMs?: number },
) => Promise<{ status: number; body: any }>;

export type Log = (event: Record<string, unknown>) => void;

const BODY_LIMIT_BYTES = 1024 * 1024;

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > BODY_LIMIT_BYTES)
      throw new HttpError(413, "request body exceeds 1 MiB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export const json = (
  response: ServerResponse,
  status: number,
  value: unknown,
) => {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(value));
};

/** A 5xx says nothing about the request: the lifecycle can't answer right now (ADM-229). */
export function requireLifecycle(answer: { status: number }) {
  if (answer.status >= 500)
    throw new HttpError(503, "the ADM lifecycle is unavailable");
}
