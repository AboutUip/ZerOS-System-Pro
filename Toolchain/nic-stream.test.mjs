import assert from "node:assert/strict";
import test from "node:test";
import { Ack, Fin, Rst, Syn, checkpointBase, compileStreamFixture, runStream, udpFragments } from "./fixtures/nic-stream.mjs";

const cases = [];
const listen = 19384;
const deadline = 90;
const octets = (size, seed) => Buffer.from(Array.from({ length: size }, (_, i) => (seed + i * 73) & 255));
const empty = Buffer.alloc(0);

function scenario(name, define) {
  const actions = [];
  const context = {
    check(label, condition) { actions.push({ label, code: `if (!(${condition}))` }); },
    call(label, expression, expected) { this.check(label, `${expression} == ${expected}L`); },
    mark(label, checkpoint) { actions.push({ label, checkpoint }); },
    accept(conn, port = listen) {
      actions.push({ code: `long ${conn} = stream::accept(${port}L, ${deadline}L);` });
      this.check(`accept ${conn}`, `${conn} >= 0L`);
    },
    read(conn, amount, wait = deadline) { this.call(`read ${conn} (${wait}ms) → ${amount}`, `stream::read(${conn}, ${wait}L)`, amount); },
    write(conn, length, expected = 0) { this.call(`write ${conn} (${length}) → ${expected}`, `stream::write(${conn}, ${length}L)`, expected); },
    shut(conn, expected = 0) { this.call(`shut ${conn} → ${expected}`, `stream::shut(${conn})`, expected); },
  };
  define(context);
  cases.push({ name, actions });
}

function peer(src, dst = listen, window = 4096, initialData = empty) {
  let seq = 10000 + src;
  let ack = 0;
  let env;
  let established = false;
  let ended = false;
  let closed = false;
  let payloads = [];
  let replyToData;
  let onAck;
  const send = (flags, data = empty, extra = {}) => {
    env.transmit({ src, dst, seq, ack, flags, window, data, ...extra });
    seq += data.length + Number(!!(flags & Syn)) + Number(!!(flags & Fin));
  };
  const receive = frame => {
    assert.equal(frame.src, dst);
    assert.equal(frame.dst, src);
    if (frame.flags & Syn) {
      assert.equal(frame.flags, Syn | Ack);
      assert.equal(frame.ack, seq);
      assert.equal(established, false, "one SYN/ACK per completed handshake");
      ack = (frame.seq + 1) >>> 0;
      send(Ack, initialData);
      established = true;
      return;
    }
    assert.ok(established, "peer requires a handshake before data or FIN");
    if (frame.data.length) {
      if (replyToData?.(frame, api) === false) return;
      assert.equal(frame.seq, ack, "in-order guest data");
      payloads.push(frame.data);
      ack = (ack + frame.data.length) >>> 0;
      send(Ack);
    }
    if (frame.flags & Fin) {
      assert.equal(frame.flags, Fin | Ack);
      assert.equal(frame.seq, ack);
      ack = (ack + 1) >>> 0;
      send(ended ? Ack : Fin | Ack);
      closed = true;
    }
    if (frame.flags === Ack && !frame.data.length) onAck?.(frame);
  };
  const api = {
    start(link) { env = link; env.observe(receive); send(Syn); },
    select(link) { env = link; env.observe(receive); },
    segment(data, fin = false) {
      assert.ok(established);
      assert.equal(ended, false);
      send(fin ? Fin | Ack : Ack, data);
      ended = fin;
    },
    reset() { send(Rst | Ack); },
    watchWrites(callback) { replyToData = callback; },
    watchAcks(callback) { onAck = callback; },
    openWindow(size) { window = size; send(Ack); },
    checkData(expected) {
      assert.deepEqual(Buffer.concat(payloads), expected, "guest wire payload");
      payloads = [];
    },
    checkClosed() { assert.ok(closed, "guest FIN observed"); },
  };
  return api;
}

