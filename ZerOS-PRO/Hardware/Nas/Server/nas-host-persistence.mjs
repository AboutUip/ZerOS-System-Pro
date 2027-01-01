import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";

const idleMs = 5000;
const queueLimit = 32;
const waiting = [];
let helper;
let mounted = 0;

/* Windows PowerShell's Add-Type can launch a compiler and write temporary
   files. Define the four Win32 imports in memory instead. The fixed worker
   reads paths as UTF-8 JSON, never as PowerShell source or command arguments. */
const windowsWorker = Buffer.from(`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
try {
  # Also stop if the parent exits during a blocked native call. The callback
  # is a CLR delegate so it does not need a PowerShell runspace.
  $parent = [Diagnostics.Process]::GetProcessById([int]$env:ZEROS_NAS_PARENT_PID)
  $processType = [Diagnostics.Process]
  $instance = [Linq.Expressions.Expression]::Call($processType.GetMethod('GetCurrentProcess'))
  $kill = [Linq.Expressions.Expression]::Call($instance, $processType.GetMethod('Kill', [type[]]@()))
  $parameters = [Linq.Expressions.ParameterExpression[]]@(
    [Linq.Expressions.Expression]::Parameter([object]),
    [Linq.Expressions.Expression]::Parameter([EventArgs]))
  $parent.add_Exited([Linq.Expressions.Expression]::Lambda([EventHandler], $kill, $parameters).Compile())
  $parent.EnableRaisingEvents = $true

  $assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly(
    [Reflection.AssemblyName]::new('NasFileOperations'), [Reflection.Emit.AssemblyBuilderAccess]::Run)
  $type = $assembly.DefineDynamicModule('Native').DefineType('NasFileOperations')
  function Add-NativeMethod($name, [type]$result, [type[]]$arguments) {
    $method = $type.DefinePInvokeMethod($name, 'kernel32.dll', $name,
      [Reflection.MethodAttributes]'Public, Static, PinvokeImpl',
      [Reflection.CallingConventions]::Standard, $result, $arguments,
      [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
    $method.SetImplementationFlags($method.GetMethodImplementationFlags() -bor [Reflection.MethodImplAttributes]::PreserveSig)
  }
  $safeHandle = [Microsoft.Win32.SafeHandles.SafeFileHandle]
  Add-NativeMethod 'CreateFileW' $safeHandle @([string], [uint32], [uint32], [IntPtr], [uint32], [uint32], [IntPtr])
  Add-NativeMethod 'GetFileInformationByHandleEx' ([bool]) @($safeHandle, [int], [IntPtr], [uint32])
  Add-NativeMethod 'FlushFileBuffers' ([bool]) @($safeHandle)
  Add-NativeMethod 'SetFileInformationByHandle' ([bool]) @($safeHandle, [int], [byte[]], [uint32])
  $native = $type.CreateType()

  function Sync-NasDirectory([string]$target) {
    # GENERIC_WRITE, share read/write/delete, BACKUP_SEMANTICS | OPEN_REPARSE_POINT.
    $handle = $native::CreateFileW($target, 0x40000000, 7, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero)
    try {
      if ($handle.IsInvalid) { return $false }
      $tag = [Runtime.InteropServices.Marshal]::AllocHGlobal(8)
      try {
        # FileAttributeTagInfo: accept a directory, but never a reparse point.
        return ($native::GetFileInformationByHandleEx($handle, 9, $tag, 8) -and
          ([Runtime.InteropServices.Marshal]::ReadInt32($tag) -band 0x410) -eq 0x10 -and
          $native::FlushFileBuffers($handle))
      } finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($tag) }
    } finally { $handle.Dispose() }
  }

  function Rename-NasFile([string]$source, [string]$target, [bool]$replace) {
    $handle = $native::CreateFileW($source, 0x10000, 7, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero)
    try {
      if ($handle.IsInvalid) { return $false }
      $name = [Text.Encoding]::Unicode.GetBytes($target)
      $lengthOffset = [IntPtr]::Size * 2
      $record = [byte[]]::new($lengthOffset + 4 + $name.Length + 2)
      # FileRenameInfoEx: POSIX_SEMANTICS | REPLACE_IF_EXISTS preserves open target handles.
      $flags = if ($replace) { 3 } else { 0 }
      [BitConverter]::GetBytes([int]$flags).CopyTo($record, 0)
      [BitConverter]::GetBytes($name.Length).CopyTo($record, $lengthOffset)
      $name.CopyTo($record, $lengthOffset + 4)
      return $native::SetFileInformationByHandle($handle, 22, $record, $record.Length)
    } finally { $handle.Dispose() }
  }

  function Send-Reply([string]$value) {
    [Console]::Out.Write($value + [char]10)
    [Console]::Out.Flush()
  }
  Send-Reply 'R'
  while ($null -ne ($line = [Console]::ReadLine())) {
    $request = ConvertFrom-Json -InputObject $line
    switch -CaseSensitive ($request.operation) {
      'sync' {
        $ok = $true
        foreach ($directory in $request.targets) {
          if (-not (Sync-NasDirectory $directory)) { $ok = $false; break }
        }
      }
      'rename' { $ok = Rename-NasFile $request.source $request.target $request.replace }
      default { exit 1 }
    }
    if ($ok) { Send-Reply '1' } else { Send-Reply '0' }
  }
} catch { exit 1 }
finally { if ($null -ne $parent) { $parent.Dispose() } }
`, "utf16le").toString("base64");

function settle(request, result) {
  clearTimeout(request.timer);
  request.resolve(result);
}

