/**
 * Starter/service manager architecture regression.
 *
 * The boot path must not hardcode login or shell: kernel start asks the
 * service manager to read /etc/init.conf, terminals stay a generic spawn
 * primitive, service 101 exposes query/control with CAP_SERVICE, and the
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
const proc = read("ZerOS-PRO/Kernel/Proc/proc.obr");
const config = read("ZerOS-PRO/Resource/Etc/init.conf");
const command = read("ZerOS-PRO/Resource/Bin/service.obr");
const systemInit = read("ZerOS-PRO/System/Init/init.obr");
const systemSession = read("ZerOS-PRO/System/Session/session.obr");
const sysshow = read("ZerOS-PRO/Kernel/Sys/sysshow.obr");
const corpus = JSON.parse(read("Compiler/Debugger/Tools/ztrace-corpus.json"));

assert.match(serviceMr, /const long ServiceCap = 38L;/);
assert.match(serviceMr, /deRfun serviceInit\(\): long;/);
assert.match(serviceMr, /deRfun serviceService\(long home, long pid\): long;/);
assert.match(serviceMr, /deRfun servicePump\(\): void;/);
assert.match(serviceMr, /deRfun serviceProcessExit\(long pid, long code\): void;/);
assert.match(serviceMr, /deRfun serviceConsoleStartSlot\(long slot, long parent\): long;/);

assert.ok(start.includes("result = serviceInit();"), "boot delegates startup to serviceInit()");
assert.ok(!start.includes("terminalBoot()"), "boot no longer starts a terminal login directly");

assert.ok(serviceObr.includes("const string SvcConfigPath = \"/etc/init.conf\";"));
assert.ok(serviceObr.includes("svcLoadEntries"), "config parser exists");
assert.ok(serviceObr.includes("svcSerialize"), "config serializer exists");
assert.ok(serviceObr.includes("svcSaveConfig"), "enable/disable persistence exists");
assert.ok(serviceObr.includes("svcDepsValid"), "after dependency validation exists");
assert.ok(serviceObr.includes("svcStartEnabled"), "ordered boot startup exists");
assert.ok(serviceObr.includes("svcSpawnDaemon"), "non-console daemon spawn exists");
assert.ok(serviceObr.includes("procSetUidForced(child, uid, gid)"), "daemon identity is enforced by the kernel");
assert.ok(serviceObr.includes("e.restartPolicy == SvcRestartAlways"), "restart policy supervision exists");
assert.ok(serviceObr.includes("procCap(pid, ServiceCap) != 1L"), "service mutations require CAP_SERVICE");
assert.ok(serviceObr.includes("auditAppend(pid, 18L, op, index, result)"), "service changes are audited");

assert.match(dispatch, /if \(service == 101L\) \{ return serviceService\(home, pid\); \}/);
assert.match(dispatch, /servicePump\(\);/);
assert.match(proc, /serviceProcessExit\(pid, code\);/);
assert.match(proc, /while \(index <= 38L\) \{/);
assert.ok(sysshow.includes("kind == 18L") && sysshow.includes("\"service\""));

assert.ok(terminals.includes("deRfun terminalSpawn(long slot, long parent, string path, string argLines, long uid, long gid): long"));
assert.ok(terminalsMr.includes("deRfun terminalSpawn"), "terminal spawn is public to the service manager");
assert.ok(!terminals.includes("/bin/login"), "terminal primitive has no hardcoded login path");
assert.ok(!terminals.includes("terminalBoot"), "terminal primitive has no boot policy");
assert.ok(terminals.includes("procSetUidForced(pid, uid, gid)"), "terminal service identity comes from config");
assert.ok(terminals.includes("long fileCaps = binNode >= 0L ? vfsFileCaps(binNode) : 0L;"));
assert.ok(terminals.includes("consoleDetach();"), "empty terminal clears foreground owner");

assert.ok(config.includes("[console-login]"));
assert.ok(config.includes("exec=/bin/login"));
assert.ok(config.includes("user=65534"));
assert.ok(config.includes("group=65534"));
assert.ok(config.includes("console=1"));
assert.ok(config.includes("restart=always"));
assert.ok(config.includes("enabled=yes"));
assert.ok(!systemInit.includes("/bin/login") && !systemInit.includes("/os/sh") && !systemInit.includes("spawn("), "compat init carries no startup policy");
assert.ok(!systemSession.includes("/bin/login") && !systemSession.includes("/os/sh"), "compat session has no hardcoded startup item");

assert.ok(command.includes("usage: service [COMMAND] [NAME]"));
assert.ok(command.includes("obr::os::svc(101L)"));
assert.ok(command.includes("status NAME"));
assert.ok(command.includes("start NAME"));
assert.ok(command.includes("stop NAME"));
assert.ok(command.includes("enable NAME"));
assert.ok(command.includes("disable NAME"));
assert.ok(command.includes("reload"));
assert.ok(corpus.commands.some((entry) => entry.name === "service" && entry.command === "service --help" && entry.exit === 0));

console.log("service-manager: /etc/init.conf drives boot, terminals stay generic, CAP_SERVICE control and supervision wired");
