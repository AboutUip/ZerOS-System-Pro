# `syslog`

`syslog [--raw]` reads the current boot's numeric audit ring through the authorized ZKABI2 `accountingRecord` operation. It does not read `/var/log/syslog` or show previous boots.

The command prints up to 256 retained events in ascending sequence order. Sequence numbers start at zero. The upper bound is fixed at the initial count; events appended during the scan are left for a subsequent invocation. A row overwritten during the scan is skipped, so sequence numbers can have gaps. An empty ring prints just the header and succeeds.

The columns are `SEQ PID KIND NAME ARG0 ARG1 RESULT`. `--raw` omits `NAME`, leaving six signed decimal columns. Unknown kinds keep their numeric code and use `unknown` for the name. Arguments and results are the values disclosed by the kernel; a zero may represent a withheld field. There are no timestamps, paths, or message bodies in this interface.

The kernel requires matching real and effective root identities, matching real and effective groups, and the effective system-file capability. Denied or failed audit reads produce a diagnostic on stderr and no event output. Output errors also return status 1; output already written before an I/O failure may remain visible. `--help` does not read the ring.
