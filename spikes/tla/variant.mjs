// Prints the model with constants replaced and only the named properties.
import { readFileSync } from "node:fs";
const [file, properties, ...constants] = process.argv.slice(2);
let text = readFileSync(file, "utf8");
for (const constant of constants) {
  const [name, value] = constant.split("=");
  const line = new RegExp(`^(const ${name}: .+ = ).*;$`, "m");
  if (!line.test(text)) throw new Error(`no constant ${name}`);
  text = text.replace(line, (_, start) => `${start}${value};`);
}
const [model, checks] = text.split("// ---- properties\n");
const all = checks.trim().split(/\n(?=\/\*\*)/);
const wanted = properties.split(",").map((name) => {
  const found = all.find((check) => check.includes(`const ${name} =`));
  if (!found) throw new Error(`no property ${name}`);
  return found;
});
process.stdout.write(`${model}${wanted.join("\n")}\n`);
