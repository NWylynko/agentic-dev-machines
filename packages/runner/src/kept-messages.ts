// Messages to a Claude bot, from its agents or another bot, that its Claude
// can't take yet because it is starting (ADM-260). The sender waits 30 s for an
// answer and Claude may need 60 s, so a sender that got none sent its message
// again and the bot read it twice.
//
// Now the runner keeps the message in `$state/kept-messages.json`, on the work
// volume, and only then answers `waiting`. On each lease renewal it types them
// in order, once Claude is up. Whatever is in the way then (Claude's question,
// a person's unsent text) puts them off until the next renewal, as for loops
// and wakeups.
// A runner that dies in between leaves them to the next one, and
// ClaudeCodeSession.input knows by the request ID whether Claude had one.
import { join } from "node:path";
import type { ClaudeCodeSession } from "./claude-agent.ts";
import { readStateFile, writeStateFile } from "./claude-state-file.ts";
import { ApiError } from "./types.ts";

type KeptMessage = { content: string; requestId: string };

export class KeptMessages {
  private readonly session: ClaudeCodeSession;
  /** Takes the runner's turn admission, shared with prompts and aborts. */
  private readonly admit: (type: () => Promise<unknown>) => Promise<void>;
  private messages: KeptMessage[];
  private writing: Promise<void> = Promise.resolve();
  private delivering = false;
  private putOffFor?: string;

  private constructor(
    session: ClaudeCodeSession,
    admit: KeptMessages["admit"],
    messages: KeptMessage[],
  ) {
    this.session = session;
    this.admit = admit;
    this.messages = messages;
  }

  static async open(session: ClaudeCodeSession, admit: KeptMessages["admit"]) {
    const messages = await readStateFile<KeptMessage[]>(fileOf(session));
    return new KeptMessages(session, admit, messages ?? []);
  }

  get count() {
    return this.messages.length;
  }

  has(requestId: string) {
    return this.messages.some((kept) => kept.requestId === requestId);
  }

  /**
   * Keeps the message if Claude is starting, or if earlier ones still wait
   * for a Claude that is not gone. False: it can be typed now, or refused.
   */
  async keep(content: string, requestId: string) {
    const waits = this.count
      ? (await this.session.status()).status !== "error"
      : await this.session.isStarting();
    if (!waits) return false;
    await this.change((messages) =>
      // An agent on an older release sends a report it got no answer for
      // under a new request ID. The bot hasn't read the first, so one is enough.
      messages.some(
        (kept) => kept.requestId === requestId || kept.content === content,
      )
        ? messages
        : [...messages, { content, requestId }],
    );
    this.log("info", "agent_message_kept", { requestId });
    return true;
  }

  /**
   * Types what is kept, unless Claude is not up. On every lease renewal, so
   * at most 10 s after Claude is ready. Never rejects.
   */
  async deliver() {
    if (this.delivering) return;
    this.delivering = true;
    try {
      while (this.count) {
        const { status } = await this.session.status();
        if (["starting", "unavailable", "error"].includes(status)) return;
        const { content, requestId } = this.messages[0]!;
        await this.admit(() => this.session.message(content, requestId)).catch(
          (error) => {
            // Typed, and Claude is slow to show it: typing it again could
            // make it two.
            if (
              !(error instanceof ApiError) ||
              error.code !== "CLAUDE_CODE_PROMPT_UNCONFIRMED"
            )
              throw error;
            this.log("error", "agent_message_unconfirmed", { requestId });
          },
        );
        await this.change((messages) =>
          messages.filter((kept) => kept.requestId !== requestId),
        );
        this.putOffFor = undefined;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // Once per reason, not on every renewal.
      if (this.putOffFor !== reason)
        this.log("warn", "agent_message_put_off", { reason });
      this.putOffFor = reason;
    } finally {
      this.delivering = false;
    }
  }

  /** One change at a time, and none that isn't on the volume. */
  private change(next: (messages: KeptMessage[]) => KeptMessage[]) {
    const written = this.writing.then(async () => {
      const messages = next(this.messages);
      if (messages === this.messages) return;
      await writeStateFile(fileOf(this.session), messages);
      this.messages = messages;
    });
    this.writing = written.catch(() => {});
    return written;
  }

  private log(level: string, event: string, fields: Record<string, unknown>) {
    process.stderr.write(
      `${JSON.stringify({ level, event, workspace: this.session.config.id, ...fields })}\n`,
    );
  }
}

const fileOf = (session: ClaudeCodeSession) =>
  join(session.state, "kept-messages.json");
