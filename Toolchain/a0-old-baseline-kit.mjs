/**
 * A0 old-machine baseline collection kit (checklist + command templates +
 * result schema validator).
 *
 * This kit does not run the old system and never invents measurements. It
 * generates a reproducible collection checklist covering ToDo-Plan section 4
 * (I1 workloads), command templates with explicit placeholders, a result
 * template whose items are all `not-collected`, and a strict validator that
 * distinguishes `not-collected` / `failed` / `collected`. Failed out-of-range
 * probes must carry the error and an optional positive `maxSuccess`; missing
 * values may never be written as 0.
 *
 * Usage:
 *   node Toolchain/a0-old-baseline-kit.mjs checklist [--out=<dir>] [--format=json|md]
 *   node Toolchain/a0-old-baseline-kit.mjs commands [--out=<file>]
 *   node Toolchain/a0-old-baseline-kit.mjs result-template [--out=<file>]
 *   node Toolchain/a0-old-baseline-kit.mjs validate --result=<file> [--require-complete]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_GATES, summarizeSamples } from "./i1-bench-lib.mjs";

export const A0_OLD_CHECKLIST_SCHEMA = "zeros.zap-rewrite.a0-old-baseline-checklist/1";
export const A0_OLD_COMMANDS_SCHEMA = "zeros.zap-rewrite.a0-old-baseline-commands/1";
export const A0_OLD_RESULT_SCHEMA = "zeros.zap-rewrite.a0-old-baseline-result/1";

export const OLD_ITEM_STATUSES = Object.freeze(["not-collected", "failed", "collected"]);
export const OLD_FAILURE_KINDS = Object.freeze([
  "timeout",
  "crash",
  "out-of-range",
  "protocol-error",
  "environment-changed",
  "missing-sample",
  "other",
]);

export const REQUIRED_HASH_FIELDS = Object.freeze([
  "inputManifestSha256",
  "oldImageSha256",
  "oldVolumeSha256",
  "harnessSha256",
  "datasetSha256",
  "timezoneDataSha256",
  "fontAssetsSha256",
]);

export const REQUIRED_VERSION_FIELDS = Object.freeze([
  "oldSystemVersion",
  "oldSystemBuildRef",
  "harnessVersion",
  "nodeVersion",
  "browserVersion",
]);

const HOT_PLAN = Object.freeze({
  profile: "hot",
  warmupPerRound: DEFAULT_GATES.warmupPerRoundMin,
  scoredPerRound: DEFAULT_GATES.scoredPerRoundMin,
  hotRounds: DEFAULT_GATES.hotRoundsMin,
});
const COLD_PLAN = Object.freeze({
  profile: "cold",
  coldStarts: DEFAULT_GATES.coldStartsMin,
});
const CONTINUOUS_PLAN = Object.freeze({
  profile: "continuous",
  warmupPerRound: DEFAULT_GATES.warmupPerRoundMin,
  scoredPerRound: DEFAULT_GATES.scoredPerRoundMin,
  hotRounds: DEFAULT_GATES.hotRoundsMin,
  continuousEvents: DEFAULT_GATES.continuousEventsMin,
});
const COMPARISON_PLAN = Object.freeze({
  profile: "comparison",
  warmupPerRound: DEFAULT_GATES.warmupPerRoundMin,
  scoredPerRound: DEFAULT_GATES.scoredPerRoundMin,
  hotRounds: DEFAULT_GATES.hotRoundsMin,
  coldStarts: DEFAULT_GATES.coldStartsMin,
  continuousEvents: DEFAULT_GATES.continuousEventsMin,
  alternation: "old/new alternating order",
});
const VERIFICATION_PLAN = Object.freeze({
  profile: "verification",
  note: "Check result hash, exit code, stderr, write persistence, dropped frames and event completeness before scoring timing.",
});
const SOAK_PLAN = Object.freeze({
  profile: "soak",
  durationSeconds: 3600,
  requiresExplicitApproval: true,
});

function checklistItem(value) {
  return {
    id: value.id,
    area: value.area,
    title: value.title,
    metric: value.metric,
    unit: value.unit,
    load: value.load,
    samplePlan: value.samplePlan,
    target: value.target ?? null,
    collectionMethod: value.collectionMethod ?? "external-shared-timer",
    probeRequirement:
      value.probeRequirement ??
      "Probe old-system support first; if unsupported, use external common timing points from host key arrival to actual prompt presentation.",
    decisiveGain: value.decisiveGain ?? false,
    longRunning: value.longRunning ?? false,
    notes: value.notes ?? "",
  };
}

function buildItems() {
  const decisiveTarget = {
    p50SpeedupRatioMin: 3,
    geometricMeanAcrossEightMin: 3,
    atLeastTwoRealCommandsSpeedupMin: 5,
    otherPublicWorkloadsP95RegressionMax: 0.1,
    unsupportedItems: "capacity evidence with a fixed comparable subset of at least 5 items; missing baseline must be collected before acceptance",
  };
  const commandTarget = { p95MaxMs: 500, maxMs: 1000 };
  return [
    checklistItem({
      id: "contract-correctness-precheck",
      area: "i1-method",
      title: "Per-workload correctness precheck before timing: result hash, exit code, stderr, persistence, dropped frames, event completeness",
      metric: "correctness",
      unit: "boolean",
      load: {
        fields: [
          "resultSha256",
          "exitCode",
          "stderr",
          "writePersistence",
          "droppedFrames",
          "eventCompleteness",
        ],
      },
      samplePlan: VERIFICATION_PLAN,
      collectionMethod: "external-shared-timer-or-old-probe",
    }),
    checklistItem({
      id: "contract-hot-sample-gates",
      area: "i1-method",
      title: "Hot-state sampling contract: old/new alternating, >=5 hot rounds, warmup>=5 and scored>=30 per round, retain all samples, nearest-rank p50/p95/p99/max and per-round medians",
      metric: "samples",
      unit: "count",
      load: {
        gates: { ...DEFAULT_GATES },
        alternation: "old/new alternating order",
        reportPerRoundMedian: true,
        reportOverallQuantiles: ["p50", "p95", "p99", "max"],
      },
      samplePlan: COMPARISON_PLAN,
    }),
    checklistItem({
      id: "contract-cold-start",
      area: "i1-method",
      title: "Cold start independent runs >=10",
      metric: "duration-ms",
      unit: "ms",
      load: { starts: DEFAULT_GATES.coldStartsMin, state: "cold" },
      samplePlan: COLD_PLAN,
    }),
    checklistItem({
      id: "contract-continuous-events",
      area: "i1-method",
      title: "Continuous input/frame stream >=1000 events without silent drops",
      metric: "events",
      unit: "events",
      load: { events: DEFAULT_GATES.continuousEventsMin },
      samplePlan: CONTINUOUS_PLAN,
    }),
    checklistItem({
      id: "old-limit-boundary-probe",
      area: "i1-method",
      title: "Old-system out-of-range boundary probe: record failure error and highest successful value; never record zero throughput to create a fake ratio",
      metric: "max-success",
      unit: "mixed",
      load: {
        probe: "increase workload size/limit until old system fails; record failure and maxSuccess with its own load/unit",
      },
      samplePlan: VERIFICATION_PLAN,
      probeRequirement: "Must actually launch the sealed old system on the same machine; this kit never fabricates a result.",
      notes: "A failed oversized case is status=failed with a non-empty failure and optional positive maxSuccess; measured must remain null.",
    }),
    checklistItem({
      id: "host-controls-same-host",
      area: "i1-host-comparison",
      title: "Same-host controls: same direction/length TypedArray.set/copyWithin/fill, binary file stream, host batched GPU, empty device round trip",
      metric: "duration-ms-or-throughput",
      unit: "mixed",
      load: {
        controls: [
          "TypedArray.set",
          "TypedArray.copyWithin",
          "TypedArray.fill",
          "binary-file-stream",
          "host-batched-gpu",
          "device-empty-roundtrip",
        ],
        throughput: "effective payload bytes / wall clock; copy counted once, not read+write twice",
        speedup: "same-load old duration / new duration",
      },
      samplePlan: HOT_PLAN,
      target: {
        distinguish: ["fixed submission", "memory/copy", "queue wait", "device service", "draw", "persistence"],
        overlap: "report critical path only; do not add overlapped phases into a fake gain",
      },
    }),

    checklistItem({
      id: "cpu-empty-service-10k",
      area: "i1-cpu-ram",
      title: "Empty service and getpid: empty service 10k operations",
      metric: "duration-ms",
      unit: "ms",
      load: { service: "empty-service", operations: 10000 },
      samplePlan: HOT_PLAN,
    }),
    checklistItem({
      id: "cpu-getpid-10k",
      area: "i1-cpu-ram",
      title: "getpid 10k operations",
      metric: "duration-ms",
      unit: "ms",
      load: { service: "getpid", operations: 10000 },
      samplePlan: HOT_PLAN,
    }),
    checklistItem({
      id: "cpu-fork-exit-wait-100",
      area: "i1-cpu-ram",
      title: "fork/exit/wait 100 cycles",
      metric: "duration-ms",
      unit: "ms",
      load: { pattern: "fork/exit/wait", operations: 100 },
      samplePlan: HOT_PLAN,
    }),
    checklistItem({
      id: "cpu-move-1mib-hot",
      area: "i1-cpu-ram",
      title: "Hot RAM 1 MiB move",
      metric: "duration-ms",
      unit: "ms",
      load: { payloadBytes: 1048576, cache: "hot", direction: "ram-to-ram" },
      samplePlan: HOT_PLAN,
      target: { p95MaxMs: 2 },
    }),
    checklistItem({
      id: "cpu-copy-64mib-hot",
      area: "i1-cpu-ram",
      title: "64 MiB steady-state copy throughput vs same-host same-location batch copy",
      metric: "throughput-mib-s",
      unit: "MiB/s",
      load: {
        payloadBytes: 67108864,
        cache: "hot",
        comparison: "same-host same-location batch copy",
        throughputBasis: "effective payload bytes / wall clock, copy counted once",
      },
      samplePlan: HOT_PLAN,
      target: { hostControlRatioMin: 0.5 },
    }),
    checklistItem({
      id: "cpu-pipe-1mib",
      area: "i1-cpu-ram",
      title: "1 MiB pipe transfer",
      metric: "duration-ms",
      unit: "ms",
      load: { payloadBytes: 1048576, path: "pipe" },
      samplePlan: HOT_PLAN,
      target: { p95MaxMs: 10 },
    }),
    checklistItem({
      id: "cpu-long-service-1m",
      area: "i1-cpu-ram",
      title: "Long run 1M services (plus any existing larger load)",
      metric: "duration-ms",
      unit: "ms",
      load: { service: "long-run", operations: 1000000 },
      samplePlan: HOT_PLAN,
    }),
    checklistItem({
      id: "cpu-long-fork-10k",
      area: "i1-cpu-ram",
      title: "Long run 10k fork/exit/wait",
      metric: "duration-ms",
      unit: "ms",
      load: { pattern: "fork/exit/wait", operations: 10000 },
      samplePlan: HOT_PLAN,
    }),
    checklistItem({
      id: "cpu-mixed-1gib-sched",
      area: "i1-cpu-ram",
      title: "Mixed 1 GiB continuous operations, timers and foreground input; high-priority ready-to-scheduled p99 and no infinite core hogging",
      metric: "scheduling-latency-ms",
      unit: "ms",
      load: {
        payloadBytes: 1073741824,
        mix: ["continuous operations", "timers", "foreground input"],
        hostFreeze: "report separately and retain end-to-end timing",
      },
      samplePlan: CONTINUOUS_PLAN,
      target: { p99MaxMs: 5 },
    }),

    checklistItem({
      id: "storage-cp-1mib-data",
      area: "i1-storage-commands",
      title: "1 MiB cp on local NAS: data phase",
      metric: "duration-ms",
      unit: "ms",
      load: { command: "cp", payloadBytes: 1048576, phase: "data", location: "local NAS" },
      samplePlan: HOT_PLAN,
      target: { p95MaxMs: 20 },
    }),
    checklistItem({
      id: "storage-cp-1mib-e2e",
      area: "i1-storage-commands",
      title: "1 MiB cp on local NAS: open + flush + close + reap",
      metric: "duration-ms",
      unit: "ms",
      load: { command: "cp", payloadBytes: 1048576, phase: "open+flush+close+reap", location: "local NAS" },
      samplePlan: HOT_PLAN,
      target: { p95MaxMs: 100 },
    }),
    checklistItem({
      id: "storage-random-sizes",
      area: "i1-storage-commands",
      title: "Random incompressible data cold/hot read/write/bidirectional throughput at 1, 16, 64 and 512 MiB",
      metric: "throughput-mib-s",
      unit: "MiB/s",
      load: {
        pattern: "random incompressible",
        sizesMiB: [1, 16, 64, 512],
        modes: ["cold", "hot", "read", "write", "bidirectional"],
        location: "local NAS",
      },
      samplePlan: HOT_PLAN,
      notes: "512 MiB may exceed old limits; record failed item with error and maxSuccess instead of zero throughput.",
    }),
    checklistItem({
      id: "cmd-wc-1mib",
      area: "i1-storage-commands",
      title: "1 MiB wc from submission to prompt",
      metric: "submit-to-prompt-ms",
      unit: "ms",
      load: { command: "wc", args: "-l", payloadBytes: 1048576 },
      samplePlan: HOT_PLAN,
      target: commandTarget,
    }),
    checklistItem({
      id: "cmd-head-1mib",
      area: "i1-storage-commands",
      title: "1 MiB head from submission to prompt",
      metric: "submit-to-prompt-ms",
      unit: "ms",
      load: { command: "head", payloadBytes: 1048576 },
      samplePlan: HOT_PLAN,
      target: commandTarget,
    }),
    checklistItem({
      id: "cmd-file-6.3mib",
      area: "i1-storage-commands",
      title: "6.3 MiB file from submission to prompt",
      metric: "submit-to-prompt-ms",
      unit: "ms",
      load: { command: "file", payloadMiB: 6.3 },
      samplePlan: HOT_PLAN,
      target: commandTarget,
    }),
    checklistItem({
      id: "cmd-cp-1mib",
      area: "i1-storage-commands",
      title: "1 MiB cp from submission to prompt",
      metric: "submit-to-prompt-ms",
      unit: "ms",
      load: { command: "cp", payloadBytes: 1048576 },
      samplePlan: HOT_PLAN,
      target: commandTarget,
    }),
    checklistItem({
      id: "cmd-ls-1000",
      area: "i1-storage-commands",
      title: "Thousand-entry ls from submission to prompt",
      metric: "submit-to-prompt-ms",
      unit: "ms",
      load: { command: "ls", entries: 1000 },
      samplePlan: HOT_PLAN,
      target: commandTarget,
    }),
    checklistItem({
      id: "cmd-cat-controlled-short",
      area: "i1-storage-commands",
      title: "Controlled short cat with complete printing from submission to prompt",
      metric: "submit-to-prompt-ms",
      unit: "ms",
      load: { command: "cat", output: "controlled short output fully printed" },
      samplePlan: HOT_PLAN,
      target: commandTarget,
    }),
    checklistItem({
      id: "cmd-interactive-short",
      area: "i1-storage-commands",
      title: "Normal answerable interactive commands, directories, reads and controlled network samples under 1 s; explicit sleep/long stream/big task report first real result, progress and total completion",
      metric: "duration-ms",
      unit: "ms",
      load: {
        samples: ["normal interactive command", "directory query", "file read", "controlled network sample"],
        explicitLongRuns: "measure first real result, progress and total completion; never substitute first byte for completion",
      },
      samplePlan: HOT_PLAN,
      target: { maxMs: 1000 },
    }),

    checklistItem({
      id: "network-internal-1mib-data",
      area: "i1-network",
      title: "1 MiB internal-link data phase",
      metric: "duration-ms",
      unit: "ms",
      load: { payloadBytes: 1048576, phase: "data", route: "internal link" },
      samplePlan: HOT_PLAN,
      target: { p95MaxMs: 20 },
      probeRequirement: "Use old-system support probe or external shared timing points; record dropped frames/event completeness before timing.",
    }),
    checklistItem({
      id: "network-internal-64mib-throughput",
      area: "i1-network",
      title: "64 MiB steady-state internal-link throughput vs same-host binary transfer",
      metric: "throughput-mib-s",
      unit: "MiB/s",
      load: { payloadMiB: 64, route: "internal link", comparison: "same-host binary transfer" },
      samplePlan: HOT_PLAN,
      target: { hostControlRatioMin: 0.5 },
    }),
    checklistItem({
      id: "network-rtt20-100mbit-16mib",
      area: "i1-network",
      title: "16 MiB over 20 ms RTT, no loss, sufficient window and controlled 100 Mbit/s link",
      metric: "throughput-mbit-s",
      unit: "Mbit/s",
      load: { payloadMiB: 16, rttMs: 20, loss: 0, linkMbit: 100, window: "sufficient" },
      samplePlan: HOT_PLAN,
      target: { minEffectiveMbit: 70, forbidPerSegmentStopAndWait: true },
    }),
    checklistItem({
      id: "network-silent-destination",
      area: "i1-network",
      title: "Silent destination interactive request total deadline <=800 ms; normal target must not sleep full budget; explicit long connection wait reported separately",
      metric: "duration-ms",
      unit: "ms",
      load: {
        request: "interactive request to silent destination",
        deadlineMs: 800,
        normalTarget: "must respond without sleeping full budget",
        longConnection: "separate explicit wait semantics",
      },
      samplePlan: HOT_PLAN,
      target: { maxMs: 800 },
    }),

    checklistItem({
      id: "gfx-2k-60hz-mixed-60s",
      area: "i1-graphics-input",
      title: "60 Hz foreground 2K mixed scroll/input/window for 60 s; compositor feedback interval and dropped frames",
      metric: "frame-feedback-interval-ms",
      unit: "ms",
      load: {
        width: 2560,
        height: 1440,
        refreshHz: 60,
        durationSeconds: 60,
        foreground: true,
        mix: ["scroll", "input", "window"],
      },
      samplePlan: CONTINUOUS_PLAN,
      target: { p95MaxMs: 20, droppedFrameRateMax: 0.01 },
      probeRequirement: "Old system may lack internal probe; use external common timing points for feedback/presentation and record dropped frames.",
      notes: "Report draw command count, uploads, readbacks, texture residency peak, GPU time, submission and feedback; rAF callback is not proof of actual presentation.",
    }),
    checklistItem({
      id: "gfx-2k-triple-30fps-60s",
      area: "i1-graphics-input",
      title: "2K triple-buffer actual drawing for 60 s >=30 fps; report 120 Hz separately if supported",
      metric: "fps",
      unit: "fps",
      load: { width: 2560, height: 1440, tripleBuffering: true, durationSeconds: 60, highRefreshReportHz: 120 },
      samplePlan: CONTINUOUS_PLAN,
      target: { minFps: 30, highRefreshHz: 120 },
    }),
    checklistItem({
      id: "input-latency-glyph",
      area: "i1-graphics-input",
      title: "Input to first correct glyph feedback latency with >=1000 continuous input events",
      metric: "duration-ms",
      unit: "ms",
      load: { path: "host key to first correct glyph", events: 1000, immediateProcessing: true },
      samplePlan: CONTINUOUS_PLAN,
      target: { p95MaxMs: 33, p99MaxMs: 50, maxMs: 1000 },
    }),
    checklistItem({
      id: "gfx-local-update-readback",
      area: "i1-graphics-input",
      title: "Local update has no full-frame readback; pixel acceptance performs explicit independent readback",
      metric: "verification",
      unit: "boolean",
      load: { check: "local update readback path and explicit pixel acceptance readback" },
      samplePlan: VERIFICATION_PLAN,
    }),

    checklistItem({
      id: "scaling-cores-1-4-7",
      area: "i1-scaling-stability",
      title: "1/4/7 cores identical short runs; 7/1 average >=3x, per-round speedup max/min <=3; 5x and six-of-seven stretch targets",
      metric: "scaling-ratio",
      unit: "ratio",
      load: { cores: [1, 4, 7], load: "identical short run", alternation: "round-by-round order recorded" },
      samplePlan: HOT_PLAN,
      target: {
        averageRatio7To1Min: 3,
        perRoundSpeedupMaxOverMinMax: 3,
        stretchTargets: ["5x average", "6 of 7 rounds pass"],
      },
    }),
    checklistItem({
      id: "scaling-16-absolute",
      area: "i1-scaling-stability",
      title: "16 cores absolute throughput reporting",
      metric: "throughput",
      unit: "measured",
      load: { cores: 16, report: "absolute throughput" },
      samplePlan: HOT_PLAN,
    }),
    checklistItem({
      id: "stress-mixed-60min",
      area: "i1-scaling-stability",
      title: "Mixed stress >=60 minutes; after drain live handles/timers/leases/queue credits/GPU resources return to baseline, caches bounded",
      metric: "resource-baseline",
      unit: "verification",
      load: {
        durationSeconds: 3600,
        mixed: true,
        drainCheck: "live handles, timers, leases, queue credits, GPU resources return to baseline; caches bounded; explain any added residency",
      },
      samplePlan: SOAK_PLAN,
      longRunning: true,
      collectionMethod: "external-shared-timer",
      probeRequirement: "Do not run in daily/merge gate; explicitly ask the user before running at Release.",
      notes: "Not a daily gate. Run only after all implementation is complete and before Release after explicit user approval.",
    }),

    checklistItem({
      id: "decisive-move-1mib",
      area: "i1-decisive-gains",
      title: "Decisive gain: 1 MiB move p50 speedup vs old system",
      metric: "p50-speedup-ratio",
      unit: "ratio",
      load: { workload: "1 MiB move", oldMachineSupported: "probe; if unsupported use capacity evidence" },
      samplePlan: HOT_PLAN,
      target: decisiveTarget,
      decisiveGain: true,
    }),
    checklistItem({
      id: "decisive-cp-1mib",
      area: "i1-decisive-gains",
      title: "Decisive gain: 1 MiB cp p50 speedup vs old system (real command)",
      metric: "p50-speedup-ratio",
      unit: "ratio",
      load: { workload: "1 MiB cp", realCommand: true },
      samplePlan: HOT_PLAN,
      target: decisiveTarget,
      decisiveGain: true,
    }),
    checklistItem({
      id: "decisive-wc-1mib",
      area: "i1-decisive-gains",
      title: "Decisive gain: 1 MiB wc p50 speedup vs old system (real command)",
      metric: "p50-speedup-ratio",
      unit: "ratio",
      load: { workload: "1 MiB wc", realCommand: true },
      samplePlan: HOT_PLAN,
      target: decisiveTarget,
      decisiveGain: true,
    }),
    checklistItem({
      id: "decisive-head-1mib",
      area: "i1-decisive-gains",
      title: "Decisive gain: 1 MiB head p50 speedup vs old system (real command)",
      metric: "p50-speedup-ratio",
      unit: "ratio",
      load: { workload: "1 MiB head", realCommand: true },
      samplePlan: HOT_PLAN,
      target: decisiveTarget,
      decisiveGain: true,
    }),
    checklistItem({
      id: "decisive-file-6.3mib",
      area: "i1-decisive-gains",
      title: "Decisive gain: 6.3 MiB file p50 speedup vs old system (real command)",
      metric: "p50-speedup-ratio",
      unit: "ratio",
      load: { workload: "6.3 MiB file", realCommand: true },
      samplePlan: HOT_PLAN,
      target: decisiveTarget,
      decisiveGain: true,
    }),
    checklistItem({
      id: "decisive-ls-1000",
      area: "i1-decisive-gains",
      title: "Decisive gain: 1000-entry ls p50 speedup vs old system (real command)",
      metric: "p50-speedup-ratio",
      unit: "ratio",
      load: { workload: "1000-entry ls", realCommand: true },
      samplePlan: HOT_PLAN,
      target: decisiveTarget,
      decisiveGain: true,
    }),
    checklistItem({
      id: "decisive-loopback-transfer",
      area: "i1-decisive-gains",
      title: "Decisive gain: controlled loopback transfer p50 speedup vs old system",
      metric: "p50-speedup-ratio",
      unit: "ratio",
      load: { workload: "controlled loopback transfer" },
      samplePlan: HOT_PLAN,
      target: decisiveTarget,
      decisiveGain: true,
    }),
    checklistItem({
      id: "decisive-2k-scroll",
      area: "i1-decisive-gains",
      title: "Decisive gain: 2K scroll p50 speedup vs old system",
      metric: "p50-speedup-ratio",
      unit: "ratio",
      load: { workload: "2K scroll" },
      samplePlan: HOT_PLAN,
      target: decisiveTarget,
      decisiveGain: true,
    }),
  ];
}

export function createChecklist() {
  const items = buildItems();
  return {
    schema: A0_OLD_CHECKLIST_SCHEMA,
    generatedBy: "Toolchain/a0-old-baseline-kit.mjs",
    authority: "Checklist and templates only; no old-system measurements are present in this file.",
    note:
      "Collect fresh baseline samples by actually launching the sealed old system on the same machine. Historical 2026-12-13 clues below are location clues only and must never populate result items.",
    fixedRunConditions: {
      sameMachineAsNew: true,
      ports: { preview: 5181, nas: 8765, forbiddenPreviewPort: 5173 },
      singleNasInstance: true,
      traceOffForScoring: true,
      traceOnAttributionSeparate: true,
      browserForeground: true,
      cleanTemporaryBrowserProfile: true,
      evidenceRoot: "$ZEROS_DEV_ROOT/Debug/ZAP-Rewrite/<build>/<run>/ or <repo>/dev/Debug/ZAP-Rewrite/<build>/<run>/",
    },
    sampleGates: { ...DEFAULT_GATES },
    provenanceRequirements: {
      requiredHashes: [...REQUIRED_HASH_FIELDS],
      requiredEnvironmentFields: [
        "fingerprintSha256",
        "host.platform",
        "host.arch",
        "host.cpuModel",
        "host.physicalCores",
        "host.logicalCores",
        "host.ramBytes",
        "host.osVersion",
        "host.gpuModel",
        "host.gpuDriverVersion",
        "host.displayRefreshHz",
        "runConditions.powerMode",
        "runConditions.backgroundLoad",
        "runConditions.foregroundBrowser",
        "runConditions.trace",
        "runConditions.cacheState",
        "runConditions.singleNasInstance",
        "runConditions.previewPort",
        "runConditions.nasPort",
      ],
      requiredVersionFields: [...REQUIRED_VERSION_FIELDS],
      requiredSeeds: "non-empty array of {name, value}; same deterministic seeds as new-system run",
      requiredTimezone: "non-empty timezone identifier/hash recorded in provenance.timezone",
    },
    decisiveGains: {
      items: items.filter((item) => item.decisiveGain).map((item) => item.id),
      target: {
        geometricMeanP50SpeedupMin: 3,
        atLeastTwoRealCommandsSpeedupMin: 5,
        otherPublicWorkloadsP95RegressionMax: 0.1,
        unsupportedOldItems:
          "capacity evidence with fixed comparable subset of at least 5 items; missing baseline must be collected before acceptance",
      },
    },
    historicalClues: [
      {
        id: "clues-2026-12-13",
        source: "ToDo-Plan.md A0 line 29 status note (2026-12-13)",
        capturedDate: "2026-12-13",
        authoritative: false,
        workloads: [
          { workload: "1 MiB wc -l", approxSeconds: 2.0 },
          { workload: "1 MiB head", approxSeconds: 1.7 },
          { workload: "6.3 MiB file", approxSeconds: 1.8 },
        ],
        note: "Location clues only. Not a substitute for the fresh old-system baseline; do not copy into result samples.",
      },
    ],
    items,
  };
}

export function createResultTemplate(checklist = createChecklist()) {
  const items = {};
  for (const item of checklist.items) {
    items[item.id] = {
      itemId: item.id,
      status: "not-collected",
      reason: null,
      failure: null,
      maxSuccess: null,
      measured: null,
    };
  }
  return {
    schema: A0_OLD_RESULT_SCHEMA,
    resultId: null,
    capturedAt: null,
    provenance: {
      hashes: Object.fromEntries(REQUIRED_HASH_FIELDS.map((field) => [field, null])),
      environment: {
        fingerprintSha256: null,
        host: {
          platform: null,
          arch: null,
          cpuModel: null,
          physicalCores: null,
          logicalCores: null,
          ramBytes: null,
          osVersion: null,
          gpuModel: null,
          gpuDriverVersion: null,
          displayRefreshHz: null,
        },
        runConditions: {
          powerMode: null,
          backgroundLoad: null,
          foregroundBrowser: null,
          trace: null,
          cacheState: null,
          singleNasInstance: null,
          previewPort: null,
          nasPort: null,
        },
      },
      versions: Object.fromEntries(REQUIRED_VERSION_FIELDS.map((field) => [field, null])),
      seeds: [{ name: "primary", value: null }],
      timezone: null,
    },
    items,
    notes: "",
  };
}

export function createCommandTemplates() {
  return {
    schema: A0_OLD_COMMANDS_SCHEMA,
    generatedBy: "Toolchain/a0-old-baseline-kit.mjs",
    note:
      "Command templates only. Replace <...> placeholders with actual sealed old-system paths/commands. Do not substitute the new implementation as the old baseline and do not paste historical clues as measurements.",
    steps: [
      {
        id: "generate-kit",
        purpose: "Write immutable checklist, command templates and a not-collected result template under the run evidence directory.",
        shell: "powershell",
        command: "node Toolchain/a0-old-baseline-kit.mjs checklist --out=<EVIDENCE_DIR>",
        notes: "Exit 0 only writes templates; it does not collect measurements.",
      },
      {
        id: "preflight-hashes",
        purpose: "Hash sealed old image/volume and current input manifest before launching anything.",
        shell: "powershell",
        command: [
          "Get-FileHash -Algorithm SHA256 -LiteralPath '<OLD_IMAGE_PATH>'",
          "node Toolchain/a0-manifest.mjs --out <EVIDENCE_DIR>/input-manifest --no-seal",
          "Get-FileHash -Algorithm SHA256 -LiteralPath '<OLD_VOLUME_MANIFEST_OR_ARCHIVE>'",
        ].join("; "),
        notes: "Record oldImageSha256, oldVolumeSha256 and inputManifestSha256 in the result provenance; compare against the sealed manifest.",
      },
      {
        id: "record-host",
        purpose: "Record host CPU, RAM, OS, GPU/driver, power mode, background load and display refresh.",
        shell: "powershell",
        command:
          "Get-CimInstance Win32_Processor,Win32_OperatingSystem,Win32_VideoController,Win32_ComputerSystem | Select-Object Name,NumberOfCores,NumberOfLogicalProcessors,TotalPhysicalMemory,Caption,Version,DriverVersion,CurrentHorizontalResolution,CurrentVerticalResolution,CurrentRefreshRate | ConvertTo-Json -Depth 4",
        notes: "Fill provenance.environment.host/runConditions; fingerprintSha256 is a 64-hex SHA-256 identity for the recorded environment.",
      },
      {
        id: "record-seeds-timezone-fonts-dataset",
        purpose: "Record seeds, timezone/font/NAS dataset hashes from the input manifest and confirm same seeds for old/new.",
        shell: "powershell",
        command:
          "Get-Content <EVIDENCE_DIR>/input-manifest/inputs.json | Select-String -Pattern 'seeds|timezone|fonts|nasDataset' -Context 0,4",
        notes: "Populate provenance.seeds, provenance.timezone and the required provenance.hashes fields.",
      },
      {
        id: "launch-old-system",
        purpose: "Launch the sealed old system on the same machine using the approved old-image entry point; do not launch the new build.",
        shell: "powershell",
        command: "<OLD_SYSTEM_LAUNCH_COMMAND_FROM_SEALED_ARTIFACT>",
        notes: "Use preview port 5181 and single NAS instance on port 8765; keep browser foreground, trace off for scoring, clean temporary profile after run; never use preview port 5173.",
      },
      {
        id: "collect-hot-alternating",
        purpose: "Collect hot-state samples with old/new alternating order: >=5 hot rounds, warmup>=5 and scored>=30 per round, retaining all raw samples.",
        shell: "powershell",
        command:
          "node <OLD_CAPTURE_HARNESS> --image=<SEALED_OLD_IMAGE_OR_VOLUME> --port=5181 --nas=8765 --mode=hot --warmup=5 --scored=30 --rounds=5 --alternation=old/new --out=<EVIDENCE_DIR>/hot",
        notes: "Record every raw sample; missing/timeout/crash/environment-change fails the item instead of being dropped or zeroed.",
      },
      {
        id: "collect-cold-starts",
        purpose: "Collect >=10 independent cold starts.",
        shell: "powershell",
        command:
          "node <OLD_CAPTURE_HARNESS> --image=<SEALED_OLD_IMAGE_OR_VOLUME> --port=5181 --nas=8765 --mode=cold --starts=10 --out=<EVIDENCE_DIR>/cold",
        notes: "Each start is a separate sample; keep failures explicit.",
      },
      {
        id: "collect-continuous",
        purpose: "Collect >=1000 continuous input/frame events for latency and display runs.",
        shell: "powershell",
        command:
          "node <OLD_CAPTURE_HARNESS> --image=<SEALED_OLD_IMAGE_OR_VOLUME> --port=5181 --nas=8765 --mode=continuous --events=1000 --out=<EVIDENCE_DIR>/continuous",
        notes: "Report dropped frames and event completeness before timing.",
      },
      {
        id: "record-out-of-range-failure",
        purpose: "When the old system rejects a larger workload, record the failure error and highest successful value; never write zero throughput.",
        shell: "text",
        command:
          "item.status='failed'; item.failure={kind:'out-of-range', message:'<ACTUAL_ERROR>', attemptedLoad:{...}}; item.maxSuccess={value:<POSITIVE_HIGHEST_SUCCESS>, unit:'<UNIT>', load:{...}}; item.measured=null",
        notes: "If no size succeeded, set maxSuccess=null; never invent 0.",
      },
      {
        id: "validate-result",
        purpose: "Validate the assembled old baseline result schema and completeness.",
        shell: "powershell",
        command: "node Toolchain/a0-old-baseline-kit.mjs validate --result=<EVIDENCE_DIR>/old-baseline.json --require-complete",
        notes: "Validator fails on missing items, uncollected/failed items with --require-complete, zero placeholders, non-ok samples inside collected items, or summary mismatches.",
      },
      {
        id: "hash-evidence",
        purpose: "After collection, hash all evidence files for reviewer verification.",
        shell: "powershell",
        command:
          "Get-ChildItem -LiteralPath '<EVIDENCE_DIR>' -File | Where-Object { $_.Name -ne 'SHA256SUMS' } | Sort-Object Name | ForEach-Object { '{0}  {1}' -f (Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash.ToLowerInvariant(), $_.Name } | Set-Content -Encoding ascii '<EVIDENCE_DIR>/SHA256SUMS'",
        notes: "Keep raw evidence unchanged afterwards.",
      },
    ],
  };
}

export function renderChecklistMarkdown(checklist = createChecklist()) {
  const lines = [];
  lines.push("# A0 old-machine baseline collection checklist");
  lines.push("");
  lines.push(`Schema: \`${checklist.schema}\``);
  lines.push(`Generated by: \`${checklist.generatedBy}\``);
  lines.push("");
  lines.push(`> ${checklist.note}`);
  lines.push("");
  lines.push("## Fixed run conditions");
  lines.push("");
  lines.push(`- Same machine as new run: ${String(checklist.fixedRunConditions.sameMachineAsNew)}`);
  lines.push(`- Preview port: ${String(checklist.fixedRunConditions.ports.preview)}; NAS port: ${String(checklist.fixedRunConditions.ports.nas)}; forbidden preview port: ${String(checklist.fixedRunConditions.ports.forbiddenPreviewPort)}`);
  lines.push(`- Single NAS instance: ${String(checklist.fixedRunConditions.singleNasInstance)}; trace off scoring: ${String(checklist.fixedRunConditions.traceOffForScoring)}; browser foreground: ${String(checklist.fixedRunConditions.browserForeground)}`);
  lines.push(`- Sample gates: warmup>=${String(checklist.sampleGates.warmupPerRoundMin)} per round, scored>=${String(checklist.sampleGates.scoredPerRoundMin)} per round, hot rounds>=${String(checklist.sampleGates.hotRoundsMin)}, cold starts>=${String(checklist.sampleGates.coldStartsMin)}, continuous events>=${String(checklist.sampleGates.continuousEventsMin)}`);
  lines.push("");
  lines.push("## Provenance requirements");
  lines.push("");
  lines.push(`- Hashes: ${checklist.provenanceRequirements.requiredHashes.map((name) => `\`${name}\``).join(", ")}`);
  lines.push(`- Versions: ${checklist.provenanceRequirements.requiredVersionFields.map((name) => `\`${name}\``).join(", ")}`);
  lines.push(`- Seeds: ${checklist.provenanceRequirements.requiredSeeds}`);
  lines.push(`- Timezone: ${checklist.provenanceRequirements.requiredTimezone}`);
  lines.push("");
  lines.push("## Historical clues (NOT baseline measurements)");
  lines.push("");
  for (const clue of checklist.historicalClues) {
    lines.push(`- ${clue.id}: ${clue.source}; authoritative=${String(clue.authoritative)}; ${clue.note}`);
    for (const workload of clue.workloads) {
      lines.push(`  - clue only: ${workload.workload} approx ${String(workload.approxSeconds)} s (do not copy into results)`);
    }
  }
  lines.push("");
  lines.push("## Items");
  lines.push("");
  lines.push("| ID | Area | Metric / unit | Sample plan | Target | Collection | Flags |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const item of checklist.items) {
    const targetText = item.target === null ? "-" : Object.entries(item.target)
      .filter(([, value]) => typeof value !== "object" || value === null)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join("; ");
    const planText = Object.entries(item.samplePlan)
      .filter(([key]) => key !== "profile" && key !== "note")
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(", ");
    const flags = [item.decisiveGain ? "decisive" : null, item.longRunning ? "long-running" : null].filter(Boolean).join(" ");
    lines.push(
      `| \`${item.id}\` | ${item.area} | ${item.metric} / ${item.unit} | ${item.samplePlan.profile}${planText.length > 0 ? ` (${planText})` : ""} | ${targetText.length > 0 ? targetText.replace(/\|/g, "/") : "-"} | ${item.collectionMethod} | ${flags.length > 0 ? flags : "-"} |`,
    );
  }
  lines.push("");
  lines.push("## Result statuses");
  lines.push("");
  lines.push("- `not-collected`: `measured`, `failure` and `maxSuccess` must all be `null`.");
  lines.push("- `failed`: non-empty `failure` (`kind`, `message`), `measured` is `null`, `maxSuccess` is `null` or a positive `{value, unit}` for the highest successful probe.");
  lines.push("- `collected`: `failure` and `maxSuccess` are `null`; `measured.samples` contains only `ok` positive samples and `measured.summary` matches nearest-rank p50/p95/p99/max exactly.");
  lines.push("- Missing values are never written as `0`; zero throughput is rejected as a placeholder.");
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSha256(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function sameSummary(left, right) {
  if (!isPlainObject(left) || !isPlainObject(right)) return false;
  const keys = ["count", "min", "p50", "p95", "p99", "max"];
  return keys.every((key) => left[key] === right[key]) && Object.keys(left).length === keys.length;
}

export function validateOldBaselineResult(result, options = {}) {
  const checklist = options.checklist ?? createChecklist();
  const errors = [];
  const add = (code, pathText, message) => errors.push({ code, path: pathText, message });

  if (!isPlainObject(result)) {
    add("invalid-result", "", "result must be a JSON object");
    return { ok: false, complete: false, counts: null, errors };
  }
  if (result.schema !== A0_OLD_RESULT_SCHEMA) {
    add("schema-mismatch", "schema", `schema must be ${A0_OLD_RESULT_SCHEMA}`);
  }
  if (!isNonEmptyString(result.resultId)) add("missing-field", "resultId", "resultId must be a non-empty string");
  if (!isNonEmptyString(result.capturedAt) || Number.isNaN(Date.parse(result.capturedAt)) || !result.capturedAt.includes("T")) {
    add("invalid-timestamp", "capturedAt", "capturedAt must be an ISO-8601 timestamp string");
  }

  const provenance = result.provenance;
  if (!isPlainObject(provenance)) {
    add("missing-field", "provenance", "provenance object is required");
  } else {
    const hashes = provenance.hashes;
    if (!isPlainObject(hashes)) {
      add("missing-field", "provenance.hashes", "provenance.hashes object is required");
    } else {
      for (const field of REQUIRED_HASH_FIELDS) {
        if (!isSha256(hashes[field])) {
          add("invalid-sha256", `provenance.hashes.${field}`, `${field} must be a lowercase 64-hex SHA-256`);
        }
      }
    }
    const environment = provenance.environment;
    if (!isPlainObject(environment)) {
      add("missing-field", "provenance.environment", "provenance.environment object is required");
    } else {
      if (!isSha256(environment.fingerprintSha256)) {
        add("invalid-sha256", "provenance.environment.fingerprintSha256", "fingerprintSha256 must be a lowercase 64-hex SHA-256");
      }
      const host = environment.host;
      if (!isPlainObject(host)) {
        add("missing-field", "provenance.environment.host", "host object is required");
      } else {
        for (const field of ["platform", "arch", "cpuModel", "osVersion", "gpuModel", "gpuDriverVersion"]) {
          if (!isNonEmptyString(host[field])) {
            add("missing-field", `provenance.environment.host.${field}`, `host.${field} must be a non-empty string`);
          }
        }
        for (const field of ["physicalCores", "logicalCores", "ramBytes"]) {
          if (!Number.isSafeInteger(host[field]) || host[field] <= 0) {
            add("invalid-number", `provenance.environment.host.${field}`, `host.${field} must be a positive integer`);
          }
        }
        if (Number.isSafeInteger(host.physicalCores) && Number.isSafeInteger(host.logicalCores) && host.logicalCores < host.physicalCores) {
          add("invalid-number", "provenance.environment.host.logicalCores", "logicalCores must be >= physicalCores");
        }
        if (!isPositiveFinite(host.displayRefreshHz)) {
          add("invalid-number", "provenance.environment.host.displayRefreshHz", "host.displayRefreshHz must be a finite number > 0");
        }
      }
      const run = environment.runConditions;
      if (!isPlainObject(run)) {
        add("missing-field", "provenance.environment.runConditions", "runConditions object is required");
      } else {
        for (const field of ["powerMode", "backgroundLoad"]) {
          if (!isNonEmptyString(run[field])) {
            add("missing-field", `provenance.environment.runConditions.${field}`, `runConditions.${field} must be a non-empty string`);
          }
        }
        if (run.foregroundBrowser !== true) {
          add("invalid-condition", "provenance.environment.runConditions.foregroundBrowser", "foregroundBrowser must be true");
        }
        if (run.trace !== false) {
          add("invalid-condition", "provenance.environment.runConditions.trace", "trace must be false for scoring runs");
        }
        if (!["hot", "cold", "mixed"].includes(run.cacheState)) {
          add("invalid-condition", "provenance.environment.runConditions.cacheState", "cacheState must be hot, cold or mixed");
        }
        if (run.singleNasInstance !== true) {
          add("invalid-condition", "provenance.environment.runConditions.singleNasInstance", "singleNasInstance must be true");
        }
        if (run.previewPort !== 5181) {
          add("invalid-condition", "provenance.environment.runConditions.previewPort", "previewPort must be 5181 (5173 is forbidden)");
        }
        if (run.nasPort !== 8765) {
          add("invalid-condition", "provenance.environment.runConditions.nasPort", "nasPort must be 8765");
        }
      }
    }
    const versions = provenance.versions;
    if (!isPlainObject(versions)) {
      add("missing-field", "provenance.versions", "provenance.versions object is required");
    } else {
      for (const field of REQUIRED_VERSION_FIELDS) {
        if (!isNonEmptyString(versions[field])) {
          add("missing-field", `provenance.versions.${field}`, `versions.${field} must be a non-empty string`);
        }
      }
    }
    if (!Array.isArray(provenance.seeds) || provenance.seeds.length === 0) {
      add("missing-field", "provenance.seeds", "provenance.seeds must be a non-empty array");
    } else {
      const names = new Set();
      provenance.seeds.forEach((seed, index) => {
        if (!isPlainObject(seed) || !isNonEmptyString(seed.name) || seed.value === null || seed.value === undefined || (typeof seed.value === "string" && seed.value.length === 0) || !["string", "number"].includes(typeof seed.value) || (typeof seed.value === "number" && !Number.isFinite(seed.value))) {
          add("invalid-seed", `provenance.seeds[${String(index)}]`, "each seed must be {name: non-empty string, value: non-empty string or finite number}");
        } else if (names.has(seed.name)) {
          add("duplicate-seed", `provenance.seeds[${String(index)}]`, `duplicate seed name ${seed.name}`);
        } else {
          names.add(seed.name);
        }
      });
    }
    if (!isNonEmptyString(provenance.timezone)) {
      add("missing-field", "provenance.timezone", "provenance.timezone must be a non-empty string");
    }
  }

  const counts = {
    items: checklist.items.length,
    notCollected: 0,
    failed: 0,
    failedWithMaxSuccess: 0,
    failedWithoutMaxSuccess: 0,
    collected: 0,
  };
  const items = result.items;
  if (!isPlainObject(items)) {
    add("missing-field", "items", "items object is required");
  } else {
    const expectedIds = new Set(checklist.items.map((item) => item.id));
    for (const id of Object.keys(items)) {
      if (!expectedIds.has(id)) add("unknown-item", `items.${id}`, `unknown checklist item ${id}`);
    }
    for (const checklistItemValue of checklist.items) {
      const id = checklistItemValue.id;
      const item = items[id];
      const itemPath = `items.${id}`;
      if (!isPlainObject(item)) {
        add("missing-item", itemPath, `required checklist item ${id} is missing`);
        continue;
      }
      if (item.itemId !== id) {
        add("item-id-mismatch", `${itemPath}.itemId`, `itemId must equal ${id}`);
      }
      if (!OLD_ITEM_STATUSES.includes(item.status)) {
        add("invalid-status", `${itemPath}.status`, `status must be one of ${OLD_ITEM_STATUSES.join(", ")}`);
        continue;
      }

      if (item.status === "not-collected") {
        counts.notCollected += 1;
        if (item.measured !== null) {
          add("not-collected-must-be-null", `${itemPath}.measured`, "not-collected item must have measured=null (missing values may not be written as 0 or fake data)");
        }
        if (item.failure !== null) {
          add("not-collected-must-be-null", `${itemPath}.failure`, "not-collected item must have failure=null");
        }
        if (item.maxSuccess !== null) {
          add("not-collected-must-be-null", `${itemPath}.maxSuccess`, "not-collected item must have maxSuccess=null");
        }
        if (item.reason !== null && item.reason !== undefined && typeof item.reason !== "string") {
          add("invalid-type", `${itemPath}.reason`, "reason must be a string or null");
        }
      } else if (item.status === "failed") {
        counts.failed += 1;
        if (item.measured !== null) {
          add("failed-must-not-carry-measured", `${itemPath}.measured`, "failed item must have measured=null; use maxSuccess for the highest successful probe");
        }
        const failure = item.failure;
        if (!isPlainObject(failure)) {
          add("failed-needs-error", `${itemPath}.failure`, "failed item requires a failure object with kind and message");
        } else {
          if (!OLD_FAILURE_KINDS.includes(failure.kind)) {
            add("invalid-failure-kind", `${itemPath}.failure.kind`, `failure.kind must be one of ${OLD_FAILURE_KINDS.join(", ")}`);
          }
          if (!isNonEmptyString(failure.message)) {
            add("failed-needs-error", `${itemPath}.failure.message`, "failure.message must be a non-empty string");
          }
        }
        if (item.maxSuccess === null) {
          counts.failedWithoutMaxSuccess += 1;
        } else if (!isPlainObject(item.maxSuccess)) {
          add("invalid-max-success", `${itemPath}.maxSuccess`, "maxSuccess must be null or {value, unit}");
        } else {
          if (!isPositiveFinite(item.maxSuccess.value)) {
            add("invalid-max-success", `${itemPath}.maxSuccess.value`, "maxSuccess.value must be a finite number > 0 (zero/negative is not a valid highest successful value)");
          }
          if (!isNonEmptyString(item.maxSuccess.unit)) {
            add("invalid-max-success", `${itemPath}.maxSuccess.unit`, "maxSuccess.unit must be a non-empty string");
          }
          counts.failedWithMaxSuccess += 1;
        }
      } else {
        counts.collected += 1;
        if (item.failure !== null) {
          add("collected-must-not-carry-failure", `${itemPath}.failure`, "collected item must have failure=null");
        }
        if (item.maxSuccess !== null) {
          add("collected-must-not-carry-max-success", `${itemPath}.maxSuccess`, "collected item must have maxSuccess=null; use measured samples");
        }
        const measured = item.measured;
        if (!isPlainObject(measured)) {
          add("collected-needs-measured", `${itemPath}.measured`, "collected item requires a measured object with raw samples and summary");
          continue;
        }
        if (!Array.isArray(measured.samples) || measured.samples.length === 0) {
          add("collected-needs-samples", `${itemPath}.measured.samples`, "measured.samples must be a non-empty array");
          continue;
        }
        const values = [];
        measured.samples.forEach((sample, sampleIndex) => {
          const samplePath = `${itemPath}.measured.samples[${String(sampleIndex)}]`;
          let status;
          let value;
          if (typeof sample === "number") {
            status = "ok";
            value = sample;
          } else if (isPlainObject(sample)) {
            status = sample.status;
            value = sample.value;
          } else {
            add("invalid-sample", samplePath, "sample must be a number or a status object");
            return;
          }
          if (status !== "ok") {
            add("collected-non-ok-sample", samplePath, `collected item cannot contain sample status ${JSON.stringify(status)}; mark the item failed instead of excluding samples`);
            return;
          }
          if (!isPositiveFinite(value)) {
            add("invalid-sample-value", samplePath, "collected sample value must be a finite number > 0; missing/timeout/crash are never zero");
            return;
          }
          values.push(value);
        });
        if (values.length === measured.samples.length && values.length > 0) {
          const expectedSummary = summarizeSamples(values);
          if (!isPlainObject(measured.summary)) {
            add("missing-field", `${itemPath}.measured.summary`, "measured.summary is required and must match nearest-rank stats of raw samples");
          } else if (!sameSummary(measured.summary, expectedSummary)) {
            add("summary-mismatch", `${itemPath}.measured.summary`, `measured.summary does not match nearest-rank summary of raw samples ${JSON.stringify(expectedSummary)}`);
          }
        }
        if (measured.unit !== undefined && !isNonEmptyString(measured.unit)) {
          add("invalid-type", `${itemPath}.measured.unit`, "measured.unit must be a non-empty string when present");
        }
      }
    }
  }

  const ok = errors.length === 0;
  return {
    ok,
    complete: ok && counts.notCollected === 0 && counts.failed === 0,
    counts,
    errors,
  };
}

function parseArg(argv, name) {
  const equalsPrefix = `${name}=`;
  const direct = argv.find((arg) => arg.startsWith(equalsPrefix));
  if (direct !== undefined) return direct.slice(equalsPrefix.length);
  const index = argv.indexOf(name);
  if (index >= 0 && argv[index + 1] !== undefined && !argv[index + 1].startsWith("--")) return argv[index + 1];
  return null;
}

function writeJsonOrPrint(value, outPath) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (outPath === null) {
    process.stdout.write(text);
  } else {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(path.resolve(outPath), text, "utf8");
  }
}

function printHelp() {
  process.stdout.write([
    "A0 old-machine baseline collection kit",
    "Usage:",
    "  node Toolchain/a0-old-baseline-kit.mjs checklist [--out=<dir>] [--format=json|md]",
    "  node Toolchain/a0-old-baseline-kit.mjs commands [--out=<file>]",
    "  node Toolchain/a0-old-baseline-kit.mjs result-template [--out=<file>]",
    "  node Toolchain/a0-old-baseline-kit.mjs validate --result=<file> [--require-complete]",
    "",
  ].join("\n"));
}

function main(argv) {
  const command = argv[0] ?? "help";
  const rest = argv.slice(1);
  const out = parseArg(rest, "--out");
  if (command === "checklist") {
    const checklist = createChecklist();
    const format = parseArg(rest, "--format") ?? "json";
    if (out !== null) {
      const dir = path.resolve(out);
      fs.mkdirSync(dir, { recursive: true });
      const files = {
        checklistJson: path.join(dir, "checklist.json"),
        checklistMarkdown: path.join(dir, "checklist.md"),
        commandTemplates: path.join(dir, "command-templates.json"),
        resultTemplate: path.join(dir, "result-template.json"),
      };
      fs.writeFileSync(files.checklistJson, `${JSON.stringify(checklist, null, 2)}\n`, "utf8");
      fs.writeFileSync(files.checklistMarkdown, renderChecklistMarkdown(checklist), "utf8");
      fs.writeFileSync(files.commandTemplates, `${JSON.stringify(createCommandTemplates(), null, 2)}\n`, "utf8");
      fs.writeFileSync(files.resultTemplate, `${JSON.stringify(createResultTemplate(checklist), null, 2)}\n`, "utf8");
      process.stdout.write(`${JSON.stringify({
        ok: true,
        authority: "templates-and-checklist-only",
        itemCount: checklist.items.length,
        files,
      }, null, 2)}\n`);
      return 0;
    }
    if (format === "md" || format === "markdown") {
      process.stdout.write(renderChecklistMarkdown(checklist));
    } else if (format === "json") {
      process.stdout.write(`${JSON.stringify(checklist, null, 2)}\n`);
    } else {
      process.stderr.write(`unknown format ${format}\n`);
      return 2;
    }
    return 0;
  }
  if (command === "commands") {
    const templates = createCommandTemplates();
    if (out === null) process.stdout.write(`${JSON.stringify(templates, null, 2)}\n`);
    else writeJsonOrPrint(templates, out);
    return 0;
  }
  if (command === "result-template") {
    const template = createResultTemplate();
    if (out === null) process.stdout.write(`${JSON.stringify(template, null, 2)}\n`);
    else writeJsonOrPrint(template, out);
    return 0;
  }
  if (command === "validate") {
    const resultPath = parseArg(rest, "--result");
    if (resultPath === null) {
      process.stderr.write("validate requires --result=<file>\n");
      return 2;
    }
    let result;
    try {
      result = JSON.parse(fs.readFileSync(path.resolve(resultPath), "utf8"));
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ ok: false, complete: false, counts: null, errors: [{ code: "read-error", path: resultPath, message: String(error instanceof Error ? error.message : error) }] }, null, 2)}\n`);
      return 1;
    }
    const report = validateOldBaselineResult(result);
    const requireComplete = rest.includes("--require-complete");
    const passed = report.ok && (!requireComplete || report.complete);
    process.stdout.write(`${JSON.stringify({ ...report, requireComplete, passed }, null, 2)}\n`);
    return passed ? 0 : 1;
  }
  if (command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return 0;
  }
  process.stderr.write(`unknown command ${command}\n`);
  printHelp();
  return 2;
}

const invokedPath = process.argv[1] === undefined ? null : path.resolve(process.argv[1]);
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath !== null && invokedPath.toLowerCase() === modulePath.toLowerCase()) {
  process.exitCode = main(process.argv.slice(2));
}
