// A report reaches a Claude bot once, however long its Claude takes to start
// (ADM-260): the bot's runner keeps it on the volume and says "waiting", and
// neither a lost answer nor a restart makes it two or none. The agent is the
// real messageManager of a Claude agent (image/adm-claude-mcp).
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  botWithTerminal,
  noClaude,
  twoHoursPassFor,
  until,
  within,
} from "./claude-bot.mjs";

const run = promisify(execFile);
const image = new URL("../../../image/", import.meta.url).pathname;

/** A bot whose Claude the test starts again, and holds before its first word. */
async function botWithSlowClaude(t, id) {
  const bot = await botWithTerminal(t, id);
  t.after(() => {
    if (!t.passed) console.log("The runner's log:", bot.logs());
  });
  const directory = await mkdtemp(join(tmpdir(), "adm-slow-claude-"));
  const held = join(directory, "held");
  const claude = (
    await run("sh", ["-c", "command -v claude"], { env: bot.env })
  ).stdout.trim();
  await writeFile(
    join(directory, "claude"),
    `#!/bin/sh\nwhile [ -e '${held}' ]; do sleep 0.1; done\nexec '${claude}' "$@"\n`,
  );
  await chmod(join(directory, "claude"), 0o755);
  const env = { ...bot.env, PATH: `${directory}${delimiter}${bot.env.PATH}` };
  t.after(() => rm(held, { force: true }));
  return {
    ...bot,
    /** As in a new Pod: Claude and its tmux server are gone. */
    holdNewClaude: async () => {
      await bot.idle();
      await writeFile(held, "");
      await bot.tmux("kill-server");
      const started = spawn(join(image, "adm-claude"), ["start"], {
        env,
        stdio: ["ignore", "ignore", "inherit"],
      });
      assert.equal((await once(started, "close"))[0], 0);
      assert.equal((await bot.status()).status, "unavailable");
    },
    letClaudeStart: () => rm(held),
    /** How often the model was given exactly this text as a prompt. */
    timesRead: async (text) => {
      const { body } = await bot.request(
        `/v1/workspaces/${id}/history?limit=1000`,
      );
      return body.events.filter((event) => event.text === text).length;
    },
  };
}

