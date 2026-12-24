// What opens a new chat in Claude Code while someone's unsent text is in its
// input box (ADM-289): /clear goes in alone, and the text is in the box again
// afterwards. Where that isn't certain, the chat isn't cleared.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isDraftBack, readInputBox } from "../src/claude-input-box.ts";
import {
  botWithTerminal,
  noClaude,
  twoHoursPassFor,
  until,
  within,
} from "./claude-bot.mjs";

const inBox = (text) => new RegExp(`\\n❯\\s${text}\\s*\\n`);

async function start(t, id) {
  const bot = await botWithTerminal(t, id);
  const session = async () => (await bot.status()).sessionId;
  const answered = async (message) => {
    await bot.say(message, { conversation: "continue" });
    await bot.idle();
    await until(
      async () => (await bot.status()).promptCache.state === "warm",
      "the reply is in the transcript",
    );
  };
  return {
    ...bot,
    session,
    answered,
    clear: () => bot.request(`/v1/workspaces/${id}/clear`, "POST", {}),
    /** The first prompt of a new chat: Claude puts /clear's output before it. */
    readFirst: async (text) => {
      const { text: read } = await within(
        bot.api.waitFor((entry) => entry.text?.endsWith(text)),
        `Claude reads "${text}"`,
      );
      assert.match(read, new RegExp(`(^|\\n \\| )${text}$`), "alone");
    },
  };
}

test("a draft counts as back only once it is seen in the box, not on a half-drawn screen", () => {
  const border = "─".repeat(40);
  const back = (lines, x, putAsideByAdm, windowRows = 40) =>
    isDraftBack(
      readInputBox(
        lines.join("\n"),
        { x, y: Math.max(lines.length - 2, 0) },
        windowRows,
      ),
      putAsideByAdm,
    );
  const box = (text, notice = "") => [notice, border, `❯ ${text}`, border];
  const notice = "          draft stashed";
  // Each screen: back when ADM put the draft aside, and when it didn't.
  const screens = [
    ["nothing drawn yet", [""], 0, false, false],
    ["only the upper border", ["", border, "", ""], 0, false, false],
    ["an empty box without the notice", box(""), 2, false, true],
    ["an empty box with the notice", box("", notice), 2, false, false],
    ["new text beside the notice", box("new", notice), 5, false, false],
    ["the draft in the box", box("half a thought"), 16, true, true],
  ];
  for (const [what, lines, x, ours, others] of screens) {
    assert.equal(back(lines, x, true), ours, `${what}, put aside by ADM`);
    assert.equal(back(lines, x, false), others, `${what}, not by ADM`);
  }
  assert.equal(back([""], 0, true, 4), false, "a window too low to see it");
  assert.equal(back([""], 0, false, 4), false, "a window too low to see it");
});

