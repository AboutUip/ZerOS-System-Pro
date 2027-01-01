/**
 * 把资源目录整理进 NAS 的运行时树。
 * 编译内核之后执行：node ZerOS-PRO/Hardware/Nas/Server/provision.mjs
 *
 * /boot/display 不是源码。文件还不存在时，按显示器驱动的默认宽高写成四个八位组。
 * 这四个八位组是固定档。页面之后可能再写第五个模式字节：0 固定，1 auto。缺这个字节仍是固定档。
 * 已经由 BIOS 或换分辨率改过的文件留着，重编不覆盖。
 * /boot/debug 也不是源码。缺文件时写成一个八位组 0，表示调试关闭。已经改过的不覆盖。
 * 字体源在 ZerOS-PRO/Resource/Font。这里拷到客路径 /font，并标成只读。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applicationAliases, applicationInstall, paths, takeGuestRoot } from "../../../../Toolchain/Build/Plan.mjs";
import { atomicWriteFileSync, collectZbinOutputArtifacts, writeZbinArtifactBundle } from "../../../../Toolchain/Build/ZbinSupport.mjs";
import { hashFile } from "../../../../Toolchain/Build/Cache.mjs";
import { validateBootRomImages, validateProvisionedImages as validateImages } from "./provision-images.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const guestRoot = () => paths(repo).root;
const resourceFont = path.resolve(here, "../../../Resource/Font");
const resourceTimeZones = path.resolve(here, "../../../Resource/TimeZone/zoneinfo");
const resourceEnvironment = path.resolve(here, "../../../Resource/Etc/environment");
const resourceProfile = path.resolve(here, "../../../Resource/Etc/profile");
const resourceRc = path.resolve(here, "../../../Resource/Etc/rc");
const resourceInitConf = path.resolve(here, "../../../Resource/Etc/init.conf");
const resourcePasswd = path.resolve(here, "../../../Resource/Etc/passwd");
const resourceShadow = path.resolve(here, "../../../Resource/Etc/shadow");
const resourceGroup = path.resolve(here, "../../../Resource/Etc/group");
const resourceSudoers = path.resolve(here, "../../../Resource/Etc/sudoers");
const resourceNetwork = path.resolve(here, "../../../Resource/Etc/network.conf");
const resourceRelease = path.resolve(here, "../../../Resource/Etc/os-release");
const resourceCaBundle = path.resolve(here, "../../../Resource/Etc/ssl/ca-bundle.pem");
const driverSource = path.resolve(here, "../../../../Driver/Display/panel.obr");
const hostSource = path.resolve(here, "../../Display/Config/DisplayConfig.ts");

/** 从驱动函数和宿主常量读出同一档默认宽高。两边不一致就停下。 */
export function readDisplayDefault() {
  const driver = fs.readFileSync(driverSource, "utf8");
  const host = fs.readFileSync(hostSource, "utf8");
  const width = pair(driver, "panel::defaultWidth", host, "DefaultWidth");
  const height = pair(driver, "panel::defaultHeight", host, "DefaultHeight");
  return { width, height };
}

function pair(driver, driverName, host, hostName) {
  const fromDriver = new RegExp(`deRfun ${driverName}\\(\\): long \\{\\r?\\n  return (\\d+)L;`).exec(driver);
  const fromHost = new RegExp(`export const ${hostName} = (\\d+);`).exec(host);
  if (fromDriver === null || fromHost === null || fromDriver[1] !== fromHost[1]) {
    throw new Error(`显示器默认 ${driverName} 和 ${hostName} 不一致`);
  }
  return Number(fromDriver[1]);
}

/** 缺文件时写成一个八位组 0。已有文件不改。0 是关，1 是开，和固件的 8128 同一档。 */
export function seedDebug(root = guestRoot()) {
  const boot = path.join(root, "boot");
  fs.mkdirSync(boot, { recursive: true });
  const debug = path.join(boot, "debug");
  if (fs.existsSync(debug)) {
    return;
  }
  fs.writeFileSync(debug, Buffer.from([0]));
}

/** /var/log 是系统日志目录（logger 默认 /var/log/syslog 落在这里）。缺就建，不覆盖已有内容。 */
export function seedVarLog(root = guestRoot()) {
  fs.mkdirSync(path.join(root, "var", "log"), { recursive: true });
}

/** 客根运行所需的标准空目录。只建目录，不改写已经存在的文件。 */
export function seedRuntimeDirs(root = guestRoot()) {
  for (const dir of ["temp", "tmp", "share/man"]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
}

/** /etc/rc 登录入口脚本。缺文件才从资源目录放一份，已有内容不覆盖。 */
export function seedRc(root = guestRoot()) {
  if (!fs.existsSync(resourceRc)) {
    throw new Error(`没有 /etc/rc 资源 ${resourceRc}`);
  }
  const etc = path.join(root, "etc");
  fs.mkdirSync(etc, { recursive: true });
  const dest = path.join(etc, "rc");
  if (!fs.existsSync(dest)) {
    fs.copyFileSync(resourceRc, dest);
  }
}

/** Seed /etc/init.conf only when absent; runtime enable/disable edits stay intact. */
export function seedInitConf(root = guestRoot()) {
  if (!fs.existsSync(resourceInitConf)) {
    throw new Error(`missing /etc/init.conf resource ${resourceInitConf}`);
  }
  const etc = path.join(root, "etc");
  fs.mkdirSync(etc, { recursive: true });
  const dest = path.join(etc, "init.conf");
  if (!fs.existsSync(dest)) {
    fs.copyFileSync(resourceInitConf, dest);
  }
}

/** 诊断启动（/boot/diagnostics 存在且不是故障屏模式 2/50）才需要 ZXD2 完整自检夹具。 */
export function diagnosticBootRequested(rootDir = guestRoot()) {
  const marker = path.join(rootDir, "boot", "diagnostics");
  try {
    if (!fs.statSync(marker).isFile()) return false;
    const data = fs.readFileSync(marker);
    if (data.length === 0) return true;
    return data[0] !== 2 && data[0] !== 50;
  } catch {
    return false;
  }
}

/** 客机内核 ZXD2 诊断自检所需的确定性 512 MiB 夹具与数据文件；正常客根不生成。 */
export function seedZxd2Fixture(rootDir = guestRoot()) {
  const tmp = path.join(rootDir, "tmp");
  fs.mkdirSync(tmp, { recursive: true });
  const bigPath = path.join(tmp, "big512.bin");
  const bigBytes = 536870912;
  const headValue = 0x12345678;
  const tailValue = 0x9abcdef0;
  let valid = false;
  try {
    if (fs.statSync(bigPath).size === bigBytes) {
      const fd = fs.openSync(bigPath, "r");
      const head = Buffer.alloc(4);
      const tail = Buffer.alloc(4);
      try {
        fs.readSync(fd, head, 0, 4, 0);
        fs.readSync(fd, tail, 0, 4, bigBytes - 4);
      } finally {
        fs.closeSync(fd);
      }
      valid = head.readUInt32LE(0) === headValue && tail.readUInt32LE(0) === tailValue;
    }
  } catch {
    valid = false;
  }
  if (!valid) {
    const fd = fs.openSync(bigPath, "w");
    try {
      const chunk = Buffer.alloc(1024 * 1024, 0x5a);
      for (let index = 0; index < bigBytes / chunk.length; index += 1) {
        fs.writeSync(fd, chunk, 0, chunk.length, index * chunk.length);
      }
      const head = Buffer.alloc(4);
      const tail = Buffer.alloc(4);
      head.writeUInt32LE(headValue, 0);
      tail.writeUInt32LE(tailValue, 0);
      fs.writeSync(fd, head, 0, 4, 0);
      fs.writeSync(fd, tail, 0, 4, bigBytes - 4);
    } finally {
      fs.closeSync(fd);
    }
  }
  const dataPath = path.join(tmp, "zxd2-data.txt");
  if (!fs.existsSync(dataPath)) {
    fs.writeFileSync(dataPath, "hello zxd2");
  }
}

/** 仅在诊断启动标记存在时生成 ZXD2 夹具；正常启动直接返回 false，不创建大文件。 */
export function seedZxd2FixtureIfDiagnostic(rootDir = guestRoot()) {
  if (!diagnosticBootRequested(rootDir)) return false;
  seedZxd2Fixture(rootDir);
  return true;
}

/** 正常客根清理遗留 ZXD2 诊断夹具；诊断启动则补齐夹具。 */
export function syncZxd2Fixture(rootDir = guestRoot()) {
  if (diagnosticBootRequested(rootDir)) {
    seedZxd2Fixture(rootDir);
    return true;
  }
  fs.rmSync(path.join(rootDir, "tmp", "big512.bin"), { force: true });
  fs.rmSync(path.join(rootDir, "tmp", "zxd2-data.txt"), { force: true });
  return false;
}

/** Migrate the old Windows 0666 default only for freshly verified system
 * libraries. Never confer trust on arbitrary files found in an existing volume.
 * Use on an offline volume; the running NAS owns its in-memory metadata. */
export function repairInstalledLibraryModes(rootDir, expected) {
  if (expected.size === 0) return [];
  const metaPath = path.join(rootDir, '.zeros-meta.json');
  const meta = fs.lstatSync(metaPath, { throwIfNoEntry: false });
  if (!meta) return [];
  if (!meta.isFile() || meta.nlink !== 1) throw new Error('invalid volume metadata file');
  const original = fs.readFileSync(metaPath);
  const data = JSON.parse(original);
  const changed = [];
  const lib = path.join(rootDir, 'lib');
  if (!fs.lstatSync(lib).isDirectory()) throw new Error('invalid system library directory');
  for (const [name, digest] of expected) {
    if (!/^[A-Za-z_][\w.-]*\.zdll$/u.test(name)) throw new Error('invalid installed library name');
    const key = `/lib/${name}`;
    const record = data[key];
    if (record?.mode !== 0o666 || record.uid !== 0 || record.gid !== 0 ||
        record.context !== 'system_u:object_r:bin_t:s0' || (record.generation ?? 1) !== 1) continue;
    const file = path.join(lib, name);
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || hashFile(file) !== digest) {
      throw new Error(`installed library differs from the verified image: ${key}`);
    }
    record.mode = 0o644;
    record.generation = 2;
    changed.push(key);
  }
  if (changed.length) {
    if (!fs.readFileSync(metaPath).equals(original)) throw new Error('volume metadata changed during installation');
    atomicWriteFileSync(metaPath, `${JSON.stringify(data)}\n`);
  }
  return changed;
}

