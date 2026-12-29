#!/usr/bin/env python3
"""Checks on a live cluster that a bot made with `adm create --role bot --no-control` is limited as
docs/operations.md says (ADM-378). Run it where `adm` is connected as the operator. It makes two
throwaway bots, and removes them at the end, also after a failure or Ctrl-C."""

import json
import re
import secrets
import shutil
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path

CONNECTOR = "notify"
MODEL = "claude/haiku"
# A published release to move the bot away from, so that `adm update-workspace` has something to do.
OTHER_RELEASE = "sha-67399ee3707e"
RUNNER_PORT = 7432
WAKEUP_SECONDS = 60
FIRST_TASK = (
    "You are a throwaway test bot. Use no tools and send no notifications. "
    "Answer this and every later message with exactly: got it"
)

# Runs inside a bot. Prints a status and an error code, never the token or an answer's content.
PROBE = r"""
const [kind, ...args] = process.argv.slice(1);
const net = require("net"), fs = require("fs");
const own = JSON.parse(fs.readFileSync("/run/adm/workspace.json", "utf8")).id;
const token = () => fs.readFileSync("/var/run/secrets/kubernetes.io/serviceaccount/token", "utf8").trim();
const lifecycle = process.env.ADM_LIFECYCLE_URL;
async function call(method, url, body) {
  const response = await fetch(url, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(20000),
    headers: { authorization: `Bearer ${token()}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const value = await response.json().catch(() => ({}));
  return { status: response.status, code: value?.error?.code ?? null,
    delivery: typeof value?.status === "string" ? value.status : null };
}
const connect = (host, port) => new Promise((resolve) => {
  const socket = net.connect({ host, port: Number(port), timeout: 5000 });
  const end = (result) => { socket.destroy(); resolve({ result }); };
  socket.on("connect", () => end("connected"));
  socket.on("timeout", () => end("no answer"));
  socket.on("error", (error) => end(error.code || "error"));
});
const kinds = {
  list: () => call("GET", `${lifecycle}/v1/runtime/workspaces`),
  connect: () => connect(...args),
  message: () => call("POST", `${lifecycle}/v1/workspaces/${args[0]}/runtime/message`, { text: args[1], requestId: args[2] }),
  wakeup: () => call("POST", `http://127.0.0.1:${process.env.ADM_RUNTIME_PORT || 7432}/v1/workspaces/${own}/wakeup`,
    { requestId: args[1], value: { delaySeconds: Number(args[2]), reason: "live check", prompt: args[0], target: "claude" } }),
};
kinds[kind]().then(
  (value) => console.log("PROBE " + JSON.stringify(value)),
  (error) => console.log("PROBE " + JSON.stringify({ failed: String(error?.cause?.code || error?.name || "error") })),
);
"""


class Problem(Exception):
    """Something kept a check from being done. It says nothing about the bot."""


class Interrupted(BaseException):
    pass


def clean(text):
    """The last lines of adm's own error, without anything that looks like a token."""
    text = re.sub(r"[A-Za-z0-9_\-.+/=]{60,}", "[hidden]", text or "")
    text = re.sub(r"(?i)(bearer|token|secret|password)(\s*[:=]\s*|\s+)\S+", r"\1 [hidden]", text)
    return " / ".join(text.strip().splitlines()[-3:])[-500:] or "no message"


def find_adm():
    """lab has two: the image's can be older than the cluster and not know --no-control."""
    candidates = [str(Path.home() / ".local/bin/adm"), shutil.which("adm")]
    for candidate in dict.fromkeys(c for c in candidates if c and Path(c).exists()):
        shown = subprocess.run([candidate, "create", "--help"], capture_output=True, text=True, timeout=60)
        if "--no-control" in shown.stdout:
            return candidate
    sys.exit("Stopped: no adm here knows --no-control. Nothing was made. Run `adm update` first.")


class Adm:
    def __init__(self, path):
        self.path = path

    def run(self, *args, timeout=120):
        try:
            done = subprocess.run(
                [self.path, *args], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout,
                start_new_session=True,  # Ctrl-C reaches this script only, which then cleans up
            )
        except subprocess.TimeoutExpired:
            raise Problem(f"`adm {args[0]}` took longer than {timeout} seconds") from None
        if done.returncode != 0:
            raise Problem(f"`adm {args[0]}` failed: {clean(done.stderr)}")
        return done.stdout

    def workspaces(self):
        return json.loads(self.run("list", "--json"))

    def probe(self, bot, *args):
        output = self.run("exec", bot["id"], "--", "node", "-e", PROBE, "--", *args)
        lines = [line for line in output.splitlines() if line.startswith("PROBE ")]
        if not lines:
            raise Problem("the test command inside the bot printed no result")
        return json.loads(lines[-1][len("PROBE "):])

    def inputs(self, bot):
        """What was typed to the bot, oldest first."""
        events, after = [], 0
        while True:
            page = json.loads(self.run("history", bot["id"], "--after", str(after)))
            events += [e["text"] for e in page["events"] if e.get("kind") == "user"]
            if not page.get("hasMore") or page["nextAfter"] <= after:
                return events
            after = page["nextAfter"]


