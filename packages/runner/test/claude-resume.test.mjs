// ADM-180: a Claude Code agent whose Pod dies in the middle of a turn carries
// on by itself. Claude comes back with --continue, idle, and sends the model
// nothing. Real runner, adm-claude and claude, against the fake Anthropic API;
// a "Pod" dies by SIGKILL, and the next one is a new runner and a new Claude
// on the same volume.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { claudeUnderTest } from "../../../image/claude-under-test.mjs";
import {
  claudeCutOff,
  CLAUDE_RESUME_LIMIT,
  CLAUDE_RESUME_PROMPT,
  ClaudeRestart,
  watchClaudeRestart,
} from "../src/claude-resume.ts";
import { claudePod, until } from "./claude-pod.mjs";
import { followDrain } from "./drain-stream.mjs";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

const { skip } = await claudeUnderTest({ tmux: true });
const RESTARTED = "[ADM] Your workspace restarted";

async function agent(t, { role = "coding" } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "adm-claude-resume-"));
  const root = join(directory, "claude-pod");
  const checkout = join(root, "checkout");
  await mkdir(checkout, { recursive: true });
  const holder = {};
  t.after(async () => {
    await holder.claude?.stop();
    await holder.runner?.stop();
    for (const server of [holder.api?.server, holder.front])
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    await holder.lifecycle?.close();
    await rm(directory, { recursive: true, maxRetries: 10 });
  });
  const front = (holder.front = createServer((request, response) => {
    const send = (status, value) =>
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(value));
    if (request.url === "/v1/runtime/claude/credentials")
      return send(200, {
        accessToken: "sk-ant-oat01-fixture",
        expiresAt: Date.now() + 8 * 3600_000,
        scopes: ["user:inference", "user:profile", "user:sessions:claude_code"],
        subscriptionType: "max",
        oauthAccount: { accountUuid: "acct", organizationUuid: "org" },
      });
    if (request.url === "/v1/runtime/connectors/catalog") return send(200, []);
    send(404, { error: { message: `unexpected ${request.url}` } });
  }).listen(0, "127.0.0.1"));
  const api = (holder.api = startTuiFake());
  api.server.listen(0, "127.0.0.1");
  await Promise.all([once(front, "listening"), once(api.server, "listening")]);
  const frontUrl = `http://127.0.0.1:${front.address().port}`;
  const lifecycle = (holder.lifecycle = await startPodLifecycle({
    authorityUrl: frontUrl,
  }));
  const state = join(root, "state");
  const startRunner = async () => {
    holder.runner = await startPodRunner(directory, lifecycle, {
      id: "agent",
      name: "agent",
      role,
      harness: "claude",
      cwd: checkout,
      env: { ADM_CLAUDE_STATE: state, TMUX_TMPDIR: join(root, "tmux") },
    });
  };
  await mkdir(join(root, "tmux"));
  await startRunner();
  const claude = (holder.claude = await claudePod({
    root,
    apiPort: api.server.address().port,
    env: {
      ADM_LIFECYCLE_URL: frontUrl,
      ADM_LIFECYCLE_TOKEN_FILE: holder.runner.tokenFile,
      ADM_WORKSPACE_CONFIG: holder.runner.workspaceConfig,
      ADM_CLAUDE_STATE: state,
    },
  }));
  const activity = async () => {
    const { status, body } = await holder.runner.request("/runtime-status");
    assert.equal(status, 200, JSON.stringify(body));
    return body.activity;
  };
  const withLog = async (error) => {
    console.log("The runner's log:", holder.runner.errors);
    console.log(
      "adm-claude's log:",
      await readFile(join(state, "claude.log"), "utf8").catch(String),
    );
    throw error;
  };
  const activityIs = (test, what) =>
    until(async () => {
      const value = await activity();
      return test(value) ? value : undefined;
    }, what).catch(withLog);
  const input = (message, body = {}) =>
    holder.runner.request("/input", "POST", {
      message,
      requestId: message,
      ...body,
    });
  /** Conversation requests: Claude's title request quotes a prompt too. */
  const turns = () => claude.bodies.filter((raw) => !raw.includes("<session>"));
  return {
    claude,
    checkout,
    lifecycle,
    activity,
    activityIs,
    input,
    turns,
    get runner() {
      return holder.runner;
    },
    /** Claude ended its turn, and its transcript says so. */
    idle: () =>
      until(async () => {
        if ((await activity()).status !== "idle") return false;
        const { events } = (await holder.runner.request("/history?last=1"))
          .body;
        return events.length > 0 && events.at(-1).kind !== "user";
      }, "Claude idle"),
    /** The model was asked something that has `text`. */
    asked: (text) =>
      until(
        () => turns().some((raw) => raw.includes(text)),
        `asked ${text}`,
      ).catch(withLog),
    history: async () =>
      (await holder.runner.request("/history?last=50")).body.events,
    /** Claude has it in its transcript, which it writes after it asks. */
    saved: (text) =>
      until(
        async () =>
          promptsOf(
            (await holder.runner.request("/history?last=50")).body.events,
          ).includes(text),
        `${text} saved`,
      ),
    /** This runner carried a turn on, and Claude has it in its transcript. */
    resumed: () =>
      until(
        () =>
          /"claude_turn_resumed_after_restart".*/.exec(holder.runner.errors),
        "the turn is resumed",
      ).then(([line]) => line, withLog),
    die: async () => {
      await claude.crash();
      await holder.runner.stop();
    },
    /** The next Pod: a new runner, and Claude once it serves. */
    comeBack: async () => {
      await startRunner();
      await claude.admClaude(["boot"]);
    },
    /** The last Pod's restart check is over and sent nothing. */
    staysIdle: async (asked) => {
      await activityIs(({ status }) => status === "idle", "Claude idle");
      // Prompts wait behind the check, so an answered one proves it is over.
      await input("are you there");
      await until(
        () => turns().some((raw) => raw.includes("are you there")),
        "the prompt is asked",
      );
      assert.equal(turns().length, asked + 1);
    },
  };
}

