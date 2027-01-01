import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { guestTargets, paths } from './Build/Plan.mjs';
import { seedCaBundle } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';
import { makeScratch, removeScratch, repo } from './curl-harness.mjs';

const p = paths(repo);
const targets = guestTargets(repo);
for (const [name, entry] of [['curl', path.join(p.curl, 'curl.obr')], ['netlib', path.join(p.nic, 'netlib.obr')]]) {
  const target = targets.find(item => item.id === `lib/${name}`);
  assert.ok(target, `missing lib/${name}`);
  assert.equal(target.output, path.join(p.root, 'lib', `${name}.zdll`));
  assert.equal(target.sources[0], entry);
  assert.ok(target.linkFlags.includes('-shared'));
  assert.ok(target.linkFlags.includes(name), `lib/${name} has a named module`);
  assert.ok(!target.linkFlags.includes('-slot'));
}

const command = targets.find(item => item.id === 'bin/curl');
assert.ok(command);
assert.deepEqual(command.sources, [path.join(p.product, 'Resource', 'Bin', 'curl.obr')]);
const wrapper = fs.readFileSync(command.sources[0], 'utf8');
assert.match(wrapper, /^#DYN\s*$/m);
assert.match(wrapper, /^import curl;$/m);
assert.doesNotMatch(wrapper, /^import (netlib|net|nic|tcp|tls);$/m);

// Provisioning is checked only against a scratch root and a synthetic sibling file.
const ca = fs.readFileSync(path.join(p.product, 'Resource', 'Etc', 'ssl', 'ca-bundle.pem'));
const work = makeScratch('curl-platform-');
try {
  const certDir = path.join(work, 'etc', 'ssl', 'certs');
  fs.mkdirSync(certDir, { recursive: true });
  const sibling = path.join(certDir, 'synthetic-user.pem');
  fs.writeFileSync(sibling, 'synthetic sibling\n');
  seedCaBundle(work);
  const installed = path.join(certDir, 'ca-bundle.pem');
  assert.deepEqual(fs.readFileSync(installed), ca);
  fs.writeFileSync(installed, 'stale synthetic bundle\n');
  seedCaBundle(work);
  assert.deepEqual(fs.readFileSync(installed), ca);
  assert.equal(fs.readFileSync(sibling, 'utf8'), 'synthetic sibling\n');
  console.log('curl-platform-build: named ZDLL targets, thin wrapper and scratch-only CA provisioning');
} finally {
  removeScratch(work);
}
