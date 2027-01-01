import fs from 'node:fs';
import path from 'node:path';

/** Use a local Chromium installation, always with a disposable user profile. */
export function browserExecutable(override = process.env.ZEROS_CHROME) {
  if (override) return override;
  const candidates = process.platform === 'win32'
    ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean)
      .flatMap(root => ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe']
        .map(file => path.join(root, file)))
    : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  const found = candidates.find(file => fs.statSync(file, {throwIfNoEntry:false})?.isFile());
  if (!found) throw new Error('Set ZEROS_CHROME to a local Chromium executable');
  return found;
}
