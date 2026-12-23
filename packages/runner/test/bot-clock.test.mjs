// A bot knows the time and the user's timezone (ADM-116). Told "the limit
// resets at 9:30pm" at 21:17, a bot guessed "a couple of minutes" and retried
// too early: nothing in its prompt said what time it was, or where. Real
// runners with the faux model; TZ is set as the Pod sets it.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { wallClock, withMessageTimes } from "../src/clock.ts";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

const timeZone = "America/Toronto";
const notesHook = new URL("../../../image/adm-claude-notes", import.meta.url)
  .pathname;

test("the wall clock names the day, the timezone and its offset at that moment", () => {
  // The message in the ticket, and the same clock time in summer.
  assert.equal(
    wallClock(Date.parse("2026-11-18T02:17:35Z"), timeZone),
    "Tue 2026-11-17 21:17 America/Toronto (UTC-05:00)",
  );
  assert.equal(
    wallClock(Date.parse("2026-07-02T01:17:35Z"), timeZone),
    "Wed 2026-07-01 21:17 America/Toronto (UTC-04:00)",
  );
  assert.equal(
    wallClock(Date.parse("2026-01-01T00:00:00Z"), "UTC"),
    "Thu 2026-01-01 00:00 UTC (UTC+00:00)",
  );
  assert.equal(
    wallClock(Date.parse("2026-01-01T20:00:00Z"), "Asia/Kolkata"),
    "Fri 2026-01-02 01:30 Asia/Kolkata (UTC+05:30)",
  );
});

test("a message keeps its own time however much later it is sent again", () => {
  const image = { type: "image", data: "", mimeType: "image/png" };
  const at = Date.parse("2026-11-18T02:17:35Z");
  const time = `[Time of this message: ${wallClock(at)}]`;
  assert.deepEqual(
    withMessageTimes([
      { role: "user", content: "resets at 9:30pm", timestamp: at },
      { role: "assistant", content: [], timestamp: at },
      { role: "user", content: [image], timestamp: at },
    ]).map(({ content }) => content),
    [
      [
        { type: "text", text: "resets at 9:30pm" },
        { type: "text", text: time },
      ],
      [],
      [image, { type: "text", text: time }],
    ],
  );
});

const clockPattern =
  /\w{3} (\d{4}-\d\d-\d\d) (\d\d:\d\d) America\/Toronto \(UTC([+-]\d\d:\d\d)\)/;

/** The moment a prompt's clock names, to the minute. */
function clockIn(text) {
  const match = clockPattern.exec(text);
  assert.ok(match, `no ${timeZone} clock in: ${text}`);
  return Date.parse(`${match[1]}T${match[2]}:00${match[3]}`);
}

function assertBetween(at, from, to) {
  const minute = Math.floor(from / 60_000) * 60_000;
  assert.ok(at >= minute && at <= to, `${at} is not in ${minute}..${to}`);
}

async function startPods(t) {
  const holder = { runners: [] };
  t.after(async () => {
    for (const runner of holder.runners) await runner.stop();
    await holder.lifecycle?.close();
    if (holder.authority)
      await new Promise((resolve) => holder.authority.close(resolve));
    if (holder.directory)
      await rm(holder.directory, { recursive: true, maxRetries: 10 });
  });
  holder.directory = await mkdtemp(join(tmpdir(), "adm-bot-clock-"));
  // No connectors, no Claude login.
  holder.authority = createServer((_request, response) =>
    response.writeHead(404, { "content-type": "application/json" }).end("{}"),
  ).listen(0, "127.0.0.1");
  await once(holder.authority, "listening");
  holder.lifecycle = await startPodLifecycle({
    authorityUrl: `http://127.0.0.1:${holder.authority.address().port}`,
  });
  return {
    directory: holder.directory,
    async start(id, options) {
      const runner = await startPodRunner(holder.directory, holder.lifecycle, {
        id,
        name: id,
        ...options,
        env: { TZ: timeZone, ...options.env },
      });
      holder.runners.push(runner);
      return runner;
    },
  };
}

/** What the model was sent for a turn: messages, then the prompt sections. */
function promptReader(runner) {
  let seq = 0;
  return async (requestId) => {
    await runner.request("/input", "POST", {
      message: "/faux-inspect-system-prompt",
      requestId,
    });
    const event = await runner.event(
      (event) =>
        event.kind === "assistant" && event.data.text.includes('"sections"'),
      seq,
    );
    seq = event.seq;
    const transcript = JSON.parse(event.data.text);
    return {
      sections: transcript.pop().content,
      messages: transcript,
    };
  };
}

test(
  "a Pi bot's model gets each message's time in the user's timezone, and earlier messages never change",
  { timeout: 60000 },
  async (t) => {
    const pods = await startPods(t);
    const bot = await pods.start("bot", { role: "bot" });
    const readPrompt = promptReader(bot);
    const started = Date.now();
    const first = await readPrompt("first");
    const asked = first.messages.at(-1);
    assert.equal(asked.role, "user");
    assertBetween(clockIn(asked.content), started, Date.now());
    assert.match(first.sections.clock, /America\/Toronto/);
    assert.match(first.sections.clock, /"at 9:30pm"/);
    assert.doesNotMatch(
      JSON.stringify(first.sections),
      /\d\d:\d\d America/,
      "the time is not in the system prompt, which must stay cacheable",
    );

    const second = await readPrompt("second");
    assert.deepEqual(
      second.messages.slice(0, first.messages.length),
      first.messages,
      "the provider's prompt cache still matches",
    );
    assert.deepEqual(second.sections, first.sections);

    // Only the model sees it: the user's own message stays as they wrote it.
    const { events } = (await bot.request("/history?after=0&limit=1000")).body;
    const sent = events.filter((event) => event.kind === "user");
    assert.ok(sent.length >= 2, JSON.stringify(events));
    assert.doesNotMatch(JSON.stringify(sent), /Time of this message/);
  },
);

test(
  "a Pi coding agent's messages carry no time",
  { timeout: 60000 },
  async (t) => {
    const pods = await startPods(t);
    const agent = await pods.start("agent", { role: "coding" });
    const prompt = await promptReader(agent)("only");
    assert.equal(prompt.messages.at(-1).content, "/faux-inspect-system-prompt");
    assert.equal(prompt.sections.clock, undefined);
  },
);

test(
  "a Claude bot is told the time with its prompt, and a Claude coding agent is not",
  { timeout: 60000 },
  async (t) => {
    const pods = await startPods(t);
    const state = join(pods.directory, "claude-state");
    await mkdir(state, { recursive: true });
    const [bot, agent] = await Promise.all(
      ["bot", "coding"].map((role) =>
        pods.start(`claude-${role}`, {
          role,
          harness: "claude",
          model: false,
          env: { ADM_CLAUDE_STATE: join(state, role) },
        }),
      ),
    );
    assert.equal((await agent.request("/notes")).body.notes.clock, undefined);

    // Claude's UserPromptSubmit hook, as adm-claude runs it before a prompt.
    const started = Date.now();
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [notesHook, "turn", state],
      {
        env: {
          PATH: process.env.PATH,
          ADM_WORKSPACE_CONFIG: bot.workspaceConfig,
          ADM_LIFECYCLE_TOKEN_FILE: bot.tokenFile,
          ADM_RUNTIME_PORT: new URL(bot.url).port,
        },
      },
    );
    const context = JSON.parse(stdout).hookSpecificOutput.additionalContext;
    assertBetween(clockIn(context), started, Date.now());
    assert.match(context, /^It is now /);
  },
);
