import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";

/**
 * A port for a server that must know it before it starts (Pod runtimes share
 * ADM_RUNTIME_PORT), or whose URL is known by then. No other test's server or
 * connection gets it, because a process holds it, without listening, until this
 * test file's process ends (ADM-321). Node can't bind without listening, hence
 * Python; Node's servers share the port, since they bind with SO_REUSEADDR too.
 * macOS lets no server on a held port, so there it is only free now.
 */
export async function unusedFixedPort() {
  const holder = spawn(
    "python3",
    [
      "-c",
      `import socket, sys
held = socket.socket()
held.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
held.bind(("0.0.0.0", 0))
print(held.getsockname()[1], flush=True)
if sys.platform == "linux": sys.stdin.read()`,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const [port] = await once(holder.stdout, "data");
  // It ends with this process, which it must not keep alive.
  holder.unref();
  holder.stdin.unref();
  holder.stdout.unref();
  return Number(port);
}

/**
 * Binds as a server that takes any free port does, but with only `port` on
 * offer, so that chance has no part in it.
 */
export const anyFreePortOutOf = (port, host = "127.0.0.1") =>
  promisify(execFile)("python3", [
    "-c",
    `import socket, struct, sys
port = int(sys.argv[1])
server = socket.socket()
server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
IP_LOCAL_PORT_RANGE = 51
server.setsockopt(socket.IPPROTO_IP, IP_LOCAL_PORT_RANGE, struct.pack("I", port << 16 | port))
server.bind((sys.argv[2], 0))`,
    String(port),
    host,
  ]);