/** A Claude agent's messageManager, whose answers its model reads. */
async function agentOf(t, bot, botId, name) {
  const directory = await mkdtemp(join(tmpdir(), "adm-reporting-agent-"));
  const tokenFile = await bot.lifecycle.addWorkspace(
    { id: name, name, role: "coding", phase: "ready", manager: botId },
    `token-${name}`,
  );
  await mkdir(directory, { recursive: true });
  const config = join(directory, "workspace.json");
  await writeFile(config, JSON.stringify({ id: name, manager: botId }));
  const server = spawn(join(image, "adm-claude-mcp"), ["manager"], {
    env: {
      ...bot.env,
      ADM_LIFECYCLE_TOKEN_FILE: tokenFile,
      ADM_WORKSPACE_CONFIG: config,
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  t.after(() => server.kill());
  const answers = new Map();
  createInterface({ input: server.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    answers.get(message.id)?.(message.result);
  });
  let id = 0;
  return {
    marked: (text) => `[agent ${name} ${name}] ${text}`,
    report: async (text) => {
      const call = ++id;
      const result = await within(
        new Promise((resolve) => {
          answers.set(call, resolve);
          server.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: call, method: "tools/call", params: { name: "messageManager", arguments: { text } } })}\n`,
          );
        }),
        `messageManager answers "${text}"`,
        40000,
      );
      return { failed: !!result.isError, answer: result.content[0].text };
    },
  };
}

test(
  "an agent's report to a bot whose Claude is still starting is kept, and read once",
  { timeout: 150000, skip: noClaude },
  async (t) => {
    const botId = "slow-claude-bot";
    const bot = await botWithSlowClaude(t, botId);
    const agent = await agentOf(t, bot, botId, "reporter");
    await bot.holdNewClaude();

    // As an agent does: told that it failed, it reports again, and Claude
    // comes up while that waits.
    const first = await agent.report("PR #12 is ready.");
    const again = first.failed && agent.report("PR #12 is ready.");
    const next = agent.report("PR #13 is ready.");
    await until(
      () => bot.lifecycle.agentMessages.length === (again ? 3 : 2),
      "every report is at the lifecycle",
    );
    await bot.letClaudeStart();
    await again;
    assert.equal((await next).failed, false, (await next).answer);
    await within(
      bot.api.waitFor(
        (entry) => entry.text === agent.marked("PR #13 is ready."),
      ),
      "Claude reads the last report",
      40000,
    );
    await bot.turnWritten(agent.marked("PR #13 is ready."));
    assert.equal(
      await bot.timesRead(agent.marked("PR #12 is ready.")),
      1,
      `the agent was told: ${first.answer}`,
    );
    assert.equal(await bot.timesRead(agent.marked("PR #13 is ready.")), 1);
    assert.match(first.answer, /is kept and delivered once/);
  },
);

test(
  "a kept report survives the runner's and Claude's restart, a lost answer and a person's drafts, and is read once",
  { timeout: 150000, skip: noClaude },
  async (t) => {
    const botId = "restarted-claude-bot";
    const bot = await botWithSlowClaude(t, botId);
    const agent = await agentOf(t, bot, botId, "reporter");

    // Claude had it, and only the answer was lost.
    bot.lifecycle.messageFaults.loseAnswer = true;
    assert.equal((await agent.report("Started.")).failed, true);
    await bot.read(agent.marked("Started."));
    const again = await agent.report("Started.");
    assert.equal(again.failed, false, again.answer);

    await bot.holdNewClaude();
    // The runner kept it, and the answer was lost.
    bot.lifecycle.messageFaults.loseAnswer = true;
    assert.equal((await agent.report("Blocked on CI.")).failed, true);
    // An agent on an older release sends it as a new request.
    const older = await fetch(
      `${bot.lifecycle.url}/v1/workspaces/${botId}/runtime/message`,
      {
        method: "POST",
        headers: { authorization: "Bearer token-reporter" },
        body: JSON.stringify({ text: "Blocked on CI.", requestId: "other" }),
      },
    );
    assert.deepEqual(
      [older.status, await older.json()],
      [202, { status: "waiting" }],
    );
    const kept = await agent.report("Blocked on CI.");
    assert.match(kept.answer, /is kept and delivered once/);

    // The runner dies before it typed anything. While the lifecycle still
    // starts the bot, a prompt that waited for that goes first.
    bot.lifecycle.renewal.answer.starting = true;
    await bot.restartRunner();
    const renewed = async (times) => {
      const seen = bot.lifecycle.renewal.count;
      await until(
        () => bot.lifecycle.renewal.count >= seen + times,
        `${times} lease renewals`,
        30000,
      );
    };
    await renewed(1);
    await bot.letClaudeStart();
    await bot.idle();
    // Someone is at its terminal, with one draft put aside and one half typed.
    await bot.drafted("older thought");
    await bot.press("C-s");
    await bot.shows(/draft stashed/);
    await bot.drafted("half a thought");
    await twoHoursPassFor(bot.state);
    bot.lifecycle.renewal.answer.starting = false;
    await until(
      () => /agent_message_put_off/.test(bot.logs()),
      "the report is put off",
      30000,
    );
    assert.equal(await bot.timesRead(agent.marked("Blocked on CI.")), 0);
    // It is still ahead of what comes later.
    const later = await agent.report("CI is back.");
    assert.match(later.answer, /is kept and delivered once/);

    await bot.press("C-u");
    await within(
      bot.api.waitFor((entry) =>
        entry.text?.endsWith(agent.marked("Blocked on CI.")),
      ),
      "Claude reads the kept report",
      30000,
    );
    await bot.read(agent.marked("CI is back."));
    await bot.idle();
    await renewed(1);
    const read = bot.api.requests.map((entry) => entry.text ?? "");
    for (const text of ["Started.", "Blocked on CI.", "CI is back."])
      assert.equal(
        read.filter((entry) => entry.endsWith(agent.marked(text))).length,
        1,
        `${text}: ${JSON.stringify(read)}`,
      );
    assert.deepEqual(
      JSON.parse(await readFile(join(bot.state, "kept-messages.json"), "utf8")),
      [],
    );
  },
);
