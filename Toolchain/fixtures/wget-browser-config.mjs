import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSources, repo } from '../curl-harness.mjs';

export const configProbeName = 'net-config-check.zbin';

export function compileConfigProbe(folder) {
  return compileSources([
    fileURLToPath(new URL('./wget-browser-config.obr', import.meta.url)),
    ...['net', 'niclocal', 'nicchannel'].map(name => path.join(repo, 'Driver/Nic', `${name}.obr`)),
  ], path.join(folder, configProbeName), { flags: ['-zbin'] });
}

export async function checkGuestConfig(shell, guestDir) {
  const report = {};
  const run = async (phase, command, capture = false) => {
    const start = performance.now();
    try {
      const pending = await shell.start(command, { capture, track: false });
      const result = await pending.finish(null, 15000);
      report[`${phase}Exit`] = result.status;
      return result;
    } catch {
      return null;
    } finally {
      report[`${phase}Ms`] = Math.round(performance.now() - start);
    }
  };
  await run('cat', 'cat /etc/network.conf > /dev/null 2>&1');
  const probe = `'${guestDir}/${configProbeName}'`;
  const install = await run('chmod', `chmod 700 ${probe} > /dev/null 2>&1`);
  if (install?.status !== 0) return report;
  const result = await run('probe', `${probe} 2>/dev/null`, true);
  // The only permitted stdout record is the ZBIN's phase and numeric status.
  const record = /^([0-6]) (0|-[1-9]\d{0,3})$/u.exec(result?.output ?? '');
  if (record && Number(record[1]) === result.status) {
    report.stage = result.status;
    report.code = Number(record[2]);
  }
  return report;
}
