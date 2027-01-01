import assert from 'node:assert/strict';

// OS 51 in these probes has one anonymous mapping and one address space.
export function singleMappingTransfer(logical, shared) {
  let bound = false;
  return (memory, [core, action, address, physical, count]) => {
    assert.equal(core, 4n);
    assert.equal(address, 0x1000000000n);
    if (action === 4n) {
      assert.equal(bound, false);
      const descriptor = Buffer.from(memory.readRange(physical, 24n));
      assert.notEqual(descriptor.readBigUInt64LE(0), 0n);
      assert.equal(descriptor.readBigUInt64LE(8), 0n);
      assert.equal(descriptor.readBigUInt64LE(16), logical);
      assert.equal(count, ((logical + 4095n) / 4096n) * 4096n);
      bound = true;
      return memory.shareAnonymous(shared, address, count, descriptor.readBigUInt64LE(0), 0n, logical, 4096n);
    }
    assert.deepEqual([action, count], [3n, 8n]);
    memory.writeRange(physical, count, memory.readRange(address, count));
    return count;
  };
}
