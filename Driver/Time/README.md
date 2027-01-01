# Time driver

`time.obr` is compiled into `/lib/time.zdll`; `time.mr` is its guest-facing interface.
The driver exposes Unix-epoch milliseconds, guarded wall-clock setting, Gregorian UTC
conversion, and IANA zone conversion from the locally installed TZif database. TZif
POSIX footers are used for recurring daylight-saving rules after the last stored
transition.

The motherboard owns the clock device. `time::now` reads the ZKABI2 clock and rounds
signed nanoseconds down to milliseconds. `time::set` checks that milliseconds convert
to signed nanoseconds before issuing ZKABI2 `setclock`, which requires effective
SYS_TIME. The offline database is provisioned at
`/usr/share/zoneinfo`; its release and license are recorded in
`ZerOS-PRO/Resource/TimeZone/README.md`.

Calendar conversion accepts signed 64-bit milliseconds and uses quotient and
remainder arithmetic so the signed-64 millisecond endpoints do not overflow while
splitting into days and time-of-day.
