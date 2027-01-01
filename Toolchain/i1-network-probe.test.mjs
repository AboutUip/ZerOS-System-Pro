/**
 * I1 line-104 network probe contract tests.
 *
 * No browser/Chrome/Vite/NAS/NIC/zeros-nic/headless probe is launched, no
 * fixed port is touched, no build is invoked and no live sampling is run.
 * All checks here are pure helpers, synthetic report aggregation, read-only
 * source detection, plan-only/dry-run CLI (which never opens ports) and small
 * temporary files removed in finally.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  I1_NETWORK_BASES,
  I1_NETWORK_BLOCKERS,
  I1_NETWORK_CONTROLLED_LINK_CONSTANTS,
  I1_NETWORK_DRY_RUN_NOTE,
  I1_NETWORK_DRY_RUN_SCHEMA,
  I1_NETWORK_FIXED_PORTS,
  I1_NETWORK_GATES,
  I1_NETWORK_HARNESSES,
  I1_NETWORK_PROFILES,
  I1_NETWORK_SILENT_CELLS,
  I1_NETWORK_WORKLOAD_IDS,
  I1_NETWORK_WORKLOADS,
  buildDryRunReport,
  buildNetworkPlan,
  buildNetworkReport,
  buildNotes,
  computeBdpBytes,
  computeFirstFlightStopAndWait,
  computeThroughputMbitS,
  computeThroughputMibS,
  createNicPeerState,
  createVirtualLinkState,
  decodeZnc2LinkReply,
  decodeZnc2RxReply,
  decodeZnc2StatsReply,
  decodeZnc2TxReply,
  detectControlledLinkCapability,
  detectNicServerWireCapabilities,
  detectTcpMaxWindow,
  deterministicPayloadByte,
  encodeZnc2Batch,
  encodeZnc2Config,
  encodeZnc2LinkRequest,
  encodeZnc2RxRequest,
  encodeZnc2StatsRequest,
  encodeZnc2TxRequest,
  makeDeterministicFrame,
  nicPeerFrameReply,
  pageInstallExpression,
  parseArgs,
  parseTcpFrame,
  parseZnc2Batch,
  planVirtualTransmission,
  readU64Le,
  resolveSelectedWorkloads,
  serializationMsForBytes,
  statsOfSamples,
  summarizeSamples,
  usage,
  writeSha256Sums,
} from "./i1-network-probe.mjs";
import { getWorkloadById } from "./i1-workload-manifest.mjs";
import { isolatedGuestRoot, nasArguments } from "./i1-guest-root.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "i1-network-probe.mjs");
const repoRoot = path.resolve(here, "..");
assert.throws(() => isolatedGuestRoot(repoRoot, ""), /ZEROS_GUEST_ROOT/);
assert.throws(() => isolatedGuestRoot(repoRoot, "relative-root"), /absolute path/);
assert.throws(() => isolatedGuestRoot(repoRoot, path.join(repoRoot, "ZerOS-PRO", "Hardware", "Nas", "Root")), /must be isolated/);

{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "i1-isolated-nas-"));
  try {
    const guestRoot = path.join(temp, "isolated guest");
    const server = path.join(temp, "mock product", "ZerOS-PRO", "Hardware", "Nas", "Server", "serve.mjs");
    fs.mkdirSync(path.dirname(server), { recursive: true });
    fs.writeFileSync(server, `export function startServer(root, port) {
      process.stdout.write(JSON.stringify({ root, port }));
    }`);
    for (const relative of ["kernel/start", "os/sh"]) {
      const file = path.join(guestRoot, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "ZBIN");
    }
    const launch = spawnSync(process.execPath, nasArguments(server, guestRoot, I1_NETWORK_FIXED_PORTS.nas), {
      encoding: "utf8", timeout: 30000, windowsHide: true,
    });
    assert.equal(launch.status, 0, launch.stderr);
    assert.deepEqual(JSON.parse(launch.stdout), { root: guestRoot, port: I1_NETWORK_FIXED_PORTS.nas });
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}


/* manifest alignment + static constants */
{
  assert.equal(I1_NETWORK_FIXED_PORTS.preview, 15181);
  assert.equal(I1_NETWORK_FIXED_PORTS.nas, 18765);
  assert.equal(I1_NETWORK_FIXED_PORTS.forbiddenPreview, 5173);
  assert.equal(I1_NETWORK_FIXED_PORTS.nic, 18766);
  assert.deepEqual({ ...I1_NETWORK_GATES }, { hotRoundsMin: 5, warmupPerRoundMin: 5, scoredPerRoundMin: 30 });
  assert.deepEqual({ ...I1_NETWORK_PROFILES.single }, { rounds: 1, warmup: 0, scored: 1 });
  assert.deepEqual({ ...I1_NETWORK_PROFILES.hot }, { rounds: 5, warmup: 5, scored: 30 });
  assert.deepEqual([...I1_NETWORK_WORKLOAD_IDS], [
    "network-internal-1mib-data",
    "network-internal-64mib-throughput",
    "network-rtt20-100mbit-16mib",
    "network-silent-destination",
  ]);
  assert.equal(I1_NETWORK_CONTROLLED_LINK_CONSTANTS.payloadBytes, 16 * 1024 * 1024);
  assert.equal(I1_NETWORK_CONTROLLED_LINK_CONSTANTS.rttMs, 20);
  assert.equal(I1_NETWORK_CONTROLLED_LINK_CONSTANTS.linkMbit, 100);
  assert.equal(I1_NETWORK_CONTROLLED_LINK_CONSTANTS.loss, 0);
  assert.equal(I1_NETWORK_CONTROLLED_LINK_CONSTANTS.requiredWindowBytes, 250000);
  assert.equal(computeBdpBytes(20, 100), 250000);
  assert.equal(I1_NETWORK_HARNESSES["nic-wire-znc2"].real, true);
  assert.equal(I1_NETWORK_HARNESSES["nic-wire-znc2"].fixedEnvironmentEligible, true);
  assert.equal(I1_NETWORK_HARNESSES["guest-page"].real, true);
  assert.equal(I1_NETWORK_HARNESSES["controlled-link-detect"].real, true);
  assert.equal(I1_NETWORK_BASES.hostControl.payloadBytes, 64 * 1024 * 1024);
  assert.equal(I1_NETWORK_BASES.hostControl.countedOnce, true);
  assert.equal(I1_NETWORK_BLOCKERS["controlled-link-impairment-unavailable"].code, "controlled-link-impairment-unavailable");
  assert.equal(I1_NETWORK_BLOCKERS["window-insufficient"].code, "window-insufficient");
  assert.match(I1_NETWORK_BLOCKERS["controlled-link-impairment-unavailable"].detail, /never.*fake|fake/i);
  assert.match(I1_NETWORK_DRY_RUN_NOTE, /does not modify|does not/i);

  assert.equal(I1_NETWORK_WORKLOADS["network-internal-1mib-data"].payloadBytes, 1048576);
  assert.equal(I1_NETWORK_WORKLOADS["network-internal-64mib-throughput"].payloadBytes, 67108864);
  assert.equal(I1_NETWORK_WORKLOADS["network-internal-64mib-throughput"].threshold.hostControlRatioMin, 0.5);
  assert.equal(I1_NETWORK_WORKLOADS["network-rtt20-100mbit-16mib"].threshold.minEffectiveMbit, 70);
  assert.equal(I1_NETWORK_WORKLOADS["network-rtt20-100mbit-16mib"].threshold.forbidPerSegmentStopAndWait, true);
  assert.equal(I1_NETWORK_WORKLOADS["network-silent-destination"].threshold.maxMs, 800);
  assert.equal(I1_NETWORK_SILENT_CELLS.normal.command, "/app/netecho");
  assert.equal(I1_NETWORK_SILENT_CELLS.normal.peerMode, "echo");
  assert.equal(I1_NETWORK_SILENT_CELLS.normal.expectedExitCode, 0);
  assert.equal(I1_NETWORK_SILENT_CELLS.silent.command, "/app/netecho");
  assert.equal(I1_NETWORK_SILENT_CELLS.silent.peerMode, "silent");
  assert.equal(I1_NETWORK_SILENT_CELLS.silent.expectedExitCode, 4);
  assert.equal(I1_NETWORK_SILENT_CELLS.silentUdp.peerMode, "arp-only");
  assert.equal(I1_NETWORK_SILENT_CELLS.longWait.explicitLongWait, true);
  assert.match(I1_NETWORK_SILENT_CELLS.longWait.command, /ping -c 1 -W 1\.5/);
  assert.equal(I1_NETWORK_SILENT_CELLS.longWait.expectedExitCode, 1);
  assert.equal(I1_NETWORK_SILENT_CELLS.longWait.expectedStdoutIncludes, "1 packets transmitted, 0 received");

  const manifest1 = getWorkloadById("network-internal-1mib-data");
  const manifest64 = getWorkloadById("network-internal-64mib-throughput");
  const manifestRtt = getWorkloadById("network-rtt20-100mbit-16mib");
  const manifestSilent = getWorkloadById("network-silent-destination");
  assert.ok(manifest1 && manifest64 && manifestRtt && manifestSilent);
  assert.equal(manifest1.load.payloadBytes, 1048576);
  assert.equal(manifest1.thresholds.p95MaxMs, 20);
  assert.equal(manifest64.thresholds.hostControlRatioMin, 0.5);
  assert.equal(manifestRtt.load.rttMs, 20);
  assert.equal(manifestRtt.load.linkMbit, 100);
  assert.equal(manifestRtt.thresholds.minEffectiveMbit, 70);
  assert.equal(manifestSilent.load.deadlineMs, 800);
  assert.equal(manifestSilent.thresholds.maxMs, 800);
  for (const id of I1_NETWORK_WORKLOAD_IDS) assert.equal(manifestSilent.id === id || getWorkloadById(id) !== undefined, true);
}

