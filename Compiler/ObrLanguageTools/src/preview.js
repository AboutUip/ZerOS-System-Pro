"use strict";

// 二进制解码仅由显式命令启动，不挂文件装饰器，也不监听所有打开的标签。
// 开发模式和 VSIX 都使用当前扩展自带的解码器。
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const protocolConstants = require("./protocolConstants.generated.js");
exports.protocolConstants = protocolConstants;
exports.protocolSourceIdentity = protocolConstants.PROTOCOL_SOURCE_IDENTITY;

async function decode({ file }) {
  const { readFile } = require("node:fs/promises");
  const bytes = await readFile(file);
  const magic = bytes.toString("ascii", 0, 4);
  if (magic === "ZBIN") {
    const debug = await readFile(file + ".debug").catch(() => null);
    return require("../codecs/zbinView").formatZbinText(bytes, debug);
  }
  if (magic === "ZLO1" || magic === "ZLA1") return require("../codecs/objectView").formatObjectText(bytes);
  if (magic !== "ZPB1" && magic !== "ZNB1") throw new Error("不是 ZBIN / ZPB1 / ZNB1 / ZLO1 / ZLA1 映像");
  const debug = await readFile(file + ".debug", "utf8").catch(() => "");
  return magic === "ZPB1" ? require("../codecs/imageView").formatImageText(bytes, debug) :
    require("../codecs/nativeView").formatNativeText(bytes, debug);
}

if (!isMainThread) {
  decode(workerData).then(text => parentPort.postMessage({ text }), e => parentPort.postMessage({ error: e.message }));
} else {
  exports.open = async function open(uri) {
    const vscode = require("vscode");
    if (uri.scheme !== "file") return;
    const result = await new Promise(resolve => {
      const worker = new Worker(__filename, { workerData: { file: uri.fsPath } });
      worker.once("message", resolve);
      worker.once("error", e => resolve({ error: e.message }));
    });
    if (result.error) return vscode.window.showErrorMessage(result.error);
    const doc = await vscode.workspace.openTextDocument({ language: "zap-binary", content: result.text });
    return vscode.window.showTextDocument(doc, { preview: true });
  };
}
