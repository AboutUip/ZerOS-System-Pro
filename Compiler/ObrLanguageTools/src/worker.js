"use strict";

// 分词、按需读取头文件与模型查询都留在工作线程。消息按顺序应用；
// 异步读回期间版本或依赖发生变化时，不把旧位置发回编辑器。
const { parentPort } = require("node:worker_threads");
const { Project, key } = require("./project");
const { request } = require("./query");
const project = new Project();
const waiting = new Map();

parentPort.on("message", async message => {
  const { action, file, version, id } = message;
  try {
    switch (action) {
      case "refresh": project.refresh(); return;
      case "configure": project.configure(message.root, message.files, message.includes); return;
      case "open": project.set(file, message.text, version); return;
      case "edit": project.edit(file, message.changes, version); return;
      case "close": project.close(file); return;
      case "invalidate": project.invalidate(file); return;
      case "cancel": waiting.delete(id); return;
    }
    const current = project.open.get(key(file));
    if (!current || current.version !== version) { parentPort.postMessage({ id }); return; }
    waiting.set(id, current);
    const generation = project.generation;
    const data = await request(project, message);
    if (!waiting.has(id)) return;
    const valid = current === project.open.get(key(file)) && current.version === version;
    const dependsOnHeaders = action !== "diagnostics" && action !== "outline";
    parentPort.postMessage({ id, data: valid && (!dependsOnHeaders || generation === project.generation) ? data : undefined });
  } catch (error) {
    parentPort.postMessage({ id, error: `${action}: ${error.stack || error}` });
  } finally {
    if (id) waiting.delete(id);
  }
});
