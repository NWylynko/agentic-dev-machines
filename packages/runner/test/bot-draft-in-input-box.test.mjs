// What ADM types into Claude Code while someone's unsent text is in its input
// box (ADM-275): the prompt, report or wakeup arrives alone, and the text is
// still there afterwards. Where it can't be typed safely it is refused.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { botWithTerminal, noClaude, until } from "./claude-bot.mjs";

const run = promisify(execFile);

test(
  "a prompt, a wakeup and a queued prompt arrive alone while a draft is in Claude's input box, and the draft stays",
  { skip: noClaude, timeout: 120_000 },
  async (t) => {
    const id = "d4af0000000000000000000000000001";
    const bot = await botWithTerminal(t, id);
    const inBox = /\n❯\shalf a thought\s*\n/;

    await bot.drafted("half a thought");
    await bot.say("first prompt");
    assert.match(await bot.screen(), inBox, "back when the answer is out");
    await bot.read("first prompt");
    await bot.idle();

    assert.equal((await bot.armDue("wake up now")).status, 200);
    await bot.delivered("wake up now");
    await bot.read("wake up now");
    await bot.idle();
    await bot.shows(inBox);

    // During a turn: two in a row, the second while the first is queued.
    await bot.say("HOLD on");
    await bot.read("HOLD on");
    assert.equal((await bot.say("queued one")).queued, true);
    assert.equal((await bot.say("queued two")).queued, true);
    assert.match(await bot.screen(), inBox, "back during the turn");
    bot.api.release();
    // Claude hands both over together, each as a text of its own.
    await bot.read("queued one\n | queued two");
    await bot.idle();
    bot.neverSent("half a thought");

    // The draft is whole: sent by its writer, it is what they wrote.
    await bot.shows(inBox);
    await bot.press("Enter");
    await bot.read("half a thought");
    await bot.idle();

    // Many lines, in a window that shows only the last of them.
    await bot.resize(60, 8);
    for (let line = 0; line < 12; line++) {
      await bot.type(`line ${line}`);
      if (line < 11) await bot.press("M-Enter");
    }
    await bot.shows(/more ─+\n[^]*line 10/);
    await bot.say("past many lines");
    await bot.read("past many lines");
    await bot.idle();
    await bot.shows(/more ─+\n[^]*line 10/);
    await bot.press("Enter");
    await bot.read(
      Array.from({ length: 12 }, (_, line) => `line ${line}`).join("\n"),
    );
    await bot.idle();

    // Too low to show the box at all, nothing in it: typed as ever.
    await bot.resize(60, 4);
    await bot.say("in a very low window");
    await bot.read("in a very low window");
    await bot.idle();
    await bot.resize(120, 40);

    // Claude doesn't put a shell command back by itself: it stays stashed,
    // and the next prompt must not bring it back.
    await bot.type("!");
    await bot.shows(/! for shell mode/);
    await bot.type("echo hi");
    await bot.shows(/\n!\secho hi/);
    await bot.say("past a shell command");
    await bot.read("past a shell command");
    await bot.idle();
    await bot.shows(/draft stashed/);
    await bot.say("and once more");
    await bot.read("and once more");
    await bot.idle();
    await bot.press("C-s");
    await bot.shows(/\n!\secho hi/);
  },
);

