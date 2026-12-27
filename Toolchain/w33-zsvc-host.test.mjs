/**
 * W33 ZCP3 svc bridge / external ZBIN library host regression test.
 * Runs real compiled fixtures through the CpuDispatch Worker/CpuRuntime path.
 */
import assert from "node:assert/strict";
import { runW33HostProbe } from "./w33-zsvc-host-probe.mjs";

const summary = await runW33HostProbe({ quiet: true });
assert.equal(summary.ok, true);
assert.equal(summary.externalLibrary.result, "42");
assert.ok(summary.externalLibrary.moduleOrder.includes("w33lib"));
assert.equal(summary.libraryReplacement.launchReloadsNewLibrary, true);
assert.equal(summary.failedLibraryPreservation.missingExportRejected, true);
assert.equal(summary.failedLibraryPreservation.missingLibraryRejected, true);
assert.equal(summary.failedLibraryPreservation.oldInstallationPreserved, true);
assert.equal(summary.svcBridgeBoundary.noSupervisorFaultKind, "fault");
assert.match(summary.svcBridgeBoundary.fault, /svc has no supervisor/u);
assert.equal(summary.svcBridgeBoundary.nextProgramHalted, true);
assert.equal(summary.svcBridgeBoundary.nextProgramR0, "42");
assert.equal(summary.legacyCoexist.tinyZnb1Run, true);
assert.equal(summary.legacyCoexist.zzapRun, true);
assert.equal(summary.legacyCoexist.zbinClearedByLegacy, true);
console.log(
  "w33-zsvc-host: real external ZBIN library 42->7 replacement, missing export/library rollback, svc no-supervisor fault recovery, " +
  "ZNB1/ZZAP legacy coexist ok",
);
