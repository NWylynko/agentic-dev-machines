// Stands in for the workspace's /opt/adm/browser.mjs (TASK-245): the fake
// kubectl runs "Pod" commands here. Writes a real 1x1 PNG to --screenshot
// and prints the page title like the real script.
import { writeFileSync } from "node:fs";

export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const [url, flag, path] = process.argv.slice(2);
  if (flag !== "--screenshot" || !path) {
    process.stderr.write("usage: browser.mjs URL --screenshot PATH\n");
    process.exit(2);
  }
  writeFileSync(path, PNG);
  process.stdout.write(`Fixture page at ${url}\n`);
}
