# SPDX-License-Identifier: MIT
# A minimal boot loader and supervisor binary interface (SBI) for the emulated
# machine. It replaces the ready-made bbl64.bin. It runs in machine mode, starts
# Linux in supervisor mode at 0x80200000, and answers Linux's few requests:
# the timer, a character to print, and power off.
#
# On entry (see copy_bios in riscv_machine.c): a0 = hart id, a1 = device tree.

.equ CLINT_MTIMECMP, 0x02004000
.equ HTIF,           0x40008000
.equ KERNEL,         0x80200000

.equ MIP_STIP, 1 << 5
.equ MIE_MTIE, 1 << 7

.equ SBI_NOT_SUPPORTED, -2

.section .text.start
.globl _start
_start:
    la   sp, stack_top
    csrw mscratch, sp
    la   t0, trap
    csrw mtvec, t0

    # Give Linux its own interrupts, page faults, breakpoints and system calls.
    # Requests from supervisor mode (cause 9) stay here.
    li   t0, 0x222
    csrw mideleg, t0
    li   t0, 0xb1ff
    csrw medeleg, t0
    li   t0, 7
    csrw mcounteren, t0
    csrw scounteren, t0
    csrw mie, zero
    csrw satp, zero

    # mret goes to supervisor mode (MPP = 1), interrupts off.
    li   t0, 1 << 11
    csrw mstatus, t0
    li   t0, KERNEL
    csrw mepc, t0
    mret

.align 2
trap:
    csrrw sp, mscratch, sp
    addi sp, sp, -32
    sd   t0, 0(sp)
    sd   t1, 8(sp)
    sd   t2, 16(sp)

    csrr t0, mcause
    bltz t0, timer
    li   t1, 9
    bne  t0, t1, fatal

    # A request from Linux: a7 = extension, a6 = function, a0... = arguments.
    csrr t0, mepc
    addi t0, t0, 4
    csrw mepc, t0

    beqz a7, legacy_set_timer
    li   t0, 1
    beq  a7, t0, legacy_putchar
    li   t0, 2
    beq  a7, t0, legacy_getchar
    li   t0, 8
    beq  a7, t0, power_off
    bltu a7, t0, legacy_ok           # 3 to 7: interrupts and fences for one hart
    li   t0, 0x10
    beq  a7, t0, base
    li   t0, 0x54494d45              # "TIME"
    beq  a7, t0, set_timer
    li   t0, 0x53525354              # "SRST"
    beq  a7, t0, power_off
    j    not_supported

set_timer:
    bnez a6, not_supported
    mv   t1, a0
    li   a0, 0
    li   a1, 0
    j    1f
legacy_set_timer:
    mv   t1, a0
    li   a0, 0
1:  li   t0, CLINT_MTIMECMP
    sd   t1, 0(t0)
    li   t0, MIP_STIP
    csrc mip, t0
    li   t0, MIE_MTIE
    csrs mie, t0
    j    done

legacy_putchar:
    li   t0, HTIF
    li   t1, 0x0101 << 48
    andi t2, a0, 0xff
    or   t1, t1, t2
    sd   t1, 0(t0)
legacy_ok:
    li   a0, 0
    j    done
legacy_getchar:
    li   a0, -1
    j    done

# Base extension: say which version this is and which extensions exist.
base:
    li   t0, 3
    beq  a6, t0, probe
    li   t0, 6
    bgtu a6, t0, not_supported
    li   a1, 0
    bnez a6, base_ok
    li   a1, 2                       # SBI version 0.2
base_ok:
    li   a0, 0
    j    done
probe:
    li   a1, 1
    li   t0, 8
    bleu a0, t0, base_ok
    li   t0, 0x10
    beq  a0, t0, base_ok
    li   t0, 0x54494d45
    beq  a0, t0, base_ok
    li   t0, 0x53525354
    beq  a0, t0, base_ok
    li   a1, 0
    j    base_ok

not_supported:
    li   a0, SBI_NOT_SUPPORTED
    li   a1, 0
done:
    ld   t0, 0(sp)
    ld   t1, 8(sp)
    ld   t2, 16(sp)
    addi sp, sp, 32
    csrrw sp, mscratch, sp
    mret

# The machine timer is due: pass it to Linux and wait for the next request.
timer:
    li   t0, MIE_MTIE
    csrc mie, t0
    li   t0, MIP_STIP
    csrs mip, t0
    j    done

# Nothing else should reach machine mode. Stop, so the fault is noticed.
fatal:
    csrw mie, zero
power_off:
    csrw mie, zero
1:  wfi
    j    1b

.section .bss
.align 4
stack:
    .space 256
stack_top:
