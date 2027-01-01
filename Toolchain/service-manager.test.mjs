/**
 * Starter/service manager architecture regression.
 *
 * The boot path must not hardcode login or shell: kernel start asks the
 * service manager to read /etc/init.conf, consoles attach to ordinary tasks,
 * service control requires CAP_SERVICE, and the
 * /bin/service command is wired into the documented corpus.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const start = read("ZerOS-PRO/Kernel/Init/start.obr");
const terminals = read("ZerOS-PRO/Kernel/Proc/terminals.obr");
const terminalsMr = read("ZerOS-PRO/Kernel/Proc/terminals.mr");
const serviceObr = read("ZerOS-PRO/Kernel/Sys/service.obr");
const serviceMr = read("ZerOS-PRO/Kernel/Sys/service.mr");
const dispatch = read("ZerOS-PRO/Kernel/Sys/dispatch.obr");
const manage = read("ZerOS-PRO/Kernel/Sys/kabimanage.obr");
const proc = read("ZerOS-PRO/Kernel/Proc/proc.obr");
const config = read("ZerOS-PRO/Resource/Etc/init.conf");
const command = read("ZerOS-PRO/Resource/Bin/service.obr");
const sysshow = read("ZerOS-PRO/Kernel/Sys/sysshow.obr");
const corpus = JSON.parse(read("Compiler/Debugger/Tools/ztrace-corpus.json"));

assert.match(serviceMr, /const long ServiceCap = 38L;/);
assert.match(serviceMr, /deRfun serviceInit\(\): long;/);
assert.match(serviceMr, /deRfun serviceRequest\(long pid, long op, long buf, long input, long room, long\* used\): long;/);
assert.doesNotMatch(serviceMr + serviceObr, /serviceService|svcOutWord|SvcOpCount|home \+/);
assert.match(serviceMr, /deRfun servicePump\(\): void;/);
assert.match(serviceMr, /deRfun serviceProcessExit\(long pid, long code\): void;/);
assert.doesNotMatch(serviceMr, /serviceConsoleStartSlot|serviceConsoleEnabled/);

assert.ok(start.includes("result = serviceInit();"), "boot delegates startup to serviceInit()");
assert.ok(!start.includes("terminalBoot()"), "boot no longer starts a terminal login directly");
assert.doesNotMatch(start, /obr::os::schedule\(3L\)/);
assert.match(manage, /terminalSelect\(pid, value\)/);
assert.match(manage, /serviceRequest\(pid, op, buf, input, room, used\)/);

assert.ok(serviceObr.includes("const string SvcConfigPath = \"/etc/init.conf\";"));
assert.ok(serviceObr.includes("svcLoadEntries"), "config parser exists");
assert.ok(serviceObr.includes("svcSerialize"), "config serializer exists");
assert.ok(serviceObr.includes("svcSaveConfig"), "enable/disable persistence exists");
assert.ok(serviceObr.includes("svcDepsValid"), "after dependency validation exists");
assert.ok(serviceObr.includes("svcStartEnabled"), "ordered boot startup exists");
assert.match(serviceObr, /svcSpawn\(e.execPath, e.argLines, e.uid, e.gid, slot\)/);
assert.match(serviceObr, /slot >= 0L \? terminalAttach\(child, slot\) : procSetCtty\(child, -1L\)/);
assert.match(serviceObr, /procPrepareInstall\(core\)[\s\S]*trusted \? loaderInstallTrusted\(core, SvcPathBytes, &size\) : loaderInstall\(core, SvcPathBytes, &size\)[\s\S]*procSpawnConfigured\(0L, core[\s\S]*terminalAttach\(child, slot\)[\s\S]*obr::os::schedule\(core\)/);
assert.match(serviceObr, /statMeta64At\(SvcPathBytes[\s\S]*vfsGuardPath\(SvcPathBytes, SvcPathBytes \+ 8L/);
assert.match(serviceObr, /trusted && node >= 0L && node == vfsLookup\(path\) \? vfsFileCaps\(node\) : 0L/);
assert.match(serviceObr, /granted = granted & procCapsBounding\(child\)/);
assert.match(serviceObr, /if \(slot >= 0L\) \{ granted = granted & ~\(1L << CapAuth\); \}/);
assert.doesNotMatch(serviceObr, /terminalIdle|TerminalCpu|consoleVisible\(|vfsFileCaps\([^)]*arg/);
assert.ok(serviceObr.includes("procSetUidForced(child, uid, gid)"), "daemon identity is enforced by the kernel");
assert.ok(serviceObr.includes("e.restartPolicy == SvcRestartAlways"), "restart policy supervision exists");
assert.ok(serviceObr.includes("procCap(pid, ServiceCap) != 1L"), "service mutations require CAP_SERVICE");
assert.ok(serviceObr.includes("auditAppend(pid, 18L, action, index, result)"), "service changes are audited");
assert.match(serviceObr, /obr::nas::rename\(SvcPendingPath, SvcConfigPath\)/);

assert.match(dispatch, /servicePump\(\);/);
assert.doesNotMatch(dispatch, /serviceService\(|terminalHandoff\(|terminalIsShell\(/);
assert.match(proc, /serviceProcessExit\(pid, code\);/);
assert.match(proc, /while \(index <= 38L\) \{/);
assert.ok(sysshow.includes("kind == 18L") && sysshow.includes("\"service\""));

assert.match(terminalsMr, /terminalAttach\(long pid, long slot\)/);
assert.match(terminalsMr, /terminalSelect\(long pid, long slot\)/);
assert.doesNotMatch(terminals + terminalsMr, /terminalIsShell|terminalSwitch|terminalHandoff|TerminalCpu|\/os\/sh|os::(?:restore|capture|schedule)|procBindCore|loaderWindow/);
assert.ok(!terminals.includes("/bin/login"), "terminal primitive has no hardcoded login path");
assert.ok(!terminals.includes("terminalBoot"), "terminal primitive has no boot policy");
assert.match(terminals, /consoleOwnerAt\(slot\) != pid/);
assert.match(serviceObr, /terminalExit\(pid\)/);
assert.ok(terminals.includes("consoleDetach();"), "empty terminal clears foreground owner");

assert.ok(config.includes("[console-login]"));
assert.match(config, /exec=\/bin\/term\r?\narg=\/bin\/login/);
const fallback = JSON.parse(serviceObr.match(/SvcDefaultConfig = (".*");/)[1]);
assert.deepEqual(fallback.split('\n').filter(s => s && !s.startsWith('#')), config.split(/\r?\n/).filter(s => s && !s.startsWith('#')));
assert.ok(config.includes("user=65534"));
assert.ok(config.includes("group=65534"));
assert.ok(config.includes("console=1"));
assert.ok(config.includes("restart=always"));
assert.ok(config.includes("enabled=yes"));

assert.match(command, /Services = 78L;/);
assert.match(command, /ServiceControl = 79L;/);
assert.match(command, /obr::abi::request\(/);
assert.doesNotMatch(command, /obr::os::svc\(/);
assert.ok(command.includes("status NAME"));
assert.ok(command.includes("start NAME"));
assert.ok(command.includes("stop NAME"));
assert.ok(command.includes("enable NAME"));
assert.ok(command.includes("disable NAME"));
assert.ok(command.includes("reload"));
assert.ok(corpus.commands.some((entry) => entry.name === "service" && entry.command === "service --help" && entry.exit === 0));

console.log("service-manager: /etc/init.conf drives boot, terminals stay generic, CAP_SERVICE control and supervision wired");