/** 新客卷的权限/属主侧车。已有条目保留，只补齐标准系统路径。 */
export function seedVolumeMeta(rootDir = guestRoot()) {
  const metaPath = path.join(rootDir, ".zeros-meta.json");
  let metadata = {};
  if (fs.existsSync(metaPath)) {
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      metadata = parsed;
    }
  }
  const etc = "system_u:object_r:etc_t:s0";
  const homeCtx = "system_u:object_r:home_t:s0";
  const guestCtx = "user_u:object_r:user_home_t:s0";
  const rootCtx = "system_u:object_r:admin_home_t:s0";
  const tmpCtx = "system_u:object_r:tmp_t:s0";
  const secret = "system_u:object_r:secret_t:s0";
  const defaults = {
    "/": { mode: 493, uid: 0, gid: 0, context: "system_u:object_r:root_t:s0", defaultContext: "system_u:object_r:default_t:s0" },
    "/home/root": { mode: 448, uid: 0, gid: 0, context: rootCtx, defaultContext: rootCtx },
    "/home/guest": { mode: 448, uid: 1000, gid: 1000, context: guestCtx, defaultContext: guestCtx },
    "/etc": { mode: 493, uid: 0, gid: 0, context: etc, defaultContext: etc },
    "/home": { mode: 493, uid: 0, gid: 0, context: homeCtx, defaultContext: "user_u:object_r:home_t:s0" },
    "/tmp": { mode: 511, uid: 0, gid: 0, context: tmpCtx, defaultContext: tmpCtx },
    "/etc/passwd": { mode: 420, uid: 0, gid: 0, context: etc },
    "/etc/shadow": { mode: 384, uid: 0, gid: 0, context: secret },
    "/etc/group": { mode: 420, uid: 0, gid: 0, context: etc },
    "/etc/sudoers": { mode: 288, uid: 0, gid: 0, context: secret },
    "/etc/init.conf": { mode: 420, uid: 0, gid: 0, context: etc },
  };
  // A Windows host may report ordinary files as 0666. Assign the guest's
  // permissions at installation time. Existing owner/mode decisions survive.
  const binaries = "system_u:object_r:bin_t:s0";
  for (const dir of ["app", "bin", "os", "drivers", "kernel", "lib"]) {
    const folder = path.join(rootDir, dir);
    if (!fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) continue;
    defaults[`/${dir}`] = { mode: 0o755, uid: 0, gid: 0, context: binaries, defaultContext: binaries };
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const data = dir === "lib" || /\.(?:debug|manifest|obrmeta|drvmeta|index)$/u.test(entry.name);
      defaults[`/${dir}/${entry.name}`] = { mode: data ? 0o644 : 0o755, uid: 0, gid: 0, context: binaries };
    }
  }
  let changed = false;
  for (const [key, value] of Object.entries(defaults)) {
    if (metadata[key] === undefined) {
      metadata[key] = value;
      changed = true;
    }
  }
  if (!fs.existsSync(path.join(rootDir, "tmp", "zxd2-data.txt")) && metadata["/tmp/zxd2-data.txt"] !== undefined) {
    delete metadata["/tmp/zxd2-data.txt"];
    changed = true;
  }
  if (changed || !fs.existsSync(metaPath)) {
    const ordered = {};
    for (const key of Object.keys(metadata).sort((left, right) => left.localeCompare(right, "en"))) {
      ordered[key] = metadata[key];
    }
    fs.writeFileSync(metaPath, `${JSON.stringify(ordered)}\n`);
  }
}

