# Toolchain test plan

`npm test --prefix Toolchain` runs [test-plan.json](./test-plan.json) in order from `Toolchain/`. By default it stops at the first failed step. A group or individual step can be selected without reporting a full pass:

```sh
npm test --prefix Toolchain -- --check
npm test --prefix Toolchain -- --list --group obr-language
npm test --prefix Toolchain -- --only i2-appendix-audit --only deletion-ledger-check
node Toolchain/test-runner.mjs --group obr-language --keep-going
```

`--check` validates plan registration and files without executing suites. `--list` also prints the steps. Repeat `--group` or `--only` to select their union in plan order. The runner returns 1 when a selected step fails and 2 for invalid arguments or plan configuration; each run reports the actual child exit code or signal.

## Adding a test

Add the filename to its group in `test-plan.json`, relative to `Toolchain/`. For command arguments, use a JSON array such as `["gen-protocol-source.mjs", "--check"]`. IDs derive from the filename, dropping `.test.mjs` or `.mjs`; `--check` steps have a `-check` suffix. `--list` shows the exact IDs. Keep dependent steps in the required order and `nas:test` last. The latter still uses the existing npm script and retains all its child commands.

- **Networking:** `network` runs the frame, queue, TCP stream, HTTP and certificate checks. The browser tests use a separate loopback port and a disposable guest volume.
- **Whole-system ZBIN:** `gate.mjs` runs `zbin-system.test.mjs` against a freshly verified guest root. The storage and network tests build their own data in temporary locations. The default `wget-guest.test.mjs` entry boots a browser with a local Rust peer; `--synthetic` selects the separate protocol fixture used in the default test plan.
- Compiler suites need a current compiler build. Set `OBRC` to an absolute path to select an isolated build.
- Full execution has the same environment and integration requirements as the original chain; `--list` and `--check` do not boot guests, start services, or contact a browser.

The appendix audit checks source anchors and reproduction registration against this plan. It does not run those reproduction steps. The deletion ledger checks retired paths and replacement registration without requiring a private plan or evidence directory.