/* CLI parsing, usage, selection, plan */
{
  const help = usage();
  for (const needle of [
    "--out=<dir>", "--profile=single|hot",
    "--plan-only", "--dry-run", "--nic-bin=<path>", "--controlled-link=detect",
    "15181", "18765", "18766", "5173", "controlled-link-impairment-unavailable", "window-insufficient",
    "TcpMaxWindow >= BDP 250000 B", "SHA256SUMS", "UTF-8 without NUL",
  ]) assert.ok(help.includes(needle), `usage mentions ${needle}`);

  const planArgs = parseArgs([
    "--out=tmp-out",
    "--plan-only",
    "--workloads=network-internal-1mib-data,network-silent-destination",


    "--profile=hot",
    "--debug-port=19421",
    "--controlled-link=detect",
  ], {});
  assert.equal(planArgs.planOnly, true);
  assert.equal(planArgs.first, "new");
  assert.deepEqual(planArgs.variants, ["new"]);
  assert.equal(planArgs.rounds, 5);
  assert.equal(planArgs.warmup, 5);
  assert.equal(planArgs.scored, 30);
  assert.equal(planArgs.debugPort, 19421);
  assert.deepEqual(planArgs.variants, ["new"]);
  assert.equal(planArgs.controlledLink, "detect");

  for (const port of ["15181", "18765", "18766", "5173"]) {
    assert.throws(() => parseArgs(["--out=x", "--plan-only", `--debug-port=${port}`], {}), /collides/);
  }
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--first=sideways"], {}), /unknown option --first/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--profile=bogus"], {}), /--profile/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--variants=old,old"], {}), /--variants/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--rounds=0"], {}), /--rounds/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--width=2049"], {}), /2K cap|2048/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--workloads=nope"], {}), /unknown network workload/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--controlled-link=magic"], {}), /--controlled-link/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--unknown=1"], {}), /unknown option/);
  assert.throws(() => parseArgs(["--plan-only"], {}), /--out=<dir> is required/);
  assert.throws(() => parseArgs(["--out=x"], { ZEROS_I1_CHROME: "", ProgramFiles: "", "ProgramFiles(x86)": "", LOCALAPPDATA: "" }), /ZEROS_GUEST_ROOT/);

  assert.deepEqual(resolveSelectedWorkloads("all"), [...I1_NETWORK_WORKLOAD_IDS]);
  assert.deepEqual(resolveSelectedWorkloads("network-silent-destination,network-internal-1mib-data"), ["network-silent-destination", "network-internal-1mib-data"]);
  assert.deepEqual(resolveSelectedWorkloads(""), [...I1_NETWORK_WORKLOAD_IDS]);
  assert.throws(() => resolveSelectedWorkloads("bogus"), /unknown network workload/);

  const singleNew = buildNetworkPlan({
    workloads: "network-internal-1mib-data",
    variants: ["new"],
    first: "new",
    rounds: 1,
    warmup: 0,
    scored: 1,
    profile: "single",
    controlledLink: "detect",
    width: 1280,
    height: 900,
  });
  assert.equal(singleNew.first, "new");
  assert.equal(singleNew.runs.length, 1);
  assert.equal(singleNew.totalPlannedSamples, 1);
  assert.equal(singleNew.gates.hotProfileSatisfied, false);
  assert.equal(singleNew.workloads["network-internal-1mib-data"].harness, "nic-wire-znc2");
  assert.equal(singleNew.fixedPorts.forbiddenPreview, 5173);

  const hotBoth = buildNetworkPlan({
    workloads: "all",
    variants: ["new"],
    first: "new",
    rounds: 5,
    warmup: 5,
    scored: 30,
    profile: "hot",
    controlledLink: "detect",
    width: 1280,
    height: 900,
  });
  assert.equal(hotBoth.order[0], "new");
  assert.equal(hotBoth.runs.length, 5);
  assert.equal(hotBoth.totalPlannedSamples, 5 * 4 * 35);
  assert.equal(hotBoth.totalPlannedVerifications, 20);
  assert.equal(hotBoth.gates.hotProfileSatisfied, true);
  assert.equal(hotBoth.workloads["network-rtt20-100mbit-16mib"].harness, "controlled-link-detect");
  assert.equal(hotBoth.runtime.rttBlockedByDetect, true);
  assert.equal(hotBoth.runs.every((run, index) => run.position === index), true);
  assert.equal(hotBoth.runs[0].variant, "new");
  assert.equal(hotBoth.runs[1].variant, "new");
  assert.equal(hotBoth.runs[2].variant, "new");

  const detectPlan = buildNetworkPlan({
    workloads: "network-rtt20-100mbit-16mib",
    variants: ["new"],
    first: "new",
    rounds: 1,
    warmup: 0,
    scored: 1,
    profile: "single",
    controlledLink: "detect",
    width: 1280,
    height: 900,
  });
  assert.equal(detectPlan.workloads["network-rtt20-100mbit-16mib"].harness, "controlled-link-detect");
  assert.equal(detectPlan.runtime.rttBlockedByDetect, true);
  assert.equal(detectPlan.runtime.anySession, false);
  assert.equal(detectPlan.runtime.requiresNic, false);
}

