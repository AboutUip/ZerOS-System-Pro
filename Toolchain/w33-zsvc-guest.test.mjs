/**
 * W33 ZCP3 svc envelope -> guest supervisor/ZKABI2 bridge and guest /lib
 * external ZBIN shared library end-to-end regression test (isolated NAS
 * port 18775, built guest Root + fresh headless bundles required).
 */
import assert from "node:assert/strict";
import { runW33GuestProbe } from "./w33-zsvc-guest-probe.mjs";

const summary = await runW33GuestProbe();
assert.equal(summary.ok, true);
for (const item of summary.badSvcFaults) {
  assert.equal(item.statusValue, "139", `bad-${item.kind} should fault cleanly and be reaped`);
  assert.equal(item.cleanFaultReaped, true);
}
assert.equal(summary.svcBridge.allMarkersObserved, true);
assert.equal(summary.svcBridge.exitCode, 7);
assert.equal(summary.svcBridge.childLegacyPidReaped, true);
assert.equal(summary.svcBridge.localStatusErrors, true);
assert.equal(summary.svcBridge.structuralFaultRecovery, true);
assert.equal(summary.svcBridge.cwdLine, "W33CWD=/");
assert.equal(summary.guestExternalLibrary.markerObserved, true);
assert.equal(summary.guestExternalLibrary.exitCode, 0);
assert.equal(summary.guestMissingLibrary.rejected, true);
assert.equal(summary.guestMissingLibrary.markerAbsent, true);
assert.equal(summary.guestMissingLibrary.shellContinued, true);
assert.match(summary.guestMissingLibrary.errorLine ?? "", /w33extmiss/u);
assert.equal(summary.guestLibraryMissingExport.rejected, true);
assert.equal(summary.guestLibraryMissingExport.markerAbsent, true);
assert.equal(summary.guestLibraryMissingExport.shellContinued, true);
assert.match(summary.guestLibraryMissingExport.errorLine ?? "", /w33extbad/u);
assert.equal(summary.guestExternalLibraryRecovery.relaunchAfterFailures, true);
assert.equal(summary.guestLibraryReplacement.launchReloadsNewLibrary, true);
assert.equal(summary.guestLibraryReplacement.failedReplacementRejected, true);
assert.equal(summary.guestLibraryReplacement.nextLaunchAfterFailure, true);
assert.equal(summary.guestLibraryReplacement.partialMissingModulePreflight, true);
assert.equal(summary.guestLibraryReplacement.staleStagedLibrariesAvoided, true);
assert.equal(summary.legacyCoexist.legacyZpb1ChildRan, true);
assert.equal(summary.legacyCoexist.legacyShellEchoAfterZbin, true);
console.log(
  "w33-zsvc-guest: real guest ZBIN svc bridge ops/status/fault recovery (including stat/lseek), /lib external ZBIN library " +
  "success/missing/export rejection/recovery + next-launch replacement/rollback, legacy ZPB1 child spawn+wait+exit and shell ok",
);
setTimeout(() => process.exit(0), 200);
