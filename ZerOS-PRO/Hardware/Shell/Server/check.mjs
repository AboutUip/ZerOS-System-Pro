/* global fetch */
/**
 * 核对 shell 桥只把命令交给已接上的页面，并且按到达顺序一次一条。
 * 不启动客机。页面用一条假连接把命令原文送回。
 */

import { startShellServer } from "./serve.mjs";

function fail(message) {
  throw new Error(message);
}

async function exec(port, command) {
  const url = new URL(`http://127.0.0.1:${String(port)}/exec`);
  url.searchParams.set("command", command);
  const response = await fetch(url);
  const body = await response.json();
  return { status: response.status, body };
}

const listening = await startShellServer(0);
try {
  const absent = await exec(listening.port, "ls");
  if (absent.status !== 503) {
    fail(`missing page status ${String(absent.status)}`);
  }
  const socket = new WebSocket(`ws://127.0.0.1:${String(listening.port)}/session`);
  const seen = [];
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    seen.push(message.command);
    socket.send(JSON.stringify({
      type: "result",
      id: message.id,
      code: 0,
      stdout: message.command,
      stderr: "",
    }));
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error("session failed")));
  });
  const first = await exec(listening.port, "cd dev");
  const second = await exec(listening.port, "ls");
  if (first.status !== 200 || first.body.stdout !== "cd dev" || second.body.stdout !== "ls") {
    fail(`order ${JSON.stringify(seen)} ${JSON.stringify(first.body)} ${JSON.stringify(second.body)}`);
  }
  if (seen.join(",") !== "cd dev,ls") {
    fail(`seen ${seen.join(",")}`);
  }
  socket.close();
  await new Promise((resolve) => socket.addEventListener("close", () => resolve()));
  const gone = await exec(listening.port, "ls");
  if (gone.status !== 503) {
    fail(`closed page status ${String(gone.status)}`);
  }
  process.stdout.write("shell bridge check ok\n");
} finally {
  await new Promise((resolve, reject) => {
    listening.server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}