/** Claude's transcripts, none before it has saved anything. */
async function transcripts(state) {
  const projects = join(state, "config", "projects");
  const files = [];
  for (const project of await readdir(projects).catch(() => []))
    for (const name of await readdir(join(projects, project)))
      if (name.endsWith(".jsonl")) files.push(join(projects, project, name));
  return files;
}

/** Whether Claude has saved something with `text`. */
const inTranscript = async (state, text) => {
  for (const file of await transcripts(state))
    if ((await readFile(file, "utf8")).includes(text)) return true;
  return false;
};

/** Rewrites what the dead Claude left. */
async function changeTranscripts(state, change) {
  for (const file of await transcripts(state))
    await writeFile(file, change(await readFile(file, "utf8")));
}

/** Everything in the conversation happened two hours ago. */
const hoursPass = (state) =>
  changeTranscripts(state, (text) =>
    text.replace(
      /"timestamp":"([^"]+)"/g,
      (_, at) =>
        `"timestamp":"${new Date(Date.parse(at) - 2 * 3600_000).toISOString()}"`,
    ),
  );

const promptsOf = (events) =>
  events.filter(({ kind }) => kind === "user").map(({ text }) => text);

test(
  "a prompt cut off before its answer is carried on once, with the prompts queued behind it",
  { skip, timeout: 120000 },
  async (t) => {
    const a = await agent(t);
    a.claude.answering = false;
    await a.claude.admClaude(["start", "--task"], "FIRST JOB");
    await a.saved("FIRST JOB");
    await a.activityIs(({ status }) => status === "running", "Claude working");
    const queued = await a.input("SECOND JOB", { whenBusy: "followUp" });
    assert.deepEqual(queued.body, { status: "admitted", queued: true });
    await a.die();

    a.claude.answering = true;
    await a.comeBack();
    await a.asked(RESTARTED);
    await a.idle();
    const events = await a.history();
    assert.deepEqual(promptsOf(events), [
      "FIRST JOB",
      `${CLAUDE_RESUME_PROMPT}\n\nThese messages arrived while you worked, and you have not seen them yet:\n\nSECOND JOB`,
    ]);
    assert.equal(events.at(-1).kind, "assistant");
    assert.match(
      await a.resumed(),
      /"during":"prompt","queued":1,"resumed":1,"conversation":"continue"/,
    );

    // That turn ended: the next restart has nothing to carry on.
    const asked = a.turns().length;
    await a.die();
    await a.comeBack();
    await a.idle();
    await a.input("are you there");
    await a.asked("are you there");
    assert.equal(a.turns().length, asked + 1);
  },
);