/* capability detection read-only */
{
  const maxWindow = detectTcpMaxWindow(repoRoot);
  assert.equal(maxWindow.available, true);
  assert.equal(maxWindow.maxWindowBytes, 524288);
  const nic = detectNicServerWireCapabilities(repoRoot);
  assert.equal(nic.impairmentOptionsSupported, true);
  assert.equal(nic.supportsRttLossRateImpairment, true);
  assert.ok(nic.wireModes.includes("virtual"));
  assert.ok(nic.wireModes.includes("virtual:SEGMENT"));
  assert.ok(nic.wireModes.includes("loopback"));
  assert.ok(nic.wireModes.includes("udp:HOST:PORT"));
  assert.match(nic.note, /shaping|delay\/loss\/rate|VirtualSwitch/i);

  const capability = detectControlledLinkCapability({ controlledLink: "detect" }, [repoRoot]);
  assert.equal(capability.detected.maxWindowBytes, 524288);
  assert.equal(capability.detected.bdpBytes, 250000);
  assert.equal(capability.detected.windowSufficient, true);
  assert.equal(capability.detected.nicImpairmentSupported, true);
  assert.equal(capability.detected.hostTrafficControl.attempted, false);
  assert.deepEqual([...capability.blockers], []);
  assert.equal(capability.realControlledHarnessAvailable, true);
  assert.match(capability.honestVerdict, /preconditions detected/);

  const guestRoot = fs.mkdtempSync(path.join(os.tmpdir(), "i1-network-guest-"));
  try {
    const partialNicSource = path.join(guestRoot, "ZerOS-PRO", "Hardware", "Nic", "Server", "src", "main.rs");
    fs.mkdirSync(path.dirname(partialNicSource), { recursive: true });
    fs.writeFileSync(partialNicSource, 'match option { "--delay-ms" => (), _ => () }');
    assert.equal(detectNicServerWireCapabilities(guestRoot).supportsRttLossRateImpairment, false);
    const args = ["--out=tmp-dry", "--dry-run", "--profile=single", "--workloads=network-internal-1mib-data,network-rtt20-100mbit-16mib,network-silent-destination"];
    const options = parseArgs(args, { ZEROS_GUEST_ROOT: guestRoot });
    const missing = buildDryRunReport(options);
    assert.equal(missing.checks.silentGuestAppsAvailableWhenNeeded, false);
    assert.equal(missing.checks.guestImagesAvailable, false);
    assert.equal(missing.ok, false);
    for (const guestPath of ["kernel/start", "os/sh", "app/netecho", "bin/ping"]) {
      const file = path.join(guestRoot, guestPath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Header-only fixture checks discovery; it is not an executable image.
      fs.writeFileSync(file, "ZBIN");
    }
    const dry = buildDryRunReport(options);
    assert.equal(dry.schema, I1_NETWORK_DRY_RUN_SCHEMA);
    assert.equal(dry.note, I1_NETWORK_DRY_RUN_NOTE);
    assert.equal(dry.checks.rootExists, true);
    assert.equal(dry.checks.fixedPortsRecorded, true);
    assert.equal(dry.checks.controlledLinkHonestyRecorded, true);
    assert.equal(dry.checks.rttDetectBlockerRecorded, true);
    assert.equal(dry.checks.windowConditionExplicit, true);
    assert.equal(dry.checks.guestImagesAvailable, true);
    assert.equal(dry.checks.silentGuestAppsAvailableWhenNeeded, true);
    assert.equal(dry.roots[repoRoot].apps.netecho.hostFile, path.join(guestRoot, "app", "netecho"));
    assert.equal(dry.roots[repoRoot].apps.ping.hostFile, path.join(guestRoot, "bin", "ping"));
    fs.writeFileSync(path.join(guestRoot, "bin", "ping"), "ZPB1");
    const incompatible = buildDryRunReport(options);
    assert.equal(incompatible.roots[repoRoot].apps.ping.present, true);
    assert.equal(incompatible.checks.silentGuestAppsAvailableWhenNeeded, false);
    assert.equal(dry.controlledLink.detected.maxWindowBytes, 524288);
    assert.equal(dry.controlledLink.detected.bdpBytes, 250000);
    assert.equal(dry.controlledLink.detected.windowSufficient, true);
    assert.equal(dry.blockers["network-rtt20-100mbit-16mib"].mode, "detect");
    assert.deepEqual(dry.blockers["network-rtt20-100mbit-16mib"].blockers, []);
    assert.match(dry.blockers["network-rtt20-100mbit-16mib"].note, /capability detection only/);
  } finally {
    fs.rmSync(guestRoot, { recursive: true, force: true });
  }
  assert.throws(() => parseArgs(["--out=tmp-dry", "--dry-run", "--controlled-link=virtual-time"], {}), /--controlled-link must be detect/);
}

/* stats, nearest-rank, zero-fill audit helpers */
{
  assert.equal(summarizeSamples([]), null);
  const s = summarizeSamples(Array.from({ length: 100 }, (_, index) => index + 1));
  assert.equal(s.count, 100);
  assert.equal(s.min, 1);
  assert.equal(s.p50, 50);
  assert.equal(s.p95, 95);
  assert.equal(s.p99, 99);
  assert.equal(s.max, 100);
  assert.ok(Math.abs(s.mean - 50.5) < 1e-9);
  const filtered = statsOfSamples([
    { status: "ok", value: 10 },
    { status: "ok", value: 0 },
    { status: "failed", value: null },
    { status: "blocked", value: null },
    { status: "ok", value: 20 },
  ], "value");
  assert.equal(filtered.validCount, 2);
  assert.equal(filtered.nonOkCount, 2);
  assert.equal(filtered.stats.min, 10);
  assert.equal(filtered.stats.max, 20);
  assert.equal(statsOfSamples([{ status: "failed", value: null }], "value").stats, null);
  assert.equal(computeThroughputMibS(64 * 1024 * 1024, 1000), 64);
  assert.ok(Math.abs(computeThroughputMibS(64 * 1024 * 1024, 500) - 128) < 1e-9);
  assert.ok(Math.abs(computeThroughputMbitS(16 * 1024 * 1024, 1342) - 100) < 0.2);
  assert.equal(computeThroughputMibS(0, 1000), null);
  assert.equal(computeThroughputMibS(64, 0), null);
}

/* ZNC2 wire encoding/decoding */
{
  const config = encodeZnc2Config({});
  assert.equal(config.length, 68);
  assert.equal(readU64Le(config, 0), 4n);
  assert.equal(Buffer.from(config.subarray(8, 12)).toString("ascii"), "ZNC2");
  assert.equal(Number(readU64Le(config, 12)), 1);
  assert.equal(Number(readU64Le(config, 20)), 1);
  assert.equal(Number(readU64Le(config, 28)), 1024 * 1024);
  assert.equal(Number(readU64Le(config, 36)), 16 * 1024 * 1024);
  assert.equal(Number(readU64Le(config, 44)), 1024);
  assert.equal(Number(readU64Le(config, 52)), 8);
  assert.equal(Number(readU64Le(config, 60)), 8);
  const linkReq = encodeZnc2LinkRequest();
  assert.deepEqual([...linkReq], [1, 0, 0, 0, 0, 0, 0, 0]);
  const rxReq = encodeZnc2RxRequest(1234, 0);
  assert.equal(rxReq.length, 16);
  assert.equal(readU64Le(rxReq, 0), 3n);
  assert.equal(readU64Le(rxReq, 8), 1234n);
  const rxWait = encodeZnc2RxRequest(1234, 50);
  assert.equal(rxWait.length, 24);
  assert.equal(readU64Le(rxWait, 16), 50n);
  assert.equal(encodeZnc2StatsRequest().length, 8);
  assert.equal(readU64Le(encodeZnc2StatsRequest(), 0), 4n);

  const frameA = deterministicUint8(32, 1);
  const frameB = deterministicUint8(20, 2);
  const batch = encodeZnc2Batch([frameA, frameB]);
  assert.equal(batch.length, 8 + 32 + 8 + 20);
  const parsed = parseZnc2Batch(batch);
  assert.equal(parsed.length, 2);
  assert.deepEqual([...parsed[0]], [...frameA]);
  assert.deepEqual([...parsed[1]], [...frameB]);
  const txReq = encodeZnc2TxRequest([frameA, frameB]);
  assert.equal(readU64Le(txReq, 0), 2n);
  assert.equal(readU64Le(txReq, 8), BigInt(batch.length));
  assert.deepEqual([...txReq.subarray(16)], [...batch]);
  const txFromBatch = encodeZnc2TxRequest({ batch });
  assert.deepEqual([...txFromBatch], [...txReq]);

  const linkReply = new Uint8Array(40);
  writeU64(linkReply, 0, 0);
  writeU64(linkReply, 8, 1);
  writeU64(linkReply, 16, 1048562);
  writeU64(linkReply, 24, 0x020000000000000b);
  writeU64(linkReply, 32, 0);
  const decodedLink = decodeZnc2LinkReply(linkReply);
  assert.equal(decodedLink.ok, true);
  assert.equal(decodedLink.link.up, true);
  assert.equal(decodedLink.link.mtu, 1048562n);
  assert.equal(decodedLink.status, 0);
  const badLink = decodeZnc2LinkReply(Uint8Array.of(7));
  assert.equal(badLink.ok, false);
  assert.equal(badLink.status, 7);

  const txReply = new Uint8Array(16);
  writeU64(txReply, 0, 0);
  writeU64(txReply, 8, 2);
  assert.deepEqual({ ...decodeZnc2TxReply(txReply), sent: Number(decodeZnc2TxReply(txReply).sent) }, { ok: true, status: 0, sent: 2 });
  assert.equal(decodeZnc2TxReply(Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)).status, 1);

  const rxReply = new Uint8Array(16 + batch.length);
  writeU64(rxReply, 0, 0);
  writeU64(rxReply, 8, batch.length);
  rxReply.set(batch, 16);
  const decodedRx = decodeZnc2RxReply(rxReply);
  assert.equal(decodedRx.ok, true);
  assert.equal(decodedRx.frames.length, 2);
  assert.deepEqual([...decodedRx.frames[1]], [...frameB]);
  const again = new Uint8Array(8);
  writeU64(again, 0, 7);
  const decodedAgain = decodeZnc2RxReply(again);
  assert.equal(decodedAgain.ok, false);
  assert.equal(decodedAgain.status, 7);

  const statsReply = new Uint8Array(40);
  writeU64(statsReply, 0, 0);
  writeU64(statsReply, 8, 10);
  writeU64(statsReply, 16, 20);
  writeU64(statsReply, 24, 0);
  writeU64(statsReply, 32, 1);
  const stats = decodeZnc2StatsReply(statsReply);
  assert.equal(stats.ok, true);
  assert.equal(stats.txFrames, 10n);
  assert.equal(stats.rxFrames, 20n);
  assert.equal(stats.dropped, 0n);
  assert.equal(stats.backlog, 1n);

  const frame = makeDeterministicFrame(1024, { seed: 0x5a });
  assert.equal(frame.length, 1024);
  assert.deepEqual([...frame.subarray(0, 6)], [0x02, 0, 0, 0, 0, 0x22]);
  assert.deepEqual([...frame.subarray(6, 12)], [0x02, 0, 0, 0, 0, 0x11]);
  assert.equal(frame[12], 0x88);
  assert.equal(frame[13], 0xb5);
  assert.notEqual(frame[14], 0);
  assert.equal(frame[100], deterministicPayloadByte(86, 0x5a));
  assert.equal(crypto.createHash("sha256").update(frame).digest("hex").length, 64);
  assert.equal(makeDeterministicFrame(1048576, { seed: 0x5a }).length, 1048576);
  assert.throws(() => makeDeterministicFrame(13), />= 14|>=14/);
}