/** 系统环境变量文件。缺文件时从资源目录放一份，已有内容不覆盖。 */
export function seedEnvironment(root = guestRoot()) {
  if (!fs.existsSync(resourceEnvironment)) {
    throw new Error(`没有系统环境资源 ${resourceEnvironment}`);
  }
  const etc = path.join(root, "etc");
  fs.mkdirSync(etc, { recursive: true });
  const dest = path.join(etc, "environment");
  if (!fs.existsSync(dest)) {
    fs.copyFileSync(resourceEnvironment, dest);
  }
}

/** 默认用户主目录。缺目录才建，不用它清掉用户文件。 */
export function seedHome(root = guestRoot()) {
  fs.mkdirSync(path.join(root, "home", "root"), { recursive: true });
  fs.mkdirSync(path.join(root, "home", "guest"), { recursive: true });
}

/** 用户数据库。缺文件时从资源目录放一份，已有内容不覆盖。 */
export function seedUsers(root = guestRoot()) {
  for (const [source, name] of [[resourcePasswd, "passwd"], [resourceShadow, "shadow"], [resourceGroup, "group"], [resourceSudoers, "sudoers"]]) {
    if (!fs.existsSync(source)) {
      throw new Error(`没有用户数据库资源 ${source}`);
    }
    const etc = path.join(root, "etc");
    fs.mkdirSync(etc, { recursive: true });
    const dest = path.join(etc, name);
    if (!fs.existsSync(dest)) {
      fs.copyFileSync(source, dest);
    }
  }
}