test(
  "a command cut off halfway is not run again, and Claude is told to check it",
  { skip, timeout: 120000 },
  async (t) => {
    const a = await agent(t);
    const ran = join(a.checkout, "ran");
    await a.claude.admClaude(
      ["start", "--task"],
      `TOOL:echo started >> ${ran}; sleep 300`,
    );
    await until(() => readFile(ran, "utf8").catch(() => ""), "command started");
    // The fake model answers at once, so the command can start before Claude
    // has saved anything (ADM-266). Killed then, the task itself starts over.
    await until(
      () => inTranscript(a.claude.state, '"type":"tool_use"'),
      "the command saved",
    );
    await a.die();
    await a.comeBack();
    await a.asked(RESTARTED);
    await a.idle();
    const { messages } = JSON.parse(
      a.turns().findLast((raw) => raw.includes(RESTARTED)),
    );
    const sent = JSON.stringify(messages);
    assert.match(sent, /Tool call interrupted.*outcome is unknown/);
    assert.match(sent, /check what it did before you run it again/);
    assert.equal(await readFile(ran, "utf8"), "started\n");
  },
);

test(
  "a turn that ended, or that someone stopped, stays idle after a restart",
  { skip, timeout: 180000 },
  async (t) => {
    const a = await agent(t);
    await a.claude.admClaude(["start", "--task"], "FIRST JOB");
    await a.asked("FIRST JOB");
    await a.idle();
    let asked = a.turns().length;
    await a.die();
    await a.comeBack();
    await a.staysIdle(asked);

    // Escape before Claude's first words leaves no trace in its transcript:
    // from the runner's abort, and typed by a person.
    for (const escape of [
      () => a.runner.request("/abort", "POST", {}),
      () => a.claude.tmux("send-keys", "-t", "=claude:", "Escape"),
    ]) {
      await a.idle();
      a.claude.answering = false;
      asked = a.turns().length;
      await a.input("STOP ME", { requestId: String(asked) });
      await until(() => a.turns().length > asked, "asked STOP ME");
      await a.activityIs(({ status }) => status === "running", "working");
      await escape();
      await a.activityIs(({ status }) => status === "idle", "stopped");
      await until(
        () =>
          readFile(join(a.claude.state, "turn-ended"), "utf8").catch(() => ""),
        "the end of the turn is kept",
      );
      asked = a.turns().length;
      await a.die();
      a.claude.answering = true;
      await a.comeBack();
      await a.activityIs(({ status }) => status === "idle", "idle");
      await a.input("go on", { requestId: `go on ${asked}` });
      await until(() => a.turns().length > asked, "asked go on");
      assert.equal(a.turns().length, asked + 1);
      assert.ok(!a.turns().at(-1).includes(RESTARTED));
    }
  },
);

test(
  "a prompt that arrives while Claude comes back goes after the resume, and neither is lost",
  { skip, timeout: 120000 },
  async (t) => {
    const a = await agent(t);
    a.claude.answering = false;
    await a.claude.admClaude(["start", "--task"], "FIRST JOB");
    await a.saved("FIRST JOB");
    await a.die();
    a.claude.answering = true;
    await a.comeBack();
    // Refused only while Claude's tmux session isn't up yet.
    const answer = await a.input("NEW JOB", { whenBusy: "reject" });
    assert.equal(answer.status, 202, JSON.stringify(answer.body));
    await a.asked("NEW JOB");
    await a.saved("NEW JOB");
    await a.idle();
    assert.deepEqual(promptsOf(await a.history()), [
      "FIRST JOB",
      CLAUDE_RESUME_PROMPT,
      "NEW JOB",
    ]);
  },
);

