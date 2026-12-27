# G1/G3 External Hardware-Slot Evidence Guide (2K, max 2560×1600)

This repository verifies the ZGP2/ZDP2 software/reference paths and the real
`WebGpuAccel`/`FontSession`/`DisplaySwapchain` command paths with deterministic
in-process device stubs (`Toolchain/g1-compute-slice.test.mjs`,
`Toolchain/g1-draw-atlas-resource.test.mjs`, `Toolchain/g1-g3-harness.test.mjs`,
`Toolchain/g3-headless-acceptance.test.mjs`, `Toolchain/g3-font-large.test.mjs`).
Those headless tests do not manufacture browser/GPU hardware evidence.

Acceptance targets are capped at **2K: 2560×1440 typical, maximum 2560×1600**.
4K/8K workloads are not acceptance targets and must not be used for the 2K
verdict.

The following items remain pending an external hardware slot and must be
captured there; they are not claimed by headless tests:

- real browser + WebGPU hardware adapter execution (not SwiftShader/fallback);
- 2K (2560×1440, max 2560×1600) actual frame draw/present on an external display;
- 60 s mixed scroll/input/window workload with frame-interval and submit-time
  p50/p95/p99/max, dropped-frame ratio, first-frame time, steady
  `readbacksBytes=0` / `copiesBytes=0`, raw sample arrays + SHA-256;
- 2K triple-buffer 60 s ≥ 30 fps and measured 120 Hz rAF cadence when the panel
  supports it;
- real compute 1M+ dispatch/reduce timings with real GPU `computeNs` and
  measured crossover route at 4096/65536/1048576/4194304;
- real `GPUDevice.lost` / rebuild evidence through the browser `device.lost`
  promise, logical texture slicing under a forced small effective limit,
  atlas/>32 MiB font/>4096 glyph scalars/Chinese, instances, alpha/depth/occlusion;
- external hardware evidence capture (saved measured JSON report plus browser,
  GPU, driver and OS details).

## Reproducible entry

```text
node Toolchain/g3-hardware-slot.mjs --plan
node Toolchain/g3-hardware-slot.mjs --serve --port 4178 --out dev/Debug/ZAP-Rewrite/20261220-w36-g1/browser-g1-g3-report.json
```

`--plan` prints the machine-readable metric checklist and explicitly marks the
status as `pending-external-hardware-slot`.

`--serve` bundles `Toolchain/g3-hardware-slot-page.mjs` with esbuild and serves
a self-contained page plus `/meta.json` (git HEAD/dirty, node, platform). The
page imports the real product modules:

- `ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel` and `GpuRuntime`;
- `ZerOS-PRO/Hardware/Gpu/Font/FontSession`, `FontBytes`, `Test/TtfCheck`;
- `ZerOS-PRO/Hardware/Display/Structure/DisplaySwapchain`, `DisplayProtocol`;
- `ZerOS-PRO/Hardware/Gpu/Structure/GpuProtocol` (CPU reference fallback);
- `ZerOS-PRO/Hardware/Keyboard/Host/InputHostBridge`, `InputProtocol`.

Open the printed URL in a real browser on the hardware slot:

```text
http://127.0.0.1:4178/?seconds=60
```

`?seconds=N` (1..900, default 60) controls the 2K mixed/triple-buffer loop
duration. Keep the page foregrounded and visible; rAF cadence is measured from
real `requestAnimationFrame` callbacks. The canvas backing target is 2560×1440;
the browser window itself must stay within 2560×1600 (e.g. Chrome
`--window-size=2560,1440` or `--window-size=2560,1600`).

### Output extraction

The measured report is saved under both globals:

- `window.__G1_G3_HARDWARE_REPORT__`
- `window.__G3_HARDWARE_REPORT__` (compatibility alias)

The page also:

1. auto-POSTs the completed JSON to `POST /__report`; the local server writes it
   to the `--out` path (or an OS temp file when `--out` is omitted) and logs the
   saved path;
2. provides **Download JSON** and **Copy JSON** buttons;
3. exposes `window.__G1_G3_EXTRACT__()` and `window.__G1_G3_DOWNLOAD__()`.

Never replace missing measurements with constant data. Every measured item
carries `{ ok, error }`; failed/missing capabilities (for example a device
`maxTextureDimension2D < 2560`, missing `timestamp-query`, or below-30-fps
cadence) are explicit failures with `error` text and no fabricated values.

## What the harness measures

1. `environment`, `build` and full `adapter` info/features/limits/
   `isFallbackAdapter`/`hardwareAdapter`; `hardwareAdapter=false` switches to an
   explicit failed/fallback report, never hardware pass.
2. `fonts`: 5×7 screen glyph atlas pixel samples; >32 MiB face;
   >4096-scalar `FontDraw`; Chinese U+4E2D/U+6587 pixel samples.
3. `compute`: 1,048,576-element dispatch and reduce for add/sub/mul/xor with
   real timings `{ uploadMs, submitMs, waitMs, downloadMs, cleanupMs, totalMs,
   computeNs }` and checksums; `timestampQuery` recorded, `computeNs=0` when
   `timestamp-query` is unavailable (never estimated).
4. `crossover`: measured WebGPU vs reference total time and chosen route for
   4096/65536/1048576/4194304 elements, plus `gpuComputeDispatch`/
   `gpuComputeReduce` route checks.
5. `draw`: 128×128 guest texture under forced effective limit 64 (four tiles,
   seam pixels, overwrite generation/fence/deferred-destroy drain); 2 instances
   with transforms/colors pixel checks; alpha blend, depth test, occlusion;
   resource generation/fence; real `device.lost` promise observation and lazy
   rebuild with recovered frame SHA-256; atlas/Chinese/font results.
6. `display`: `DisplaySwapchain` queue separation/rotation/independent
   outputs/damage union/old-frame discard feedback; short 2560×1440 and
   2560×1600 resolution probes; resolution changes; high-refresh cadence;
   2K 2560×1440 `seconds`-long mixed scroll/input/window loop using real
   `WebGpuAccel` draw + visible canvas present with raw sample arrays/SHA and
   steady zero readback/copy counters; 2K triple-buffer 3-surface rotation
   with fps ≥ 30 check.
7. Separate software fallback: open `http://127.0.0.1:4178/?mode=software` in a
   GPU-disabled/fallback browser profile (or let a browser with no usable GPU
   switch automatically). It emits `kind: "software-fallback"` using the real
   CPU reference endpoint + display swapchain + input queues + CJK font session
   and never contributes to a hardware pass.

## Acceptance schema and notes

- Report schema: `Toolchain/g1-g3-acceptance.schema.json`
  (`schemaVersion: 2`, `reportType: "g1-g3-hardware-slot-report"`, 2K max
  2560×1600).
- Structural validator: `validateG1G3Report` in `Toolchain/g1-g3-harness-lib.mjs`
  and `Toolchain/g1-g3-harness.test.mjs`.
- A hardware-slot run is only valid when `adapter.isFallbackAdapter !== true`
  and `adapter.hardwareAdapter === true`.
- Record the exact browser build, GPU model, driver version, OS, display mode
  (resolution and refresh rate), and the commit SHA under test with the JSON.
- Any missing capability must be reported as a failed/partial item, not
  fabricated as pending success.
- `highRefresh120.ok` means the rAF cadence measurement was valid; whether the
  panel is 120 Hz is reported separately as `highRefreshAvailable`/`meets120`.
