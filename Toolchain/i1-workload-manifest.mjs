/**
 * I1 workload manifest (read-only contract/registry metadata).
 *
 * Structures the workload names, categories, metrics, sample plans, targets and
 * evidence requirements from `dev/Plan/ZAP-Rewrite/ToDo-Plan.md` section I1
 * (lines 91-101) for samplers, the benchmark runner and review indexes.
 *
 * This file contains NO measurements and NO pass results. Every workload's
 * thresholds are release targets that must be demonstrated by real captured
 * samples in the fixed release environment; `collectionMode: "attestation"`
 * entries are manual/verification contracts rather than timed sample plans.
 */
import { DEFAULT_GATES } from "./i1-bench-lib.mjs";

export const I1_WORKLOAD_MANIFEST_SCHEMA = "zeros.zap-rewrite.i1-workload-manifest/1";

export const I1_CATEGORIES = Object.freeze([
  "method",
  "host-controls",
  "cpu-ram",
  "storage",
  "commands",
  "network",
  "graphics-input",
  "scaling-stability",
  "decisive-gains",
]);

const BASE_EVIDENCE = Object.freeze([
  "correctness precheck: resultSha256, exitCode, stderr, writePersistence, droppedFrames, eventCompleteness",
  "retain every raw sample (no drop, no subtraction, no zero-fill)",
  "environment/build fingerprints, fixed run conditions, seeds/timezone/font/dataset hashes",
]);

const HOT_EVIDENCE = Object.freeze([
  "old/new alternating order",
  "warmup >= 5, scored >= 30 per round, hot rounds >= 5",
  "per-round medians and overall nearest-rank p50/p95/p99/max",
]);

const COLD_EVIDENCE = Object.freeze([
  "independent cold starts >= 10",
  "nearest-rank p50/p95/p99/max",
]);

const CONTINUOUS_EVIDENCE = Object.freeze([
  ...HOT_EVIDENCE,
  "continuous input/frame events >= 1000",
  "dropped frames and event completeness recorded before timing",
]);

const FIXED_CONDITIONS = Object.freeze({
  previewPort: 5181,
  nasPort: 8765,
  forbiddenPreviewPort: 5173,
  singleNasInstance: true,
  foregroundBrowser: true,
  cleanTemporaryBrowserProfile: true,
  traceOffForScoring: true,
  traceOnAttributionSeparate: true,
});

const STRESS_POLICY = Object.freeze({
  durationSeconds: 3600,
  dailyGate: false,
  mergeGate: false,
  requiresExplicitApproval: true,
  when: "only after all implementation is complete and before Release; explicitly ask the user whether to run it",
  note: "Do not include the 60-minute mixed stress run in daily/merge gates. Keep the ToDo item unchecked until it is actually completed.",
});

const DECISIVE_TARGET = Object.freeze({
  p50SpeedupMin: 3,
  geometricMeanP50SpeedupMin: 3,
  atLeastTwoRealCommandsSpeedupMin: 5,
  otherPublicWorkloadsP95RegressionMax: 0.1,
  unsupportedOldItems: Object.freeze({
    fixedComparableSubsetMin: 5,
    rule: "old-unsupported items become capacity evidence on a pre-fixed comparable subset of at least 5 items; collect any missing baseline before acceptance",
  }),
  noSilentDowngrade: true,
  targetChangeRequires: Object.freeze([
    "raw comparison",
    "physical lower bound",
    "owner approval",
  ]),
});

function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function uniqueRequirements(items) {
  const out = [];
  for (const item of items) {
    if (typeof item === "string" && item.length > 0 && !out.includes(item)) out.push(item);
  }
  return out;
}

