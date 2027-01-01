# `who`

`who [-H] [-m] [-q] [-s] [-T] [-u] [--] [am i]` reads the current guest's active login sessions through ZKABI2 op107, table 2. It resolves each displayed UID through the account table; if that UID has no account record, it prints `uid:<number>`. It does not read `utmp` or accept a file operand. `-h` and `--help` print usage without querying the session table.

- `LINE` is `tty-node:<number>`, the terminal node ID from the session record. `TIME` is `mono:<number>ms`, the recorded guest-monotonic login time, or `?` if unavailable. It is not a calendar timestamp.
- `-m`, `am i`, and `am I` select records with the caller's session ID and require a controlling terminal. A caller with no controlling terminal or no matching record has no rows. `-H` prints a heading even when there are no rows.
- `-T` adds the `S` column for terminal writability and `-u` adds `IDLE`. The available ABI does not measure these fields, so they display `?`. `-s` suppresses both columns.
- `-q` overrides the other display options and prints one account name per active record followed by `# users=N`, even when `N` is zero. Two sessions for the same account count as two records.

The kernel authorizes the session table only for callers with real and effective root UIDs, matching real and effective GIDs, and the effective system-file capability. A denied call, including `who -m`, reports `who: session table access denied` and exits with status 1. There is no substitute row for ordinary users. Other query errors, observed changes in the record count, or output errors also exit with status 1. The enumeration is not an atomic snapshot; a concurrent same-count change may go undetected.
