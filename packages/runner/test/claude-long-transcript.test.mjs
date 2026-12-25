// A chat of days is a transcript of 100 MB and more, and the runner ended at
// its heap limit reading it whole for one prompt or one `adm history`, taking
// the bot's Claude with it (ADM-309). Here the real runner, with the Pod's
// Node flags and heap, and the real Claude work on a made-up one that long.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  appendFile,
  open,
  readdir,
  readFile,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { noClaude, startClaudeBot, until } from "./claude-bot.mjs";

const MiB = 1024 * 1024;
/** What a call may add to the runner's idle memory, however long the chat. */
const ALLOWED = 50 * MiB;
// image/adm-dev-entrypoint, and the heap Node takes in a 1 GiB container.
const POD_NODE_ARGS = [
  "--max-old-space-size=512",
  "--max-semi-space-size=1",
  "--optimize-for-size",
];

const TURNS = 250;
const prompt = (turn) => `prompt ${turn}: does the café still open at 8?`;
const reply = (turn) => `reply ${turn}: it does ☕`;
/** History event `seq` of the made-up chat, `first` events in. */
const madeUp = (seq, first) => {
  const turn = Math.floor((seq - first - 1) / 2);
  return (seq - first) % 2 === 1
    ? { seq, kind: "user", text: prompt(turn) }
    : { seq, kind: "assistant", text: reply(turn) };
};

/** Turns as Claude writes them: mostly tool calls and their results. */
async function writeMadeUpTurns(file) {
  const handle = await open(file, "a");
  let uuid = 0;
  const entry = (type, content, more) =>
    `${JSON.stringify({ type, uuid: `made-up-${++uuid}`, timestamp: new Date().toISOString(), isSidechain: false, message: { role: type, content, ...more } })}\n`;
  for (let turn = 0; turn < TURNS; turn++) {
    const lines = [entry("user", prompt(turn))];
    for (let call = 0; call < 50; call++) {
      const id = `toolu_${turn}_${call}`;
      lines.push(
        entry(
          "assistant",
          [
            ...(call ? [] : [{ type: "text", text: "Let me look." }]),
            { type: "tool_use", id, name: "Bash", input: { command: "make" } },
          ],
          { stop_reason: "tool_use" },
        ),
        entry("user", [
          {
            type: "tool_result",
            tool_use_id: id,
            // Now and then a big one.
            content: `${turn} ${call} é `.repeat(call === 25 ? 16_000 : 650),
          },
        ]),
      );
    }
    lines.push(
      entry("assistant", [{ type: "text", text: reply(turn) }], {
        stop_reason: "end_turn",
      }),
    );
    await handle.write(lines.join(""));
  }
  const { size } = await handle.stat();
  await handle.close();
  return size;
}

const memory = async (pid, field) =>
  Number(
    new RegExp(`${field}:\\s+(\\d+) kB`).exec(
      await readFile(`/proc/${pid}/status`, "utf8"),
    )[1],
  ) * 1024;

