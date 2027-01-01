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
  const { formatZbinImage, isZbin, parseZbin } = require("../codecs/zbinView");
  if (!isZbin(bytes)) throw new Error("不是 ZBIN 容器");
  const image = parseZbin(bytes);
  const debug = await readFile(file + ".debug").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  return formatZbinImage(image, debug);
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
      worker.once("exit", code => resolve({ error: `ZBIN 预览进程提前退出：${code}` }));
    });
    if (result.error) return vscode.window.showErrorMessage(result.error);
    const doc = await vscode.workspace.openTextDocument({ language: "zap-binary", content: result.text });
    return vscode.window.showTextDocument(doc, { preview: true });
  };
}
