# M2d core ZAP external-vector trap body.
# Straight-line only: no branches, calls, svc, yield, dwell, or halt.
# r6 = vIRQ page bit address; r7 = 256 B IRQ frame bit address; r0..r5 scratch.
# The host writes frame words: line, vector, meta, nest (each 64 bits).
# Offsets below are BYTES * 8 = bit addresses.
place r0, 1024
add r1, r6, r0
ldi.64 r2, r1
place r0, 1
add r2, r2, r0
sti.64 r2, r1
place r0, 0
add r1, r7, r0
ldi.64 r2, r1
place r0, 1088
add r1, r6, r0
sti.64 r2, r1
place r0, 64
add r1, r7, r0
ldi.64 r2, r1
place r0, 1152
add r1, r6, r0
sti.64 r2, r1
place r0, 128
add r1, r7, r0
ldi.64 r2, r1
place r0, 1216
add r1, r6, r0
sti.64 r2, r1
place r0, 192
add r1, r7, r0
ldi.64 r2, r1
place r0, 1280
add r1, r6, r0
sti.64 r2, r1
place r0, 1344
add r1, r6, r0
sti.64 r7, r1