function evidence(kind, category, extra = []) {
  const items = [...BASE_EVIDENCE, ...extra];
  if (kind === "hot") items.push(...HOT_EVIDENCE);
  else if (kind === "comparison") items.push(...HOT_EVIDENCE);
  else if (kind === "cold") items.push(...COLD_EVIDENCE);
  else if (kind === "continuous") items.push(...CONTINUOUS_EVIDENCE);
  if (category === "storage") {
    items.push("local NAS single instance on port 8765; record data phase separately from open+flush+close+reap");
  }
  if (category === "commands") {
    items.push("submit-to-prompt timer for every normal command; explicit long runs report first real result, progress and total completion (first byte is not completion)");
  }
  if (category === "network") {
    items.push("controlled link conditions (RTT/loss/window/rate) recorded; results from outside the controlled link reported separately");
  }
  if (category === "graphics-input") {
    items.push("foreground browser, clean temporary profile, trace off for scoring; draw commands, uploads, readbacks, texture residency peak, GPU time, submission and compositor feedback recorded");
    items.push("rAF callback is not proof of actual presentation/feedback");
  }
  if (category === "scaling-stability") {
    items.push("identical short-run loads with round-by-round order recorded");
  }
  if (category === "decisive-gains") {
    items.push("same-basis old/new p50 speedup; geometric mean >= 3x; at least two real commands >= 5x; other public workloads p95 regression <= 10%");
    items.push("unsupported old items use fixed comparable subset >= 5 capacity evidence; never substitute 0 throughput or silently downgrade targets");
  }
  return Object.freeze(uniqueRequirements(items));
}

function samplePlan(profile, extra = {}) {
  const plan = { profile };
  if (profile === "hot" || profile === "comparison" || profile === "continuous") {
    Object.assign(plan, {
      warmupPerRound: DEFAULT_GATES.warmupPerRoundMin,
      scoredPerRound: DEFAULT_GATES.scoredPerRoundMin,
      hotRounds: DEFAULT_GATES.hotRoundsMin,
      alternation: "old/new alternating order",
    });
  }
  if (profile === "comparison") plan.requiresBothVariants = true;
  if (profile === "continuous") plan.continuousEvents = DEFAULT_GATES.continuousEventsMin;
  if (profile === "cold") {
    plan.coldStarts = DEFAULT_GATES.coldStartsMin;
    plan.independent = true;
  }
  if (profile === "verification") {
    plan.note = "verification/attestation only; not a timed sample plan";
  }
  if (profile === "soak") {
    plan.durationSeconds = STRESS_POLICY.durationSeconds;
    plan.requiresExplicitApproval = true;
    plan.dailyGate = false;
  }
  return Object.freeze({ ...plan, ...extra });
}

function defaultPolicy() {
  return Object.freeze({
    requiresExplicitApproval: false,
    excludedFromDailyGate: false,
    notes: "",
  });
}

function makeWorkload(definition) {
  const kind = definition.kind;
  const category = definition.category;
  const collectionMode = definition.collectionMode ?? "samples";
  const sampleUnit = definition.sampleUnit ?? "ms";
  const plan = definition.samplePlan ?? samplePlan(
    kind === "cold"
      ? "cold"
      : kind === "continuous"
        ? "continuous"
        : kind === "comparison"
          ? "comparison"
          : kind === "custom"
            ? "verification"
            : "hot",
  );
  const load = definition.load ?? {};
  const throughput = definition.throughput ?? null;
  const extra = [...(definition.evidenceRequirements ?? [])];
  if (throughput !== null) {
    extra.push("throughput = effective payload bytes / wall clock; copy counts payload once, never read+write twice");
    if (definition.thresholds?.hostControlRatioMin !== undefined) {
      extra.push("compare against same-host same-location/control throughput on the same run");
    }
  }
  return Object.freeze({
    id: definition.id,
    category,
    title: definition.title,
    collectionMode,
    kind,
    metric: definition.metric,
    unit: definition.unit,
    sampleUnit,
    operation: definition.operation ?? throughput?.operation ?? null,
    load: Object.freeze({ ...load }),
    samplePlan: plan,
    thresholds: definition.thresholds === null || definition.thresholds === undefined
      ? null
      : deepFreeze(definition.thresholds),
    throughput: throughput === null ? null : deepFreeze({ ...throughput }),
    evidenceRequirements: evidence(kind, category, extra),
    planByDefault: definition.planByDefault ?? (collectionMode === "samples" && !(definition.executionPolicy?.requiresExplicitApproval === true)),
    decisiveGain: definition.decisiveGain === true,
    realCommand: definition.realCommand === true,
    longRunning: definition.longRunning === true,
    executionPolicy: Object.freeze({ ...defaultPolicy(), ...(definition.executionPolicy ?? {}) }),
    contractRefs: Object.freeze([...(definition.contractRefs ?? [])]),
  });
}

/* 2026-12-21 owner decision: human-acceptable command latency is p95 <= 500 ms (max still < 1 s). */
const commandThresholds = Object.freeze({ p95MaxMs: 500, maxMs: 1000 });

