# Shell conformance exclusions

- Suite: yash 2.61, commit `519475a68692ba3c375e40a62a39b2b48d4a431f`
- Lock: `Documents/Parity/conformance.lock.json`
- Rule: every exclusion has a case ID, reason, owner and expiry; unlisted failures are not waived.

| Case | Reason | Owner | Expiry |
|---|---|---|---|
| `tput.clear` | output is ANSI on the console, not `clear(1)` terminal reset | term/shell | 2026-12-31 |
| `more-p` | `more -p/-t` prompt deviation; not in reviewed goldens | shell | 2026-12-31 |

The following must pass: `alias`, `trap`, `set`, `set -o vi`, `fc`, `printf`, `mkfifo`, `test -p`, symlink/hardlink. Interactive history editing and vi mode are also exercised by `Toolchain/terminal-e2e.test.mjs`.
