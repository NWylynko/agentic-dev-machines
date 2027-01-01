import { createModels, type Models } from "@earendil-works/pi-ai/models";
import {
  lazyStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Message,
} from "@earendil-works/pi-ai";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { isMessageTime } from "./clock.ts";
import { workspaceCredentialRuntime } from "./credentials.ts";
import type { SharedProviderCatalog } from "./provider-auth-authority.ts";

export type SharedProviderCatalogError = { provider: string; message: string };

const sharedCatalogErrors = new WeakMap<object, SharedProviderCatalogError[]>();

export function sharedProviderCatalogErrors(
  runtime: object,
): SharedProviderCatalogError[] {
  return sharedCatalogErrors.get(runtime) ?? [];
}

export interface LifecycleAuthorityAvailability {
  wait(signal?: AbortSignal): Promise<void>;
  suspend(error: unknown): void;
}

export async function workspaceProviderMetadata(
  models: Models,
  signal?: AbortSignal,
) {
  return Promise.all(
    models.getProviders().map(async (provider) => {
      const auth = await models.checkAuth(provider.id, { signal });
      return {
        id: provider.id,
        name: provider.name,
        authenticated: auth !== undefined,
        ...(auth
          ? {
              authType: auth.type,
              subscription:
                auth.type === "oauth" &&
                provider.auth.oauth?.isSubscription === true,
            }
          : {}),
      };
    }),
  );
}

const fauxProviderLabel = "faux-provider:";
const fauxFailOnceThenWait = "/faux-fail-once-then-wait ";

function fauxUserText(message: Message | undefined): string {
  if (message?.role !== "user") return "";
  return typeof message.content === "string"
    ? message.content
    : message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        // A plan is the message without the time a bot's request adds.
        .filter((text) => !isMessageTime(text))
        .join("")
        // Nor the line in front of the owner's message (ADM-379).
        .replace(/^\[owner [^\]\n]+\][^\n]*\n\n/, "");
}

function relabelFauxAnswer(message: AssistantMessage): AssistantMessage {
  return message.responseId?.startsWith(fauxProviderLabel)
    ? {
        ...message,
        provider: message.responseId.slice(fauxProviderLabel.length),
      }
    : message;
}

