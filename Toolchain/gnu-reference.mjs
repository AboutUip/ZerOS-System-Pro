import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const windows = process.platform === 'win32';
const gitBash = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
  .filter(Boolean).map(dir => path.join(dir, 'Git/usr/bin/bash.exe')).find(file => fs.existsSync(file));
const bash = process.env.GNU_BASH ?? process.env.GIT_BASH ?? (windows ? gitBash : 'bash');
const script = `
unset POSIXLY_CORRECT LANGUAGE LC_MESSAGES LC_CTYPE PWD
export LC_ALL=C LANG=C TZ=UTC
if [[ "$3" == 1 ]]; then cd / || exit 125; unset PWD; fi
exec 3<"$4" || exit 125
IFS= read -r -d '' cmd <&3
IFS= read -r -d '' argv0 <&3
while IFS= read -r -d '' var <&3 && [[ -n "$var" ]]; do export "$var"; done
args=()
while IFS= read -r -d '' arg <&3; do args+=("$arg"); done
exec 3<&-
if [[ "$1" == 1 ]]; then exec 1>&-; fi
if [[ "$2" == 1 ]]; then exec 2>&-; fi
if [[ -z "$5" ]]; then
  exec -a "$argv0" "$cmd" "\${args[@]}"
elif [[ -n "$6" ]]; then
  { /usr/bin/head -c "$6" "$5"; /usr/bin/sleep 0.15; /usr/bin/tail -c +"$(( $6 + 1 ))" "$5"; } |
    (exec -a "$argv0" "$cmd" "\${args[@]}")
else
  /usr/bin/cat "$5" | (exec -a "$argv0" "$cmd" "\${args[@]}")
fi
`;

function fixturePath(root, name) {
  assert.ok(!path.isAbsolute(name) && !/^[A-Za-z]:/.test(name) && !name.split(/[\\/]/).includes('..'), `unsafe GNU fixture: ${name}`);
  return path.join(root, name);
}

function seed(root, { files = {}, dirs = [], links = {}, hardlinks = {} }) {
  for (const dir of dirs) fs.mkdirSync(fixturePath(root, dir), { recursive: true });
  for (const [name, value] of Object.entries(files)) {
    const file = fixturePath(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  }
  for (const [name, target] of Object.entries(links)) {
    const link = fixturePath(root, name);
    fs.symlinkSync(fixturePath(root, target), link, windows ? 'junction' : 'dir');
  }
  for (const [name, target] of Object.entries(hardlinks)) fs.linkSync(fixturePath(root, target), fixturePath(root, name));
}

function snapshot(root, prefix = '') {
  return fs.readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap(entry => {
    const name = path.posix.join(prefix, entry.name);
    if (entry.isSymbolicLink()) return [`l ${name}`];
    if (entry.isDirectory()) return [`d ${name}`, ...snapshot(root, name)];
    return [`f ${name} ${fs.readFileSync(path.join(root, name)).toString('base64')}`];
  }).sort();
}

export function guestTree(tree, { contents = true } = {}) {
  return tree.map(([name, entry]) => {
    if (entry.target !== undefined) return `l ${name.slice(1)}`;
    if (entry.kind === 2) return `d ${name.slice(1)}`;
    return `f ${name.slice(1)}${contents ? ' ' + entry.bytes.subarray(0, entry.size).toString('base64') : ''}`;
  }).sort();
}

function runRaw(command, args, cwd, options) {
  assert.ok(bash, 'GNU reference needs Git Bash on Windows (GNU_BASH can override its path)');
  const cmd = windows ? `/usr/bin/${command}` : command;
  const input = Buffer.from(options.stdin ?? '');
  const env = Object.entries(options.env ?? {}).map(([key, value]) => `${key}=${value}`);
  const rawArgs = [cmd, options.argv0 ?? command, ...env, '', ...args];
  assert.ok(rawArgs.every(arg => !arg.includes('\0')), 'GNU argv and environment cannot contain NUL');
  const argv = Buffer.concat(rawArgs.flatMap(arg => [Buffer.from(arg), Buffer.from([0])]));
  const argsFile = path.join(options.privateDir, 'argv');
  fs.writeFileSync(argsFile, argv);
  let stdin = 'ignore';
  let pipeFile = '';
  try {
    if (options.stdinRegular || input.length) {
      const stdinFile = path.join(options.privateDir, 'stdin');
      fs.writeFileSync(stdinFile, input);
      if (options.stdinRegular) stdin = fs.openSync(stdinFile, 'r');
      else pipeFile = stdinFile;
    }
    const run = spawnSync(bash, ['--noprofile', '--norc', '-c', script, 'gnu-reference',
      options.closedStdout ? '1' : '0', options.closedStderr ? '1' : '0', options.gnuRoot ? '1' : '0', argsFile,
      pipeFile, options.pipeChunk ? String(options.pipeChunk) : ''], {
      cwd, stdio: [stdin, 'pipe', 'pipe'],
      windowsHide: true, timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, POSIXLY_CORRECT: undefined, BASH_ENV: undefined, ENV: undefined },
    });
    assert.ifError(run.error);
    assert.equal(run.signal, null, 'GNU reference received a signal');
    return { status: run.status, stdout: run.stdout, stderr: run.stderr };
  } finally {
    if (typeof stdin === 'number') fs.closeSync(stdin);
  }
}

