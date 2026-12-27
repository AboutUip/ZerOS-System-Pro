/**
 * shell 桥的宿主进程。
 * 不由页面启动。对外只有 GET /exec?command=
 * 命令交给当前这一页里的 ZerOS 壳，不启动 Windows 的 cmd。
 * 当前目录留在客机壳里。页面刷新后客机重新起来，目录回到起点。
 * 重启本进程不会清掉还开着的那一页。
 *
 * 启动：node ZerOS-PRO/Hardware/Shell/Server/serve.mjs
 */

import crypto from "node:crypto";
import http from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const Host = "127.0.0.1";
const Port = 8773;
const DefaultMaxHeaderSize = 16 * 1024 * 1024;
const AcceptGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** 当前这一页。页面关掉或刷新时套接字断开，下一条命令不再交给旧客机。 */
let session = null;
let nextId = 1;
/** 同一时间只跑一条，cd 完成之后 ls 才能看见新目录。 */
let chain = Promise.resolve();

function sendJson(response, status, body) {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(payload.length),
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Private-Network": "true",
  });
  response.end(payload);
}

function acceptKey(key) {
  return crypto.createHash("sha1").update(key + AcceptGuid).digest("base64");
}

function sendText(socket, text) {
  const payload = Buffer.from(text, "utf8");
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length]);
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}

function failSession(message) {
  const current = session;
  session = null;
  if (current === null) {
    return;
  }
  for (const waiter of current.pending.values()) {
    waiter.reject(new Error(message));
  }
}

function runOnPage(command) {
  const current = session;
  if (current === null) {
    return Promise.reject(new Error("ZerOS shell is not ready"));
  }
  const id = nextId;
  nextId += 1;
  return new Promise((resolve, reject) => {
    current.pending.set(id, { resolve, reject });
    try {
      sendText(current.socket, JSON.stringify({ type: "command", id, command }));
    } catch (error) {
      current.pending.delete(id);
      reject(error instanceof Error ? error : new Error("ZerOS shell is not ready"));
    }
  });
}

function takeCommand(requestUrl) {
  const url = new URL(requestUrl ?? "/", `http://${Host}`);
  if (url.pathname !== "/exec") {
    return { status: 405, body: { code: -1, stdout: "", stderr: "method or path is not supported" } };
  }
  const command = url.searchParams.get("command");
  if (command === null || command.length < 1) {
    return { status: 400, body: { code: -1, stdout: "", stderr: "command is missing" } };
  }
  return { status: 200, command };
}

async function handleExec(request, response) {
  if (request.method !== "GET") {
    sendJson(response, 405, { code: -1, stdout: "", stderr: "method or path is not supported" });
    return;
  }
  const taken = takeCommand(request.url);
  if (taken.command === undefined) {
    sendJson(response, taken.status, taken.body);
    return;
  }
  const command = taken.command;
  const result = chain.then(() => runOnPage(command));
  chain = result.then(() => undefined, () => undefined);
  try {
    sendJson(response, 200, await result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "ZerOS shell is not ready";
    sendJson(response, 503, { code: -1, stdout: "", stderr: message });
  }
}

function attachSession(request, socket) {
  const upgrade = request.headers.upgrade;
  const key = request.headers["sec-websocket-key"];
  if (request.url !== "/session" || typeof upgrade !== "string" || upgrade.toLowerCase() !== "websocket" || typeof key !== "string") {
    socket.destroy();
    return;
  }
  if (session !== null && session.socket.destroyed !== true) {
    try {
      session.socket.write(Buffer.from([0x88, 0x02, 0x0f, 0xa0]));
    } catch {
      /* 旧连接已经写不进去，直接拆掉。 */
    }
    session.socket.destroy();
    failSession("ZerOS shell is not ready");
  }
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
  );
  const pending = new Map();
  session = { socket, pending };
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const length = buffer[1] & 0x7f;
      let header = 2;
      let size = length;
      if (length === 126) {
        if (buffer.length < 4) {
          return;
        }
        size = buffer.readUInt16BE(2);
        header = 4;
      } else if (length === 127) {
        if (buffer.length < 10) {
          return;
        }
        const wide = buffer.readBigUInt64BE(2);
        if (wide > BigInt(Number.MAX_SAFE_INTEGER)) {
          socket.destroy();
          return;
        }
        size = Number(wide);
        header = 10;
      }
      const masked = (buffer[1] & 0x80) !== 0;
      const maskBytes = masked ? 4 : 0;
      if (buffer.length < header + maskBytes + size) {
        return;
      }
      const opcode = buffer[0] & 0x0f;
      const payload = Buffer.from(buffer.subarray(header + maskBytes, header + maskBytes + size));
      if (masked) {
        const mask = buffer.subarray(header, header + 4);
        for (let index = 0; index < payload.length; index += 1) {
          payload[index] ^= mask[index % 4];
        }
      }
      buffer = buffer.subarray(header + maskBytes + size);
      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode !== 0x1) {
        continue;
      }
      let message;
      try {
        message = JSON.parse(payload.toString("utf8"));
      } catch {
        continue;
      }
      if (message.type !== "result" || !Number.isInteger(message.id)) {
        continue;
      }
      const waiter = pending.get(message.id);
      if (waiter === undefined) {
        continue;
      }
      pending.delete(message.id);
      waiter.resolve({
        code: Number.isInteger(message.code) ? message.code : 0,
        stdout: typeof message.stdout === "string" ? message.stdout : "",
        stderr: typeof message.stderr === "string" ? message.stderr : "",
      });
    }
  });
  socket.on("close", () => {
    if (session !== null && session.socket === socket) {
      failSession("ZerOS shell is not ready");
    }
  });
  socket.on("error", () => {
    if (session !== null && session.socket === socket) {
      failSession("ZerOS shell is not ready");
    }
  });
}

export function startShellServer(port, options = {}) {
  const maxHeaderSize = Number.isInteger(options.maxHeaderSize) && options.maxHeaderSize > 0
    ? options.maxHeaderSize
    : DefaultMaxHeaderSize;
  const server = http.createServer({ maxHeaderSize }, (request, response) => {
    void handleExec(request, response).catch((error) => {
      const message = error instanceof Error ? error.message : "shell bridge failed";
      sendJson(response, 500, { code: -1, stdout: "", stderr: message });
    });
  });
  server.on("upgrade", (request, socket) => {
    attachSession(request, socket);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, Host, () => {
      const address = server.address();
      const listening = typeof address === "object" && address !== null ? address.port : port;
      resolve({ server, port: listening });
    });
  });
}

function isDirectRun() {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  return pathToFileURL(path.resolve(entry)).href === pathToFileURL(fileURLToPath(import.meta.url)).href;
}

if (isDirectRun()) {
  startShellServer(Port).then(
    (listening) => {
      process.stdout.write(`shell bridge http://${Host}:${String(listening.port)}/exec\n`);
    },
    (error) => {
      const message = error instanceof Error ? error.message : "shell bridge did not listen";
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    },
  );
}
