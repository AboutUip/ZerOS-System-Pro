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

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../Root");
const resourceFont = path.resolve(here, "../../../Resource/Font");
const resourceTimeZones = path.resolve(here, "../../../Resource/TimeZone/zoneinfo");
const resourceEnvironment = path.resolve(here, "../../../Resource/Etc/environment");
const resourceProfile = path.resolve(here, "../../../Resource/Etc/profile");
const resourcePasswd = path.resolve(here, "../../../Resource/Etc/passwd");
const resourceShadow = path.resolve(here, "../../../Resource/Etc/shadow");
const resourceNetwork = path.resolve(here, "../../../Resource/Etc/network.conf");
const resourceRelease = path.resolve(here, "../../../Resource/Etc/os-release");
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
export function seedDebug() {
  const boot = path.join(root, "boot");
  fs.mkdirSync(boot, { recursive: true });
  const debug = path.join(boot, "debug");
  if (fs.existsSync(debug)) {
    return;
  }
  fs.writeFileSync(debug, Buffer.from([0]));
}

/** /var/log 是系统日志目录（logger 默认 /var/log/syslog 落在这里）。缺就建，不覆盖已有内容。 */
export function seedVarLog() {
  fs.mkdirSync(path.join(root, "var", "log"), { recursive: true });
}

/** 系统环境变量文件。缺文件时从资源目录放一份，已有内容不覆盖。 */
export function seedEnvironment() {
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
export function seedHome() {
  fs.mkdirSync(path.join(root, "home", "root"), { recursive: true });
  fs.mkdirSync(path.join(root, "home", "guest"), { recursive: true });
}

/** 用户数据库。缺文件时从资源目录放一份，已有内容不覆盖。 */
export function seedUsers() {
  for (const [source, name] of [[resourcePasswd, "passwd"], [resourceShadow, "shadow"]]) {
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
export function seedProfile() {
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
export function seedRelease() {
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

/** 静态网络配置。缺文件才从资源目录放一份，已有内容不覆盖。 */
export function seedNetwork() {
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
export function seedDisplay() {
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
export function copyFonts() {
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
export function copyTimeZones() {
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

function isDirectRun() {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  return pathToFileURL(path.resolve(entry)).href === pathToFileURL(fileURLToPath(import.meta.url)).href;
}

if (isDirectRun()) {
  seedDisplay();
  seedDebug();
  seedVarLog();
  seedEnvironment();
  seedHome();
  seedProfile();
  seedUsers();
  seedNetwork();
  seedRelease();
  copyFonts();
  copyTimeZones();
}
