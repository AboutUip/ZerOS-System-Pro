import os from "node:os";

/**
 * 有界并发池。任务按输入顺序返回结果；错误等全部任务结束后聚合。
 * 不引入依赖，也不限制 jobs 上限。
 */
export async function runPool(items, limit, worker) {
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
      }
    }
  }
  await Promise.all(Array.from({ length: count }, () => consume()));
  if (errors.length > 0) {
    const first = errors[0];
    const error = new Error(`并发任务失败 ${errors.length} 个；第一个是 ${items[first.index]?.id ?? first.index}: ${first.error?.message ?? first.error}`);
    error.failures = errors;
    throw error;
  }
  return results;
}

export function resolveJobs(value) {
  /* 24 逻辑核上开 24 个 obrc 会把 Vite/NAS/宿主一起挤慢（实测 118s，16 个约 29s）。
     留出宿主余量，auto 上限 16；单核机器仍是 1。 */
  if (value === "auto") {
    return Math.max(1, Math.min(16, os.availableParallelism?.() ?? os.cpus().length));
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new Error(`jobs 必须是正整数或 auto，收到 ${value}`);
  return number;
}