function stop(state, idle = false) {
  if (state.stopping) return;
  state.stopping = true;
  clearTimeout(state.idleTimer);
  if (idle) {
    state.child.stdin.end();
    state.killTimer = setTimeout(() => state.child.kill(), 250).unref();
  } else {
    state.child.kill();
  }
}

function start() {
  const system = process.env.SystemRoot;
  if (!system || !path.isAbsolute(system)) return;
  const child = spawn(path.join(system, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", windowsWorker], {
      windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, ZEROS_NAS_PARENT_PID: String(process.pid) },
    });
  const state = { child, ready: false, stopping: false, idle: false, current: null, reply: "" };
  const startupTimer = setTimeout(() => stop(state), 7000).unref();
  const parentExit = () => child.kill();
  process.once("exit", parentExit);
  child.once("close", () => {
    clearTimeout(startupTimer);
    process.removeListener("exit", parentExit);
    clearTimeout(state.idleTimer);
    clearTimeout(state.killTimer);
    helper = undefined;
    // The caller may inspect the namespace after an unknown rename. Reap the
    // worker first so it can no longer change that namespace.
    if (state.current) settle(state.current, null);
    if (!state.ready && !state.startupAbandoned) {
      for (const request of waiting.splice(0)) settle(request, false);
    }
    pump();
  });
  child.on("error", () => stop(state));
  child.stdin.on("error", () => stop(state));
  child.stdin.once("close", () => stop(state));
  child.stdout.on("error", () => stop(state));
  child.stdout.once("end", () => stop(state));
  child.stdout.setEncoding("ascii").on("data", chunk => {
    if (state.stopping) return;
    state.reply += chunk;
    if (state.reply.length < 2) return;
    const reply = state.reply;
    state.reply = "";
    if (!state.ready && reply === "R\n") {
      clearTimeout(startupTimer);
      state.ready = true;
    } else if (state.current && (reply === "1\n" || reply === "0\n")) {
      const request = state.current;
      if (performance.now() >= request.deadline) { stop(state); return; }
      state.current = null;
      settle(request, reply === "1\n");
    } else {
      stop(state);
      return;
    }
    pump();
  });
  return state;
}

function pump() {
  while (waiting.length && performance.now() >= waiting[0].deadline) settle(waiting.shift(), false);
  if (!helper && waiting.length) {
    try { helper = start(); } catch { /* Startup failed before any request was sent. */ }
    if (!helper) for (const request of waiting.splice(0)) settle(request, false);
  }
  if (!helper?.ready || helper.stopping || helper.current) return;
  const { child } = helper;
  if (!waiting.length) {
    if (!helper.idle) {
      helper.idle = true;
      child.unref();
      child.stdin.unref();
      child.stdout.unref();
    }
    if (!mounted && !helper.idleTimer) {
      const state = helper;
      state.idleTimer = setTimeout(() => stop(state, true), idleMs).unref();
    }
    return;
  }
  if (helper.idle) {
    clearTimeout(helper.idleTimer);
    helper.idleTimer = undefined;
    helper.idle = false;
    child.ref();
    child.stdin.ref();
    child.stdout.ref();
  }
  const state = helper;
  state.current = waiting.shift();
  child.stdin.write(state.current.message, error => { if (error) stop(state); });
}

// Preparing the Windows directory flush and rename APIs can consume most of
// a foreground transaction's deadline. Share one worker across authenticated
// mounts. It sleeps on its pipe, never holding the parent event loop open.
// A startup failure leaves the normal on-demand path and deadlines intact.
export function retainFileWorker() {
  if (process.platform !== "win32") return () => {};
  mounted++;
  if (!helper) {
    try { helper = start(); } catch { /* no request has been submitted */ }
  }
  if (helper?.idleTimer) {
    clearTimeout(helper.idleTimer);
    helper.idleTimer = undefined;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--mounted === 0) {
      if (helper && !helper.ready && !waiting.length) stop(helper);
      else pump();
    }
  };
}

function runWindowsFileOperation(request, timeout = 2500) {
  if (waiting.length >= queueLimit) return Promise.resolve(false);
  const message = JSON.stringify(request) + "\n";
  return new Promise(resolve => {
    // Startup and time waiting behind another operation count against the same budget.
    const pending = { message, resolve, deadline: performance.now() + timeout };
    pending.timer = setTimeout(() => {
      if (helper?.current === pending) { stop(helper); return; }
      waiting.splice(waiting.indexOf(pending), 1);
      settle(pending, false);
      if (!waiting.length && helper && !helper.ready) {
        helper.startupAbandoned = true;
        stop(helper);
      }
    }, timeout);
    waiting.push(pending);
    pump();
  });
}

export function renameWindowsFile(source, target, replace) {
  return runWindowsFileOperation({ operation: "rename", source, target, replace });
}

export async function syncHostDirectories(...targets) {
  if (process.platform === "win32") {
    return (await runWindowsFileOperation({ operation: "sync", targets })) === true;
  }
  for (const target of targets) {
    if (!await syncPosixDirectory(target)) return false;
  }
  return true;
}

/* A private record has the longer durable-operation transport budget. Keep
   the helper bounded below it, including cold PowerShell startup on Windows. */
export async function syncPrivateDirectory(target) {
  if (process.platform !== "win32") return syncPosixDirectory(target);
  return (await runWindowsFileOperation({ operation: "sync", targets: [target] }, 7000)) === true;
}

async function syncPosixDirectory(target) {
  let directory;
  try {
    directory = await fs.open(target, "r");
    await directory.sync();
    return true;
  } catch {
    return false;
  } finally {
    await directory?.close().catch(() => {});
  }
}