test(
  "a prompt is refused and nothing is typed when two drafts or another screen are in its way",
  { skip: noClaude, timeout: 120_000 },
  async (t) => {
    const id = "d4af0000000000000000000000000002";
    const bot = await botWithTerminal(t, id);
    await bot.say("warm up");
    await bot.idle();
    const asked = bot.api.requests.length;

    await bot.drafted("older draft");
    await bot.press("C-s");
    await bot.shows(/draft stashed/);
    await bot.drafted("newer draft");
    await bot.refused("a report", "two drafts");
    assert.match(await bot.screen(), /draft stashed/);
    assert.match(await bot.screen(), /\n❯\snewer draft/);
    // A wakeup waits for it instead.
    assert.equal((await bot.armDue("wake later")).status, 200);
    const wakeup = await until(async () => {
      const { wakeup } = await bot.runtimeStatus();
      return wakeup?.waitingFor && wakeup;
    }, "the wakeup is put off");
    assert.equal(wakeup.status, "pending");
    assert.equal(bot.api.requests.length, asked, "nothing reached the model");

    const screens = [
      ["tmux's copy mode", ["copy-mode", "-t", "=claude:"], /./, "q"],
      ["the transcript view", "C-o", /Showing detailed transcript/, "C-o"],
      ["history search", "C-r", /Search prompts/, "Escape"],
    ];
    for (const [what, open, pattern, close] of screens) {
      if (Array.isArray(open)) await bot.tmux(...open);
      else await bot.press(open);
      await bot.shows(pattern);
      await bot.refused("another report", what);
      await bot.press(close);
      await bot.shows(/\n❯\snewer draft/);
    }
    assert.equal(bot.api.requests.length, asked, "nothing reached the model");

    // Once the newer draft is gone, the wakeup goes out and `older draft` is
    // put back by Claude.
    await bot.press("C-u");
    await bot.delivered("wake later");
    await bot.read("wake later");
    await bot.idle();
    await bot.shows(/\n❯\solder draft/);
    await bot.press("C-u");

    // Shell mode with nothing typed yet: there is no draft to put aside, and
    // the prompt would run as a command.
    await until(
      async () => !/older draft/.test(await bot.screen()),
      "the draft is gone",
    );
    await bot.type("!");
    await bot.shows(/! for shell mode/);
    await bot.refused("touch report", "empty shell mode");
    await bot.press("BSpace");

    // A menu someone opened during a turn: Claude's record says "running",
    // and "2" would pick its second entry.
    await bot.say("HOLD the turn");
    await bot.read("HOLD the turn");
    await bot.type("/model");
    await bot.press("Enter");
    await bot.shows(/Select model/);
    await bot.refused("2 reports", "a menu during a turn");
    await bot.shows(/Select model/);
    await bot.press("Escape");
    await bot.say("after the menu");
    bot.api.release();
    await bot.read("after the menu");
  },
);

test(
  "a Claude that draws without colours takes prompts past its own suggestion and past a draft",
  { skip: noClaude, timeout: 90_000 },
  async (t) => {
    const id = "d4af0000000000000000000000000003";
    const bot = await botWithTerminal(t, id);
    const first = (await bot.status()).sessionId;
    // adm-claude keeps these from Claude, so a `claude` in between sets them.
    const bin = join(bot.state, "unstyled");
    await mkdir(bin);
    const { stdout } = await run("sh", ["-c", "command -v claude"]);
    const wrapper = join(bin, "claude");
    await writeFile(
      wrapper,
      `#!/bin/sh\nexport CI=true NO_COLOR=1\nexec '${stdout.trim()}' "$@"\n`,
    );
    await chmod(wrapper, 0o755);
    await bot.tmux(
      ...["respawn-pane", "-k", "-t", "=claude:"],
      ...["-e", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="],
      ...["-e", "CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=1"],
      `PATH='${bin}':"$PATH" exec adm-claude run`,
    );
    await until(async () => {
      const { status, sessionId } = await bot.status();
      return status === "idle" && sessionId !== first;
    }, "Claude is back without colours");
    for (const message of ["one", "two", "three"]) {
      await bot.say(message);
      await bot.read(message);
      await bot.idle();
    }
    await bot.shows(/❯\srun the tests/);
    const colours = await bot.tmux(
      "capture-pane",
      "-e",
      "-p",
      "-t",
      "=claude:",
    );
    assert.doesNotMatch(colours, /\x1b\[[\d;]*\b2m/, "no dim text");
    await bot.say("past the suggestion");
    await bot.read("past the suggestion");
    await bot.idle();
    await bot.drafted("my own words");
    await bot.say("past the draft");
    await bot.read("past the draft");
    await bot.idle();
    await bot.shows(/\n❯\smy own words/);
    bot.neverSent("my own words");
  },
);