const definitions = [
  /* ------------------------------- method ------------------------------- */
  {
    id: "contract-correctness-precheck",
    category: "method",
    title: "Per-workload correctness precheck before timing: result hash, exit code, stderr, write persistence, dropped frames and event completeness",
    collectionMode: "attestation",
    kind: "custom",
    metric: "correctness",
    unit: "boolean",
    sampleUnit: "boolean",
    load: {
      fields: ["resultSha256", "exitCode", "stderr", "writePersistence", "droppedFrames", "eventCompleteness"],
    },
    samplePlan: samplePlan("verification"),
    thresholds: null,
    contractRefs: ["I1.93"],
    evidenceRequirements: [
      "compare result hash, exit code, stderr, write persistence, dropped frames and event completeness before scoring any timing",
    ],
  },
  {
    id: "contract-hot-sample-gates",
    category: "method",
    title: "Hot-state sampling contract: old/new alternating, >=5 hot rounds, warmup>=5 and scored>=30 per round, retain all samples, nearest-rank p50/p95/p99/max and per-round medians",
    collectionMode: "attestation",
    kind: "custom",
    metric: "samples",
    unit: "count",
    sampleUnit: "count",
    load: {
      gates: { ...DEFAULT_GATES },
      alternation: "old/new alternating order",
      reportPerRoundMedian: true,
      reportOverallQuantiles: ["p50", "p95", "p99", "max"],
    },
    samplePlan: samplePlan("comparison"),
    thresholds: { ...DEFAULT_GATES },
    contractRefs: ["I1.93"],
  },
  {
    id: "contract-cold-start",
    category: "method",
    title: "Cold start independent runs >=10",
    collectionMode: "samples",
    kind: "cold",
    metric: "duration-ms",
    unit: "ms",
    sampleUnit: "ms",
    load: { starts: DEFAULT_GATES.coldStartsMin, state: "cold" },
    samplePlan: samplePlan("cold"),
    thresholds: { coldStartsMin: DEFAULT_GATES.coldStartsMin },
    planByDefault: true,
    contractRefs: ["I1.93"],
  },
  {
    id: "contract-continuous-events",
    category: "method",
    title: "Continuous input/frame stream >=1000 events without silent drops",
    collectionMode: "samples",
    kind: "continuous",
    metric: "events",
    unit: "events",
    sampleUnit: "ms",
    load: { events: DEFAULT_GATES.continuousEventsMin },
    samplePlan: samplePlan("continuous"),
    thresholds: { continuousEventsMin: DEFAULT_GATES.continuousEventsMin },
    planByDefault: true,
    contractRefs: ["I1.93"],
  },
  {
    id: "old-limit-boundary-probe",
    category: "method",
    title: "Old-system out-of-range boundary probe: record the failure error and highest successful value; never record zero throughput to create a fake ratio",
    collectionMode: "attestation",
    kind: "custom",
    metric: "max-success",
    unit: "mixed",
    sampleUnit: "mixed",
    load: {
      probe: "increase workload size/limit until the old system fails; record failure and maxSuccess with its own load/unit",
    },
    samplePlan: samplePlan("verification"),
    thresholds: { maxSuccessPositiveWhenPresent: true, zeroThroughputPlaceholderAllowed: false },
    contractRefs: ["I1.101"],
    evidenceRequirements: [
      "failed oversized case is status=failed with a non-empty failure and optional positive maxSuccess; measured remains null",
      "must actually launch the sealed old system on the same machine; never fabricate a result",
    ],
  },

  /* ---------------------------- host controls ---------------------------- */
  {
    id: "host-controls-same-host",
    category: "host-controls",
    title: "Same-host controls: same direction/length TypedArray.set/copyWithin/fill, binary file stream, host batched GPU and empty device round trip",
    kind: "hot",
    metric: "duration-ms-or-throughput",
    unit: "mixed",
    sampleUnit: "ms",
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
    samplePlan: samplePlan("hot"),
    thresholds: {
      copyCountedOnce: true,
      distinguish: ["fixed submission", "memory/copy", "queue wait", "device service", "draw", "persistence"],
      overlapPolicy: "report critical path only; do not add overlapped phases into a fake gain",
    },
    planByDefault: true,
    contractRefs: ["I1.94"],
  },

  /* ------------------------------- cpu-ram ------------------------------- */
  {
    id: "cpu-empty-service-10k",
    category: "cpu-ram",
    title: "Empty service 10k operations",
    kind: "hot",
    metric: "duration-ms",
    unit: "ms",
    load: { service: "empty-service", operations: 10000 },
    samplePlan: samplePlan("hot"),
    thresholds: null,
    contractRefs: ["I1.95"],
  },
  {
    id: "cpu-getpid-10k",
    category: "cpu-ram",
    title: "getpid 10k operations",
    kind: "hot",
    metric: "duration-ms",
    unit: "ms",
    load: { service: "getpid", operations: 10000 },
    samplePlan: samplePlan("hot"),
    thresholds: null,
    contractRefs: ["I1.95"],
  },
  {
    id: "cpu-fork-exit-wait-100",
    category: "cpu-ram",
    title: "fork/exit/wait 100 cycles",
    kind: "hot",
    metric: "duration-ms",
    unit: "ms",
    load: { pattern: "fork/exit/wait", operations: 100 },
    samplePlan: samplePlan("hot"),
    thresholds: null,
    contractRefs: ["I1.95"],
  },
  {
    id: "cpu-move-1mib-hot",
    category: "cpu-ram",
    title: "Hot RAM 1 MiB move",
    kind: "hot",
    metric: "duration-ms",
    unit: "ms",
    load: { payloadBytes: 1048576, cache: "hot", direction: "ram-to-ram" },
    samplePlan: samplePlan("hot"),
    thresholds: { p95MaxMs: 2 },
    contractRefs: ["I1.95"],
  },
  {
    id: "cpu-copy-64mib-hot",
    category: "cpu-ram",
    title: "64 MiB steady-state copy throughput vs same-host same-location batch copy",
    kind: "comparison",
    metric: "throughput-mib-s",
    unit: "MiB/s",
    load: {
      payloadBytes: 67108864,
      cache: "hot",
      comparison: "same-host same-location batch copy",
      throughputBasis: "effective payload bytes / wall clock, copy counted once",
    },
    samplePlan: samplePlan("comparison"),
    thresholds: { hostControlRatioMin: 0.5 },
    throughput: {
      operation: "copy",
      payloadBytes: 67108864,
      operations: 1,
      internalLegs: ["read", "write"],
    },
    contractRefs: ["I1.95"],
  },
  {
    id: "cpu-pipe-1mib",
    category: "cpu-ram",
    title: "1 MiB pipe transfer",
    kind: "hot",
    metric: "duration-ms",
    unit: "ms",
    load: { payloadBytes: 1048576, path: "pipe" },
    samplePlan: samplePlan("hot"),
    thresholds: { p95MaxMs: 10 },
    contractRefs: ["I1.95"],
  },
  {
    id: "cpu-long-service-1m",
    category: "cpu-ram",
    title: "Long run 1M services (plus any existing larger load)",
    kind: "hot",
    metric: "duration-ms",
    unit: "ms",
    load: { service: "long-run", operations: 1000000 },
    samplePlan: samplePlan("hot"),
    thresholds: null,
    contractRefs: ["I1.95"],
  },
  {
    id: "cpu-long-fork-10k",
    category: "cpu-ram",
    title: "Long run 10k fork/exit/wait",
    kind: "hot",
    metric: "duration-ms",
    unit: "ms",
    load: { pattern: "fork/exit/wait", operations: 10000 },
    samplePlan: samplePlan("hot"),
    thresholds: null,
    contractRefs: ["I1.95"],
  },
  {
    id: "cpu-mixed-1gib-sched",
    category: "cpu-ram",
    title: "Mixed 1 GiB continuous operations, timers and foreground input; high-priority ready-to-scheduled p99 and no infinite core hogging",
    kind: "continuous",
    metric: "scheduling-latency-ms",
    unit: "ms",
    load: {
      payloadBytes: 1073741824,
      mix: ["continuous operations", "timers", "foreground input"],
      hostFreeze: "report separately and retain end-to-end timing",
    },
    samplePlan: samplePlan("continuous"),
    thresholds: { p99MaxMs: 5, noInfiniteCoreHogging: true },
    contractRefs: ["I1.95"],
  },

  /* ------------------------------- storage ------------------------------- */
  {
    id: "storage-cp-1mib-data",
    category: "storage",
    title: "1 MiB cp on local NAS: data phase",
    kind: "hot",
    metric: "duration-ms",
    unit: "ms",
    load: { command: "cp", payloadBytes: 1048576, phase: "data", location: "local NAS" },
    samplePlan: samplePlan("hot"),
    thresholds: { p95MaxMs: 20 },
    contractRefs: ["I1.96"],
  },
  {
    id: "storage-cp-1mib-e2e",
    category: "storage",
    title: "1 MiB cp on local NAS: open + flush + close + reap",
    kind: "hot",
    metric: "duration-ms",
    unit: "ms",
    load: { command: "cp", payloadBytes: 1048576, phase: "open+flush+close+reap", location: "local NAS" },
    samplePlan: samplePlan("hot"),
    thresholds: { p95MaxMs: 100 },
    contractRefs: ["I1.96"],
  },
  {
    id: "storage-random-sizes",
    category: "storage",
    title: "Random incompressible data cold/hot read/write/bidirectional throughput at 1, 16, 64 and 512 MiB",
    kind: "hot",
    metric: "throughput-mib-s",
    unit: "MiB/s",
    load: {
      pattern: "random incompressible",
      sizesMiB: [1, 16, 64, 512],
      modes: ["cold", "hot", "read", "write", "bidirectional"],
      location: "local NAS",
    },
    samplePlan: samplePlan("hot"),
    thresholds: { reportAllSizesAndModes: true, zeroThroughputPlaceholderAllowed: false },
    contractRefs: ["I1.96"],
    evidenceRequirements: [
      "512 MiB may exceed old limits; record failed item with error and positive maxSuccess instead of zero throughput",
    ],
  },

  /* ------------------------------- commands ------------------------------- */
  {
    id: "cmd-wc-1mib",
    category: "commands",
    title: "1 MiB wc from submission to prompt",
    kind: "hot",
    metric: "submit-to-prompt-ms",
    unit: "ms",
    load: { command: "wc", args: "-l", payloadBytes: 1048576 },
    samplePlan: samplePlan("hot"),
    thresholds: commandThresholds,
    contractRefs: ["I1.96"],
  },
  {
    id: "cmd-head-1mib",
    category: "commands",
    title: "1 MiB head from submission to prompt",
    kind: "hot",
    metric: "submit-to-prompt-ms",
    unit: "ms",
    load: { command: "head", payloadBytes: 1048576 },
    samplePlan: samplePlan("hot"),
    thresholds: commandThresholds,
    contractRefs: ["I1.96"],
  },
  {
    id: "cmd-file-6.3mib",
    category: "commands",
    title: "6.3 MiB file from submission to prompt",
    kind: "hot",
    metric: "submit-to-prompt-ms",
    unit: "ms",
    load: { command: "file", payloadMiB: 6.3 },
    samplePlan: samplePlan("hot"),
    thresholds: commandThresholds,
    contractRefs: ["I1.96"],
  },
  {
    id: "cmd-cp-1mib",
    category: "commands",
    title: "1 MiB cp from submission to prompt",
    kind: "hot",
    metric: "submit-to-prompt-ms",
    unit: "ms",
    load: { command: "cp", payloadBytes: 1048576 },
    samplePlan: samplePlan("hot"),
    thresholds: commandThresholds,
    contractRefs: ["I1.96"],
  },
  {
    id: "cmd-ls-1000",
    category: "commands",
    title: "Thousand-entry ls from submission to prompt",
    kind: "hot",
    metric: "submit-to-prompt-ms",
    unit: "ms",
    load: { command: "ls", entries: 1000 },
    samplePlan: samplePlan("hot"),
    thresholds: commandThresholds,
    contractRefs: ["I1.96"],
  },
  {
    id: "cmd-cat-controlled-short",
    category: "commands",
    title: "Controlled short cat with complete printing from submission to prompt",
    kind: "hot",
    metric: "submit-to-prompt-ms",
    unit: "ms",
    load: { command: "cat", output: "controlled short output fully printed" },
    samplePlan: samplePlan("hot"),
    thresholds: commandThresholds,
    contractRefs: ["I1.96"],
  },
  {
    id: "cmd-interactive-short",
    category: "commands",
    title: "Normal answerable interactive commands, directories, reads and controlled network samples under 1 s; explicit long runs report first real result, progress and total completion",
    kind: "hot",
    metric: "duration-ms",
    unit: "ms",
    load: {
      samples: ["normal interactive command", "directory query", "file read", "controlled network sample"],
      explicitLongRuns: "measure first real result, progress and total completion; never substitute first byte for completion",
    },
    samplePlan: samplePlan("hot"),
    thresholds: { maxMs: 1000 },
    contractRefs: ["I1.96"],
  },

  /* ------------------------------- network ------------------------------- */
  {
    id: "network-internal-1mib-data",
    category: "network",
    title: "1 MiB internal-link data phase",
    kind: "hot",
    metric: "duration-ms",
    unit: "ms",
    load: { payloadBytes: 1048576, phase: "data", route: "internal link" },
    samplePlan: samplePlan("hot"),
    thresholds: { p95MaxMs: 20 },
    contractRefs: ["I1.98"],
  },
  {
    id: "network-internal-64mib-throughput",
    category: "network",
    title: "64 MiB steady-state internal-link throughput vs same-host binary transfer",
    kind: "comparison",
    metric: "throughput-mib-s",
    unit: "MiB/s",
    load: { payloadMiB: 64, route: "internal link", comparison: "same-host binary transfer" },
    samplePlan: samplePlan("comparison"),
    thresholds: { hostControlRatioMin: 0.5 },
    throughput: {
      operation: "network-transfer",
      payloadBytes: 67108864,
      operations: 1,
      internalLegs: ["send", "receive"],
    },
    contractRefs: ["I1.98"],
  },
  {
    id: "network-rtt20-100mbit-16mib",
    category: "network",
    title: "16 MiB over 20 ms RTT, no loss, sufficient window and controlled 100 Mbit/s link",
    kind: "hot",
    metric: "throughput-mbit-s",
    unit: "Mbit/s",
    load: { payloadMiB: 16, rttMs: 20, loss: 0, linkMbit: 100, window: "sufficient" },
    samplePlan: samplePlan("hot"),
    thresholds: { minEffectiveMbit: 70, forbidPerSegmentStopAndWait: true },
    throughput: {
      operation: "network-transfer",
      payloadBytes: 16 * 1024 * 1024,
      operations: 1,
      internalLegs: ["send", "receive"],
    },
    contractRefs: ["I1.98"],
  },
  {
    id: "network-silent-destination",
    category: "network",
    title: "Silent destination interactive request total deadline <=800 ms; normal target must not sleep full budget; explicit long connection wait reported separately",
    kind: "hot",
    metric: "duration-ms",
    unit: "ms",
    load: {
      request: "interactive request to silent destination",
      deadlineMs: 800,
      normalTarget: "must respond without sleeping full budget",
      longConnection: "separate explicit wait semantics",
    },
    samplePlan: samplePlan("hot"),
    thresholds: { maxMs: 800 },
    contractRefs: ["I1.98"],
    evidenceRequirements: [
      "normal target completes promptly instead of sleeping the full budget",
      "explicit long connection wait has separate user-visible semantics",
    ],
  },

  /* ---------------------------- graphics-input ---------------------------- */
  {
    id: "gfx-2k-60hz-mixed-60s",
    category: "graphics-input",
    title: "60 Hz foreground 2K mixed scroll/input/window for 60 s; compositor feedback interval and dropped frames",
    kind: "continuous",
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
    samplePlan: samplePlan("continuous"),
    thresholds: { p95MaxMs: 20, droppedFrameRateMax: 0.01 },
    contractRefs: ["I1.99"],
  },
  {
    id: "gfx-2k-triple-30fps-60s",
    category: "graphics-input",
    title: "2K triple-buffer actual drawing for 60 s >=30 fps; report 120 Hz separately if supported",
    kind: "continuous",
    metric: "fps",
    unit: "fps",
    load: {
      width: 2560,
      height: 1440,
      tripleBuffering: true,
      durationSeconds: 60,
      highRefreshReportHz: 120,
    },
    samplePlan: samplePlan("continuous"),
    thresholds: { minFps: 30, highRefreshHz: 120 },
    contractRefs: ["I1.99"],
  },
  {
    id: "input-latency-glyph",
    category: "graphics-input",
    title: "Input to first correct glyph feedback latency with >=1000 continuous input events",
    kind: "continuous",
    metric: "duration-ms",
    unit: "ms",
    load: { path: "host key to first correct glyph", events: 1000, immediateProcessing: true },
    samplePlan: samplePlan("continuous"),
    thresholds: { p95MaxMs: 33, p99MaxMs: 50, maxMs: 1000 },
    contractRefs: ["I1.99"],
  },
  {
    id: "gfx-local-update-readback",
    category: "graphics-input",
    title: "Local update has no full-frame readback; pixel acceptance performs explicit independent readback",
    collectionMode: "attestation",
    kind: "custom",
    metric: "verification",
    unit: "boolean",
    sampleUnit: "boolean",
    load: { check: "local update readback path and explicit pixel acceptance readback" },
    samplePlan: samplePlan("verification"),
    thresholds: { fullFrameReadbackAllowed: false, pixelAcceptanceExplicitIndependentReadback: true },
    contractRefs: ["I1.99"],
  },

  /* --------------------------- scaling-stability --------------------------- */
  {
    id: "scaling-cores-1-4-7",
    category: "scaling-stability",
    title: "1/4/7 cores identical short runs; 7/1 average >=3x, per-round speedup max/min <=3; 5x and six-of-seven stretch targets",
    kind: "comparison",
    metric: "scaling-ratio",
    unit: "ratio",
    sampleUnit: "ms",
    load: { cores: [1, 4, 7], load: "identical short run", alternation: "round-by-round order recorded" },
    samplePlan: samplePlan("comparison"),
    thresholds: {
      averageRatio7To1Min: 3,
      perRoundSpeedupMaxOverMinMax: 3,
      stretchTargets: ["5x average", "6 of 7 rounds pass"],
    },
    contractRefs: ["I1.100"],
  },
  {
    id: "scaling-16-absolute",
    category: "scaling-stability",
    title: "16 cores absolute throughput reporting",
    kind: "hot",
    metric: "throughput",
    unit: "measured",
    load: { cores: 16, report: "absolute throughput" },
    samplePlan: samplePlan("hot"),
    thresholds: null,
    contractRefs: ["I1.100"],
  },
  {
    id: "stress-mixed-60min",
    category: "scaling-stability",
    title: "Mixed stress >=60 minutes; after drain live handles/timers/leases/queue credits/GPU resources return to baseline, caches bounded",
    kind: "continuous",
    metric: "resource-baseline",
    unit: "verification",
    load: {
      durationSeconds: 3600,
      mixed: true,
      drainCheck: "live handles, timers, leases, queue credits, GPU resources return to baseline; caches bounded; explain any added residency",
    },
    samplePlan: samplePlan("soak"),
    thresholds: {
      durationSecondsMin: 3600,
      resourceBaselineAfterDrain: true,
      cachesBounded: true,
      newResidencyExplained: true,
    },
    planByDefault: false,
    longRunning: true,
    executionPolicy: STRESS_POLICY,
    contractRefs: ["I1.100"],
    evidenceRequirements: [
      "after drain, live handles/timers/leases/queue credits/GPU resources return to baseline; caches bounded; any added residency explained",
      "not a daily/merge gate; run only after all implementation is complete and before Release after explicit user approval",
      "keep ToDo-Plan item unchecked until actually completed",
    ],
  },

  /* ---------------------------- decisive-gains ---------------------------- */
  {
    id: "decisive-move-1mib",
    category: "decisive-gains",
    title: "Decisive gain: 1 MiB move p50 speedup vs old system",
    kind: "comparison",
    metric: "p50-speedup-ratio",
    unit: "ratio",
    load: { workload: "1 MiB move", oldMachineSupported: "probe; if unsupported use capacity evidence" },
    samplePlan: samplePlan("comparison"),
    thresholds: DECISIVE_TARGET,
    decisiveGain: true,
    contractRefs: ["I1.101"],
  },
  {
    id: "decisive-cp-1mib",
    category: "decisive-gains",
    title: "Decisive gain: 1 MiB cp p50 speedup vs old system (real command)",
    kind: "comparison",
    metric: "p50-speedup-ratio",
    unit: "ratio",
    load: { workload: "1 MiB cp", realCommand: true },
    samplePlan: samplePlan("comparison"),
    thresholds: DECISIVE_TARGET,
    decisiveGain: true,
    realCommand: true,
    contractRefs: ["I1.101"],
  },
  {
    id: "decisive-wc-1mib",
    category: "decisive-gains",
    title: "Decisive gain: 1 MiB wc p50 speedup vs old system (real command)",
    kind: "comparison",
    metric: "p50-speedup-ratio",
    unit: "ratio",
    load: { workload: "1 MiB wc", realCommand: true },
    samplePlan: samplePlan("comparison"),
    thresholds: DECISIVE_TARGET,
    decisiveGain: true,
    realCommand: true,
    contractRefs: ["I1.101"],
  },
  {
    id: "decisive-head-1mib",
    category: "decisive-gains",
    title: "Decisive gain: 1 MiB head p50 speedup vs old system (real command)",
    kind: "comparison",
    metric: "p50-speedup-ratio",
    unit: "ratio",
    load: { workload: "1 MiB head", realCommand: true },
    samplePlan: samplePlan("comparison"),
    thresholds: DECISIVE_TARGET,
    decisiveGain: true,
    realCommand: true,
    contractRefs: ["I1.101"],
  },
  {
    id: "decisive-file-6.3mib",
    category: "decisive-gains",
    title: "Decisive gain: 6.3 MiB file p50 speedup vs old system (real command)",
    kind: "comparison",
    metric: "p50-speedup-ratio",
    unit: "ratio",
    load: { workload: "6.3 MiB file", realCommand: true },
    samplePlan: samplePlan("comparison"),
    thresholds: DECISIVE_TARGET,
    decisiveGain: true,
    realCommand: true,
    contractRefs: ["I1.101"],
  },
  {
    id: "decisive-ls-1000",
    category: "decisive-gains",
    title: "Decisive gain: 1000-entry ls p50 speedup vs old system (real command)",
    kind: "comparison",
    metric: "p50-speedup-ratio",
    unit: "ratio",
    load: { workload: "1000-entry ls", realCommand: true },
    samplePlan: samplePlan("comparison"),
    thresholds: DECISIVE_TARGET,
    decisiveGain: true,
    realCommand: true,
    contractRefs: ["I1.101"],
  },
  {
    id: "decisive-loopback-transfer",
    category: "decisive-gains",
    title: "Decisive gain: controlled loopback transfer p50 speedup vs old system",
    kind: "comparison",
    metric: "p50-speedup-ratio",
    unit: "ratio",
    load: { workload: "controlled loopback transfer" },
    samplePlan: samplePlan("comparison"),
    thresholds: DECISIVE_TARGET,
    decisiveGain: true,
    contractRefs: ["I1.101"],
  },
  {
    id: "decisive-2k-scroll",
    category: "decisive-gains",
    title: "Decisive gain: 2K scroll p50 speedup vs old system",
    kind: "comparison",
    metric: "p50-speedup-ratio",
    unit: "ratio",
    load: { workload: "2K scroll" },
    samplePlan: samplePlan("comparison"),
    thresholds: DECISIVE_TARGET,
    decisiveGain: true,
    contractRefs: ["I1.101"],
  },
];

