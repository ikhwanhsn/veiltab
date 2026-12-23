/** Writes src/abi.ts from the artifacts that `npm run export` in contracts/ produces. */
import { readFileSync, writeFileSync } from "node:fs";

const read = (file) => JSON.parse(readFileSync(new URL(`../../../shared/${file}`, import.meta.url), "utf8")).abi.filter((x) => x.type !== "constructor");
const param = ({ name, type, indexed, components }) => ({ name, type, ...(indexed === undefined ? {} : { indexed }), ...(components ? { components: components.map(param) } : {}) });
const entry = ({ type, name, stateMutability, inputs, outputs }) => ({
  type,
  name,
  ...(stateMutability ? { stateMutability } : {}),
  inputs: inputs.map(param),
  ...(outputs ? { outputs: outputs.map(param) } : {}),
});
const write = (name, file) => `export const ${name} = [\n${read(file).map((x) => `  ${JSON.stringify(entry(x))},`).join("\n")}\n] as const;\n`;

writeFileSync(
  new URL("../src/abi.ts", import.meta.url),
  `/** Generated from shared/ by \`pnpm --filter @veiltab/seller abi\`. */\n${write("veilTabAbi", "veiltab-artifact.json")}\n${write("registryAbi", "veiltab-registry-artifact.json")}`,
);
