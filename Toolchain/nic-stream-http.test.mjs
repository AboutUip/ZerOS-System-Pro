import assert from "node:assert/strict";
import test from "node:test";
import { Ack, Fin, Rst, Syn, checkpointBase, compileStreamFixture, runStream } from "./fixtures/nic-stream.mjs";

const modules = ["netlib", "networkspace", "dhcp", "dns", "http", "httpreq", "https", "tls", "x509"];
const image = compileStreamFixture(`#VERSION 2
import netlib;
import memory;
import obr.abi.core;
deRfun main(): long {
  long mode = -1L;
  if (obr::abi::read(0L, (long)&mode, 8L) != 8L) return 1L;
  long checkpoint = ${checkpointBase + 1}L;
  if (obr::abi::write(1L, (long)&checkpoint, 8L) != 8L) return 1L;
  if (netlib::useStatic(netlib::WireVirtual, 0x020000000001L, 167772162L, 24L, 167772161L, 0L) != 0L) return 2L;
  static array[long] body = new array[long](2501L);
  long payload = (long)&body[0] + 1L;
  for (long i = 0L; i < 20001L; i++) memory::storeOctet((13L + i * 37L) % 256L, payload + i);
  HttpResult result;
  if (netlib::apiVersion() != 3L) return 14L;
  if (netlib::httpOpenEx("POST", "http://10.0.0.1:8080/large", "", "", 9223372036854775806L, 2L, 5000L, &result) != netlib::ErrArg) return 15L;
  array[long, 2] output;
  output[0] = 0L;
  output[1] = 123456L;
  long address = (long)&output[0] + 1L;
  string url = "http://10.0.0.1:8080/large";
  if (mode == 2L) {
    long status = netlib::httpRequest("POST", url, "", "", payload, 20001L, address, 4L, 5000L, &result);
    if (status != 200L || result.bodyLen != 4L || result.truncated != 0L) return 7L;
    return output[0] == 0x646f6f6700L && output[1] == 123456L ? 0L : 8L;
  }
  long handle = 0L;
  if (mode == 1L) {
    handle = netlib::httpOpenUpload("POST", url, "", "", 20001L, 5000L, &result);
    if (handle <= 0L) return 9L;
    if (netlib::httpWrite(handle, payload, 20002L, 5000L) != netlib::ErrTooLarge) return 10L;
    if (netlib::httpWrite(handle, payload, 9001L, 5000L) != 0L) return 11L;
    if (netlib::httpWrite(handle, payload + 9001L, 11000L, 5000L) != 0L) return 12L;
    if (netlib::httpFinish(handle, 5000L) != 200L) return 13L;
  } else {
    handle = netlib::httpOpenEx("POST", url, "", "", payload, 20001L, 5000L, &result);
    if (handle <= 0L || result.status != 200L) return 3L;
  }
  if (netlib::httpRead(handle, address, 4L, 5000L) != 4L) return 4L;
  if (output[0] != 0x646f6f6700L || output[1] != 123456L) return 5L;
  if (netlib::httpRead(handle, address, 4L, 5000L) != 0L) return 6L;
  return netlib::httpClose(handle);
}
`, { sources: modules.map(name => `Driver/Nic/${name}.obr`) });

function exercise(mode) {
  let clientSeq;
  let serverSeq = 10000;
  let received = Buffer.alloc(0);
  let responded = false;
  const payload = Buffer.from(Array.from({ length: 20001 }, (_, i) => (13 + i * 37) & 255));
  const result = runStream(image, mode, (_step, link) => {
    link.observe(segment => {
      assert.equal(segment.dst, 8080);
      const send = (flags, data = Buffer.alloc(0)) => {
        link.transmit({ src: 8080, dst: segment.src, seq: serverSeq, ack: clientSeq, flags, window: 32768, data });
        serverSeq += data.length + Number(!!(flags & Syn)) + Number(!!(flags & Fin));
      };
      if (segment.flags === Syn) {
        clientSeq = segment.seq + 1;
        send(Syn | Ack);
      } else if (segment.data.length) {
        assert.equal(segment.seq, clientSeq);
        clientSeq += segment.data.length;
        received = Buffer.concat([received, segment.data]);
        const boundary = received.indexOf("\r\n\r\n");
        if (boundary < 0 || received.length < boundary + 4 + payload.length) { send(Ack); return; }
        assert.equal(responded, false);
        const head = received.subarray(0, boundary).toString();
        assert.match(head, /^POST \/large HTTP\/1\.1\r\n/);
        assert.match(head, /\r\nContent-Length: 20001(?:\r\n|$)/i);
        assert.deepEqual(received.subarray(boundary + 4), payload);
        responded = true;
        send(Ack | Fin, Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\ngood"));
      } else if (segment.flags & Fin) {
        clientSeq++;
        send(Ack);
      } else {
        assert.ok(segment.flags === Ack || (segment.flags & Rst));
      }
    });
  }, { http: true });
  assert.equal(result.status, 0, `guest HTTP assertion ${result.status}`);
  assert.equal(responded, true);
}

for (const [mode, name] of [[0, "httpOpenEx"], [1, "streaming upload"], [2, "httpRequest"]]) {
  test(`netlib v3 ${name} uses byte buffers with real TCP`, () => exercise(mode));
}