export const I1_WORKLOADS = Object.freeze(definitions.map(makeWorkload));

const byId = new Map(I1_WORKLOADS.map((workload) => [workload.id, workload]));

export function getWorkloadById(id) {
  return typeof id === "string" ? byId.get(id) : undefined;
}

export function listWorkloadIds(options = {}) {
  const category = typeof options.category === "string" ? options.category : null;
  if (category !== null && !I1_CATEGORIES.includes(category)) {
    throw new RangeError(`unknown workload category ${JSON.stringify(category)}`);
  }
  const mode = options.collectionMode ?? null;
  const ids = [];
  for (const workload of I1_WORKLOADS) {
    if (category !== null && workload.category !== category) continue;
    if (mode !== null && workload.collectionMode !== mode) continue;
    ids.push(workload.id);
  }
  return ids;
}

export const I1_DEFAULT_PLAN_SELECTION = Object.freeze(
  I1_WORKLOADS.filter((workload) => workload.planByDefault).map((workload) => workload.id),
);

export const I1_DECISIVE_GAIN_IDS = Object.freeze(
  I1_WORKLOADS.filter((workload) => workload.decisiveGain).map((workload) => workload.id),
);

export const I1_WORKLOAD_MANIFEST = deepFreeze({
  schema: I1_WORKLOAD_MANIFEST_SCHEMA,
  generatedBy: "Toolchain/i1-workload-manifest.mjs",
  authority: "Contract/registry metadata only; contains no measurements or acceptance results.",
  todo: {
    section: "I1",
    lines: "91-101",
    note: "Release targets that must be demonstrated by real captured samples in the fixed release environment; nothing here is a measurement.",
  },
  fixedRunConditions: FIXED_CONDITIONS,
  sampleGates: { ...DEFAULT_GATES },
  categories: [...I1_CATEGORIES],
  defaultSelection: [...I1_DEFAULT_PLAN_SELECTION],
  decisiveGains: {
    items: [...I1_DECISIVE_GAIN_IDS],
    target: DECISIVE_TARGET,
  },
  longRunningPolicy: STRESS_POLICY,
  workloads: I1_WORKLOADS,
});

export default I1_WORKLOAD_MANIFEST;
