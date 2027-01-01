/* The host creates a fresh channel in a controlled top-level document. The
   public URL carries no authority. Only the board worker takes the other end. */
interface Launch { endpoint: string; grant: string }
type LaunchGlobal = typeof globalThis & {
  __zerosNasEndpoint?: string;
  __zerosTakeNasPort?: () => MessagePort;
  __zerosNasLaunch?: Promise<Launch>;
};

export function boardNasPort(): MessagePort | undefined {
  return (globalThis as LaunchGlobal).__zerosTakeNasPort?.();
}

export function pageNasEndpoint(): string | undefined {
  return (globalThis as LaunchGlobal).__zerosNasEndpoint;
}

export function takeNasLaunch(): Promise<Launch> | undefined {
  const host = globalThis as LaunchGlobal;
  const pending = host.__zerosNasLaunch;
  delete host.__zerosNasLaunch;
  return pending;
}

/* Only included in the board bootstrap when a dedicated channel exists.
   The first structured message transfers a port, never executable text. */
export const receiveNasPort = `globalThis.__zerosNasLaunch = new Promise((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error('NAS launch unavailable')), 15000);
  globalThis.addEventListener('message', event => {
    event.stopImmediatePropagation();
    const port = event.ports[0];
    if (!port) { clearTimeout(timeout); reject(new Error('NAS launch unavailable')); return; }
    port.onmessage = message => {
      port.close(); clearTimeout(timeout);
      resolve(message.data);
    };
  }, { once: true });
});`;
