import fs from "node:fs";
import path from "node:path";
import { buildZapImage } from "./zap-image.mjs";

const args = process.argv.slice(2);
function valueOf(name, fallback) {
  const at = args.indexOf(name);
  return at === -1 ? fallback : args[at + 1];
}
const input = valueOf("--input", null);
const output = valueOf("--output", null);
if (input === null || output === null) {
  process.stderr.write("用法: node build-zap-image.mjs --input <file.zap> --output <file> [--entry N] [--abi-hash HEX32]\n");
  process.exit(2);
}
const text = fs.readFileSync(input, "utf8");
const entryLine = Number(valueOf("--entry", "0"));
const abiHex = valueOf("--abi-hash", null);
const abiHash = abiHex === null ? Buffer.alloc(16) : Buffer.from(abiHex, "hex");
const image = buildZapImage(text, { entryLine, abiHash });
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, image);
process.stdout.write(`zap-image ok ${output} bytes=${image.length}\n`);