// Side by side: each has a Claude of its own.
describe("a draft and /clear", { concurrency: 2 }, () => {
  test(
    "a prompt, a wakeup and adm clear start a new chat past a draft, and the draft is in the box afterwards",
    { skip: noClaude, timeout: 120_000 },
    async (t) => {
      const bot = await start(t, "d4af0000000000000000000000000011");
      const newChat = async (what, open) => {
        const before = await bot.session();
        await open();
        assert.notEqual(await bot.session(), before, what);
      };

      await bot.answered("warm up");
      await bot.drafted("half a thought");
      await newChat("a prompt", () =>
        bot.say("fresh task", { conversation: "clear" }),
      );
      assert.match(await bot.screen(), inBox("half a thought"), "a prompt");
      await bot.readFirst("fresh task");
      await bot.idle();

      // Cold, so its wakeup opens a new chat, as an agent's report does.
      await bot.answered("warm up BIGCONTEXT");
      await twoHoursPassFor(bot.state);
      await newChat("a wakeup", async () => {
        assert.equal((await bot.armDue("wake up now")).status, 200);
        await bot.delivered("wake up now");
      });
      await bot.readFirst("wake up now");
      await bot.idle();
      await bot.shows(inBox("half a thought"));

      await bot.answered("one more turn");
      await newChat("adm clear", async () => {
        const cleared = await bot.clear();
        assert.equal(cleared.body.cleared, true, JSON.stringify(cleared.body));
      });
      assert.match(await bot.screen(), inBox("half a thought"), "adm clear");
      bot.neverSent("half a thought");
      await bot.press("Enter");
      await bot.readFirst("half a thought");
      await bot.idle();

      // Claude leaves a slash command stashed, so ADM brings it back.
      const command = inBox("/compact now");
      await bot.drafted("/compact now");
      await newChat("past a slash command", () =>
        bot.say("another task", { conversation: "clear" }),
      );
      assert.match(await bot.screen(), command, "after /clear and a prompt");
      await bot.readFirst("another task");
      await bot.idle();
      await newChat("adm clear past a slash command", bot.clear);
      assert.match(await bot.screen(), command, "after adm clear");
      await bot.say("HOLD on");
      await bot.readFirst("HOLD on");
      assert.match(await bot.screen(), command, "after a prompt");
      await bot.say("queued one");
      assert.match(await bot.screen(), command, "after a queued prompt");
      bot.api.release();
      await bot.read("queued one");
      await bot.idle();
      bot.neverSent("compact now");
    },
  );

  test(
    "a chat isn't cleared when it isn't certain that /clear goes in alone, and ADM leaves other people's stashed text alone",
    { skip: noClaude, timeout: 120_000 },
    async (t) => {
      const bot = await start(t, "d4af0000000000000000000000000012");
      await bot.answered("warm up");
      const kept = async (what) => {
        const before = await bot.session();
        const asked = bot.api.requests.length;
        const answers = [
          await bot.input("a report", { conversation: "clear" }),
          await bot.clear(),
        ];
        for (const { status, body } of answers) {
          assert.equal(status, 409, `${what}: ${JSON.stringify(body)}`);
          assert.equal(body.error.code, "CLAUDE_CODE_UNSENT_TEXT", what);
        }
        assert.equal(await bot.session(), before, what);
        assert.equal(bot.api.requests.length, asked, what);
        assert.doesNotMatch(await bot.screen(), /a report|\/clear/, what);
      };

      // Too low to show the whole box: the draft is put back.
      await bot.drafted("low draft");
      await bot.resize(120, 7);
      await bot.shows(/\n❯\slow draft/);
      await kept("a low window");
      assert.match(await bot.screen(), /\n❯\slow draft/);
      assert.doesNotMatch(await bot.screen(), /draft stashed/);
      await bot.resize(120, 40);
      await bot.press("C-u");

      // Two drafts, the older one a command, which Claude leaves stashed.
      await bot.drafted("/compact now");
      await bot.press("C-s");
      await bot.shows(/draft stashed/);
      await bot.drafted("newer draft");
      await kept("two drafts");
      assert.match(await bot.screen(), /draft stashed/);
      assert.match(await bot.screen(), inBox("newer draft"));

      // ADM didn't stash the older one, so it doesn't bring it back.
      await bot.press("C-u");
      await until(
        async () => !/newer draft/.test(await bot.screen()),
        "the newer draft is gone",
      );
      const stashedStill = async (what) => {
        assert.match(await bot.screen(), /draft stashed/, what);
        assert.match(await bot.screen(), /\n❯\s*\n/, what);
      };
      await bot.say("past it", { conversation: "clear" });
      await stashedStill("a prompt with /clear");
      await bot.readFirst("past it");
      await bot.idle();
      await bot.say("and again", { conversation: "continue" });
      await stashedStill("a prompt");
      await bot.idle();
      await bot.press("C-s");
      await bot.shows(inBox("/compact now"));

      // Someone types before ADM brings the command back: ctrl+s would now
      // lose it. Both stay.
      const sent = bot.say("HOLD it", { conversation: "continue" });
      await bot.read("HOLD it");
      await bot.type("just typed");
      await sent;
      await bot.shows(/draft stashed/);
      assert.match(await bot.screen(), inBox("just typed"));
      bot.api.release();
      await bot.idle();
      await bot.press("C-u");
      await until(
        async () => !/just typed/.test(await bot.screen()),
        "what they typed is gone",
      );
      await bot.press("C-s");
      await bot.shows(inBox("/compact now"));
      bot.neverSent("compact now|just typed|low draft|newer draft");
    },
  );
});