/** /etc/profile 登录脚本。缺文件才从资源目录放一份。 */
export function seedProfile(root = guestRoot()) {
  for (const leaf of ['terminal.conf', 'shrc']) {
    const dest = path.join(root, 'etc', leaf);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (!fs.existsSync(dest)) fs.copyFileSync(path.join(path.dirname(resourceProfile), leaf), dest);
  }
  if (!fs.existsSync(resourceProfile)) {
    throw new Error(`没有登录脚本资源 ${resourceProfile}`);
  }
  const etc = path.join(root, "etc");
  fs.mkdirSync(etc, { recursive: true });
  const dest = path.join(etc, "profile");
  if (!fs.existsSync(dest)) {
    fs.copyFileSync(resourceProfile, dest);
  }
}

/** 发行版标识。缺文件才从资源目录放一份，已有内容不覆盖。 */
export function seedRelease(root = guestRoot()) {
  if (!fs.existsSync(resourceRelease)) {
    throw new Error(`没有发行版标识 ${resourceRelease}`);
  }
  const etc = path.join(root, "etc");
  fs.mkdirSync(etc, { recursive: true });
  const dest = path.join(etc, "os-release");
  if (!fs.existsSync(dest)) {
    fs.copyFileSync(resourceRelease, dest);
  }
}

/** 系统默认 CA bundle。缺文件或资源更新时同步默认路径，不碰用户自建 cert。 */
export function seedCaBundle(rootDir = guestRoot()) {
  if (!fs.existsSync(resourceCaBundle)) {
    throw new Error(`没有 CA 证书 bundle 资源 ${resourceCaBundle}`);
  }
  const certDir = path.join(rootDir, "etc", "ssl", "certs");
  fs.mkdirSync(certDir, { recursive: true });
  const dest = path.join(certDir, "ca-bundle.pem");
  const source = fs.readFileSync(resourceCaBundle);
  let current = null;
  try {
    current = fs.readFileSync(dest);
  } catch {
    current = null;
  }
  if (current === null || !current.equals(source)) {
    fs.writeFileSync(dest, source);
  }
}

/** 默认网络配置（wire=radio + ip=dhcp：radio station 取 MAC 后 DHCP 配置地址/网关/DNS；显式 virtual/loopback/udp/静态地址由配置覆盖）。缺文件才从资源目录放一份，已有内容不覆盖。 */
export function seedNetwork(root = guestRoot()) {
  if (!fs.existsSync(resourceNetwork)) {
    throw new Error(`没有网络配置资源 ${resourceNetwork}`);
  }
  const etc = path.join(root, "etc");
  fs.mkdirSync(etc, { recursive: true });
  const dest = path.join(etc, "network.conf");
  if (!fs.existsSync(dest)) {
    fs.copyFileSync(resourceNetwork, dest);
  }
}

/** 缺文件时写成小端 16 位宽、小端 16 位高。已有文件不改。 */
export function seedDisplay(root = guestRoot()) {
  const boot = path.join(root, "boot");
  const display = path.join(boot, "display");
  if (fs.existsSync(display)) {
    return;
  }
  const size = readDisplayDefault();
  fs.mkdirSync(boot, { recursive: true });
  const bytes = Buffer.alloc(4);
  bytes.writeUInt16LE(size.width, 0);
  bytes.writeUInt16LE(size.height, 2);
  fs.writeFileSync(display, bytes);
}

/** 用资源目录覆盖 /font，然后把每个文件标成只读。 */
export function copyFonts(root = guestRoot()) {
  if (!fs.existsSync(resourceFont)) {
    throw new Error(`没有字体资源 ${resourceFont}`);
  }
  const destDir = path.join(root, "font");
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of fs.readdirSync(resourceFont)) {
    const from = path.join(resourceFont, name);
    if (!fs.statSync(from).isFile()) {
      continue;
    }
    const to = path.join(destDir, name);
    if (fs.existsSync(to)) {
      fs.chmodSync(to, 0o666);
    }
    fs.copyFileSync(from, to);
    fs.chmodSync(to, 0o444);
  }
}

