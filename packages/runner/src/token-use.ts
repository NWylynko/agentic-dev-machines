// The tokens each model request of this workspace used (ADM-373), kept on its
// volume until the lifecycle has them, which keeps them for good
// (src/token_use.rs) for `adm usage --by`.
//
// Only times, IDs, model names, kinds and counts, each picked by name: never a
// prompt, an answer, an account or a login, also not in a log line.
//
// A request has one ID wherever it is found, so it counts once: Claude's
// telemetry and its transcript (claude-token-use.ts), Pi's conversation
// (pi-token-use.ts), one read again after a restart, and one sent twice. Where
// two places give different counts, the higher one is right: an interrupted
// answer's transcript stops counting before Claude does.
import { DatabaseSync } from "node:sqlite";
import { ApiError } from "./types.ts";

export type ModelRequest = {
  id: string;
  /** Unix milliseconds. */
  at: number;
  model: string;
  /** `helper`: a compaction, a suggestion, a title, a cache warming. */
  kind: "main" | "subagent" | "helper";
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
};

/** Up to where a transcript was read, and what stood before that place. */
export type ReadMark = { end: number; hash: string };

const COUNTS = ["input", "cacheWrite", "cacheRead", "output"] as const;
/** A request's body is far below the lifecycle's limit of 1 MiB. */
const BATCH = 500;
/** An older lifecycle doesn't know the route until `adm update`. */
const REFUSED_PAUSE_MS = 5 * 60_000;

const logged = new Set<string>();
/** Once per event and process. `detail` is ADM's own words and numbers. */
function logOnce(workspace: string, event: string, detail: string) {
  if (logged.has(event)) return;
  logged.add(event);
  process.stderr.write(
    `${JSON.stringify({ level: "error", event, workspace, error: detail })}\n`,
  );
}

/** What src/token_use.rs takes too; anything else would only be refused there. */
function valid(request: ModelRequest) {
  return (
    /^[A-Za-z0-9_.:-]{1,128}$/.test(request.id) &&
    /^[A-Za-z0-9_.:/@-]{1,128}$/.test(request.model) &&
    Number.isSafeInteger(request.at) &&
    request.at > 0 &&
    COUNTS.every(
      (count) => Number.isSafeInteger(request[count]) && request[count] >= 0,
    )
  );
}

export class TokenUse {
  readonly workspace: string;
  /** Called when there is something new to send. */
  onNew: () => void = () => {};
  private database: DatabaseSync;
  private closed = false;
  /** Counts changes, so an answer to an older count never marks a newer one. */
  private change: number;

  constructor(file: string, workspace: string) {
    this.workspace = workspace;
    this.database = new DatabaseSync(file);
    // NORMAL: a power loss may take the last changes back, the read marks
    // with them, so the next start reads and sends those again.
    this.database.exec(`PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, at INTEGER NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL, input INTEGER NOT NULL, cacheWrite INTEGER NOT NULL, cacheRead INTEGER NOT NULL, output INTEGER NOT NULL, unsent INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS unsent_requests ON requests(unsent) WHERE unsent>0;
      CREATE TABLE IF NOT EXISTS transcripts(file TEXT PRIMARY KEY, end INTEGER NOT NULL, hash TEXT NOT NULL);`);
    this.change = (
      this.database
        .prepare("SELECT COALESCE(MAX(unsent),0) AS change FROM requests")
        .get() as { change: number }
    ).change;
  }

