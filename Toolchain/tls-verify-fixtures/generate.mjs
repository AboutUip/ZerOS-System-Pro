/* Regenerates the TLS verification fixture certificates.
   Requires openssl on PATH.  The committed PEM files are used by
   Toolchain/tls-verify.test.mjs, so the test itself needs no openssl. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const scratchRoot = path.resolve(here, "..", "..", ".tmp-cx");
mkdirSync(scratchRoot, { recursive: true });
const work = mkdtempSync(path.join(scratchRoot, "x509-fixtures-"));
const openssl = process.platform === "win32" ? "openssl.exe" : "openssl";
const opensslConf = path.join(work, "openssl.cnf");
writeFileSync(opensslConf, "[req]\ndistinguished_name = dn\n[dn]\n");
const openEnv = { ...process.env, OPENSSL_CONF: opensslConf };
const run = (args) => execFileSync(openssl, args, { cwd: work, stdio: ["ignore", "pipe", "pipe"], env: openEnv });

const extServer = "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName={san}\n";
function extLeaf(name, san) {
  writeFileSync(path.join(work, `${name}.ext`), `[v3]\n${extServer.replace("{san}", san)}`);
  return path.join(work, `${name}.ext`);
}
const extCa = "basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n";
function extCaFile(name, pathlen = "pathlen:0") {
  writeFileSync(path.join(work, `${name}.ext`), `[v3]\nbasicConstraints=critical,CA:TRUE,${pathlen}\nkeyUsage=critical,keyCertSign,cRLSign\n`);
  return path.join(work, `${name}.ext`);
}

function selfSigned(name, subj, keyType, ext) {
  const key = path.join(here, `${name}.key`);
  const cert = path.join(here, `${name}.pem`);
  const genArgs = keyType === "ec256"
    ? ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", key]
    : keyType === "ec384"
      ? ["ecparam", "-name", "secp384r1", "-genkey", "-noout", "-out", key]
      : ["genpkey", "-algorithm", "RSA", "-pkeyopt", `rsa_keygen_bits:${keyType}`, "-out", key];
  run(genArgs);
  const args = ["req", "-new", "-x509", "-key", key, "-out", cert, "-days", "7300", "-subj", subj, "-sha256"];
  if (ext) args.push("-config", ext, "-extensions", "v3");
  run(args);
  return { key, cert };
}

function keyFor(name, keyType) {
  const key = path.join(here, `${name}.key`);
  const genArgs = keyType === "ec256"
    ? ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", key]
    : keyType === "ec384"
      ? ["ecparam", "-name", "secp384r1", "-genkey", "-noout", "-out", key]
      : ["genpkey", "-algorithm", "RSA", "-pkeyopt", `rsa_keygen_bits:${keyType}`, "-out", key];
  run(genArgs);
  return key;
}

function issueCa(name, subj, keyType, caCert, caKey, md, pathlen, start, end) {
  const key = keyFor(name, keyType);
  const csr = path.join(work, `${name}.csr`);
  run(["req", "-new", "-key", key, "-out", csr, "-subj", subj]);
  const dir = path.join(work, `${name}.ca`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "index.txt"), "");
  writeFileSync(path.join(dir, "serial"), "1000\n");
  const ext = extCaFile(name, pathlen);
  const conf = path.join(dir, "ca.cnf");
  writeFileSync(conf, `[ca]\ndefault_ca = CA_default\n[CA_default]\ndir = ${dir.replace(/\\/g, "/")}\ndatabase = $dir/index.txt\nserial = $dir/serial\nnew_certs_dir = $dir\ncertificate = ${caCert.replace(/\\/g, "/")}\nprivate_key = ${caKey.replace(/\\/g, "/")}\ndefault_md = sha256\npolicy = policy_any\nx509_extensions = v3\n[policy_any]\ncommonName = supplied\n`);
  const cert = path.join(here, `${name}.pem`);
  run(["ca", "-batch", "-config", conf, "-in", csr, "-out", cert, "-notext", "-md", md, "-startdate", start, "-enddate", end, "-extfile", ext, "-extensions", "v3"]);
  return { key, cert };
}

function issueLeaf(name, subj, keyType, caCert, caKey, md, san, start = "250101000000Z", end = "450101000000Z") {
  const key = keyFor(name, keyType);
  const csr = path.join(work, `${name}.csr`);
  run(["req", "-new", "-key", key, "-out", csr, "-subj", subj]);
  const dir = path.join(work, `${name}.ca`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "index.txt"), "");
  writeFileSync(path.join(dir, "serial"), "2000\n");
  const ext = extLeaf(name, san);
  const conf = path.join(dir, "ca.cnf");
  writeFileSync(conf, `[ca]\ndefault_ca = CA_default\n[CA_default]\ndir = ${dir.replace(/\\/g, "/")}\ndatabase = $dir/index.txt\nserial = $dir/serial\nnew_certs_dir = $dir\ncertificate = ${caCert.replace(/\\/g, "/")}\nprivate_key = ${caKey.replace(/\\/g, "/")}\ndefault_md = sha256\npolicy = policy_any\nx509_extensions = v3\n[policy_any]\ncommonName = supplied\n`);
  const cert = path.join(here, `${name}.pem`);
  run(["ca", "-batch", "-config", conf, "-in", csr, "-out", cert, "-notext", "-md", md, "-startdate", start, "-enddate", end, "-extfile", ext, "-extensions", "v3"]);
  return { key, cert };
}

try {
  writeFileSync(path.join(work, "ca.ext"), `[v3]\n${extCa}`);
  const rootRsa = selfSigned("root-rsa", "/CN=ZerOS Test RSA Root CA", 2048, null);
  // Root self-signed needs CA extensions: regenerate with config instead (done below).
  const rootRsaConf = path.join(work, "root-rsa.cnf");
  writeFileSync(rootRsaConf, `[req]\ndistinguished_name = dn\nx509_extensions = v3\nprompt = no\n[dn]\nCN = ZerOS Test RSA Root CA\n[v3]\nbasicConstraints = critical,CA:TRUE,pathlen:1\nkeyUsage = critical,keyCertSign,cRLSign\nsubjectKeyIdentifier = hash\n`);
  run(["req", "-new", "-x509", "-key", rootRsa.key, "-out", rootRsa.cert, "-days", "7300", "-config", rootRsaConf, "-sha256"]);
  const interRsa = issueCa("inter-rsa", "/CN=ZerOS Test RSA Intermediate CA", 2048, rootRsa.cert, rootRsa.key, "sha256", "pathlen:0", "250101000000Z", "450101000000Z");

  issueLeaf("leaf-rsa2048", "/CN=server.test", 2048, interRsa.cert, interRsa.key, "sha256", "DNS:server.test,DNS:*.wild.test");
  issueLeaf("leaf-rsa3072", "/CN=rsa3072.test", 3072, interRsa.cert, interRsa.key, "sha256", "DNS:rsa3072.test");
  issueLeaf("leaf-rsa4096", "/CN=rsa4096.test", 4096, interRsa.cert, interRsa.key, "sha256", "DNS:rsa4096.test");
  issueLeaf("leaf-wronghost", "/CN=wrong.test", 2048, interRsa.cert, interRsa.key, "sha256", "DNS:wrong.test");
  issueLeaf("leaf-expired", "/CN=expired.test", 2048, interRsa.cert, interRsa.key, "sha256", "DNS:expired.test", "200101000000Z", "210101000000Z");
  issueLeaf("leaf-wildcard", "/CN=wild.test", 2048, interRsa.cert, interRsa.key, "sha256", "DNS:*.wild.test");
  issueLeaf("leaf-ip", "/CN=ip.test", 2048, interRsa.cert, interRsa.key, "sha256", "IP:192.0.2.10");

  const rootEc256 = selfSigned("root-ec256", "/CN=ZerOS Test EC256 Root CA", "ec256", null);
  const rootEc256Conf = path.join(work, "root-ec256.cnf");
  writeFileSync(rootEc256Conf, `[req]\ndistinguished_name = dn\nx509_extensions = v3\nprompt = no\n[dn]\nCN = ZerOS Test EC256 Root CA\n[v3]\nbasicConstraints = critical,CA:TRUE,pathlen:1\nkeyUsage = critical,keyCertSign,cRLSign\nsubjectKeyIdentifier = hash\n`);
  run(["req", "-new", "-x509", "-key", rootEc256.key, "-out", rootEc256.cert, "-days", "7300", "-config", rootEc256Conf, "-sha256"]);
  const interEc256 = issueCa("inter-ec256", "/CN=ZerOS Test EC256 Intermediate CA", "ec256", rootEc256.cert, rootEc256.key, "sha256", "pathlen:0", "250101000000Z", "450101000000Z");
  issueLeaf("leaf-ec256", "/CN=ec256.test", "ec256", interEc256.cert, interEc256.key, "sha256", "DNS:ec256.test");

  const rootEc384 = selfSigned("root-ec384", "/CN=ZerOS Test EC384 Root CA", "ec384", null);
  const rootEc384Conf = path.join(work, "root-ec384.cnf");
  writeFileSync(rootEc384Conf, `[req]\ndistinguished_name = dn\nx509_extensions = v3\nprompt = no\n[dn]\nCN = ZerOS Test EC384 Root CA\n[v3]\nbasicConstraints = critical,CA:TRUE,pathlen:1\nkeyUsage = critical,keyCertSign,cRLSign\nsubjectKeyIdentifier = hash\n`);
  run(["req", "-new", "-x509", "-key", rootEc384.key, "-out", rootEc384.cert, "-days", "7300", "-config", rootEc384Conf, "-sha384"]);
  const interEc384 = issueCa("inter-ec384", "/CN=ZerOS Test EC384 Intermediate CA", "ec384", rootEc384.cert, rootEc384.key, "sha384", "pathlen:0", "250101000000Z", "450101000000Z");
  issueLeaf("leaf-ec384", "/CN=ec384.test", "ec384", interEc384.cert, interEc384.key, "sha384", "DNS:ec384.test");

  // Self-signed untrusted leaf (also used for verify=0 compatibility).
  const untrustedKey = keyFor("leaf-untrusted", 2048);
  writeFileSync(path.join(work, "untrusted.ext"), `[v3]\n${extServer.replace("{san}", "DNS:untrusted.test")}`);
  writeFileSync(path.join(work, "untrusted.cnf"), `[req]\ndistinguished_name = dn\nx509_extensions = v3\nprompt = no\n[dn]\nCN = untrusted.test\n[v3]\n${extServer.replace("{san}", "DNS:untrusted.test")}`);
  run(["req", "-new", "-x509", "-key", untrustedKey, "-out", path.join(here, "leaf-untrusted.pem"), "-days", "7300", "-config", path.join(work, "untrusted.cnf"), "-sha256"]);

  // Tampered signature copy of leaf-rsa2048 (flip one byte in the DER signature).
  const leafDer = execFileSync(openssl, ["x509", "-in", path.join(here, "leaf-rsa2048.pem"), "-outform", "DER"], { cwd: work });
  const tampered = Buffer.from(leafDer);
  tampered[tampered.length - 1] ^= 0x01;
  const tamperedDerPath = path.join(work, "tampered.der");
  writeFileSync(tamperedDerPath, tampered);
  run(["x509", "-inform", "DER", "-in", tamperedDerPath, "-out", path.join(here, "leaf-rsa2048-tampered.pem"), "-outform", "PEM"]);

  // Combined trust bundle for the test CA roots.
  const bundle = ["root-rsa.pem", "root-ec256.pem", "root-ec384.pem"]
    .map((file) => readFileSync(path.join(here, file), "utf8").trim() + "\n")
    .join("");
  writeFileSync(path.join(here, "ca-bundle.pem"), bundle);

  // Bundle that only trusts the EC256 root (RSA chain is then untrusted).
  writeFileSync(path.join(here, "ca-ec256-only.pem"), readFileSync(path.join(here, "root-ec256.pem"), "utf8"));
  console.log("tls-verify fixtures generated in", here);
} finally {
  rmSync(work, { recursive: true, force: true });
}
