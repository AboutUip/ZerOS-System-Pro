import { createHash } from "node:crypto";

export const CPUWORK = Object.freeze({ total: 112000, inner: 8, nonBlockingTotal: 840000, absolute16Workers: 12 });
export const CPUWORK_PLACEMENT = "scheduler-managed";

export function cpuworkCommand(workers, { nonBlocking = false } = {}) {
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 32) throw new RangeError("workers must be 1..32");
  return `/bin/cpuwork ${nonBlocking ? CPUWORK.nonBlockingTotal : CPUWORK.total} ${workers} ${CPUWORK.inner}${nonBlocking ? " ready" : ""}`;
}

export function cpuworkChecksum(start, end, inner) {
  let sum = 0;
  for (let unit = start; unit < end; ++unit) {
    let value = (unit + 2654435769) >>> 0;
    for (let step = 0; step < inner; ++step) {
      value = (Math.imul(value, 1103515245) + 12345) >>> 0;
      value = (value ^ (value >>> 16)) >>> 0;
      value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
      value = (value ^ (value >>> 13)) >>> 0;
    }
    sum = (sum + value) >>> 0;
  }
  return sum;
}

export function parseCpuworkOutput(stdout, { workers, total = CPUWORK.total, inner = CPUWORK.inner }) {
  if (![workers, total, inner].every(Number.isSafeInteger) || workers < 1 || workers > 32 || total < workers || inner < 1) {
    throw new RangeError("invalid expected cpuwork parameters");
  }
  const lines = stdout.trim().split(/\r?\n/);
  if (lines.length !== workers + 3 || lines[0] !== "HOSTBEGIN" || lines[1] !== "HOSTEND") {
    throw new Error("incomplete cpuwork output");
  }
  const chunk = Math.floor(total / workers), remainder = total % workers;
  let cursor = 0, checksum = 0;
  const tids = new Set();
  const slices = lines.slice(2, -1).map((line, index) => {
    const row = /^worker=(\d+) tid=(\d+) units=(\d+) checksum=(\d+) start=(\d+) end=(\d+)$/.exec(line);
    if (!row) throw new Error(`invalid worker row ${index}`);
    const [worker, tid, units, actual, start, end] = row.slice(1).map(Number);
    if (!Number.isSafeInteger(tid) || tid < 1 || tids.has(tid) || worker !== index || start !== cursor || units !== chunk + Number(index < remainder)
        || end !== start + units || actual !== cpuworkChecksum(start, end, inner)) {
      throw new Error(`incorrect partition or checksum for worker ${index}`);
    }
    tids.add(tid);
    cursor = end;
    checksum = (checksum + actual) >>> 0;
    return { worker, tid, units, checksum: actual, start, end };
  });
  const summary = /^probe=cpuwork total=(\d+) workers=(\d+) inner=(\d+) chunk=(\d+) checksum=(\d+) placement=unbound clock=zkabi2-monotonic ok=1 elapsed_ns=(\d+)$/.exec(lines.at(-1));
  if (!summary || cursor !== total || ![total, workers, inner, chunk, checksum].every((value, i) => value === Number(summary[i + 1]))) {
    throw new Error("incorrect cpuwork summary");
  }
  const elapsedNs = Number(summary[6]);
  if (!Number.isSafeInteger(elapsedNs) || elapsedNs <= 0) throw new Error("invalid cpuwork monotonic duration");
  const resultSha256 = createHash("sha256").update(JSON.stringify({ total, inner, checksum })).digest("hex");
  return { workers, workUnits: total, inner, checksum, elapsedNs, resultSha256, slices,
    placement: CPUWORK_PLACEMENT, coresObserved: null, fixedCoreEligible: false };
}
