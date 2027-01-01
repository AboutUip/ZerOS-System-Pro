import fs from "node:fs";
import path from "node:path";

export const COMMAND_FIXTURE_LOAD = Object.freeze({
  midBytes: 1024 * 1024,
  midLines: 34_541,
  bigBytes: Math.round(6.3 * 1024 * 1024),
  manyEntries: 1000,
});

function textFixture(bytes, lines) {
  const data = Buffer.alloc(bytes, 0x20);
  for (let index = 0; index < lines; index += 1) {
    const start = Math.floor(index * bytes / lines);
    data.write(`ZerOS line ${String(index + 1)}`, start, "ascii");
    data[Math.floor((index + 1) * bytes / lines) - 1] = 10;
  }
  return data;
}

export function createCommandFixtures(directory) {
  fs.mkdirSync(path.dirname(directory), { recursive: true });
  fs.mkdirSync(directory);
  try {
    fs.writeFileSync(path.join(directory, "mid-1m.txt"), textFixture(COMMAND_FIXTURE_LOAD.midBytes, COMMAND_FIXTURE_LOAD.midLines));
    fs.writeFileSync(path.join(directory, "big.txt"), textFixture(COMMAND_FIXTURE_LOAD.bigBytes, 210_000));
    fs.writeFileSync(path.join(directory, "cat-short.txt"), "ZerOS controlled short output.\n");
    fs.writeFileSync(path.join(directory, "small.txt"), "ZerOS is a browser virtual machine.\n".repeat(4));
    const many = path.join(directory, "many");
    fs.mkdirSync(many);
    for (let index = 0; index < COMMAND_FIXTURE_LOAD.manyEntries; index += 1) {
      fs.writeFileSync(path.join(many, `f${String(index).padStart(4, "0")}`), `${index}\n`);
    }
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