/* virtual link scheduler, BDP, stop-and-wait detector */
{
  assert.equal(serializationMsForBytes(12500, 100), 1);
  assert.ok(Math.abs(serializationMsForBytes(1460, 100) - 0.1168) < 1e-9);
  const link = createVirtualLinkState({ rttMs: 20, linkMbit: 100, loss: 0 });
  assert.equal(link.oneWayMs, 10);
  const first = planVirtualTransmission(link, "c2s", 12500, 0);
  assert.equal(first.startAt, 0);
  assert.equal(first.serializationMs, 1);
  assert.equal(first.endAt, 1);
  assert.equal(first.deliveryAt, 11);
  const second = planVirtualTransmission(link, "c2s", 12500, 0);
  assert.equal(second.startAt, 1);
  assert.equal(second.endAt, 2);
  assert.equal(second.deliveryAt, 12);
  const reverse = planVirtualTransmission(link, "s2c", 12500, 11);
  assert.equal(reverse.startAt, 11);
  assert.equal(reverse.deliveryAt, 22);
  const lossyLink = createVirtualLinkState({ rttMs: 20, linkMbit: 100, loss: 0 });
  const dropped = planVirtualTransmission(lossyLink, "c2s", 100, 0, { drop: true });
  assert.equal(dropped.dropped, true);
  assert.equal(lossyLink.nextFree.c2s ?? 0, 0);
  assert.equal(lossyLink.droppedFrames, 1);
  assert.throws(() => createVirtualLinkState({ rttMs: -1 }), /rttMs/);
  assert.throws(() => createVirtualLinkState({ linkMbit: 0 }), /linkMbit/);
  assert.throws(() => createVirtualLinkState({ loss: 2 }), /loss/);

  const link2 = createVirtualLinkState({ rttMs: 20, linkMbit: 100, loss: 0 });
  const tx = planVirtualTransmission(link2, "c2s", 1460, 0);
  const frames = [];
  const seqBase = 1000;
  for (let index = 0; index < 4; index += 1) {
    frames.push({ from: "client", sentAt: 0, at: tx.deliveryAt, tcp: { seq: seqBase + index * 1460, ack: 1, flags: 0x18, payloadLength: 1460 } });
  }
  frames.push({ from: "server", sentAt: 25, at: 35, tcp: { seq: 1, ack: seqBase + 4 * 1460, flags: 0x10, payloadLength: 0 } });
  const stop = computeFirstFlightStopAndWait(frames);
  assert.equal(stop.stopAndWait, false);
  assert.ok(stop.firstFlightSegments >= 2);
  const single = computeFirstFlightStopAndWait([
    { from: "client", sentAt: 0, at: 11, tcp: { seq: 5, ack: 1, flags: 0x18, payloadLength: 10 } },
    { from: "server", sentAt: 21, at: 31, tcp: { seq: 1, ack: 15, flags: 0x10, payloadLength: 0 } },
  ]);
  assert.equal(single.stopAndWait, true);

  const parsed = parseTcpFrame(Uint8Array.from({ length: 60 }, (_, i) => i));
  assert.equal(parsed, null);
}