test(
  "a prompt sent again after the restart, because its answer was lost, is answered once",
  { skip, timeout: 120000 },
  async (t) => {
    const a = await agent(t);
    await a.claude.admClaude(["start", "--task"], "FIRST JOB");
    await a.asked("FIRST JOB");
    await a.idle();
    a.claude.answering = false;
    const taken = await a.input("SECOND JOB");
    const queued = await a.input("THIRD JOB", { whenBusy: "followUp" });
    await a.die();
    a.claude.answering = true;
    await a.comeBack();
    // The lifecycle's retry, under the same request IDs.
    assert.deepEqual(await a.input("SECOND JOB"), taken);
    assert.deepEqual(
      await a.input("THIRD JOB", { whenBusy: "followUp" }),
      queued,
    );
    await a.asked("THIRD JOB");
    await a.idle();
    const prompts = promptsOf(await a.history());
    assert.equal(prompts.length, 3, JSON.stringify(prompts));
    assert.deepEqual(prompts.slice(0, 2), ["FIRST JOB", "SECOND JOB"]);
    assert.ok(prompts[2].startsWith(RESTARTED));
    assert.ok(prompts[2].endsWith("\n\nTHIRD JOB"));
  },
);

test(
  "a bot with a cold cache goes on in a new conversation, with the prompt that was cut off",
  { skip, timeout: 120000 },
  async (t) => {
    const a = await agent(t, { role: "bot" });
    await a.claude.admClaude(["start"]);
    await a.activityIs(({ status }) => status === "idle", "Claude is up");
    await a.input("EARLIER JOB");
    await a.asked("EARLIER JOB");
    await a.idle();
    a.claude.answering = false;
    await a.input("REPORT TO NICK");
    await a.die();
    await hoursPass(a.claude.state);
    a.claude.answering = true;
    await a.comeBack();
    assert.match(await a.resumed(), /"conversation":"clear","cache":"cold"/);
    await a.idle();
    const last = a.turns().findLast((raw) => raw.includes(RESTARTED));
    assert.ok(last.includes("REPORT TO NICK"));
    assert.ok(!last.includes("EARLIER JOB"), "no old history is sent");
  },
);

test(
  "a lost question is asked again, and a lost background command is told, but not after a stop",
  { skip, timeout: 180000 },
  async (t) => {
    const a = await agent(t);
    await a.claude.admClaude(["start", "--task"], "ASK");
    // Read from the transcript, so it is saved.
    await a.activityIs((v) => v.pendingQuestions, "a question");
    await a.die();
    await a.comeBack();
    await a.asked("ask it again if you still need the answer");
    await a.idle();

    const background = `CALL:Bash {"command":"sleep 300","description":"watch","run_in_background":true}`;
    await a.input(background);
    const started = () =>
      until(async () => {
        const last = (await a.history()).at(-1);
        return last.kind === "assistant" && last.text === "ECHO: ";
      }, "the turn that started a background command");
    await started();
    await a.die();
    await a.comeBack();
    await a.asked("stopped the background commands you had running");
    await a.idle();

    // adm stop ends one on purpose.
    await a.input(background, { requestId: "again" });
    await until(
      async () => promptsOf(await a.history()).at(-1) === background,
      "the prompt",
    );
    await started();
    await followDrain(t, `${a.runner.url}/v1/workspaces/agent`, false, {
      authorization: "Bearer identity-agent",
    }).drained();
    const asked = a.turns().length;
    await a.die();
    await a.comeBack();
    await a.staysIdle(asked);
  },
);

test(
  "an agent that keeps dying on one prompt is left alone after three tries, and says so",
  { skip, timeout: 180000 },
  async (t) => {
    const a = await agent(t);
    a.claude.answering = false;
    await a.claude.admClaude(["start", "--task"], "FATAL JOB");
    await a.saved("FATAL JOB");
    for (let died = 1; died <= CLAUDE_RESUME_LIMIT; died++) {
      await a.die();
      await a.comeBack();
      await a.resumed();
    }
    await a.die();
    await a.comeBack();
    const stuck = await a.activityIs(({ error }) => error, "it says so");
    assert.equal(stuck.status, "idle");
    assert.match(
      stuck.error,
      /^agent's last turn was cut off when its workspace restarted, and was not carried on: it was cut off 4 times on the same prompt/,
    );
    // The next prompt is a new start.
    a.claude.answering = true;
    await a.input("try something else");
    await a.asked("try something else");
    await a.activityIs(
      ({ status, error }) => status === "idle" && !error,
      "ok",
    );
  },
);

