import os from "node:os";

/**
 * 有界并发池。任务按输入顺序返回结果；错误等全部任务结束后聚合。
 * 不引入依赖，也不限制 jobs 上限。
 */
export async function runPool(items, limit, worker, { onFailure } = {}) {
  const results = new Array(items.length);
  const errors = [];
  let next = 0;
  const count = Math.max(1, Math.min(limit, items.length || 1));
  async function consume() {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        errors.push({ index, error });
        onFailure?.(items[index], error);
      }
    }
  }
  await Promise.all(Array.from({ length: count }, () => consume()));
  if (errors.length > 0) {
    errors.sort((left, right) => left.index - right.index);
    const details = errors.map(({ index, error }) => `${items[index]?.id ?? index}: ${error?.message ?? error}`);
    const error = new Error(`并发任务失败 ${errors.length} 个\n${details.join("\n")}`);
    error.failures = errors;
    throw error;
  }
  return results;
}

export function resolveJobs(value) {
  /* auto 直接采用宿主可用并行度；显式正整数与 auto 共用同一无固定上限口径，
     与 Build/Interactive.mjs 的池大小一致。 */
  if (value === "auto") {
    return Math.max(1, os.availableParallelism?.() ?? os.cpus().length);
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new Error(`jobs 必须是正整数或 auto，收到 ${value}`);
  return number;
}