scenario("invalid arguments and inactive connections have no wire side effects", s => {
  for (const method of ["accept", "refuse"]) {
    for (const [port, wait] of [[0, 0], [65536, 0], [1, -1]]) {
      s.call(`${method} rejects port=${port}, wait=${wait}`, `stream::${method}(${port}L, ${wait}L)`, -7);
    }
  }
  for (const conn of ["-1L", "65536L"]) {
    s.read(conn, -7, 0);
    s.write(conn, 1, -7);
    s.shut(conn, -7);
  }
});

for (const wait of [0, deadline]) {
  scenario(`silent accept and refusal expire (budget ${wait}ms)`, s => {
    for (const method of ["accept", "refuse"]) {
      let start;
      s.mark(`before ${method}`, link => { start = link.clock(); });
      s.call(method, `stream::${method}(${listen}L, ${wait}L)`, -4);
      s.mark(`after ${method}`, link => assert.equal(link.clock() - start, wait));
    }
  });
}

for (const length of [0, 1, 4, 1460]) {
  scenario(`empty read, FIN and write boundaries (${length} payload bytes)`, s => {
    const client = peer(40001);
    const data = octets(length, 0xa1);
    s.mark("peer sends SYN", link => client.start(link));
    s.accept("conn");
    s.read("conn", -7, -1);
    s.read("conn", -4, 0);
    let start;
    s.mark("peer remains silent", link => { start = link.clock(); });
    s.read("conn", -4);
    s.mark("peer sends final data and FIN", link => {
      assert.equal(link.clock() - start, deadline);
      client.segment(data, true);
    });
    if (length > 0) s.read("conn", length);
    s.read("conn", 0);
    s.read("conn", 0, 0);
    s.write("conn", 0, -7);
    s.write("conn", 1461, -7);
    if (length > 0) {
      s.write("conn", length);
      s.write("conn", length);
    }
    s.read("conn", 0, 0);
    s.shut("conn");
    s.shut("conn", -7);
    s.mark("peer verifies final payload and FIN", () => {
      client.checkData(Buffer.concat([data, data]));
      client.checkClosed();
    });
  });
}

scenario("refuse a new SYN without cancelling the live stream, then accept that port", s => {
  const client = peer(40002);
  const otherPort = listen + 1;
  const other = peer(40004, otherPort);
  s.mark("connect first stream", link => client.start(link));
  s.accept("first");
  s.mark("queue a wrong-port SYN then a matching SYN", link => {
    const segment = { src: 40003, seq: 77, ack: 0, flags: Syn, window: 4096, data: empty };
    link.transmit({ ...segment, dst: otherPort + 1 });
    link.transmit({ ...segment, dst: otherPort });
    link.observe(frame => {
      assert.equal(frame.src, otherPort);
      assert.equal(frame.dst, segment.src);
      assert.equal(frame.flags, Rst | Ack);
      assert.equal(frame.ack, segment.seq + 1);
      assert.equal(frame.data.length, 0);
    });
  });
  s.call("refuse matching SYN", `stream::refuse(${otherPort}L, ${deadline}L)`, 0);
  s.mark("verify refusal, then deliver data on the live stream", link => {
    assert.equal(link.frames.filter(frame => frame.flags & Rst).length, 1);
    client.select(link);
    client.segment(Buffer.from("live"));
  });
  s.read("first", 4);
  s.write("first", 4);
  s.shut("first");
  s.mark("refused port becomes available", link => {
    client.checkData(Buffer.from("live"));
    client.checkClosed();
    other.start(link);
  });
  s.accept("second", otherPort);
  s.shut("second");
  s.mark("second FIN observed", () => other.checkClosed());
});

