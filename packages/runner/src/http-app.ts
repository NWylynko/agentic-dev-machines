import type { IncomingMessage, RequestListener } from "node:http";
import { getRequestListener, type HttpBindings } from "@hono/node-server";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

type Environment = { Bindings: HttpBindings };
export type AppContext = Context<Environment>;

/** hono matches the path as sent: an encoded letter is another path. */
export const createApp = () =>
  new Hono<Environment>({ getPath: ({ url }) => new URL(url).pathname });

export const answer = (c: AppContext, status: number, value: unknown) =>
  c.json(value as object, status as ContentfulStatusCode);

/** A path's last segment, decoded; what can't be decoded is a URIError. */
export const lastSegment = (c: AppContext) =>
  decodeURIComponent(c.req.path.slice(c.req.path.lastIndexOf("/") + 1));

type RequestError = Error & { status: number; code: string };

/** For an area's `onError`: its own errors as they are, any other a 400 with `code`. */
export const answerErrors =
  (
    kind: new (status: number, code: string, message: string) => RequestError,
    code: string,
  ) =>
  (error: Error, c: AppContext) =>
    error instanceof kind
      ? answer(c, error.status, {
          error: { code: error.code, message: error.message },
        })
      : answer(c, 400, { error: { code, message: error.message } });

/**
 * Serves a hono app with the answers that the hand-written routing gave
 * (ADM-169): the Host header is never looked at, dots in a path are resolved,
 * HEAD is no GET, and every error is answered by `answerError`, so neither hono
 * nor its adapter prints one. `test/provider-auth-routes.test.mjs` has a
 * request for each.
 */
export function serveApp(
  app: ReturnType<typeof createApp>,
  answerError: (error: unknown, request: IncomingMessage) => Response,
): RequestListener {
  app.onError((error, c) => answerError(error, c.env.incoming));
  const listener = getRequestListener(
    async (request, env) => {
      const { incoming } = env as HttpBindings;
      try {
        return await app.fetch(
          // hono answers HEAD with the GET route. In lower case it is a method
          // like any other, and Node leaves the body out by itself.
          incoming.method === "HEAD"
            ? Object.create(request, { method: { value: "head" } })
            : request,
          env,
        );
      } catch (error) {
        // hono hands on only what is an Error.
        return answerError(error, incoming);
      }
    },
    // Pi's requests use the global Request and Response, and Node itself
    // sees to a body that nobody read.
    { overrideGlobalObjects: false, autoCleanupIncoming: false },
  );
  return (request, response) => {
    const url = URL.parse(request.url ?? "/", "http://127.0.0.1");
    // Read again, a path like "//" is a host. "/%" is no route.
    request.url =
      url && /^\/(?!\/)/.test(url.pathname) ? url.pathname + url.search : "/%";
    request.headers.host = "127.0.0.1";
    void listener(request, response);
  };
}
