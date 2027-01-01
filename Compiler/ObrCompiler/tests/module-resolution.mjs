import assert from 'node:assert/strict';
import fs from 'node:fs';
import { compile, execute, file, run, write } from './host.mjs';

const cc = process.argv[2];
const includes = (...dirs) => dirs.flatMap(d => ['-I', d]);
const dir = name => fs.mkdirSync(file(name), { recursive: true });
function reject(input, flags, reason) {
  assert.match(run(cc, [input, ...flags, '-o', 'bad.zo'], 1).stderr, reason);
  assert.ok(!fs.existsSync(file('bad.zo')));
}

// Same file reached by hard link, junction/symlink and differently spelled paths.
dir('树/Main');
dir('树/twin');
const header = 'const long Selected = 42L;\n';
write('树/Main/identity.mr', header);
fs.linkSync(file('树/Main/identity.mr'), file('树/twin/identity.mr'));
fs.symlinkSync(file('树/Main'), file('树/alias'), process.platform === 'win32' ? 'junction' : 'dir');
write('identity.obr', 'import identity;\ndeRfun main(): long { return Selected; }');
const baseline = compile(cc, 'identity.obr', 'single', includes('树/Main'));
const aliases = includes('树/Main', '树/Main/.', '树/alias', '树/twin', '树/Main');
assert.deepEqual(compile(cc, 'identity.obr', 'aliases', aliases), baseline);
execute('aliases', 42);
if (fs.existsSync(file('树/main/identity.mr'))) {
  assert.deepEqual(compile(cc, 'identity.obr', 'case', includes('树/main', '树/Main')), baseline);
} else {
  dir('树/main');
  write('树/main/identity.mr', header);
  reject('identity.obr', includes('树/main', '树/Main'), /两个头文件 identity/);
}
// Equal contents do not imply a common identity.
fs.unlinkSync(file('树/twin/identity.mr'));
write('树/twin/identity.mr', header);
reject('identity.obr', aliases, /两个头文件 identity/);
for (const d of ['Main', 'twin']) write(`树/${d}/identity.manifest`, 'module identity\nversion 1.0.0\n');
reject('identity.obr', aliases, /版本歧义 identity 1\.0\.0/);

// Flat and nested candidates in one directory always conflict.
dir('layouts/pkg');
write('layouts/pkg/value.mr', header);
fs.linkSync(file('layouts/pkg/value.mr'), file('layouts/pkg.value.mr'));
write('layout.obr', 'import pkg.value;\ndeRfun main(): long { return Selected; }');
reject('layout.obr', includes('layouts'), /两个头文件 pkg\.value/);

// The implementation adds a new search directory containing a higher version.
dir('lib/extra');
write('lib/expand.mr', 'deRfun marker(): long;');
write('lib/expand.manifest', 'module expand\nimpl extra/marker.obr\n');
write('lib/extra/marker.obr', 'import selected;\ndeRfun marker(): long { return Value; }');
write('lib/selected.mr', 'const long Value = 11L;');
write('lib/selected.manifest', 'module selected\nversion 1\n');
write('lib/extra/selected.mr', 'const long Value = 22L;');
write('lib/extra/selected.manifest', 'module selected\nversion 2\nzdll selected.zdll\n');
write('expand.obr', 'import selected; import expand;\ndeRfun main(): long { return marker(); }');
compile(cc, 'expand.obr', 'expanded', includes('lib'));
execute('expanded', 22);
write('lib/extra/selected.zdll.obrmeta', 'obr-module-meta 1\nmodule selected\nversion 3.0.0\nabi 1\n');
reject('expand.obr', includes('lib'), /动态库版本不兼容/);

// A constraint arriving after the unconstrained import forces re-selection.
for (const [d, v] of [['old', 1], ['new', 2]]) {
  dir(d);
  write(`${d}/pick.mr`, `const long Picked = ${v}L;`);
  write(`${d}/pick.manifest`, `module pick\nversion ${v}\nabi 1\n`);
}
write('restrict.mr', 'const long Other = 7L;');
write('restrict.manifest', 'module restrict\ndepends pick ^1.0.0 abi 1\n');
write('pick.obr', 'import pick; import restrict;\ndeRfun main(): long { return Picked; }');
for (const dirs of [['old', 'new'], ['new', 'old']]) {
  compile(cc, 'pick.obr', 'constrained', includes(...dirs));
  execute('constrained', 1);
}

// Coalesce shared implementation aliases across manifests but reject repeats
// within one manifest.
dir('providers');
write('providers/common.obr', 'deRfun number(): long { return 73L; }');
fs.linkSync(file('providers/common.obr'), file('providers/alias.obr'));
write('providers/a.mr', 'deRfun number(): long;');
write('providers/b.mr', 'const long B = 1L;');
write('providers/a.manifest', 'module a\nimpl common.obr\n');
write('providers/b.manifest', 'module b\nimpl alias.obr\n');
write('common.obr', 'import a; import b;\ndeRfun main(): long { return number() + B; }');
compile(cc, 'common.obr', 'common', includes('providers'));
execute('common', 74);
write('providers/a.manifest', 'module a\nimpl common.obr\nimpl alias.obr\n');
reject('common.obr', includes('providers'), /清单里的实现重复 alias\.obr/);

// Sharing a visibility index within a file cannot grant other files access.
write('access.mr', 'deRfun readValue(long n): long;\ndeRfun readValue(int n): long;');
write('access.manifest', 'module access\nimpl allowed.obr\n');
write('allowed.obr', `#LINK /yes.obr
deRfun readValue(long n): long { return n + 1L; }
deRfun readValue(int n): long { return (long)n + 2L; }`);
const caller = 'import access;\ndeRfun main(): long { return readValue(4L) + readValue(5); }';
write('yes.obr', caller);
write('no.obr', caller);
compile(cc, 'yes.obr', 'allowed');
execute('allowed', 12);
reject('no.obr', [], /没有函数 readValue/);
// Both callers in the same unit: the permitted file must not donate its
// import set or #LINK access to another caller compiled in the same process.
write('other.obr', 'import access;\ndeRfun blocked(): long { return readValue(6L); }');
reject('yes.obr', ['other.obr'], /other\.obr:2: blocked: .*readValue/);
write('other.obr', 'deRfun blocked(): long { return readValue(6L); }');
reject('yes.obr', ['other.obr'], /other\.obr:1: blocked: .*readValue/);
console.log('module-resolution: identity, aliases, expansion, constraints, sidecars, duplicate impls and caller visibility passed');