test(
  "a transcript this release can't read is not carried on, and status says so",
  { skip, timeout: 120000 },
  async (t) => {
    const a = await agent(t);
    await a.claude.admClaude(["start", "--task"], "FIRST JOB");
    await a.asked("FIRST JOB");
    await a.idle();
    const asked = a.turns().length;
    await a.die();
    await changeTranscripts(a.claude.state, (text) =>
      text.replaceAll('"stop_reason":"end_turn"', '"stop_reason":"new_reason"'),
    );
    // Without the runner's own word that the turn had ended.
    await rm(join(a.claude.state, "turn-ended"), { force: true });
    await a.comeBack();
    const { error } = await a.activityIs(({ error }) => error, "it says so");
    assert.match(error, /was not carried on: .*stop reason "new_reason"/);
    assert.equal(a.turns().length, asked);
  },
);

test(
  "state files damaged by a power loss keep no prompt and no stop from working",
  { skip, timeout: 180000 },
  async (t) => {
    const a = await agent(t);
    await a.claude.admClaude(["start", "--task"], "FIRST JOB");
    await a.asked("FIRST JOB");
    await a.idle();
    await a.input("SECOND JOB");
    await a.asked("SECOND JOB");
    await a.idle();
    const files = ["inputs.json", "turn-ended"].map((name) =>
      join(a.claude.state, name),
    );
    for (const damaged of ["", '[{"requestId":"SEC']) {
      await a.die();
      for (const file of files) await writeFile(file, damaged);
      await a.comeBack();
      await a.idle();
      const prompt = `after ${damaged.length} bytes`;
      const answer = await a.input(prompt);
      assert.equal(answer.status, 202, JSON.stringify(answer.body));
      await a.asked(prompt);
      await a.idle();
      await writeFile(files[1], damaged);
      await followDrain(t, `${a.runner.url}/v1/workspaces/agent`, false, {
        authorization: "Bearer identity-agent",
      }).drained();
      for (const file of files) JSON.parse(await readFile(file, "utf8"));
      for (const file of files)
        assert.equal(
          a.runner.errors.split(
            `"claude_state_file_damaged","file":${JSON.stringify(file)}`,
          ).length,
          2,
          "reported once",
        );
    }
  },
);

test("a turn the runner may not carry on shows in status and holds up no stop", async (t) => {
  const state = await mkdtemp(join(tmpdir(), "adm-claude-restart-"));
  t.after(() => rm(state, { recursive: true }));
  const transcript = join(state, "conversation.jsonl");
  const prompt = { type: "user", uuid: "1", message: { content: "job" } };
  await writeFile(transcript, `${JSON.stringify(prompt)}\n`);
  const restart = await ClaudeRestart.open({
    state,
    config: { id: "agent", name: "agent" },
    pane: async () => undefined,
    transcriptDirectory: () => state,
    transcriptFile: async () => transcript,
    transcriptTail: async () => [prompt],
  });
  assert.deepEqual(await restart.unfinishedWork(), [
    "the turn its restart cut off, about to carry on",
  ]);
  await restart.notAdmitted(new Error("the lease moved to another"));
  assert.match(
    await restart.problem(),
    /was not carried on: Error: the lease moved to another. Prompt it to go on$/,
  );
  assert.deepEqual(await restart.unfinishedWork(), []);
});

test("a Claude that is busy as it starts is waited for, and its idle doesn't end the cut-off turn", async (t) => {
  const state = await mkdtemp(join(tmpdir(), "adm-claude-restart-"));
  t.after(() => rm(state, { recursive: true, maxRetries: 10 }));
  const transcript = join(state, "conversation.jsonl");
  const prompt = { type: "user", uuid: "1", message: { content: "job" } };
  await writeFile(transcript, `${JSON.stringify(prompt)}\n`);
  const sessions = join(state, "sessions");
  let status = "running";
  let looks = 0;
  const typed = [];
  const session = {
    state,
    configDir: state,
    config: { id: "agent", name: "agent", role: "coding" },
    pane: async () => undefined,
    status: async () => (looks++, { status }),
    takesPrompts: async () => (looks++, status === "idle"),
    transcriptDirectory: () => state,
    transcriptFile: async () => transcript,
    transcriptTail: async () => [prompt],
    promptCache: async () => ({ state: "warm", contextTokens: 1 }),
    input: async (text) => typed.push(text),
  };
  await watchClaudeRestart(session, (resume) => resume());
  await until(() => looks > 0, "the busy Claude is seen");
  await writeFile(join(sessions, "1.json"), "busy");
  await session.restart.follow();
  assert.deepEqual(typed, []);
  status = "idle";
  await session.restart.follow();
  await writeFile(join(sessions, "1.json"), "idle");
  await until(() => typed.length, "the turn is carried on");
  assert.deepEqual(typed, [CLAUDE_RESUME_PROMPT]);
});