/* NIC peer modes */
{
  const arpRequest = buildPeerArpRequest();
  const echoState = createNicPeerState("echo");
  const echoReply = nicPeerFrameReply(arpRequest, echoState);
  assert.ok(echoReply !== null);
  assert.equal(echoReply[12], 0x08);
  assert.equal(echoReply[13], 0x06);
  assert.equal(((echoReply[20] << 8) | echoReply[21]), 2);
  assert.equal(echoState.arpRequests, 1);
  assert.equal(echoState.arpReplies, 1);

  const silentState = createNicPeerState("silent");
  assert.equal(nicPeerFrameReply(arpRequest, silentState), null);
  assert.equal(silentState.arpReplies, 0);
  assert.equal(silentState.ignoredSilent, 1);

  const arpOnlyState = createNicPeerState("arp-only");
  const arpOnlyArp = nicPeerFrameReply(arpRequest, arpOnlyState);
  assert.ok(arpOnlyArp !== null);
  assert.equal(arpOnlyState.arpReplies, 1);
  const udpFrame = buildPeerUdpFrame();
  assert.equal(nicPeerFrameReply(udpFrame, arpOnlyState), null);
  assert.equal(arpOnlyState.udpEchoes, 0);
  const echoUdpState = createNicPeerState("echo");
  const echoUdp = nicPeerFrameReply(udpFrame, echoUdpState);
  assert.ok(echoUdp !== null);
  assert.equal(echoUdpState.udpEchoes, 1);
  assert.equal(echoUdp[23], 17);
  assert.equal(nicPeerFrameReply(Uint8Array.of(1, 2, 3), echoUdpState), null);
}

