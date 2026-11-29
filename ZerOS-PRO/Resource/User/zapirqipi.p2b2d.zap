# P2b-2d core-3 ZAP IPI trap body.
# Straight-line only: no branches, calls, svc, yield, dwell, or halt.
# r6 = vIRQ page bit address (host-set); r7 reserved; r0..r5 scratch.
# Host writes the IPI payload to page+0x70 (896 bits) before injection.
place r0, 512
add r1, r6, r0
ldi.64 r2, r1
place r0, 1
add r2, r2, r0
sti.64 r2, r1
place r0, 896
add r1, r6, r0
ldi.64 r2, r1
place r0, 576
add r1, r6, r0
sti.64 r2, r1
place r0, 640
add r1, r6, r0
place r2, 18
sti.64 r2, r1
place r0, 320
add r1, r6, r0
ldi.64 r2, r1
place r0, 1
add r2, r2, r0
sti.64 r2, r1
place r0, 832
add r1, r6, r0
ldi.64 r2, r1
place r0, 1
add r2, r2, r0
sti.64 r2, r1