scenario("zero-budget read returns buffered data, then permits later frames", s => {
  const first = octets(4, 5);
  const later = octets(113, 79);
  const client = peer(40008, listen, 4096, first);
  s.mark("send first bytes in the handshake ACK", link => client.start(link));
  s.accept("conn");
  s.read("conn", first.length, 0);
  s.write("conn", first.length);
  s.read("conn", -4, 0);
  s.mark("send more bytes after the empty poll", () => client.segment(later));
  s.read("conn", later.length);
  s.write("conn", later.length);
  s.shut("conn");
  s.mark("verify both exact peer deliveries", () => {
    client.checkData(Buffer.concat([first, later]));
    client.checkClosed();
  });
});

scenario("full listener returns an error, then accepts after closing a live handle", s => {
  const capacity = 4; // Current TCP simultaneous-connection limit, not handle numbering.
  const clients = Array.from({ length: capacity }, (_, i) => peer(42000 + i));
  const overflow = peer(42004);
  const bytes = octets(4, 2);
  for (const [i, client] of clients.entries()) {
    s.mark(`connect peer ${i}`, link => client.start(link));
    s.accept(`conn${i}`);
    for (let j = 0; j < i; j++) s.check("live handles are distinct", `conn${i} != conn${j}`);
  }
  for (const method of ["accept", "refuse"]) {
    s.mark(`new SYN while full (${method})`, link => {
      link.transmit({ src: 42004, dst: listen, seq: 101, ack: 0, flags: Syn, window: 4096, data: empty });
      link.observe(() => assert.fail("full listener must not send a handshake reply"));
    });
    s.call(`${method} while full`, `stream::${method}(${listen}L, ${deadline}L)`, -7);
  }
  s.mark("close a live connection out of order", link => clients[1].select(link));
  s.shut("conn1");
  s.mark("retry the pending connection after close", link => {
    clients[1].checkClosed();
    overflow.start(link);
  });
  s.accept("replacement");
  s.shut("replacement");
  s.mark("verify replacement and inject data on a different live stream", link => {
    overflow.checkClosed();
    clients[3].select(link);
    clients[3].segment(bytes);
  });
  s.read("conn3", bytes.length);
  s.write("conn3", bytes.length);
  for (const i of [3, 0, 2]) {
    s.mark(`select peer ${i}`, link => clients[i].select(link));
    s.shut(`conn${i}`);
  }
  s.mark("all original peers closed with their own payloads", () => {
    for (const [i, client] of clients.entries()) {
      client.checkData(i === 3 ? bytes : empty);
      client.checkClosed();
    }
  });
});

scenario("sequential connections never inherit data or EOF from the last peer", s => {
  // More connections than the concurrent limit, with the same destination port.
  const deliveries = [empty, empty, octets(4, 99), empty, octets(8, 213)];
  for (const [i, data] of deliveries.entries()) {
    const discard = i === 0 ? octets(1460, 4) : empty;
    const client = peer(41000 + i, listen, 4096, discard);
    const conn = `conn${i}`;
    s.mark(`SYN ${i}`, link => client.start(link));
    s.accept(conn);
    if (!discard.length) {
      s.read(conn, -4, 0);
      s.mark(`data and FIN ${i}`, () => client.segment(data, true));
      if (data.length) {
        s.read(conn, data.length);
        s.write(conn, data.length);
      }
      s.read(conn, 0);
    }
    s.shut(conn);
    s.read(conn, -7, 0);
    s.mark(`verify echo ${i}`, () => {
      client.checkData(data);
      client.checkClosed();
    });
  }
});

scenario("receive reports peer reset instead of EOF", s => {
  const client = peer(40005);
  s.mark("connect peer", link => client.start(link));
  s.accept("conn");
  s.mark("peer resets", () => client.reset());
  s.read("conn", -5);
});