/* synthetic report aggregation */
{
  const cleanupOk = {
    flags: {
      debugBefore: {},
      displayBefore: {},
      debugFlagsZeroDuringRuns: true,
      debugRestored: true,
      displayRestored: true,
    },
    profilesRemoved: true,
    processesCleaned: true,
    serverPortsReleased: true,
    debugPortReleased: true,
  };
  const baseContext = (plan, runs, controlledLink) => ({
    runs,
    capability: {},
    controlledLink,
    provenance: {},
    environment: {},
    cleanup: cleanupOk,
    sessionErrors: [],
    fatalError: null,
    logs: {},
    startedAt: "2026-12-23T00:00:00.000Z",
  });
  const detection = detectControlledLinkCapability({ controlledLink: "detect" }, [repoRoot]);

  function buildSyntheticPlan(workloads, controlledLink = "detect", profile = { rounds: 1, warmup: 0, scored: 1 }) {
    return buildNetworkPlan({
      workloads,
      variants: ["new"],
      first: "new",
      rounds: profile.rounds,
      warmup: profile.warmup,
      scored: profile.scored,
      profile: "single",
      controlledLink,
      width: 1280,
      height: 900,
    });
  }

  function fullRuns(plan, makeSample, makeVerification, makeHostControl = null) {
    const runs = [];
    for (const planRun of plan.runs) {
      const run = {
        position: planRun.position,
        round: planRun.round,
        variant: planRun.variant,
        label: planRun.label,
        root: repoRoot,
        samples: [],
        verifications: [],
        hostControls: [],
        consoleErrors: [],
        cleanup: null,
        error: null,
      };
      for (const workloadId of plan.selection) {
        for (const phase of ["warmup", "scored"]) {
          const count = phase === "warmup" ? plan.warmup : plan.scored;
          for (let slot = 0; slot < count; slot += 1) {
            run.samples.push(makeSample({ workloadId, phase, slot, round: planRun.round, variant: planRun.variant }));
            if (makeHostControl !== null && workloadId === "network-internal-64mib-throughput") {
              run.hostControls.push(makeHostControl({ workloadId, phase, slot, round: planRun.round, variant: planRun.variant }));
            }
          }
        }
        run.verifications.push(makeVerification({ workloadId, round: planRun.round, variant: planRun.variant }));
      }
      runs.push(run);
    }
    return runs;
  }

  // 1MiB pass, 64MiB ratio pass, silent pass
  {
    const plan = buildSyntheticPlan("all", "detect");
    const samplesFactory = (meta) => {
      if (meta.workloadId === "network-internal-1mib-data") {
        return { status: "ok", ...meta, value: 10, dataPhaseMs: 10, traceOffClean: true };
      }
      if (meta.workloadId === "network-internal-64mib-throughput") {
        return { status: "ok", ...meta, value: 100, throughputMibS: 100, traceOffClean: true };
      }
      if (meta.workloadId === "network-rtt20-100mbit-16mib") {
        return { status: "blocked", ...meta, value: null, measured: null, maxSuccess: null, blockers: detection.blockers.map((code) => I1_NETWORK_BLOCKERS[code]), traceOffClean: null };
      }
      return { status: "ok", ...meta, value: 400, totalMs: 400, normalMs: 100, normalPromptNotFullBudget: true, traceOffClean: true };
    };
    const verificationsFactory = (meta) => {
      if (meta.workloadId === "network-internal-1mib-data") {
        return { status: "ok", ...meta, phase: "verify", slot: 0, resultSha256: "frame1sha", value: 10 };
      }
      if (meta.workloadId === "network-internal-64mib-throughput") {
        return { status: "ok", ...meta, phase: "verify", slot: 0, resultSha256: "frame64sha", hostControlOk: true, value: 100 };
      }
      if (meta.workloadId === "network-rtt20-100mbit-16mib") {
        return { status: "blocked", ...meta, phase: "verify", slot: 0, resultSha256: null, value: null };
      }
      return {
        status: "ok",
        ...meta,
        phase: "verify",
        slot: 0,
        resultSha256: "silentsha",
        traceOffClean: true,
        explicitLongWait: { reportedSeparately: true, configuredWaitMs: 1500, totalMs: 1500, thresholdApplied: false },
        silentUdpMs: 1000,
        silentMs: 400,
        normalMs: 100,
      };
    };
    const hostFactory = (meta) => ({ status: "ok", ...meta, value: 150, throughputMibS: 150, countedOnce: true });
    const runs = fullRuns(plan, samplesFactory, verificationsFactory, hostFactory);
    const report = buildNetworkReport(plan, {}, baseContext(plan, runs, detection));
    assert.equal(report.schema, "zeros.performance.i1-network-probe/1");
    assert.equal(report.workloads["network-internal-1mib-data"].targetPass, true);
    assert.equal(report.workloads["network-internal-1mib-data"].variants.new.stats.p95, 10);
    assert.equal(report.workloads["network-internal-64mib-throughput"].targetPass, true);
    assert.equal(report.workloads["network-internal-64mib-throughput"].variants.new.extra.hostControl.countedOnce, true);
    assert.ok(Math.abs(report.workloads["network-internal-64mib-throughput"].variants.new.extra.ratioOfMedianP50 - (100 / 150)) < 1e-9);
    assert.equal(report.workloads["network-internal-64mib-throughput"].variants.new.maxSuccess, 100);
    assert.equal(report.workloads["network-silent-destination"].targetPass, true);
    assert.equal(report.workloads["network-silent-destination"].variants.new.extra.explicitLongWait[0].totalMs, 1500);
    assert.equal(report.workloads["network-rtt20-100mbit-16mib"].targetPass, false);
    assert.equal(report.workloads["network-rtt20-100mbit-16mib"].blocked, true);
    assert.equal(report.workloads["network-rtt20-100mbit-16mib"].variants.new.status, "blocked");
    assert.equal(report.workloads["network-rtt20-100mbit-16mib"].variants.new.measured, null);
    assert.equal(report.workloads["network-rtt20-100mbit-16mib"].variants.new.maxSuccess, null);
    assert.equal(report.workloads["network-rtt20-100mbit-16mib"].variants.new.checks.blockedExplicitly, true);
    assert.equal(report.workloads["network-rtt20-100mbit-16mib"].variants.new.extra.measuredNull, true);
    assert.equal(report.workloads["network-rtt20-100mbit-16mib"].variants.new.extra.maxSuccessNull, true);
    assert.equal(report.evidenceChecks.allSamplesRetained, true);
    assert.equal(report.evidenceChecks.zeroFillAbsent, true);
    assert.equal(report.evidenceChecks.rttDetectBlockedExplicitly, true);
    assert.equal(report.evidenceChecks.hostControlMeasuredFor64MiB, true);
    assert.equal(report.probeOk, true);
    assert.equal(report.evidenceComplete, false);
    assert.equal(report.ok, false);

    const verification = runs[0].verifications.find(item => item.workloadId === "network-silent-destination");
    assert.ok(verification);
    delete verification.traceOffClean;
    const missingTrace = buildNetworkReport(plan, {}, baseContext(plan, runs, detection));
    assert.equal(missingTrace.evidenceChecks.traceClosed, false);
    assert.equal(missingTrace.probeOk, false);
  }

  // silent threshold failure (1000ms > 800ms) keeps positive measured/maxSuccess and fails honestly
  {
    const plan = buildSyntheticPlan("network-silent-destination", "detect");
    const samples = fullRuns(
      plan,
      (meta) => ({ status: "ok", ...meta, value: 1000, totalMs: 1000, normalMs: 120, normalPromptNotFullBudget: true, traceOffClean: true }),
      (meta) => ({ status: "ok", ...meta, phase: "verify", slot: 0, resultSha256: "sha", traceOffClean: true, explicitLongWait: { reportedSeparately: true, configuredWaitMs: 1500, totalMs: 1500, thresholdApplied: false } }),
    );
    const report = buildNetworkReport(plan, {}, baseContext(plan, samples, detection));
    const item = report.workloads["network-silent-destination"];
    assert.equal(item.targetPass, false);
    assert.equal(item.variants.new.checks.silentWithin800ms, false);
    assert.equal(item.variants.new.maxSuccess, 1000);
    assert.ok(item.reasons.some((reason) => reason.includes("800")));
  }

  // 64 MiB ratio failure and host control missing
  {
    const plan = buildSyntheticPlan("network-internal-64mib-throughput", "detect");
    const runs = fullRuns(
      plan,
      (meta) => ({ status: "ok", ...meta, value: 100, throughputMibS: 100, traceOffClean: true }),
      (meta) => ({ status: "ok", ...meta, phase: "verify", slot: 0, resultSha256: "sha64", hostControlOk: true }),
      (meta) => ({ status: "ok", ...meta, value: 300, throughputMibS: 300, countedOnce: true }),
    );
    const report = buildNetworkReport(plan, {}, baseContext(plan, runs, detection));
    const item = report.workloads["network-internal-64mib-throughput"];
    assert.equal(item.targetPass, false);
    assert.equal(item.variants.new.checks.ratioWithinThreshold, false);
    assert.ok(Math.abs(item.variants.new.extra.ratioOfMedianP50 - (100 / 300)) < 1e-9);
    assert.equal(item.variants.new.maxSuccess, 100);

    const noHost = fullRuns(
      plan,
      (meta) => ({ status: "ok", ...meta, value: 100, throughputMibS: 100, traceOffClean: true }),
      (meta) => ({ status: "ok", ...meta, phase: "verify", slot: 0, resultSha256: "sha64", hostControlOk: true }),
    );
    const reportNoHost = buildNetworkReport(plan, {}, baseContext(plan, noHost, detection));
    assert.equal(reportNoHost.workloads["network-internal-64mib-throughput"].targetPass, false);
    assert.equal(reportNoHost.workloads["network-internal-64mib-throughput"].variants.new.extra.ratioOfMedianP50, null);
  }

  // zero-fill and missing inventory are rejected honestly
  {
    const plan = buildSyntheticPlan("network-internal-1mib-data", "detect", { rounds: 1, warmup: 0, scored: 2 });
    const runs = fullRuns(
      plan,
      (meta) => ({ status: "failed", ...meta, value: 0, dataPhaseMs: 0, message: "synthetic failure" }),
      (meta) => ({ status: "ok", ...meta, phase: "verify", slot: 0, resultSha256: "sha1", value: 10 }),
    );
    runs[0].samples.pop();
    const report = buildNetworkReport(plan, {}, baseContext(plan, runs, detection));
    assert.equal(report.evidenceChecks.zeroFillAbsent, false);
    assert.ok(report.zeroFillProblems.length > 0);
    assert.equal(report.evidenceChecks.allSamplesRetained, false);
    assert.ok(report.inventoryProblems.length > 0);
    assert.equal(report.probeOk, false);
  }

  // notes and SHA256SUMS
  {
    const notes = buildNotes({
      plan: buildSyntheticPlan("all", "detect"),
      report: {
        ok: false,
        controlledLink: detection,
        evidenceChecks: { allSamplesRetained: true },
        workloads: {
          "network-rtt20-100mbit-16mib": {
            targetPass: false,
            blocked: true,
            reasons: ["blocked"],
            variants: {
              new: { status: "blocked", stats: null, maxSuccess: null, checks: {}, failure: { code: "controlled-link-impairment-unavailable" }, extra: {} },
            },
          },
        },
        cleanup: cleanupOk,
      },
    });
    for (const needle of [
      "controlled-link-impairment-unavailable",
      "window-insufficient",
      "host control",
      "SHA256SUMS",
      "network-silent-destination",
      "ping -c 1 -W 1.5",
      "15181",
      "5173 forbidden",
    ]) assert.ok(notes.includes(needle), `notes mention ${needle}`);
    assert.equal(notes.includes("\u0000"), false);

    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "i1-network-sums-"));
    try {
      fs.writeFileSync(path.join(temp, "a.txt"), "alpha\n", "utf8");
      fs.mkdirSync(path.join(temp, "sub"));
      fs.writeFileSync(path.join(temp, "sub", "b.txt"), "beta\n", "utf8");
      const files = writeSha256Sums(temp);
      assert.deepEqual(files, ["a.txt", "sub/b.txt"]);
      const sums = fs.readFileSync(path.join(temp, "SHA256SUMS"), "utf8");
      assert.match(sums, /  a\.txt\n/);
      assert.match(sums, /  sub\/b\.txt\n/);
      const hashA = crypto.createHash("sha256").update("alpha\n").digest("hex");
      assert.ok(sums.includes(`${hashA}  a.txt`));
      fs.writeFileSync(path.join(temp, "nul.txt"), Buffer.from([0x61, 0x00, 0x62]));
      assert.throws(() => writeSha256Sums(temp), /contains NUL/);
      assert.equal(pageInstallExpression().includes("\u0000"), false);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
}

