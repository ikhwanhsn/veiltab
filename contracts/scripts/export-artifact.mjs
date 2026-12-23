import { readFileSync, writeFileSync } from 'node:fs';

for (const [name, file] of [
  ['VeilTab', 'veiltab-artifact.json'],
  ['VeilTabRegistry', 'veiltab-registry-artifact.json'],
]) {
  const { contractName, abi, bytecode } = JSON.parse(
    readFileSync(new URL(`../artifacts/contracts/${name}.sol/${name}.json`, import.meta.url), 'utf8'),
  );
  const out = new URL(`../../shared/${file}`, import.meta.url);
  writeFileSync(out, JSON.stringify({ contractName, abi, bytecode }, null, 2) + '\n');
  console.log(`wrote ${out.pathname}`);
}
