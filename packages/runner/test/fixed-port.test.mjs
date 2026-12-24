import "./host-environment.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import test from "node:test";
import { anyFreePortOutOf, unusedFixedPort } from "./fixed-port.mjs";

test(
  "no other server gets a port that a test named before its own server listens there, on any address (ADM-321)",
  { skip: process.platform !== "linux" },
  async () => {
    // provider-auth's liveness listens on 0.0.0.0, everything else on loopback.
    for (const host of ["127.0.0.1", "0.0.0.0"]) {
      const port = await unusedFixedPort();
      // Twice: the port stays held when its server stops, for one that restarts.
      for (let start = 0; start < 2; start++) {
        for (const other of ["127.0.0.1", "0.0.0.0"])
          await assert.rejects(
            anyFreePortOutOf(port, other),
            /Address already in use/,
          );
        const server = createServer().listen(port, host);
        await once(server, "listening");
        server.close();
        await once(server, "close");
      }
    }
  },
);