export async function workspaceModels(
  provider: string | undefined,
  authPath?: string,
  workspaceRoot = "/workspace",
  availability?: LifecycleAuthorityAvailability,
): Promise<Models> {
  if (provider !== "faux") {
    const runtime = await workspaceCredentialRuntime(workspaceRoot, {
      allowModelNetwork: true,
      ...(authPath
        ? {
            authPath,
            modelsStorePath: join(
              workspaceRoot,
              ".adm",
              "pi",
              "models-store.json",
            ),
          }
        : {}),
    });
    return configureSharedProviderAuth(runtime, undefined, { availability });
  }
  const models = createModels();
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  Object.assign(faux.models[0], {
    cost: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCache: { short: 12, long: 120 },
  });
  const answer: FauxResponseFactory = (transcript, options) => {
    faux.appendResponses([answer]);
    const index = transcript.messages.findLastIndex(
      (message) => message.role === "user",
    );
    const text = fauxUserText(transcript.messages[index]);
    const turns = transcript.messages
      .slice(index + 1)
      .filter(
        (message) =>
          message.role === "assistant" && message.stopReason === "toolUse",
      ).length;
    const failAfterTools = text.startsWith("/faux-fail-after-tools ");
    const planPrefix = failAfterTools ? "/faux-fail-after-tools " : "/faux ";
    if (
      text.startsWith("/faux-fail-once ") ||
      text.startsWith(fauxFailOnceThenWait)
    ) {
      return fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage:
          "Authentication credentials are invalid (faux injected failure)",
      });
    }
    if (text.startsWith("Continue the unanswered request from ")) {
      // A resume of /faux-fail-once-then-wait FIFO TEXT: the model call stays
      // open until a test writes the FIFO. Read by cat, because a blocked
      // readFile can't be cancelled and would keep the runner from exiting.
      const failed = fauxUserText(
        transcript.messages
          .slice(0, index)
          .findLast((message) => message.role === "user"),
      );
      if (failed.startsWith(fauxFailOnceThenWait)) {
        const fifo = failed.slice(fauxFailOnceThenWait.length).split(" ")[0]!;
        return promisify(execFile)("cat", [fifo], {
          signal: options?.signal,
        }).then(() => fauxAssistantMessage(`Echo: ${text}`));
      }
    }
    if (text.startsWith("ADM bot onboarding:")) {
      if (turns === 0)
        return fauxAssistantMessage(
          fauxToolCall("sendMessage", {
            text: "What identity and purpose would you like me to have?",
          }),
          { stopReason: "toolUse" },
        );
      return fauxAssistantMessage("I am ready for setup details.");
    }
    if (text === "/faux-inspect-system-prompt") {
      // Prompt sections in effect now: later system messages replace or
      // remove (null) the sections earlier ones declared.
      const sections: Record<string, string> = {};
      // The tools the model is offered now, declared the same way.
      const tools = new Set<string>();
      for (const message of transcript.messages)
        if (message.role === "system") {
          for (const { name } of message.toolsRemoved ?? []) tools.delete(name);
          for (const { name } of message.toolsAdded ?? []) tools.add(name);
          for (const [key, value] of Object.entries(message.sections ?? {}))
            if (value === null) delete sections[key];
            else sections[key] = value;
        }
      return fauxAssistantMessage(
        JSON.stringify([
          ...transcript.messages.map((message) => ({
            role: message.role,
            content:
              typeof message.content === "string"
                ? message.content
                : JSON.stringify(message.content),
          })),
          { role: "sections", content: sections, tools: [...tools] },
        ]),
      );
    }
    if (failAfterTools && turns > 0) {
      return fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage:
          "Authentication credentials are invalid after a completed tool (faux injected failure)",
      });
    }
    if (text.startsWith(planPrefix)) {
      // A plan is one line; ADM's notes come below it.
      const [line] = text.slice(planPrefix.length).split("\n");
      const plan = JSON.parse(line!) as {
        calls?: { tool: string; args: Record<string, JsonValue> }[];
        answer?: string;
        /** When the model call happened, for tests of an idle prompt cache (TASK-149). */
        timestamp?: number;
        /** The provider the answer is labelled with, e.g. "xai" (TASK-149). */
        provider?: string;
      };
      const call = plan.calls?.[turns];
      if (call)
        return fauxAssistantMessage(fauxToolCall(call.tool, call.args), {
          stopReason: "toolUse",
        });
      return fauxAssistantMessage(plan.answer ?? "Synthetic task complete.", {
        ...(plan.timestamp === undefined ? {} : { timestamp: plan.timestamp }),
        ...(plan.provider === undefined
          ? {}
          : { responseId: fauxProviderLabel + plan.provider }),
      });
    }
    return fauxAssistantMessage(`Echo: ${text}`);
  };
  faux.setResponses([answer]);
  // The faux core stamps every answer with provider "faux": a plan's
  // `provider` travels in responseId and is put on the finished answer here.
  const labelled =
    <A extends unknown[]>(
      stream: (
        model: Parameters<typeof lazyStream>[0],
        ...rest: A
      ) => AssistantMessageEventStream,
    ) =>
    (model: Parameters<typeof lazyStream>[0], ...rest: A) =>
      lazyStream(model, async () => {
        const events = stream(model, ...rest);
        return (async function* () {
          for await (const event of events)
            yield event.type === "done"
              ? { ...event, message: relabelFauxAnswer(event.message) }
              : event;
        })();
      });
  faux.provider.stream = labelled(faux.provider.stream);
  faux.provider.streamSimple = labelled(faux.provider.streamSimple);
  models.setProvider(faux.provider);
  return models;
}

