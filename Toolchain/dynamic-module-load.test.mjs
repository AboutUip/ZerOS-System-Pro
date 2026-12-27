/**
 * L62: dynamic modules have no fixed 32-module table; unique module names are
 * packed into the supervisor scratch area and each module is cold-loaded by a
 * per-module stat/read/attach path.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const dynbind = read("ZerOS-PRO/Kernel/Exec/dynbind.obr");
const loader = read("ZerOS-PRO/Kernel/Exec/loader.obr");

assert.ok(!/kept\s*>=\s*32L/.test(dynbind), "dynbind no longer rejects the 33rd unique module");
assert.ok(!/index\s*\*\s*576L/.test(dynbind), "dynbind has no fixed 576-bit slot table");
assert.match(dynbind, /const long DynNamesAt = 128L;/);
assert.match(dynbind, /const long DynPathAt = 31744L;/);
assert.match(dynbind, /deRfun dynEntry\(long size, long index\): long/);
assert.match(dynbind, /DynNamesAt \+ used \+ need > DynPathAt/);
assert.match(dynbind, /return -12L;/);
assert.match(dynbind, /long stored = dynKeep\(size, base, modAt, modLen\);/);
assert.match(dynbind, /memory::store64\(kept, dynScratch\(size\)\)/);
assert.match(dynbind, /memory::store64\(0L, dynScratch\(size\) \+ 64L\)/);

/* Each unique module goes through dynPlant then dynRead; dynRead does one path stat/read then attach. */
assert.match(dynbind, /while \(index < kept\) \{\s*dynPlant\(size, index\);\s*long entry = 0L;\s*long status = dynRead\(size, core, &entry\);/);
assert.match(dynbind, /long status = loaderReadPath\(dynPath\(size\), &bytes, &base\);/);
assert.match(dynbind, /status = obr::os::attach\(core, base, bytes\);/);
assert.ok(!/dynStatAll|statAll|readAllModules/.test(dynbind));

/* loaderReadPath performs statMeta64At + one open + read loop + close; no pre-stat of all modules. */
const readPath = loader.slice(loader.indexOf("deRfun loaderReadPath"));
assert.match(readPath, /obr::nas::statMeta64At\(pathAt, &kind, &fileSize, &mode, &uid, &gid\)/);
assert.match(readPath, /obr::nas::openAt\(pathAt, 0L, &handle\)/);
assert.match(readPath, /obr::nas::close\(handle\)/);
assert.equal((readPath.match(/obr::nas::statMeta64At/g) ?? []).length, 1, "one stat per module path, not per import");

console.log("dynamic-module-load: no 32-module cap, packed unique names, per-module stat/read/attach");
