import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { bundle, compile, repo, runtimeSource } from "./zcp3-migration-fixture.mjs";

const source = fs.readFileSync(new URL("./fixtures/waitq-events.obr", import.meta.url), "utf8");
const scheduler = path.join(repo, "ZerOS-PRO/Kernel/Sched");
const { bytes } = compile(source, [path.join(scheduler, "swaitq.obr"), "--freestanding", "-I", scheduler]);
const { ZbinRuntime } = await bundle(runtimeSource);
const { core } = new ZbinRuntime().loadExecutable(bytes);
const result = core.runSlice(10000000);
assert.equal(result.kind, "halt", result.fault?.message);
assert.equal(core.getRegister(0), 0n, "kernel queue registry failed");
console.log("waitq-events: 24 independent queues in six families, two expansions and matching wakeups on ZCP3");
