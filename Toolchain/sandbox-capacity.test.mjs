/** ZSP2 image, resident memory and job limits through real sandbox requests. */
import assert from "node:assert/strict";
import { loadHardware } from "./Build/CheckRuntime.mjs";

const { Sandbox, Config, Machine, Core } = await loadHardware({
  Sandbox: "Sandbox/Bootstrap/SandboxRuntime",
  Config: "Sandbox/Config/SandboxConfig",
  Machine: "Machine/MachineLayout.generated",
  Core: "Cpu/Native/Zcp3Core",
});
const { createSandboxRuntime } = Sandbox.Hardware.Sandbox;
const { SandboxConfig } = Config.Hardware.Sandbox;
const { Zcp3Status: Status } = Core.Hardware.Cpu;

function words(...values) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => bytes.writeBigUInt64LE(BigInt(value), index * 8));
  return bytes;
}

function readWords(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: bytes.byteLength / 8 }, (_, index) => view.getBigUint64(index * 8, true));
}

// One executable section containing a real ZCP3 halt instruction.
const image = Buffer.alloc(128);
image.write("ZBIN");
image.writeUInt16LE(1, 4);
image.writeUInt16LE(1, 6);
words(128, 0, 64, 1, 65536).copy(image, 8);
words(1, 112, 16, 16, 16, 5).copy(image, 64);
image[112] = 0x28;

const defaultRuntime = createSandboxRuntime();
assert.equal(SandboxConfig.Protocol, "ZSP2");
assert.equal(defaultRuntime.imageBytesMax, Machine.Hardware.Machine.ImageBudgetOctets);
const admitted = defaultRuntime.validateImage(image);
assert.equal(admitted.format, "ZBIN");
assert.equal(admitted.kind, 1);
assert.equal(admitted.effectiveImageBytes, 128n + 65536n);
assert.equal(admitted.readOnlyImage, true);
assert.equal(admitted.plan.readonlyImage, true);
const mapped = admitted.plan.totalMappedBytes;

const exactImage = createSandboxRuntime({ imageBytesMax: Number(admitted.effectiveImageBytes) });
assert.equal(exactImage.validateImage(image).effectiveImageBytes, admitted.effectiveImageBytes);
const belowImage = createSandboxRuntime({ imageBytesMax: Number(admitted.effectiveImageBytes - 1n) });
assert.throws(() => belowImage.validateImage(image), (error) => error.code === "IMAGE_SIZE_LIMIT");
const trailing = Buffer.concat([image, Buffer.of(0)]);
assert.throws(() => defaultRuntime.validateImage(trailing), (error) => error.code === "ZBIN_TRAILING_BYTES");
const driverOnly = Buffer.from(image);
driverOnly.writeUInt16LE(3, 6);
assert.throws(() => defaultRuntime.validateImage(driverOnly), (error) => error.code === "ZBIN_ROLE");
for (const bad of [{ imageBytesMax: 0 }, { memoryBytesMax: -1 }, { jobs: 1.5 }, { jobs: Infinity }]) {
  assert.throws(() => createSandboxRuntime(bad), /invalid ZSP2 budget/u);
}

const request = (budget, bytes) => Buffer.concat([words(budget, bytes.length), bytes]);
const create = (runtime, budget = mapped, bytes = image, capacity = 8) =>
  runtime.submit(1, request(budget, bytes), capacity, 0n);
const stat = (runtime, id) => runtime.submit(3, words(id), 24, 0n);
const destroy = (runtime, id) => runtime.submit(4, words(id), 0, 0n);

const memory = createSandboxRuntime({ memoryBytesMax: Number(mapped * 2n), jobs: 3 });
assert.equal((await create(memory, mapped - 1n)).status, Status.Resource);
assert.equal((await create(memory, mapped * 2n + 1n)).status, Status.Resource);
assert.deepEqual(await create(memory, mapped, image, 7), { status: Status.Small, detail: 8, result: new Uint8Array() });
assert.equal((await memory.submit(1, Buffer.concat([words(mapped, image.length - 1), image]), 8, 0n)).status, Status.Invalid);
assert.equal((await create(memory, mapped, trailing)).status, Status.Invalid);
assert.equal((await create(memory, mapped, driverOnly)).status, Status.Invalid);
assert.equal((await create(createSandboxRuntime({ imageBytesMax: image.length - 1 }))).status, Status.Resource);
assert.equal((await create(exactImage)).status, Status.Ok);
assert.notEqual((await create(belowImage)).status, Status.Ok);

async function createJob(runtime) {
  const job = await create(runtime);
  assert.equal(job.status, Status.Ok);
  const [id] = readWords(job.result);
  assert.ok(id > 0n);
  return id;
}

const first = await createJob(memory);
const second = await createJob(memory);
assert.notEqual(first, second);
assert.equal((await create(memory)).status, Status.Resource, "resident budget exhausted before job slots");
const info = await stat(memory, first);
assert.equal(info.status, Status.Ok);
assert.deepEqual(readWords(info.result), [0n, 0n, mapped]);
const deadline = BigInt(Math.floor(performance.now() * 1e6)) + 1_000_000_000n;
const finished = await memory.submit(2, words(first, 0), 16, deadline);
assert.equal(finished.status, Status.Ok);
assert.deepEqual(readWords(finished.result), [0n, 0n]);
assert.equal((await create(memory)).status, Status.Resource, "finished job retains mappings until destroyed");
assert.equal((await destroy(memory, first)).status, Status.Ok);
assert.equal((await stat(memory, first)).status, Status.Stale);
await createJob(memory);
memory.reset();
assert.equal((await stat(memory, second)).status, Status.Stale);
await createJob(memory);
await createJob(memory);

const slots = createSandboxRuntime({ memoryBytesMax: Number(mapped * 2n), jobs: 1 });
const only = await createJob(slots);
assert.equal((await create(slots)).status, Status.Resource, "job limit reached while memory remains");
assert.equal((await destroy(slots, only)).status, Status.Ok);
assert.notEqual(await createJob(slots), only);

console.log("sandbox-capacity: ZSP2 image limits, mapped bytes, resident and job exhaustion, execution, destroy and reset passed");
