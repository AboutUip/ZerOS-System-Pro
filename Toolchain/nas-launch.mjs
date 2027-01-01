/** Bind one host-owned, initially blank, top-level target to a local NAS.
 * send/onEvent must be private to this target. There is no HTTP grant route.
 * Only the host-selected loopback server may serve the entry document. */
import { startServer } from "../ZerOS-PRO/Hardware/Nas/Server/serve.mjs";

// The script contains no authority. The host supplies the grant separately
// as structured data to the unique execution context of this document.
function prepareBoard(endpoint) {
  if (globalThis.top !== globalThis) return;
  let delivery;
  Object.defineProperties(globalThis, {
    __zerosNasEndpoint: { value: endpoint },
    __zerosTakeNasPort: { value() {
      if (delivery !== undefined) throw new Error("NAS handoff pending");
      const { port1, port2 } = new MessageChannel();
      delivery = port1;
      globalThis.__zerosNasReady("");
      return port2;
    } },
    __zerosBindNas: { value(grant) {
      if (!delivery) throw new Error("No NAS launch pending");
      delivery.postMessage({ endpoint, grant });
      delivery.close();
      delivery = undefined;
    } },
  });
}

export async function bindNasPage({ nas, httpServer, send, onEvent, query = "", onFailure }) {
  const address = httpServer.address();
  if (!address || address.address !== "127.0.0.1" || !address.port || !httpServer.listening) {
    throw new Error("NAS launch requires a host-owned loopback page server");
  }
  if (query && !/^\?[^#\r\n]*$/u.test(query)) throw new Error("Invalid launch query");
  const url = `http://127.0.0.1:${address.port}/${query}`;
  const endpoint = `ws://127.0.0.1:${nas.port}/fs`;
  await send("Page.enable");
  await send("Runtime.enable");
  const { frameTree: { frame } } = await send("Page.getFrameTree");
  if (frame.url !== "about:blank" || frame.parentId) throw new Error("NAS launch requires a fresh target");
  const contexts = new Map();
  let active = true;
  let grant;
  let awaitingCommit = false;
  let committed = false;
  let owner;
  let generation = 0;
  function revoke() {
    generation++;
    if (grant !== undefined) nas.revokeSupervisorProtocol(grant);
    grant = undefined;
    owner = undefined;
    contexts.clear();
    awaitingCommit = false;
    committed = false;
  }
  function close() {
    if (!active) return;
    active = false;
    revoke();
    unsubscribe();
    httpServer.off("close", close);
  }
  async function receive({ method, params }) {
    if (!active) return;
    if (method === "Inspector.detached" || method === "Inspector.targetCrashed"
        || (method === "Page.frameDetached" && params.frameId === frame.id)) {
      close();
      return;
    }
    if (method === "Fetch.requestPaused") {
      const { requestId, frameId, request } = params;
      if (frameId !== frame.id || request.method !== "GET" || request.url !== url || !httpServer.listening) {
        return send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
      }
      revoke();
      // Keep the actual loopback response so browser local-network isolation
      // applies. Redirects must not switch the host-selected entry point.
      if (params.redirectedRequestId) return send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
      awaitingCommit = true;
      return send("Fetch.continueRequest", { requestId });
    }
    if (method === "Page.frameNavigated" && !params.frame.parentId) {
      if (!awaitingCommit || params.frame.id !== frame.id || params.frame.url !== url) { revoke(); return; }
      awaitingCommit = false;
      committed = true;
    }
    if (method === "Runtime.executionContextCreated") {
      const context = params.context;
      if (committed && context.auxData?.frameId === frame.id && context.auxData.isDefault && context.uniqueId) {
        contexts.set(context.id, context.uniqueId);
      }
    }
    if (method === "Runtime.executionContextDestroyed") {
      if (owner && owner === contexts.get(params.executionContextId)) revoke();
      contexts.delete(params.executionContextId);
    }
    if (method === "Runtime.executionContextsCleared") {
      if (owner) revoke();
      contexts.clear();
    }
    if (method !== "Runtime.bindingCalled" || params.name !== "__zerosNasReady") return;
    const uniqueContextId = contexts.get(params.executionContextId);
    if (!committed || !uniqueContextId || !httpServer.listening) return;
    if (owner && owner !== uniqueContextId) return;
    const current = generation;
    owner = uniqueContextId;
    if (grant !== undefined) nas.revokeSupervisorProtocol(grant);
    grant = nas.issueSupervisorProtocol();
    const reply = await send("Runtime.callFunctionOn", {
      uniqueContextId,
      functionDeclaration: "function(value) { globalThis.__zerosBindNas(value); }",
      arguments: [{ value: grant }], silent: true, returnByValue: true,
    });
    if (current === generation && reply.exceptionDetails) throw new Error("NAS handoff failed");
  }
  const unsubscribe = onEvent(event => {
    const current = generation;
    void receive(event).catch(() => {
      if (!active || (event.method !== "Fetch.requestPaused" && current !== generation)) return;
      close();
      onFailure?.(new Error("NAS launch binding failed"));
    });
  });
  httpServer.once("close", close);
  try {
    await send("Network.setBypassServiceWorker", { bypass: true });
    await send("Network.setCacheDisabled", { cacheDisabled: true });
    await send("Runtime.addBinding", { name: "__zerosNasReady" });
    await send("Page.addScriptToEvaluateOnNewDocument", { source: `(${prepareBoard})(${JSON.stringify(endpoint)})` });
    await send("Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Request" }] });
    const navigation = await send("Page.navigate", { url });
    if (navigation.errorText) throw new Error("NAS launch navigation failed");
    return { close, reload: () => {
      if (!active) throw new Error("NAS launch is closed");
      return send("Page.reload", { ignoreCache: true });
    } };
  } catch {
    close();
    throw new Error("NAS launch failed");
  }
}

/** The embedding host owns its page server, browser transport and shutdown.
 * A new server per machine prevents sharing the supervisor binding. */
export async function startNasPage({ root, ...channel }) {
  const nas = await startServer(root, 0);
  let binding;
  async function close() {
    binding?.close();
    await nas.close();
  }
  try {
    binding = await bindNasPage({ ...channel, nas });
    return { close, reload: binding.reload };
  } catch (error) {
    await close();
    throw error;
  }
}
