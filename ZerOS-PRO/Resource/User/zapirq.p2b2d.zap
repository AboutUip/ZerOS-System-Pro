# P2b-2d core-3 ZAP timer trap body.
# Straight-line only: no branches, calls, svc, yield, dwell, or halt.
# r6 = vIRQ page bit address (host-set); r7 reserved; r0..r5 scratch.
# Offsets below are BYTES * 8 = bit addresses.
place r0, 64
add r1, r6, r0
ldi.64 r2, r1
place r0, 1
add r2, r2, r0
sti.64 r2, r1
place r0, 128
add r1, r6, r0
sti.64 r2, r1
place r0, 192
add r1, r6, r0
place r2, 1
sti.64 r2, r1
place r0, 256
add r1, r6, r0
place r2, 0
sti.64 r2, r1
place r0, 640
add r1, r6, r0
place r2, 17
sti.64 r2, r1
place r0, 320
add r1, r6, r0
ldi.64 r2, r1
place r0, 1
add r2, r2, r0
sti.64 r2, r1
place r0, 704
add r1, r6, r0
place r2, 0
sti.64 r2, r1
place r0, 832
add r1, r6, r0
ldi.64 r2, r1
place r0, 1
add r2, r2, r0
sti.64 r2, r1
