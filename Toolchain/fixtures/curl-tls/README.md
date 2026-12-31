# curl TLS test fixtures

Generated test-only RSA-2048 certificates used by `Toolchain/curl-harness.mjs`
and `Toolchain/curl-e2e.test.mjs`. They contain no production secrets.

| File | Purpose |
| --- | --- |
| `ca1.pem` | Root CA 1, installed as the guest default `/etc/ssl/certs/ca-bundle.pem` |
| `ca2.pem` | Root CA 2, used for `--cacert` override tests |
| `server.key`, `server-ca1.pem` | Valid leaf for `server.test`/`peer.test`/`other.test`/`10.0.0.1`, signed by CA 1 (valid 2026-2045) |
| `server-ca2.pem` | Valid leaf signed by CA 2 (fails default bundle, passes with `--cacert ca2.pem`) |
| `server-wronghost.pem` | CA 1 leaf with SAN `other.test` only (hostname mismatch for `server.test`) |
| `server-expired.pem` | CA 1 leaf valid 2020-2021 (expired) |
| `server-tampered.pem` | `server-ca1.pem` with one signature byte flipped (chain signature failure) |
| `server-self.pem`, `self.key` | Self-signed leaf for `server.test` |

The server-facing minimal handler in `curl-harness.mjs` only negotiates
TLS 1.3 with `TLS_AES_128_GCM_SHA256` to match the ZerOS TLS client subset.
Certificate fixtures are valid until 2045/2046; regenerate with OpenSSL if the
clock leaves that window.

The differential compatibility matrix lives in `Toolchain/curl-compat.test.mjs`
(`CASES` array); the loopback HTTP fixture server is ephemeral-port only.