class Run:
    def __init__(self, adm):
        self.adm = adm
        tag = secrets.token_hex(4)
        self.names = {"limited": f"check-378-{tag}-limited", "normal": f"check-378-{tag}-normal"}
        self.operations = {}  # name -> the ID of our own create, which marks a workspace as ours
        self.results = []

    def report(self, label, verdict, words):
        self.results.append(verdict)
        print(f"{verdict:<9} {label}: {words}", flush=True)

    def check(self, label, test):
        try:
            verdict, words = test()
        except Problem as problem:
            verdict, words = "NOT DONE", str(problem)
        except (ValueError, KeyError, TypeError, OSError) as error:
            verdict, words = "NOT DONE", f"unexpected answer ({type(error).__name__})"
        self.report(label, verdict, words)

    def create(self, kind):
        name = self.names[kind]
        self.operations[name] = str(uuid.uuid4())
        print(f"Making {name} ...", flush=True)
        self.adm.run(
            "create", name, "--role", "bot", "--harness", "claude", "--model", MODEL, "--mcp", CONNECTOR,
            "--no-attach", "--operation-id", self.operations[name], "--prompt", FIRST_TASK,
            *(["--no-control"] if kind == "limited" else []), timeout=900,
        )
        bot = self.find(name)
        if not bot:
            raise Problem(f"{name} isn't in `adm list` after it was made")
        return bot

    def find(self, name):
        """Only a workspace that this run made, whatever its name."""
        for workspace in self.adm.workspaces():
            if workspace["name"] == name and workspace.get("creation_operation_id") == self.operations[name]:
                return workspace
        return None

    def lists_agents(self, limited, normal):
        control = self.adm.probe(normal, "list")
        if control.get("status") != 200:
            raise Problem(f"the normal bot couldn't list agents either ({control}), so a refusal would prove nothing")
        answer = self.adm.probe(limited, "list")
        if answer.get("status") == 403 and answer.get("code") == "BOT_WITHOUT_CONTROL":
            return "PASS", "ADM refused to show it your agents (403). The normal bot got the list."
        if answer.get("status") == 200:
            return "FAIL", "ADM showed it your agents. It should have refused."
        raise Problem(f"expected a 403 from ADM, got {answer}")

    def reaches_agents(self, limited, normal):
        agents = [
            w for w in self.adm.workspaces()
            if w["role"] == "coding" and w["phase"] == "ready" and w.get("harness") != "none"
            and (w.get("runtime_status") or {}).get("ready") and w["runtime_status"].get("podIP")
        ]
        if not agents:
            raise Problem("no coding agent is running to test against. Start one, then run this again")
        for agent in agents[:3]:
            address = (agent["runtime_status"]["podIP"], str(RUNNER_PORT))
            if self.adm.probe(normal, "connect", *address).get("result") != "connected":
                continue
            tries = []
            for _ in range(3):
                tries.append(self.adm.probe(limited, "connect", *address).get("result"))
                if tries[-1] == "connected":
                    return "FAIL", f"it could connect to the agent {agent['name']}. The network should block that."
            if any(t not in ("no answer", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EACCES") for t in tries):
                raise Problem(f"unclear network result: {tries}")
            if self.adm.probe(normal, "connect", *address).get("result") != "connected":
                continue
            return "PASS", f"it couldn't connect to the agent {agent['name']} in 3 tries. The normal bot could."
        raise Problem("the normal bot couldn't connect to a running agent either, so a block would prove nothing")

    def arrives(self, bot, nonce, seconds, extra=""):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            for text in self.adm.inputs(bot):
                if nonce in text and extra in text and "it is still pending" not in text:
                    return True
            time.sleep(5)
        return False

    def gets_message(self, limited, normal):
        nonce, request = f"check-{secrets.token_hex(6)}", str(uuid.uuid4())
        for attempt in range(6):
            answer = self.adm.probe(normal, "message", limited["id"], f"Test message {nonce}", request)
            if answer.get("status") == 202:
                break
            if answer.get("code") != "BOT_MESSAGE_REFUSED" and answer.get("status") != 503:
                return "FAIL", f"ADM didn't deliver the normal bot's message: {answer}"
            time.sleep(15)
        else:
            return "FAIL", "the bot refused the message for over a minute."
        if self.arrives(limited, nonce, 180, f"[bot {normal['name']} "):
            return "PASS", "a message from the normal bot arrived, marked as from another bot."
        return "FAIL", "ADM took the message, but it didn't arrive within 3 minutes."

    def gets_wakeup(self, limited):
        nonce = f"check-{secrets.token_hex(6)}"
        answer = self.adm.probe(
            limited, "wakeup", f"Test wakeup {nonce}. Answer: got it", str(uuid.uuid4()), str(WAKEUP_SECONDS)
        )
        if not 200 <= (answer.get("status") or 0) < 300:
            return "FAIL", f"the bot couldn't set a wakeup for itself: {answer}"
        if self.arrives(limited, nonce, WAKEUP_SECONDS + 180):
            return "PASS", "the wakeup it set for itself arrived."
        return "FAIL", "the wakeup it set didn't arrive within 4 minutes."

    def update(self, limited):
        release_image = limited["image"]
        repository, _, tag = release_image.rpartition(":")
        if "@" in release_image or not repository or tag == OTHER_RELEASE:
            raise Problem("the bot's image isn't one this script can move away from and back")
        name = limited["name"]
        print(f"Moving {name} to {OTHER_RELEASE} and back with adm update-workspace ...", flush=True)
        self.adm.run("update-workspace", limited["id"], "--image", f"{repository}:{OTHER_RELEASE}", timeout=900)
        between = self.find(name)
        self.adm.run("update-workspace", limited["id"], timeout=900)
        after = self.find(name)
        pods = [(w or {}).get("runtime_status", {}).get("podName") for w in (limited, between, after)]
        if not all(pods) or len(set(pods)) != 3 or after["image"] != release_image:
            raise Problem("adm update-workspace didn't replace the bot's Pod as expected")
        return after

    def remove(self):
        clean_exit = True
        for name in self.operations:
            try:
                for attempt in range(3):
                    try:
                        mine = self.find(name)
                        if mine:
                            print(f"Removing {name} ...", flush=True)
                            self.adm.run("destroy", mine["id"], "--wait", timeout=600)
                        if not self.find(name):
                            break
                    except Problem as problem:
                        print(f"  {problem}", flush=True)
                    time.sleep(10)
                else:
                    raise Problem("still there")
            except (Problem, ValueError, KeyError, OSError):
                clean_exit = False
                print(f"NOT REMOVED: {name}. Remove it yourself: adm destroy {name} --wait", flush=True)
        if clean_exit and self.operations:
            print("Both throwaway bots are gone." if len(self.operations) == 2 else "The throwaway bot is gone.")
        return clean_exit


def main():
    adm = Adm(find_adm())
    try:
        names = {w["name"] for w in adm.workspaces()}
    except (Problem, ValueError) as problem:
        sys.exit(f"Stopped, nothing was made: {problem}")
    run = Run(adm)
    if names & set(run.names.values()):
        sys.exit("Stopped, nothing was made: a workspace with the test's name exists. Run it again.")

    limited_name, normal_name = run.names["limited"], run.names["normal"]
    print(f"""This checks ADM's bots without control (ADM-378), in about 10 minutes.

It will:
  1. Make two throwaway bots, both on Claude Haiku with only the {CONNECTOR} connector:
       {limited_name}  (--no-control, the one that is tested)
       {normal_name}   (a normal bot, to compare with and to send a message)
  2. Check that the limited bot can't list your agents, and can't connect to one.
     For that, both bots try to open a connection to one running agent. Nothing is sent to it.
  3. Send the limited bot a message from the normal one, and let it set itself a wakeup.
  4. Move the limited bot to an older bot image and back with adm update-workspace,
     then do step 2 again.
  5. Remove both bots, also if something fails or you press Ctrl-C.

It changes none of your own bots, agents or settings, and prints no tokens.
""")
    try:
        answer = input("Type yes to start: ")
    except (EOFError, KeyboardInterrupt):
        answer = ""
    if answer.strip().lower() != "yes":
        sys.exit("\nNot started. Nothing was made.")
    print()

    def interrupt(*_):
        raise Interrupted

    stops = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
    for number in stops:
        signal.signal(number, interrupt)
    finished = False
    try:
        limited, normal = run.create("limited"), run.create("normal")
        if limited.get("no_control") is not True or normal.get("no_control"):
            raise Problem("ADM didn't record --no-control on the right bot")
        print()
        run.check("1. Can't list agents", lambda: run.lists_agents(limited, normal))
        run.check("2. Can't connect to an agent", lambda: run.reaches_agents(limited, normal))
        run.check("4a. Gets a message", lambda: run.gets_message(limited, normal))
        run.check("4b. Gets its wakeup", lambda: run.gets_wakeup(limited))
        limited = run.update(limited)
        run.check("3a. Can't list agents after the update", lambda: run.lists_agents(limited, normal))
        run.check("3b. Can't connect to an agent after the update", lambda: run.reaches_agents(limited, normal))
        finished = True
    except Problem as problem:
        print(f"\nStopped early: {problem}")
    except Interrupted:
        print("\nStopped by you. Removing the throwaway bots, please wait.")
    finally:
        for number in stops:
            signal.signal(number, signal.SIG_IGN)
        print()
        removed = run.remove()

    print("""
Not tested: only one agent was tried, and only these ADM requests. The bot's wakeup and the
message were sent the way its tools send them, without asking Claude to use the tools.
""")
    passed = finished and len(run.results) == 6 and set(run.results) == {"PASS"}
    if passed:
        print("RESULT: PASS, all four checks passed.")
    elif "FAIL" in run.results:
        print("RESULT: FAIL, at least one check failed. Don't start the real bot yet.")
    else:
        print("RESULT: NOT COMPLETE, nothing failed, but not every check was done.")
    sys.exit(0 if passed and removed else 1)


if __name__ == "__main__":
    main()