for (const initialWindow of [0, 5]) {
  scenario(`write respects peer credit (${initialWindow} initial bytes)`, s => {
    const client = peer(40006, listen, initialWindow);
    const data = octets(23, 0x7f);
    let credit = initialWindow;
    let writes = 0;
    s.mark("negotiate advertised window", link => client.start(link));
    s.accept("conn");
    s.mark("offer peer data and meter the echo", () => {
      client.segment(data);
      client.watchAcks(() => {
        if (credit !== 0) return;
        credit = 5;
        client.openWindow(credit);
      });
      client.watchWrites(frame => {
        assert.ok(frame.data.length <= credit, "sender must stay within advertised window");
        writes++;
      });
    });
    s.read("conn", data.length);
    s.write("conn", data.length);
    s.shut("conn");
    s.mark("verify the peer received the full echo in bounded segments", () => {
      assert.ok(writes >= Math.ceil(data.length / credit));
      client.checkData(data);
      client.checkClosed();
    });
  });
}

scenario("send waits for peer ACK and reports an expired deadline", s => {
  const client = peer(40007);
  const bytes = octets(31, 3);
  let transmissions = 0;
  s.mark("open peer stream", link => client.start(link));
  s.accept("conn");
  s.mark("receive data but withhold ACK for the echo", () => {
    client.segment(bytes);
    client.watchWrites(frame => {
      assert.deepEqual(frame.data, bytes);
      transmissions++;
      return false;
    });
  });
  s.read("conn", bytes.length);
  s.write("conn", bytes.length, -4);
  s.mark("make sure data really reached the wire before timing out", () => assert.ok(transmissions >= 1));
});

scenario("incomplete handshake does not reserve a connection after timeout", s => {
  const client = peer(40009);
  let synAck;
  s.mark("send SYN but leave the handshake incomplete", link => {
    link.observe(frame => {
      assert.equal(frame.flags, Syn | Ack);
      assert.equal(frame.ack, 101);
      synAck = frame;
    });
    link.transmit({ src: 40009, dst: listen, seq: 100, ack: 0, flags: Syn, window: 4096, data: empty });
  });
  s.call("handshake expires", `stream::accept(${listen}L, ${deadline}L)`, -4);
  s.mark("retry with a complete handshake", link => {
    assert.equal(synAck.dst, 40009);
    client.start(link);
  });
  s.accept("conn");
  s.shut("conn");
  s.mark("peer received FIN after retry", () => client.checkClosed());
});

scenario("a 6000-byte TCP segment survives chunked device reads", s => {
  const client = peer(40010, listen, 16000);
  const bytes = octets(6000, 31);
  s.mark("open a TCP connection", link => client.start(link));
  s.accept("conn");
  s.mark("send a single 6000-byte TCP segment", () => client.segment(bytes));
  s.read("conn", bytes.length);
  s.write("conn", 1460);
  s.shut("conn");
  s.mark("verify the head of the received segment", () => {
    client.checkData(bytes.subarray(0, 1460));
    client.checkClosed();
  });
});

scenario("TCP receives a full 65549-byte Ethernet frame", s => {
  const client = peer(40013, listen, 16000);
  const bytes = octets(65495, 56);
  s.call("configure a receive window larger than one maximum IPv4 packet", "tcp::setOptions(131072L, 1460L)", 0);
  s.mark("open a TCP connection", link => client.start(link));
  s.accept("conn");
  s.mark("send a full-size unfragmented IPv4 TCP segment", () => client.segment(bytes));
  s.read("conn", bytes.length);
  s.write("conn", 1460);
  s.shut("conn");
  s.mark("check the echoed bytes", () => client.checkData(bytes.subarray(0, 1460)));
});

scenario("cancelling ZKABI2 watch closes the outstanding RX lease", s => {
  const client = peer(40011);
  s.mark("open a TCP connection", link => client.start(link));
  s.accept("conn");
  s.mark("cancel the next device watch", link => link.cancelNextWatch());
  s.read("conn", -15);
});

scenario("UDP reassembles a 9000-byte checksummed datagram out of order", s => {
  const payload = octets(9000, 19);
  const chunks = udpFragments(payload, 40012, 19385);
  s.mark("inject reordered and duplicate IPv4 fragments", link => {
    for (const i of [2, 0, 2, 1, 6, 5, 4, 3]) link.transmitRaw(chunks[i]);
  });
  s.call("datagram matches all 9000 bytes", "receiveLargeUdp(9000L)", 0);
});