/** 用随系统发布的 IANA 数据覆盖客根时区数据库。 */
export function copyTimeZones(root = guestRoot()) {
  if (!fs.existsSync(resourceTimeZones)) {
    throw new Error(`没有时区数据库 ${resourceTimeZones}`);
  }
  const destDir = path.join(root, "usr", "share", "zoneinfo");
  fs.mkdirSync(destDir, { recursive: true });
  function isPythonArtifact(name, isDirectory) {
    return (isDirectory && name === "__pycache__")
      || (!isDirectory && (name === "__init__.py" || /\.(?:pyc|pyo|pyd)$/i.test(name)));
  }
  function removePythonArtifacts(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (isPythonArtifact(entry.name, entry.isDirectory())) {
        fs.rmSync(full, { recursive: entry.isDirectory(), force: true });
      } else if (entry.isDirectory()) {
        removePythonArtifacts(full);
      }
    }
  }
  function setTreeMode(dir, fileMode, directoryMode) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        setTreeMode(full, fileMode, directoryMode);
      } else if (entry.isFile()) {
        fs.chmodSync(full, fileMode);
      }
    }
    fs.chmodSync(dir, directoryMode);
  }
  if (fs.existsSync(destDir)) {
    setTreeMode(destDir, 0o644, 0o755);
    removePythonArtifacts(destDir);
  }
  fs.cpSync(resourceTimeZones, destDir, {
    recursive: true,
    force: true,
    filter(source) {
      const relative = path.relative(resourceTimeZones, source);
      const segments = relative.split(path.sep);
      return path.basename(source) !== "__init__.py"
        && !segments.includes("__pycache__")
        && !/\.(?:pyc|pyo|pyd)$/i.test(path.basename(source));
    },
  });
  setTreeMode(destDir, 0o444, 0o555);
}

export { validateImages as validateProvisionedImages };

/** Install PATH aliases as copies of the same image, including on Windows. */
function installAppAliases({ output: source, aliases }) {
  if (!fs.existsSync(source)) return;
  const primaryName = path.basename(source);
  const artifacts = collectZbinOutputArtifacts(source, primaryName);
  for (const dest of aliases) {
    writeZbinArtifactBundle({ artifacts, outputPath: dest, primaryName, removeAbsentModuleMeta: true });
  }
}

export function installVim(root = guestRoot()) {
  installAppAliases(applicationInstall(root, "vim"));
}

function isDirectRun() {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  return pathToFileURL(path.resolve(entry)).href === pathToFileURL(fileURLToPath(import.meta.url)).href;
}

export function provisionGuestRoot(root = guestRoot()) {
  const summary = validateImages(root);
  seedDisplay(root);
  seedDebug(root);
  seedVarLog(root);
  seedRuntimeDirs(root);
  seedRc(root);
  seedInitConf(root);
  seedEnvironment(root);
  seedHome(root);
  seedProfile(root);
  seedUsers(root);
  seedNetwork(root);
  seedRelease(root);
  seedCaBundle(root);
  for (const entry of applicationAliases(root)) installAppAliases(entry);
  syncZxd2Fixture(root);
  seedVolumeMeta(root);
  copyFonts(root);
  copyTimeZones(root);
  return summary;
}

if (isDirectRun()) {
  try {
    const args = process.argv.slice(2);
    const root = paths(repo, { root: takeGuestRoot(args) }).root;
    if (args[0] === "--firmware" && args.length === 2) {
      const rom = validateBootRomImages(args[1]);
      console.log(`provision firmware ok checked=${rom.checked} formats=${JSON.stringify(rom.formats)}`);
    } else if (args.length > 0) {
      throw new Error(`unknown arguments: ${args.join(" ")}`);
    }
    const summary = provisionGuestRoot(root);
    console.log(`provision images ok checked=${summary.checked} formats=${JSON.stringify(summary.formats)}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
