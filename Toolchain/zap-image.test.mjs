import assert from "node:assert/strict";
import { buildZapImage, parseZapImage, resolveZapText } from "./zap-image.mjs";

const image = buildZapImage("halt\nyield\n", { entryLine: 1, abiHash: Buffer.alloc(16, 0x5a) });
const parsed = parseZapImage(image);
assert.equal(parsed.version, 1);
assert.equal(parsed.entryLine, 1);
assert.deepEqual(parsed.lines, ["halt", "yield"]);
assert.deepEqual([...parsed.abiHash], Array(16).fill(0x5a));

assert.equal(resolveZapText("start:\nplace r0, 1\njz r0, start\nrsp.bias\ncall start\nret\nhalt\n"), "place r0 1\njz r0 0\ncall r7 0\nret r7\nhalt");
const labeled = parseZapImage(buildZapImage("start:\nplace r0, 1\njz r0, start\ncall start\nret\nhalt\n"));
assert.deepEqual(labeled.lines, ["place r0 1", "jz r0 0", "call r7 0", "ret r7", "halt"]);

/* fnaddr 展开成 place；标签下标按展开后的输出行算。 */
assert.equal(
  resolveZapText("entry:\nfnaddr r0, f1\nplace r1, 1\nf1:\nhalt\n"),
  "place r0 2\nplace r1 1\nhalt",
);

/* fncall 展开成 place r7（返回标号）+ jmp；展开出来的两行都参与下标计算。 */
assert.equal(
  resolveZapText("entry:\nfnaddr r0, target\nfncall r0, after\nplace r2, 9\nafter:\njz r2, target\ntarget:\nhalt\n"),
  "place r0 5\nplace r7 4\njmp r0\nplace r2 9\njz r2 5\nhalt",
);

/* fncall 无返回标号只有 jmp；fnaddr/fncall 也接受空格分隔与数字目标。 */
assert.equal(
  resolveZapText("start:\nfncall r0\nfnaddr r0 target\ntarget:\nret\n"),
  "jmp r0\nplace r0 2\nret r7",
);
assert.equal(
  resolveZapText("fnaddr r0, 42\nfncall r3, 7\nhalt\n"),
  "place r0 42\nplace r7 7\njmp r3\nhalt",
);

/* rsp.bias/rsp.restore 删除后不占下标。 */
assert.equal(
  resolveZapText("start:\nrsp.bias\nfnaddr r0, end\nrsp.restore\njz r0, end\nend:\nhalt\n"),
  "place r0 2\njz r0 2\nhalt",
);

const fnImage = parseZapImage(buildZapImage("start:\nfnaddr r0, f1\nfncall r0, ret1\nret1:\njz r0, f1\nf1:\nhalt\n"));
assert.deepEqual(fnImage.lines, ["place r0 4", "place r7 3", "jmp r0", "jz r0 4", "halt"]);
assert.ok(fnImage.lines.every((line) => !/^(fnaddr|fncall)\b/u.test(line)));

assert.throws(() => parseZapImage(Buffer.alloc(8)), /magic/);
const corruptMagic = Buffer.from(image);
corruptMagic[0] = 0x00;
assert.throws(() => parseZapImage(corruptMagic), /magic/);
const corruptHash = Buffer.from(image);
corruptHash[48] ^= 0xff;
assert.throws(() => parseZapImage(corruptHash), /SHA-256/);

process.stdout.write("zap-image test ok\n");
