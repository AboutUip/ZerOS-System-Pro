/** Default driver build, cache and provisioning against a private guest volume. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { formatDriverMeta, formatDriversIndex, guestTargets, validateDriverMetaBytes } from "./Build/Plan.mjs";
import { validateZbinArtifactBundle, writeZbinArtifactBundle } from "./Build/ZbinSupport.mjs";
import { inspectImageBytes } from "./image-contract-host.mjs";
import { inspectProvisionedImages } from "../ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const work = fs.mkdtempSync(path.join(os.tmpdir(), "driver-package-"));
try {
  const root = path.join(work, "guest");
  const drivers = new Map(guestTargets(repo, { root }).filter(target => target.id.startsWith("drivers/")).map(target => [target.id, target]));
  const expected = new Map([
    ["drivers/kbd", ["kbd", "input.keyboard", "ZKP2"]],
    ["drivers/mouse", ["mouse", "input.pointer", "ZPP2"]],
    ["drivers/inputdev", ["inputdev", "input.synthetic", "TEST"]],
  ]);
  for (const [id, [module, cls, protocol]] of expected) {
    const target = drivers.get(id);
    assert.equal(target.kind, 3, id);
    assert.equal(target.driverMeta.abi, 2, id);
    assert.equal(target.driverMeta.module, module, id);
    assert.ok(target.driverMeta.matches.some(match => match.class === cls && match.protocol === protocol), id);
    assert.equal(target.driverMetaOutput, `${target.output}.drvmeta`, id);
  }
  for (const target of drivers.values()) {
    assert.ok(target.sources.every(file => !file.split(path.sep).join("/").includes("/Driver/Test/")), target.id);
  }
  assert.throws(() => formatDriversIndex(["../escape.zo.drvmeta"]), /relative filename/);
  assert.throws(() => formatDriversIndex(["not-a-meta.txt"]), /\.drvmeta/);

  const buildGuest = path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs");
  const run = (...args) => execFileSync(process.execPath, [buildGuest, "--root", root,
    "--cache-dir", path.join(work, "cache"), "--jobs", "2", ...args], {
    cwd: work, encoding: "utf8", windowsHide: true, timeout: 180_000,
  });
  const selected = [...expected.keys()];
  assert.match(run("--incremental", ...selected), /hits=0 misses=3 corrupt=0/);
  const index = path.join(root, "drivers/drivers.index");
  assert.equal(fs.readFileSync(index, "utf8"), "inputdev.zo.drvmeta\nkbd.zo.drvmeta\nmouse.zo.drvmeta\n");
  const initial = new Map();
  for (const id of selected) {
    const target = drivers.get(id);
    const data = fs.readFileSync(target.output);
    const sidecar = fs.readFileSync(target.driverMetaOutput);
    const image = inspectImageBytes(data, { role: "driver" });
    assert.deepEqual([image.format, image.version, image.kind], ["ZBIN", 1, 3]);
    assert.equal(sidecar.toString(), formatDriverMeta(target.driverMeta));
    assert.equal(validateDriverMetaBytes(sidecar).abi, 2);
    initial.set(id, { data, sidecar });
    fs.unlinkSync(target.driverMetaOutput);
  }
  fs.unlinkSync(index);
  assert.match(run("--incremental", "--verify", ...selected), /hits=3 misses=0 corrupt=0/);
  for (const [id, { data, sidecar }] of initial) {
    assert.deepEqual(fs.readFileSync(drivers.get(id).output), data);
    assert.deepEqual(fs.readFileSync(drivers.get(id).driverMetaOutput), sidecar);
  }
  assert.equal(fs.readFileSync(index, "utf8"), "inputdev.zo.drvmeta\nkbd.zo.drvmeta\nmouse.zo.drvmeta\n");
  const provisioned = inspectProvisionedImages(root, { required: false });
  assert.equal(provisioned.ok, true, provisioned.problems.join("\n"));
  assert.deepEqual(provisioned.formats, { ZBIN: 3 });

  const target = drivers.get("drivers/kbd");
  const { data, sidecar } = initial.get("drivers/kbd");
  const primaryName = "kbd.zo";
  const artifacts = [{ name: primaryName, data }, { name: `${primaryName}.drvmeta`, data: sidecar }];
  const check = entries => validateZbinArtifactBundle({ artifacts: entries, primaryName, expectedKind: "driver", requireDriverMeta: true });
  assert.equal(check(artifacts).hasDriverMeta, true);
  assert.throws(() => check(artifacts.slice(0, 1)), /missing driver metadata/);
  assert.throws(() => check([...artifacts, artifacts[1]]), /duplicate artifact/);
  assert.throws(() => check([...artifacts, { name: "mouse.zo.drvmeta", data: sidecar }]), /unknown sidecar/);
  assert.throws(() => check([{ name: primaryName, data: data.subarray(0, -1) }, artifacts[1]]), /fileBytes does not equal actual length/);
  const text = sidecar.toString();
  for (const [invalid, error] of [
    [text.replace("abi 2", "abi 1"), /abi \(must be 2\)/],
    [text.replace(/\n/g, "\r\n"), /LF/],
    [text.slice(0, -1), /end with LF/],
    [text.replace("obr-driver-meta 1", "obr-driver-meta 2"), /schema marker/],
    [`${text}module dup\n`, /module/],
    [`${text}unknown value\n`, /unknown key/],
    [text.replace(/^match .+\n/m, ""), /at least one match/],
  ]) assert.throws(() => validateDriverMetaBytes(Buffer.from(invalid)), error);
  assert.throws(() => validateDriverMetaBytes(Buffer.from([0xff])), /UTF-8/);
  fs.writeFileSync(target.driverMetaOutput, text.replace("abi 2", "abi 1"));
  assert.match(inspectProvisionedImages(root, { required: false }).problems.join("\n"), /kbd\.zo\.drvmeta: .*abi \(must be 2\)/);
  writeZbinArtifactBundle({ artifacts: artifacts.slice(0, 1), outputPath: target.output, primaryName });
  assert.equal(fs.existsSync(target.driverMetaOutput), false, "absent bundle sidecar clears stale metadata");
  assert.deepEqual(fs.readFileSync(target.output), data);
  console.log("driver-package: 3 real ABI-2 ZBIN driver artifacts; cached rebuild restores descriptors/index; malformed bundles rejected");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
