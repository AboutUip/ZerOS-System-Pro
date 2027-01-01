import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { compileCapacityPrintLibrary, compileGuestCapacity, runGuest } from "./fixtures/capacity-runtime.mjs";
import { repo } from "./zcp3-migration-fixture.mjs";

const library = path.join(repo, "Compiler/ObrCompiler/lib/obr");
const probe = compileGuestCapacity([path.join(library, "sys/io.obr"), path.join(library, "term/out.obr")], [], `import obr.sys.io;
import obr.term.out;
import obr.fs.stream;
import obr.mem.heap;
import obr.text.text;
import memory;
deRfun main(array[string] args): int {
  long size = 4194304L + 17L;
  long bytes = obr::mem::alloc(size);
  long source = obr::stream::open("/source", obr::stream::OpenRead);
  long dest = obr::stream::open("/dest", obr::stream::OpenWrite);
  if (bytes == 0L || source < 0L || dest < 0L) return 1;
  span[byte] data = span[byte](bytes, size);
  try {
    long got = obr::io::read(source, 0L, data)?;
    if (got != size) return 2;
    long wrote = obr::io::writeAll(dest, 0L, data)?;
    if (wrote != size) return 3;
    if (args[1] == "lines") {
      long fd = obr::stream::open("/lines", obr::stream::OpenRead);
      long state = obr::io::lineOpen(fd)?;
      long used = 0L;
      long first = obr::io::readLine(state, data, used)?;
      if (first != 0L || used != 262145L) return 4;
      if (memory::loadOctet(bytes + 262144L) != 120L) return 5;
      long last = obr::io::readLine(state, data, used)?;
      if (last != 1L || used != 3L) return 6;
      obr::io::lineClose(state);
      obr::stream::close(fd);
    } else {
      string text = args[2];
      obr::out::write(text)?;
      long printed = obr::io::writeText(dest, size, text)?;
      if (printed != obr::text::span(text)) return 7;
      obr::io::printBytes(data)?;
      obr::io::flush()?;
    }
  } catch (fail error) { return 20 + (int)error.code; }
  obr::stream::close(source);
  obr::stream::close(dest);
  obr::mem::free(bytes, size);
  return 0;
}`);

const input = Buffer.alloc((4 << 20) + 17);
for (let i = 0; i < input.length; i++) input[i] = i % 253;
const files = { "/source": input, "/lines": "x".repeat(262145) + "\r\nend" };
test("print still builds as the product shared library", () => {
  assert.equal(compileCapacityPrintLibrary().readUInt16LE(6), 2);
});
test("library I/O handles >4 MiB spans, short writes and a CRLF line across its cache", () => {
  const result = runGuest(probe, ["buffer-probe", "lines"], { files, shortWrite: 119033 });
  assert.equal(result.exit, 0, result.stderr.toString());
  assert.ok(result.files.get("/dest")?.equals(input));
  const reads = result.trace.filter(({ op }) => op === 9);
  assert.ok(reads.some(({ count }) => count === 262144));
  assert.ok(reads.some(({ offset }) => offset >= (4 << 20)));
});

test("term.out, positional UTF-8 output and buffered print preserve all bytes", () => {
  const text = "é中".repeat(1400);
  const result = runGuest(probe, ["buffer-probe", "output", text], { files });
  assert.equal(result.exit, 0, result.stderr.toString());
  assert.ok(result.files.get("/dest")?.equals(Buffer.concat([input, Buffer.from(text)])));
  assert.ok(result.stdout.equals(Buffer.concat([Buffer.from(text), input])));
  assert.ok(result.trace.some(({ op, fd, count }) => op === 8 && fd === 1 && count === 262144));
});
