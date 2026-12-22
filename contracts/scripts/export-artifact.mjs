import { readFileSync, writeFileSync } from 'node:fs';

const artifact = JSON.parse(
  readFileSync(new URL('../artifacts/contracts/VeilTab.sol/VeilTab.json', import.meta.url), 'utf8'),
);
const out = new URL('../../shared/veiltab-artifact.json', import.meta.url);
writeFileSync(
  out,
  JSON.stringify({ contractName: artifact.contractName, abi: artifact.abi, bytecode: artifact.bytecode }, null, 2) +
    '\n',
);
console.log(`wrote ${out.pathname}`);