  /** Keeps the requests, and with them up to where `file` was read. */
  record(requests: Iterable<ModelRequest>, file?: string, mark?: ReadMark) {
    if (this.closed) return;
    const { database } = this;
    const before = this.change;
    database.exec("BEGIN IMMEDIATE");
    try {
      const add = database.prepare(
        `INSERT INTO requests VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)
         ON CONFLICT(id) DO UPDATE SET input=MAX(input,excluded.input), cacheWrite=MAX(cacheWrite,excluded.cacheWrite), cacheRead=MAX(cacheRead,excluded.cacheRead), output=MAX(output,excluded.output), unsent=excluded.unsent
         WHERE excluded.input>input OR excluded.cacheWrite>cacheWrite OR excluded.cacheRead>cacheRead OR excluded.output>output`,
      );
      for (const request of requests) {
        // A failed request, or one Claude answered itself, used none.
        if (COUNTS.every((count) => request[count] === 0)) continue;
        if (!valid(request)) {
          logOnce(
            this.workspace,
            "token_use_not_counted",
            "a model request has an ID, time, model or count that can't be one",
          );
          continue;
        }
        const { id, at, model, kind, input, cacheWrite, cacheRead, output } =
          request;
        const { changes } = add.run(
          id,
          at,
          model,
          kind,
          input,
          cacheWrite,
          cacheRead,
          output,
          this.change + 1,
        );
        if (changes) this.change++;
      }
      if (file && mark)
        database
          .prepare(
            "INSERT INTO transcripts VALUES(?1,?2,?3) ON CONFLICT(file) DO UPDATE SET end=excluded.end, hash=excluded.hash",
          )
          .run(file, mark.end, mark.hash);
      database.exec("COMMIT");
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    }
    if (this.change !== before) this.onNew();
  }

  mark(file: string): ReadMark | undefined {
    if (this.closed) return undefined;
    return this.database
      .prepare("SELECT end, hash FROM transcripts WHERE file=?1")
      .get(file) as ReadMark | undefined;
  }

  unsent(): (ModelRequest & { unsent: number })[] {
    if (this.closed) return [];
    return this.database
      .prepare("SELECT * FROM requests WHERE unsent>0 ORDER BY unsent LIMIT ?1")
      .all(BATCH) as (ModelRequest & { unsent: number })[];
  }

  sent(requests: { id: string; unsent: number }[]) {
    if (this.closed) return;
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const done = this.database.prepare(
        "UPDATE requests SET unsent=0 WHERE id=?1 AND unsent=?2",
      );
      for (const { id, unsent } of requests) done.run(id, unsent);
      this.database.exec("COMMIT");
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }

  /** For work nobody waits for: a full disk, say, never stops the agent. */
  async attempt(event: string, work: () => void | Promise<void>) {
    try {
      await work();
    } catch (error) {
      if (this.closed) return;
      // Not the message, which could quote what was read.
      const { name, code } = error as Error & { code?: string };
      logOnce(this.workspace, event, [name, code].filter(Boolean).join(" "));
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
  }
}

/** Undefined when the file can't be opened, which never stops the agent. */
export function openTokenUse(file: string, workspace: string) {
  try {
    return new TokenUse(file, workspace);
  } catch (error) {
    logOnce(workspace, "token_use_not_kept", (error as Error).message);
    return undefined;
  }
}

/**
 * Sends the lifecycle what it doesn't have yet, whenever there is something
 * new and when the returned function is called, on every lease renewal. What it
 * doesn't take stays here and is sent later; no answer ever touches the lease.
 */
export function sendTokenUse(
  tokenUse: TokenUse,
  send: (
    requests: Omit<ModelRequest, "unsent">[],
  ) => Promise<{ refused?: number }>,
  isUnavailable: (error: unknown) => boolean,
) {
  let sending = false;
  let refusedAt = -Infinity;
  const sendAll = async () => {
    if (sending || performance.now() - refusedAt < REFUSED_PAUSE_MS) return;
    sending = true;
    try {
      for (let batch; (batch = tokenUse.unsent()).length;) {
        let answer;
        try {
          answer = await send(
            batch.map(({ unsent: _, ...request }) => ({ ...request })),
          );
        } catch (error) {
          if (isUnavailable(error)) return;
          refusedAt = performance.now();
          logOnce(
            tokenUse.workspace,
            "token_use_refused",
            error instanceof ApiError
              ? `${error.status} ${error.code}; it is kept and sent again later`
              : (error as Error).name,
          );
          return;
        }
        if (answer.refused)
          logOnce(
            tokenUse.workspace,
            "token_use_not_counted",
            `the lifecycle left out ${Number(answer.refused)} model requests`,
          );
        tokenUse.sent(batch);
      }
    } finally {
      sending = false;
    }
  };
  const look = () => void tokenUse.attempt("token_use_not_sent", sendAll);
  tokenUse.onNew = look;
  return look;
}