/* CLI plan-only and dry-run (no ports, no servers) */
{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "i1-network-cli-"));
  try {
    const planOut = path.join(temp, "plan-only");
    const planRun = spawnSync(process.execPath, [
      script,
      `--out=${planOut}`,
      "--plan-only",
      "--workloads=network-internal-1mib-data,network-rtt20-100mbit-16mib",

      "--profile=single",
    ], { encoding: "utf8", timeout: 30000, windowsHide: true });
    assert.equal(planRun.status, 0, `plan-only exit ${String(planRun.status)}: ${planRun.stderr}`);
    const planFile = JSON.parse(fs.readFileSync(path.join(planOut, "plan.json"), "utf8"));
    assert.equal(planFile.schema, "zeros.performance.i1-network-plan/1");
    assert.deepEqual(planFile.selection, ["network-internal-1mib-data", "network-rtt20-100mbit-16mib"]);
    assert.equal(planFile.totalPlannedSamples, 2);

    const dryOut = path.join(temp, "dry-run");
    const emptyGuest = path.join(temp, "guest-root");
    fs.mkdirSync(emptyGuest);
    const dryRun = spawnSync(process.execPath, [
      script,
      `--out=${dryOut}`,
      "--dry-run",
      `--root=${repoRoot}`,

      "--profile=single",
      "--workloads=network-internal-1mib-data,network-rtt20-100mbit-16mib",
      "--controlled-link=detect",
    ], { encoding: "utf8", timeout: 30000, windowsHide: true, env: { ...process.env, ZEROS_GUEST_ROOT: emptyGuest } });
    assert.equal(dryRun.status, 1, `missing guest images must fail the preflight: ${dryRun.stderr}`);
    const dry = JSON.parse(fs.readFileSync(path.join(dryOut, "dry-run.json"), "utf8"));
    assert.equal(dry.schema, I1_NETWORK_DRY_RUN_SCHEMA);
    assert.equal(dry.note, I1_NETWORK_DRY_RUN_NOTE);
    assert.equal(dry.options.guestRoot, emptyGuest);
    assert.equal(dry.checks.guestImagesAvailable, false);
    assert.equal(dry.ok, false);
    assert.deepEqual(fs.readdirSync(emptyGuest), []);
    assert.equal(dry.controlledLink.detected.maxWindowBytes, 524288);
    assert.equal(dry.controlledLink.detected.bdpBytes, 250000);
    assert.equal(dry.controlledLink.detected.windowSufficient, true);
    assert.deepEqual(dry.blockers["network-rtt20-100mbit-16mib"].blockers, []);
    const dryBytes = fs.readFileSync(path.join(dryOut, "dry-run.json"));
    assert.equal(dryBytes.includes(0), false);
    const dryPlanBytes = fs.readFileSync(path.join(dryOut, "plan.json"));
    assert.equal(dryPlanBytes.includes(0), false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

console.log("i1-network-probe.test: all checks passed");

function deterministicUint8(length, seed) {
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) out[index] = (index * 31 + seed * 17 + 7) & 255;
  return out;
}

function writeU64(target, at, value) {
  let remaining = BigInt(value);
  for (let index = 0; index < 8; index += 1) {
    target[at + index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
}

function buildPeerArpRequest() {
  const frame = new Uint8Array(60);
  frame.fill(0xff, 0, 6);
  frame[6] = 0x02;
  frame[7] = 0x00;
  frame[8] = 0x00;
  frame[9] = 0x00;
  frame[10] = 0x00;
  frame[11] = 0x01;
  put16(frame, 12, 0x0806);
  put16(frame, 14, 1);
  put16(frame, 16, 0x0800);
  frame[18] = 6;
  frame[19] = 4;
  put16(frame, 20, 1);
  frame.set([0x02, 0, 0, 0, 0, 1], 22);
  put32(frame, 28, 0x0a000002);
  put32(frame, 38, 0x0a000001);
  return frame;
}

function buildPeerUdpFrame() {
  const payload = "netecho";
  const frame = new Uint8Array(14 + 20 + 8 + payload.length);
  frame.set([0x20, 0, 0, 0, 0, 1], 0);
  frame.set([0x02, 0, 0, 0, 0, 1], 6);
  put16(frame, 12, 0x0800);
  frame[14] = 0x45;
  put16(frame, 16, 20 + 8 + payload.length);
  frame[22] = 64;
  frame[23] = 17;
  put32(frame, 26, 0x0a000002);
  put32(frame, 30, 0x0a000001);
  put16(frame, 34, 49152);
  put16(frame, 36, 7);
  put16(frame, 38, 8 + payload.length);
  frame.set(Buffer.from(payload, "ascii"), 42);
  return frame;
}

function put16(bytes, at, value) {
  bytes[at] = (value >>> 8) & 255;
  bytes[at + 1] = value & 255;
}

function put32(bytes, at, value) {
  bytes[at] = (value >>> 24) & 255;
  bytes[at + 1] = (value >>> 16) & 255;
  bytes[at + 2] = (value >>> 8) & 255;
  bytes[at + 3] = value & 255;
}
