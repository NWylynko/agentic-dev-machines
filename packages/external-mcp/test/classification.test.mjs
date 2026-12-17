// Every top-level adm command is classified for the external MCP (TASK-238),
// so a new or renamed CLI command fails here until someone decides whether
// Claude may run it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { ADM_COMMANDS, admRefusal } from "../src/commands.ts";
import { admBinary } from "./fixture.mjs";

const run = promisify(execFile);

test("every command adm --help lists is classified, and every classified command exists", async () => {
  const { stdout } = await run(admBinary, ["--help"], {
    env: { PATH: process.env.PATH, HOME: "/nonexistent" },
  });
  const listed = [];
  let inCommands = false;
  for (const line of stdout.split("\n")) {
    if (line === "Workspace use:" || line === "ADM management:") {
      inCommands = true;
      continue;
    }
    if (line === "Options:") inCommands = false;
    const name = /^ {2}([a-z][a-z0-9-]*)\s/.exec(line)?.[1];
    if (inCommands && name) listed.push(name);
  }
  assert.ok(listed.includes("create") && listed.includes("help"), stdout);
  const classified = Object.keys(ADM_COMMANDS);
  const unclassified = listed.filter((name) => !classified.includes(name));
  const vanished = classified.filter((name) => !listed.includes(name));
  assert.deepEqual(
    unclassified,
    [],
    `classify these commands in packages/external-mcp/src/commands.ts`,
  );
  assert.deepEqual(vanished, [], `these classified commands no longer exist`);
  for (const [name, rule] of Object.entries(ADM_COMMANDS))
    assert.match(rule, /^(exposed|blocked: .+)$/, name);
});

test("blocked, unknown, hidden and server-owned invocations are refused with a reason", () => {
  assert.equal(admRefusal(["list", "--json"]), undefined);
  assert.equal(admRefusal(["destroy", "old"]), undefined);
  assert.equal(admRefusal(["shell", "ws", "--", "ls"]), undefined);
  assert.equal(
    admRefusal(["exec", "ws", "--", "kubectl", "--kubeconfig", "x"]),
    undefined,
  );
  assert.match(admRefusal(["attach", "ws"]), /attach is blocked: interactive/);
  assert.match(admRefusal(["update"]), /update is blocked/);
  // TASK-226: rolling workspaces doesn't replace the server, so Claude may.
  assert.equal(admRefusal(["update-workspace", "ws", "bot"]), undefined);
  // ADM-193: a new build of a custom image passes through.
  assert.equal(
    admRefusal([
      "update-workspace",
      "lab",
      "--image",
      "ghcr.io/x/custom:sha-new",
    ]),
    undefined,
  );
  assert.match(admRefusal(["__update-services"]), /not an exposed adm command/);
  assert.match(admRefusal(["failover-serve"]), /not an exposed adm command/);
  assert.match(admRefusal(["constructor"]), /not an exposed adm command/);
  assert.match(admRefusal([]), /name an adm command/);
  assert.match(admRefusal(["--kubectl", "x", "list"]), /name an adm command/);
  assert.match(
    admRefusal(["list", "--kubeconfig=/x"]),
    /--kubeconfig is set by the server/,
  );
  assert.match(admRefusal(["shell", "ws"]), /shell needs a command after --/);
  assert.match(
    admRefusal(["browser", "ws", "http://x", "--screenshot", "a.png"]),
    /--screenshot/,
  );
  assert.match(
    admRefusal(["external-mcp", "approve", "AAAA-BBBB"]),
    /external-mcp is blocked/,
  );
});