function fixtureShellRoot(root) {
  assert.ok(bash, 'GNU reference needs Git Bash on Windows (GNU_BASH can override its path)');
  // MSYS may present the same directory through a mount such as /tmp.
  // Ask the reference process for the physical path in its own namespace.
  const probe = spawnSync(bash, ['--noprofile', '--norc', '-c', 'LC_ALL=C exec /usr/bin/pwd -P'], {
    cwd: root, windowsHide: true, timeout: 30_000,
    env: { ...process.env, BASH_ENV: undefined, ENV: undefined },
  });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, `GNU fixture cwd probe failed: ${probe.stderr}`);
  const binaryPath = probe.stdout.toString('latin1');
  assert.match(binaryPath, /^\/[^\n]+\n$/);
  return probe.stdout.subarray(0, -1);
}

function normalizeFixtureRoot(bytes, roots) {
  const prefixes = roots.map(root => root.toString('latin1').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  // Replace only a complete, observed path prefix. latin1 keeps all other bytes intact.
  const absolute = new RegExp(`(^|[\\s'\"])(?:${prefixes.join('|')})(?:/|(?=$|[\\s'\"]))`, 'g');
  return Buffer.from(bytes.toString('latin1').replace(absolute, '$1/'), 'latin1');
}

function quotedRmdirRoot(root, shellRoot, box) {
  // In the C locale rmdir shell-escapes some bytes of a non-ASCII path.
  // Use GNU's own rendering of a known-absent pathname in the empty fixture.
  const leaf = '/missing-reference-path';
  const probe = runRaw('rmdir', ['-v', '--', shellRoot.toString('utf8') + leaf], root, { privateDir: box });
  assert.equal(probe.status, 1, 'rmdir path rendering probe must not remove anything');
  const rendered = probe.stdout.toString('latin1');
  const start = "rmdir: removing directory, '";
  const end = `${leaf}'\n`;
  assert.ok(rendered.startsWith(start) && rendered.endsWith(end), `unexpected GNU rmdir quoting: ${rendered}`);
  return Buffer.from(rendered.slice(start.length, -end.length), 'latin1');
}

export function gnuReference(work) {
  const versions = new Map();
  function execute(command, args, options = {}) {
    const box = fs.mkdtempSync(path.resolve(work, 'reference-'));
    try {
      const root = path.join(box, 'root');
      fs.mkdirSync(root);
      const usesRoot = [...args, ...Object.values(options.env ?? {})]
        .some(value => typeof value === 'string' && value.includes('{SB}'));
      const normalizeRoot = options.normalizeRoot && (command !== 'rmdir' || usesRoot);
      const needsRoot = normalizeRoot || usesRoot;
      const shellRoot = needsRoot ? fixtureShellRoot(root) : null;
      const roots = shellRoot ? [shellRoot] : [];
      if (normalizeRoot && command === 'rmdir') roots.push(quotedRmdirRoot(root, shellRoot, box));
      seed(root, options);
      const cwd = options.cwd ? fixturePath(root, options.cwd) : root;
      const substitute = value => typeof value === 'string' && shellRoot
        ? value.replaceAll('{SB}', () => shellRoot.toString('utf8')) : value;
      const env = Object.fromEntries(Object.entries(options.env ?? {}).map(([key, value]) => [key, substitute(value)]));
      const result = runRaw(command, args.map(substitute), cwd, { ...options, env, privateDir: box });
      function normalize(bytes) {
        if (!normalizeRoot) return bytes;
        return normalizeFixtureRoot(bytes, roots);
      }
      return { ...result, stdout: normalize(result.stdout), stderr: normalize(result.stderr), tree: snapshot(root) };
    } finally {
      fs.rmSync(box, { recursive: true, force: true });
    }
  }
  function version(command) {
    if (!versions.has(command)) {
      const probe = execute(command, ['--version']);
      const line = probe.stdout.toString().split('\n')[0];
      assert.equal(probe.status, command === 'false' ? 1 : 0, `GNU ${command} unavailable: ${probe.stderr}`);
      assert.match(line, /\((?:GNU coreutils|coreutils|GNU diffutils)\) \d+\./, `GNU ${command} required`);
      versions.set(command, line.match(/\) (\d+\.\d+)/)[1]);
    }
    return versions.get(command);
  }
  return { execute, version };
}