scenario("UDP receives the exact IPv4 maximum payload of 65507 bytes", s => {
  const chunks = udpFragments(octets(65507, 19), 40012, 19385);
  s.mark("inject every fragment of the maximum datagram", link => chunks.forEach(link.transmitRaw));
  s.call("the maximum datagram is complete", "receiveLargeUdp(65507L)", 0);
});

for (const [name, size, corrupt] of [["65508 bytes", 65508, false], ["invalid checksum", 9000, true]]) {
  scenario(`UDP rejects a datagram with ${name}`, s => {
    const chunks = udpFragments(octets(size, 19), 40012, 19385);
    if (corrupt) chunks.at(-1)[40] ^= 1;
    s.mark("inject fragments of an invalid datagram", link => chunks.forEach(link.transmitRaw));
    s.call("invalid datagram is never delivered", "receiveLargeUdp(-4L)", 0);
  });
}

scenario("missing network.conf selects radio and DHCP", s => {
  s.mark("guest configuration path does not exist", link => link.omitConfig());
  s.call("radio DHCP defaults", "checkDefaultNetwork()", 0);
});

const source = `#VERSION 2
import stream;
import net;
import tcp;
import memory;
import obr.abi.core;
deRfun checkpoint(long id): long { return obr::abi::write(1L, (long)&id, 8L); }
deRfun checkDefaultNetwork(): long {
  NetConfig cfg = net::load("/etc/network.conf");
  return cfg.ok == 1L && cfg.wire == net::WireRadio && cfg.dhcp == 1L && cfg.ip == 0L ? 0L : 1L;
}
deRfun receiveLargeUdp(long expected): long {
  NetConfig cfg = net::load("/etc/network.conf");
  if (net::ready(cfg) != 0L) return 1L;
  if (net::udpRecv(cfg, 19385L, 90L) != expected) return 2L;
  if (expected < 0L) return 0L;
  if (net::udpSourceIp() != 167772161L || net::udpSourcePort() != 40012L) return 3L;
  long payload = net::udpData();
  for (long i = 0L; i < expected; i++) {
    if ((long)(memory::loadOctet(payload + i) & 255L) != (19L + i * 73L) % 256L) return 4L;
  }
  return 0L;
}
deRfun main(): long {
  long scenario = -1L;
  if (obr::abi::read(0L, (long)&scenario, 8L) != 8L) return -71L;
  ${cases.map(({ actions }, i) => `if (scenario == ${i}L) {
    ${actions.map(({ checkpoint, code }, step) => {
      if (checkpoint) return `if (checkpoint(${checkpointBase + 1 + step}L) != 8L) return -72L;`;
      return code.startsWith("if") ? `${code} { return ${step + 1}L; }` : code;
    }).join("\n    ")}
    return 0L;
  }`).join("\n  ")}
  return -1L;
}
`;

const image = compileStreamFixture(source);
for (const [scenarioIndex, { name, actions }] of cases.entries()) {
  test(name, () => {
    let last = 0;
    const result = runStream(image, scenarioIndex, (step, link) => {
      assert.ok(step > last, "checkpoints must advance");
      const { checkpoint, label } = actions[step - 1];
      last = step;
      try {
        checkpoint(link);
      } catch (error) {
        throw new Error(label, { cause: error });
      }
    });
    assert.equal(result.status, 0, `${actions[result.status - 1]?.label ?? "guest exit status"}; ` +
      `waits=${result.waits.join(",")}, TX=${result.frames.map(frame => `${frame.flags}:${frame.data.length}`).join(",")}`);
    assert.equal(result.pending, 0, "all scheduled peer frames consumed");
    assert.equal(last, actions.findLastIndex(action => action.checkpoint) + 1, "all peer milestones ran");
    if (last === 0) assert.deepEqual(result.services, [], "invalid arguments bypass guest services");
    if (name.startsWith("cancelling")) assert.equal(result.channelOpen, false);
  });
}