test("a prompt that Claude saves just after a turn ended isn't taken for its end", async (t) => {
  const state = await mkdtemp(join(tmpdir(), "adm-claude-restart-"));
  t.after(() => rm(state, { recursive: true }));
  const at = Date.parse("2026-12-23T12:00:00Z");
  const said = (type, uuid, ms) => ({
    type,
    uuid,
    timestamp: new Date(at + ms).toISOString(),
    message: { content: uuid, stop_reason: "end_turn" },
  });
  const transcript = [said("user", "first", 0)];
  let record = { status: "busy", statusUpdatedAt: at + 20 };
  const restart = await ClaudeRestart.open({
    state,
    pane: async () => ({ pid: 1, createdAt: at }),
    record: async () => record,
    transcriptTail: async () => transcript,
  });
  const ended = () => readFile(join(state, "turn-ended"), "utf8");
  await restart.follow();
  // The turn ended, and the next prompt is saved before Claude says busy.
  record = { status: "idle", statusUpdatedAt: at + 1000 };
  transcript.push(said("assistant", "answer", 990), said("user", "next", 1010));
  await restart.follow();
  await assert.rejects(ended, { code: "ENOENT" });
  // Someone stops that turn before Claude's first words.
  record = { status: "busy", statusUpdatedAt: at + 1040 };
  await restart.follow();
  record = { status: "idle", statusUpdatedAt: at + 2000 };
  await restart.follow();
  assert.equal(JSON.parse(await ended()).entry, "next");
});

test("claudeCutOff reads what a transcript ends with", () => {
  let uuid = 0;
  const user = (content, more) => ({
    type: "user",
    uuid: String(++uuid),
    message: { content },
    ...more,
  });
  const claude = (content, stop_reason, more) => ({
    type: "assistant",
    uuid: String(++uuid),
    message: { content, stop_reason },
    ...more,
  });
  const text = (value) => [{ type: "text", text: value }];
  const call = (name, id) => [{ type: "tool_use", name, id, input: {} }];
  const result = (id) => [{ type: "tool_result", tool_use_id: id }];
  const during = (...entries) => claudeCutOff(entries)?.during;
  const done = [user("job"), claude(text("done"), "end_turn")];

  assert.equal(during(), undefined);
  assert.equal(during(...done), undefined);
  assert.equal(during(...done, user("/repos/app is broken")), "prompt");
  // Two commands at once, one of them done.
  assert.equal(
    during(
      user("job"),
      claude(call("Bash", "1"), "tool_use"),
      claude(call("Bash", "2"), "tool_use"),
      user(result("1")),
    ),
    "tool",
  );
  // A subagent's messages are not the conversation's.
  assert.equal(
    during(...done, user("explore", { isSidechain: true })),
    undefined,
  );
  assert.equal(
    during(
      user("job"),
      claude(text("API Error"), "stop_sequence", { isApiErrorMessage: true }),
    ),
    undefined,
  );
  // /effort, run by a person: nothing answers it.
  assert.equal(
    during(
      ...done,
      user("<command-name>/effort</command-name>"),
      user("<local-command-stdout>Set</local-command-stdout>"),
    ),
    undefined,
  );
  assert.equal(
    during(
      user("job"),
      claude(text("work"), null),
      user(text("[Request interrupted by user]")),
    ),
    undefined,
  );
  // Its words are saved, the tool call they lead to is not.
  for (const reason of [null, "tool_use", "pause_turn"])
    assert.equal(
      during(user("job"), claude(text("Let me look"), reason)),
      "tool",
    );
  // The queue: taken as a turn, taken into one, taken back, and lost.
  const queue = (operation, content) => ({
    type: "queue-operation",
    operation,
    content,
  });
  assert.deepEqual(
    claudeCutOff([
      ...done,
      queue("enqueue", "taken"),
      queue("dequeue"),
      user("taken"),
      queue("enqueue", "steered"),
      queue("remove", "steered"),
      queue("enqueue", "lost"),
      queue("enqueue", "<task-notification>\n</task-notification>"),
    ])?.queued,
    ["lost"],
  );
});