test(
  "a bot with a transcript of over 100 MB answers in little memory",
  { skip: noClaude, timeout: 180000 },
  async (t) => {
    const id = "bot-long-transcript";
    const bot = await startClaudeBot(t, id, {}, POD_NODE_ARGS);
    const path = `/v1/workspaces/${id}`;
    const say = async (message, extra = {}) => {
      const sent = await bot.request(`${path}/input`, "POST", {
        message,
        ...extra,
      });
      assert.ok(sent.status < 300, JSON.stringify(sent.body));
      return sent.body;
    };
    const history = async (query) => {
      const page = await bot.request(`${path}/history?${query}`);
      assert.equal(page.status, 200, JSON.stringify(page.body));
      return page.body;
    };
    await say("hello");
    await bot.turnWritten("hello");
    const projects = join(bot.state, "config", "projects");
    const [project] = await readdir(projects);
    const [name] = await readdir(join(projects, project));
    const transcript = join(projects, project, name);
    const first = 2; // hello and its answer
    const last = first + 2 * TURNS;

    const pid = bot.runnerPid();
    await bot.runtimeStatus();
    const idle = await memory(pid, "VmRSS");
    const size = await writeMadeUpTurns(transcript);
    assert.ok(size > 100 * MiB, `the transcript has only ${size} bytes`);

    /** Runs `call` and checks the most memory the runner had meanwhile. */
    const inLittleMemory = async (what, call) => {
      await writeFile(`/proc/${pid}/clear_refs`, "5"); // forgets the peak
      const answer = await call().catch((error) => {
        throw new Error(`${what}: ${error}\n${bot.logs().slice(-2000)}`);
      });
      const above = (await memory(pid, "VmHWM")) - idle;
      t.diagnostic(`${what}: ${Math.round(above / MiB)} MB above idle`);
      assert.ok(
        above < ALLOWED,
        `${what} took ${Math.round(above / MiB)} MB above the idle runner's ${Math.round(idle / MiB)} MB`,
      );
      return answer;
    };

    const firstPage = await inLittleMemory("the first page of history", () =>
      history("after=0"),
    );
    assert.equal(firstPage.hasMore, true);
    assert.equal(firstPage.nextAfter, 200);
    assert.deepEqual(firstPage.events.slice(0, 2), [
      { seq: 1, kind: "user", text: "hello" },
      { seq: 2, kind: "assistant", text: "ECHO: hello" },
    ]);
    assert.deepEqual(
      firstPage.events.slice(2),
      Array.from({ length: 198 }, (_, index) => madeUp(index + 3, first)),
    );
    const lastPage = await inLittleMemory("the last page of history", () =>
      history("last=20"),
    );
    assert.equal(lastPage.hasEarlier, true);
    assert.deepEqual(
      lastPage.events,
      Array.from({ length: 20 }, (_, index) =>
        madeUp(last - 19 + index, first),
      ),
    );
    const pages = await inLittleMemory("eight histories at once", () =>
      Promise.all(
        Array.from({ length: 8 }, (_, index) => history(`after=${index * 60}`)),
      ),
    );
    pages.forEach((page, index) =>
      assert.equal(page.events[0].seq, index * 60 + 1),
    );

    await inLittleMemory("a prompt", () => say("next"));
    await bot.turnWritten("next");
    const waited = await inLittleMemory("adm prompt --wait", () =>
      say("and then", { waitMs: 30_000 }),
    );
    assert.deepEqual(waited.turn, {
      status: "completed",
      seq: last + 4,
      reply: "ECHO: and then",
    });

    await bot.turnWritten("and then");
    // A line counts once Claude has written all of it, and Claude can take its
    // last lines back.
    const { nextAfter: whole } = await history("last=1");
    const { size: before } = await stat(transcript);
    const line = `${JSON.stringify({ type: "user", uuid: "half", message: { content: "hälf" } })}\n`;
    await appendFile(transcript, line.slice(0, 40));
    assert.equal((await history("last=1")).nextAfter, whole);
    await appendFile(transcript, line.slice(40));
    assert.deepEqual((await history("last=1")).events, [
      { seq: whole + 1, kind: "user", text: "hälf" },
    ]);
    await truncate(transcript, before);
    assert.equal((await history("last=1")).nextAfter, whole);

    // A command that runs on in the background is no part of the turn
    // (ADM-298), so the wait looks at the transcript while it runs.
    const fifo = join(bot.state, "release-fifo");
    await promisify(execFile)("mkfifo", [fifo]);
    const command = `cat ${fifo}`;
    const call = JSON.stringify({ command, run_in_background: true });
    const started = await inLittleMemory("a wait that leaves a command", () =>
      say(`go\nSAY:STARTING\nCALL:Bash ${call}`, { waitMs: 30_000 }),
    );
    assert.equal(started.turn.status, "completed", JSON.stringify(started));
    assert.equal(started.turn.seq, whole + 2);
    assert.match(started.turn.reply, /^ECHO: /);
    const beside = await inLittleMemory("a wait beside a command", () =>
      say("meanwhile", { waitMs: 30_000 }),
    );
    assert.deepEqual(beside.turn, {
      status: "completed",
      seq: whole + 4,
      reply: "ECHO: meanwhile",
    });
    const { waitsFor } = await inLittleMemory("what it waits for", () =>
      bot.runtimeStatus(),
    );
    assert.equal(waitsFor.kind, "command");
    assert.equal(waitsFor.commands.length, 1);
    assert.ok(waitsFor.commands[0].startsWith(command.slice(0, 40)));
    await writeFile(fifo, "done\n");
    await bot.turnWritten("<task-notification>");

    await say("ASK");
    const waiting = await inLittleMemory("a waiting question", () =>
      until(async () => {
        const status = await bot.status();
        return status.pendingQuestions && status;
      }, "Claude's question shows"),
    );
    assert.equal(waiting.status, "waiting");
    assert.equal(waiting.pendingQuestions[0].question, "Which colour?");
    await bot.request(`${path}/abort`, "POST", {});
    await until(
      async () => (await history("last=1")).events[0].kind === "interrupted",
      "Claude writes that it was interrupted, a moment after it is idle",
    );

    const said = (text) =>
      appendFile(
        transcript,
        `${JSON.stringify({ type: "user", uuid: "big", message: { content: "again" } })}\n${JSON.stringify({ type: "assistant", uuid: "big-reply", message: { stop_reason: "end_turn", content: [{ type: "text", text }] } })}\n`,
      );
    // A page of more text than one answer may have gets shorter, and a reader
    // that follows it misses nothing. An event larger than that comes alone.
    const { nextAfter } = await history("last=1");
    for (let index = 0; index < 5; index++) await said("x".repeat(MiB));
    await said("y".repeat(6 * MiB));
    const read = [];
    const lengths = [];
    for (let page = { nextAfter, hasMore: true }; page.hasMore;) {
      page = await history(`after=${page.nextAfter}`);
      lengths.push(page.events.length);
      read.push(...page.events);
    }
    assert.deepEqual(lengths, [7, 4, 1]);
    assert.deepEqual(
      read.map(({ seq, text }) => [seq, text.length]),
      Array.from({ length: 12 }, (_, index) => [
        nextAfter + index + 1,
        index % 2 === 0 ? "again".length : index === 11 ? 6 * MiB : MiB,
      ]),
    );
    const newest = async () => {
      const { events, hasEarlier, hasMore } = await history("last=20");
      return { seqs: events.map(({ seq }) => seq), hasEarlier, hasMore };
    };
    assert.deepEqual(await newest(), {
      seqs: [nextAfter + 12],
      hasEarlier: true,
      hasMore: false,
    });
    for (let index = 0; index < 5; index++) await said("x".repeat(MiB));
    assert.deepEqual(await newest(), {
      seqs: Array.from({ length: 6 }, (_, index) => nextAfter + 17 + index),
      hasEarlier: true,
      hasMore: false,
    });

    // One line that no runner could read: the rest of the chat goes on.
    await said("x".repeat(40 * MiB));
    const refused = await bot.request(`${path}/history?last=1`);
    assert.equal(refused.status, 413);
    assert.equal(
      refused.body.error.code,
      "CLAUDE_CODE_TRANSCRIPT_LINE_TOO_LONG",
    );
    assert.match(refused.body.error.message, /adm clear/);
    const after = await say("after the long line", { waitMs: 30_000 });
    assert.match(after.turn.reply, /^ECHO: .*after the long line$/s);
    assert.equal(pid, bot.runnerPid(), "the runner never restarted");
    assert.equal((await bot.runtimeStatus()).activity.status, "idle");
  },
);