export async function configureSharedProviderAuth<
  T extends {
    getProviders(): readonly { id: string }[];
    getProvider(id: string): any;
    registerNativeProvider(provider: any): void;
  },
>(
  runtime: T,
  selectedProviders?: readonly string[],
  options: {
    availability?: LifecycleAuthorityAvailability;
  } = {},
): Promise<T> {
  const lifecycleUrl = process.env.ADM_LIFECYCLE_URL;
  if (!lifecycleUrl) return runtime;
  const identityFile =
    process.env.ADM_LIFECYCLE_IDENTITY_TOKEN_FILE ??
    "/var/run/secrets/kubernetes.io/serviceaccount/token";
  async function sharedRequest(
    path: string,
    signal?: AbortSignal,
    body?: unknown,
  ) {
    for (;;) {
      await options.availability?.wait(signal);
      signal?.throwIfAborted();
      const token = (await readFile(identityFile, "utf8")).trim();
      if (!token)
        throw new Error("Projected lifecycle identity token is empty");
      let response: Response;
      try {
        response = await fetch(
          `${lifecycleUrl!.replace(/\/$/, "")}/v1/provider-auth/${path}`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal,
          },
        );
      } catch (error) {
        if (signal?.aborted) throw error;
        if (!options.availability || !(error instanceof TypeError)) throw error;
        options.availability.suspend(error);
        continue;
      }
      if (response.status >= 500 && options.availability) {
        options.availability.suspend(
          new Error(
            `Shared provider authentication service unavailable (${response.status})`,
          ),
        );
        continue;
      }
      return response;
    }
  }
  let catalog: SharedProviderCatalog = {};
  const catalogRequests = new Map<
    AbortSignal | undefined,
    Promise<SharedProviderCatalog>
  >();
  function sharedCatalog(signal?: AbortSignal): Promise<SharedProviderCatalog> {
    const pending = catalogRequests.get(signal);
    if (pending) return pending;
    const request = (async () => {
      const response = await sharedRequest("catalog", signal);
      if (!response.ok)
        throw new Error(
          `Shared provider catalogue failed (${response.status})`,
        );
      catalog = (await response.json()) as SharedProviderCatalog;
      sharedCatalogErrors.set(
        runtime,
        Object.entries(catalog).flatMap(([provider, entry]) =>
          typeof entry?.error === "string"
            ? [{ provider, message: entry.error }]
            : [],
        ),
      );
      return catalog;
    })();
    catalogRequests.set(signal, request);
    void request.finally(() => catalogRequests.delete(signal)).catch(() => {});
    return request;
  }
  for (const id of selectedProviders ??
    runtime.getProviders().map(({ id }) => id)) {
    const provider = runtime.getProvider(id);
    if (!provider) continue;
    const name =
      provider.auth.oauth?.name ?? provider.auth.apiKey?.name ?? provider.name;
    runtime.registerNativeProvider({
      ...provider,
      filterModels: (models: { id: string }[]) =>
        models.filter((model) => catalog[id]?.models.includes(model.id)),
      filterAllModels: (models: { id: string }[]) =>
        models.filter((model) => catalog[id]?.allModels.includes(model.id)),
      auth: {
        // Retain Pi's subscription classification. The workspace credential
        // store is empty; credential delivery and refresh stay in the authority.
        ...(provider.auth.oauth ? { oauth: provider.auth.oauth } : {}),
        apiKey: {
          name,
          check: async ({ signal }: { signal: AbortSignal }) =>
            (await sharedCatalog(signal))[id]?.auth,
          resolve: async ({ signal }: { signal: AbortSignal }) => {
            const response = await sharedRequest("resolve", signal, {
              provider: id,
            });
            if (response.status === 401)
              throw new Error("Provider is not authenticated");
            if (!response.ok)
              throw new Error(
                `Shared provider authentication failed (${response.status})`,
              );
            return await response.json();
          },
        },
      },
    });
  }
  return runtime;
}
