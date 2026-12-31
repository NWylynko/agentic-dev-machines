import { parseArgs } from "node:util";
import { createAgyGateway } from "./agy-gateway.ts";

const { values } = parseArgs({
  options: {
    host: { type: "string", default: "0.0.0.0" },
    port: { type: "string", default: "7436" },
    "control-port": { type: "string", default: "7438" },
    "probe-port": { type: "string", default: "7437" },
    "lifecycle-url": { type: "string" },
    "identity-token-file": { type: "string" },
  },
});

if (!values["lifecycle-url"]) {
  process.stderr.write("agy-gateway requires --lifecycle-url\n");
  process.exit(1);
}
if (!values["identity-token-file"]) {
  process.stderr.write("agy-gateway requires --identity-token-file\n");
  process.exit(1);
}

const host = values.host!;
const port = Number(values.port);
const controlPort = Number(values["control-port"]);
const probePort = Number(values["probe-port"]);
if (
  !Number.isInteger(port) ||
  port < 0 ||
  port > 65535 ||
  !Number.isInteger(controlPort) ||
  controlPort < 0 ||
  controlPort > 65535 ||
  !Number.isInteger(probePort) ||
  probePort < 0 ||
  probePort > 65535
) {
  process.stderr.write(
    "agy-gateway requires valid --port, --control-port and --probe-port\n",
  );
  process.exit(1);
}

const gateway = createAgyGateway({
  lifecycleUrl: values["lifecycle-url"],
  identityTokenFile: values["identity-token-file"],
});

gateway.server.listen(port, host, () =>
  process.stderr.write(`agy-gateway listening on ${host}:${port}\n`),
);
gateway.controlServer.listen(controlPort, host, () =>
  process.stderr.write(`agy-gateway control listening on ${host}:${controlPort}\n`),
);
gateway.probeServer.listen(probePort, host, () =>
  process.stderr.write(`agy-gateway probes listening on ${host}:${probePort}\n`),
);

let signals = 0;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    signals += 1;
    if (signals === 1) {
      void gateway.shutdown().then(() => process.exit(0));
    } else {
      void gateway.forceClose().then(() => process.exit(0));
    }
  });
}
