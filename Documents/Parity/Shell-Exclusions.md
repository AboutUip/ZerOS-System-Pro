# Shell conformance exclusions

- Suite: yash 2.61, commit `519475a68692ba3c375e40a62a39b2b48d4a431f`
- Lock: `Documents/Parity/conformance.lock.json`
- Rule: every exclusion has a case ID, reason, owner and expiry; unlisted failures are not waived.

| Case | Reason | Owner | Expiry |
|---|---|---|---|
| `sh.fc.edit-omitted` | `fc` edit form not implemented; `fc -l` only | shell | 2026-12-31 |
| `sh.set.vi-noop` | `vi` line editing is a defined no-op | shell | 2026-12-31 |
| `tput.clear` | output is ANSI on the console, not `clear(1)` terminal reset | term/shell | 2026-12-31 |
| `more-p` | `more -p/-t` prompt deviation; not in reviewed goldens | shell | 2026-12-31 |

The following are **not** exclusions and must pass: `alias`, `trap`, `set` (except `vi` line editing), `printf`, `mkfifo`, `test -p`, symlink/hardlink.
