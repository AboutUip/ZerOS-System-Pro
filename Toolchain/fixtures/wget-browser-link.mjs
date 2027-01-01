// Only fixed labels and integer measurements may leave the isolated test.
const stages = new Map([['dhcp-offer', 'offer'], ['dhcp-ack', 'ack'], ['arp', 'arp'],
  ['dns', 'dns'], ['tcp-syn-ack', 'synAck'], ['http-GET', 'get'], ['http-HEAD', 'head']]);

export function helloCommand(debug) {
  return `wget ${debug ? '-O-' : '-qO-'} -t1 http://peer.test/hello`;
}

function tcpFlags(frame) {
  if (frame.length < 54 || frame[12] !== 8 || frame[13] !== 0 || frame[23] !== 6) return null;
  const ipHeader = (frame[14] & 15) * 4;
  const tcp = 14 + ipHeader;
  if (ipHeader < 20 || tcp + 20 > frame.length) return null;
  const flags = frame[tcp + 13];
  if (flags & 2) return flags & 16 ? 'SynAck' : 'Syn';
  if (flags & 4) return 'Reset';
  if (flags & 1) return 'Fin';
  return (frame[16] * 256 + frame[17]) > ipHeader + (frame[tcp + 12] >> 4) * 4 ? 'Data' : 'Ack';
}

function classify(text) {
  const init = /wget: cannot initialize (network interface|DHCP|\/etc\/network\.conf) \((-?\d{1,3})\)/u.exec(text);
  if (init) {
    const code = Number(init[2]);
    const reason = init[1] === 'DHCP' ? 'dhcp' : init[1] !== 'network interface' ? 'configuration'
      : code === 0 ? 'no-init-state' : code === -4 ? 'attach-timeout' : 'interface';
    return { reason, code };
  }
  if (text.includes('wget: cannot resolve host')) return { reason: 'resolution' };
  if (text.includes('wget: operation timed out')) return { reason: 'timeout' };
  const network = /wget: network error \((-?\d{1,3})\)/u.exec(text);
  return network ? { reason: 'network', code: Number(network[1]) } : {};
}

export function linkDiagnostics(peer, debug, clock = () => performance.now()) {
  const started = clock();
  let first = started, index = 0, command = 0, result = {}, pumpError = false;
  let counts, ms, startupMs, versionMs;
  function reset() {
    counts = { polls: 0, again: 0, fromGuest: 0, toGuest: 0, ...Object.fromEntries([...stages.values()].map(k => [k, 0])) };
    ms = {};
  }
  reset();
  const elapsed = () => Math.round(clock() - first);
  function events() {
    while (index < peer.events.length) {
      const stage = stages.get(peer.events[index++].peer);
      if (stage && ++counts[stage] === 1) ms[stage] = elapsed();
    }
  }
  function tcpFrames(direction, frames) {
    for (const frame of frames) {
      const flags = tcpFlags(frame);
      if (!flags) continue;
      const key = direction + flags;
      ms[key] ??= elapsed();
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }
  return {
    begin(number) {
      command = number;
      first = clock();
      startupMs ??= Math.round(first - started);
      result = {};
      index = peer.events.length;
      reset();
    },
    receive(reply) {
      counts.polls++;
      if (reply.status === 7) counts.again++;
      if (reply.status === 0 && reply.frames?.length) {
        ms.fromGuest ??= elapsed();
        counts.fromGuest += reply.frames.length;
        tcpFrames('guest', reply.frames);
      }
    },
    events,
    sent(count, frames = []) { ms.toGuest ??= elapsed(); counts.toGuest += count; tcpFrames('peer', frames); },
    pumpFailed() { pumpError = true; },
    exit(status, text) {
      ms.exit = elapsed();
      if (command === 1) versionMs = ms.exit;
      result = { status, ...(debug && status === 4 ? classify(text.replace(/[\r\n]/gu, '')) : {}) };
    },
    failure(config) {
      events();
      const reason = pumpError ? 'peer-pump' : result.reason ?? (command === 0 ? 'startup'
        : result.status === 0 ? 'assertion' : command === 1 ? 'version-shell' : result.status === 2 ? 'arguments'
          : result.status === 3 ? 'output'
          : !counts.fromGuest ? 'no-guest-frame'
          : !counts.toGuest ? 'no-peer-reply' : !counts.ack ? 'before-lease-ack'
            : !counts.dns ? 'before-dns' : !counts.synAck ? 'before-syn-ack' : 'transfer');
      const error = new Error(`wget-link ${JSON.stringify({ command, ...result, reason, counts, config,
        ms: { startup: startupMs, version: versionMs, ...ms, command: ms.exit ?? elapsed(),
          total: Math.round(clock() - started) } })}`);
      error.stack = error.message;
      return error;
    },
  };
}
