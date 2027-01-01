/**
 * W29 D1 ZBIN/ZCP3 load path regression.
 *
 * Runs real obrc -zbin OBR outputs through the product CpuDispatch Worker /
 * CpuRuntime scheduling path (not the standalone library probe), checks DATA/
 * register/halt observability, root/guest imagecheck wiring, failure cases and
 * atomic rollback, library replacement and retired format rejection.
 */
import assert from "node:assert/strict";
import console from "node:console";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runZbinLoadProbe } from "./zbin-load-probe.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const summary = await runZbinLoadProbe({ quiet: true });
assert.equal(summary.ok, true);
assert.equal(summary.executable.dataWord4096, "42");
assert.equal(summary.executable.readonlyImage, true);
assert.equal(summary.returnValue.r0, "42");
assert.equal(summary.failures.length, 5);
assert.ok(summary.failures.every((item) => item.rejected && item.oldSpacePreserved));
assert.equal(summary.atomicRollback.failureRejected, true);
assert.equal(summary.atomicRollback.oldInstallationPreserved, true);
assert.equal(summary.atomicRollback.oldRunCompleted, true);
assert.equal(summary.libraryReplacement.firstLibraryResult, "7");
assert.equal(summary.libraryReplacement.secondLibraryResult, "9");
assert.equal(summary.libraryReplacement.launchReloadsNewLibrary, true);
assert.equal(summary.libraryReplacement.failedReplacementRejected, true);
assert.equal(summary.libraryReplacement.oldSpacePreserved, true);
assert.equal(summary.retiredRejected, true);

/* Guest imagecheck recognizes/validates ZBIN instead of returning -38. */
const imagecheck = read("ZerOS-PRO/Kernel/Exec/imagecheck.obr");
assert.ok(imagecheck.includes("deRfun imagecheckZbin("), "imagecheck has strict ZBIN validator");
assert.ok(imagecheck.includes("imagecheckZbin(base, size, role)"), "imagecheck ZBIN dispatch present");
assert.ok(!imagecheck.includes("return ImagecheckUnsupportedError;"), "ZBIN magic is no longer rejected with -38");
assert.ok(imagecheck.includes("ImagecheckSizeError"), "ZBIN effective imageBytes uses shared size error");
const loader = read("ZerOS-PRO/Kernel/Exec/loader.obr");
assert.match(loader, /imagecheckValidAt\(base, size, role\)/);
assert.ok(loader.includes('ImagecheckRoleExec') && loader.includes('ImagecheckRoleDriver'));
const dynbind = read("ZerOS-PRO/Kernel/Exec/dynbind.obr");
assert.ok(dynbind.includes("dynbindZbinRole(") && loader.includes("dynbindZbinRole(core, size, base, role)"));
const systemLoader = read("ZerOS-PRO/System/Loader/loader.obr");
assert.ok(systemLoader.includes("loaderPrepareAt(") && dynbind.includes("ImagecheckRoleLibrary"));
const runtime = read("ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts");
assert.ok(runtime.includes("export function seatZbinImage("));
assert.ok(runtime.includes("function installZbinImage("));
assert.ok(runtime.includes("zcp3CoreReport("));
const dispatch = read("ZerOS-PRO/Hardware/Cpu/Host/CpuDispatch.ts");
assert.ok(dispatch.includes("seatZbinImage("));
assert.ok(dispatch.includes("kind === \"zbin-query\""));

console.log(
  "zbin-load: obrc -zbin -> real CpuDispatch Worker/CpuRuntime execution, DATA/return/halt, " +
    "5 failure cases preserve old image, atomic rollback, library next-launch replacement, retired images rejected, " +
    "guest ZBIN imagecheck/dynbind wiring ok",
);
