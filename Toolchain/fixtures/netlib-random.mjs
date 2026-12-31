// Native network harnesses have no kernel. Implement the same byte-addressed
// getrandom syscall as the guest, keeping the optional crypto port absent.
import { randomFillSync } from 'node:crypto';

export function guestRandom(memory, home, read) {
  if (read(memory, home) !== 112n) throw new Error('unexpected network probe syscall');
  const start = Number(read(memory, home + 448n));
  const count = Number(read(memory, home + 384n));
  if (start < Number(home / 8n) || count < 0 || start + count > memory.length) return -14n;
  randomFillSync(memory, start, count);
  return BigInt(count);
}
