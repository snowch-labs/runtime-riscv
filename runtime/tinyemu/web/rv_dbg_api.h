/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026, the copyright holder named in LICENSE
 * What the page may read and set in the interpreter: registers, breakpoints, stop reasons. */
#include <emscripten.h>
#define G (&riscv_cpu_global_state)
EMSCRIPTEN_KEEPALIVE uint64_t *rv_regs(void) { return G->reg; }
EMSCRIPTEN_KEEPALIVE uint64_t *rv_fregs(void) { return G->fp_reg; }
EMSCRIPTEN_KEEPALIVE uint64_t *rv_pc(void) { return &G->pc; }
EMSCRIPTEN_KEEPALIVE int rv_priv(void) { return G->priv; }
EMSCRIPTEN_KEEPALIVE int rv_fflags(void) { return G->fflags; }
EMSCRIPTEN_KEEPALIVE double rv_insns(void) { return (double)G->insn_counter; }
EMSCRIPTEN_KEEPALIVE int rv_idle(void) { return G->power_down_flag; }
EMSCRIPTEN_KEEPALIVE uint64_t *rv_bps(void) { return dbg_bp; }
EMSCRIPTEN_KEEPALIVE void rv_dbg(int mode, int nbp) { dbg_mode = mode; dbg_nbp = nbp; dbg_hit = 0; }
EMSCRIPTEN_KEEPALIVE int rv_hit(void) { return dbg_hit; }
/* watch the process that is running now */
EMSCRIPTEN_KEEPALIVE void rv_watch(int on) { dbg_satp = on ? SATP_PPN(G->satp) : 0; }

/* The traps of the last step, as the processor gave them to Linux (or to the boot loader):
   their number, then a cause and a value for each, at most four. */
static uint64_t dbg_traps[1 + 2 * 4];
EMSCRIPTEN_KEEPALIVE uint64_t *rv_step_traps(void) { return dbg_traps; }
static void dbg_trap(RISCVCPUState *s)
{
    uint64_t n = dbg_traps[0];
    if (n >= 4) return;
    dbg_traps[1 + 2 * n] = s->priv == PRV_M ? s->mcause : s->scause;
    dbg_traps[2 + 2 * n] = s->priv == PRV_M ? s->mtval : s->stval;
    dbg_traps[0] = n + 1;
}
/* One user instruction. 0 = done, 1 = the kernel is still working (system call):
   keep ticking until rv_hit(). A page fault or timer interrupt is not a step. */
EMSCRIPTEN_KEEPALIVE int rv_step(void)
{
    RISCVCPUState *s = G;
    int tries;
    dbg_traps[0] = 0;
    if (!dbg_ours(s)) return -1;
    for (tries = 0; tries < 8; tries++) {
        uint64_t pc0 = s->pc;
        BOOL call;
        dbg_mode = DBG_STEP; dbg_hit = 0;
        riscv_cpu_interp64(s, 1);
        if (dbg_ours(s)) { dbg_mode = 0; return 0; }
        dbg_trap(s);
        call = s->priv == PRV_S && s->scause == CAUSE_USER_ECALL;
        dbg_mode = DBG_USER; dbg_hit = 0;
        riscv_cpu_interp64(s, 2000000);
        if (!dbg_hit) return 1;
        dbg_mode = 0; dbg_hit = 0;
        if (call || s->pc != pc0) return 0;
    }
    return 0;
}

/* Ask the guest kernel to map a page, exactly as a real access would. */
static int dbg_fault(RISCVCPUState *s, uint64_t addr, int wr)
{
    int m = dbg_mode;
    raise_exception2(s, wr ? CAUSE_STORE_PAGE_FAULT : CAUSE_LOAD_PAGE_FAULT, addr);
    dbg_mode = DBG_USER; dbg_hit = 0;
    riscv_cpu_interp64(s, 20000000);
    if (!dbg_hit) return -1;
    dbg_mode = m; dbg_hit = 0;
    return 0;
}
/* Process memory. fault=1 lets the kernel map a page that is not there yet; only
   use it for addresses known to be valid, or the process gets a SIGSEGV. */
EMSCRIPTEN_KEEPALIVE int rv_mem(double vaddr, uint8_t *buf, int len, int wr, int fault)
{
    RISCVCPUState *s = G;
    uint64_t a = (uint64_t)vaddr;
    int i;
    if (!dbg_ours(s)) return -1;
    for (i = 0; i < len; i++, a++) {
        target_ulong pa;
        uint8_t *p;
        if (get_phys_addr(s, &pa, a, wr ? ACCESS_WRITE : ACCESS_READ)) {
            if (!fault || dbg_fault(s, a, wr) ||
                get_phys_addr(s, &pa, a, wr ? ACCESS_WRITE : ACCESS_READ)) return i;
        }
        p = phys_mem_get_ram_ptr(s->mem_map, pa, wr);
        if (!p) return i;
        if (wr) *p = buf[i]; else buf[i] = *p;
    }
    return i;
}
/* Real memory, for the page's look at the page tables: fewer bytes where there is no memory. */
EMSCRIPTEN_KEEPALIVE int rv_phys(double paddr, uint8_t *buf, int len)
{
    uint64_t a = (uint64_t)paddr;
    int i;
    for (i = 0; i < len; i++, a++) {
        uint8_t *p = phys_mem_get_ram_ptr(G->mem_map, a, 0);
        if (!p) return i;
        buf[i] = *p;
    }
    return i;
}
/* The reservation of lr: the page keeps one for each thread that it lets take turns. */
EMSCRIPTEN_KEEPALIVE target_ulong *rv_res(void) { return &G->load_res; }
/* trap CSRs for the privilege view: 0 mstatus 1 mepc 2 mcause 3 mtval 4 mtvec 5 sepc 6 scause 7 stval 8 stvec 9 satp */
EMSCRIPTEN_KEEPALIVE uint64_t *rv_csrs(void)
{
    static uint64_t c[10]; RISCVCPUState *s = G;
    c[0]=s->mstatus; c[1]=s->mepc; c[2]=s->mcause; c[3]=s->mtval; c[4]=s->mtvec;
    c[5]=s->sepc; c[6]=s->scause; c[7]=s->stval; c[8]=s->stvec; c[9]=s->satp;
    return c;
}

/* The vector unit (riscv_vector.h): 32 registers of VLENB bytes, one after the other,
   and its CSRs: 0 vl, 1 vtype, 2 vstart, 3 vlenb, 4 vcsr, 5 the VS field of mstatus. */
EMSCRIPTEN_KEEPALIVE uint8_t *rv_vregs(void) { return &vu.v[0][0]; }
EMSCRIPTEN_KEEPALIVE uint64_t *rv_vcsrs(void)
{
    static uint64_t c[6];
    c[0] = vu.vl; c[1] = vu.vtype; c[2] = vu.vstart; c[3] = VLENB;
    c[4] = vu.vxsat | vu.vxrm << 1; c[5] = vu.vs;
    return c;
}

/* The machine without Linux (rv_bare in riscv_machine.c). Its program runs in machine mode. */
extern int rv_bare_end;
extern uint64_t rv_time_skip;
void rv_bare_restart(void);
uint64_t *rv_bare_timecmp(void);
void rv_bare_flush(void);
void rv_bare_drain(void);
/* Start again at entry: every register 0, machine mode, no trap handler, the vector unit off. */
EMSCRIPTEN_KEEPALIVE void rv_bare_reset(double entry)
{
    RISCVCPUState *s = G;
    PhysMemoryMap *map = s->mem_map;
    memset(s, 0, sizeof *s);
    memset(&vu, 0, sizeof vu);
    riscv_cpu_init(map, 64);
    s->pc = (uint64_t)entry;
    rv_bare_restart();
}
EMSCRIPTEN_KEEPALIVE uint8_t *rv_bare_ram(void) { return phys_mem_get_ram_ptr(G->mem_map, 0x80000000, TRUE); }
/* Up to n instructions, one at a time, so that the timer's interrupt comes at the instruction
   where it is due. A wfi moves the clock on to the timer. Gives
   0: n instructions ran (an interrupt taken counts as one); 1: the test device was written;
   2: a wfi waits for an interrupt that cannot come; 3: a fault without a handler: mtvec is 0,
   or the handler's first instruction faulted. */
EMSCRIPTEN_KEEPALIVE int rv_bare_run(int n)
{
    RISCVCPUState *s = G;
    uint64_t *cmp = rv_bare_timecmp();
    while (n-- > 0) {
        int traps = rv_traps;
        uint64_t now = rv_rdtime();
        /* MTIP is mtime >= mtimecmp, also after a program set mtime back */
        if (now >= *cmp) s->mip |= MIP_MTIP; else s->mip &= ~MIP_MTIP;
        if (s->power_down_flag) {
            if (s->mip & s->mie) s->power_down_flag = FALSE;
            else if ((s->mie & MIP_MTIP) && *cmp != ~(uint64_t)0) { rv_time_skip += *cmp - now; n++; continue; }
            else { rv_bare_flush(); return 2; }
        }
        dbg_mode = DBG_STEP; dbg_hit = 0;
        riscv_cpu_interp64(s, 1);
        dbg_mode = 0;
        if (rv_bare_end) { rv_bare_flush(); return 1; }
        /* a trap with no handler: an interrupt too, when mtvec is 0 */
        if (rv_traps != traps && (s->mtvec == 0 || (!(s->mcause >> 63) && s->mepc == (s->mtvec & ~(uint64_t)3)))) { rv_bare_flush(); return 3; }
    }
    rv_bare_drain();
    return 0;
}
/* The run is over in another way (a time limit, Stop): what the port holds goes out. */
EMSCRIPTEN_KEEPALIVE void rv_bare_done(void) { rv_bare_flush(); }
EMSCRIPTEN_KEEPALIVE int rv_bare_traps(void) { return rv_traps; }
EMSCRIPTEN_KEEPALIVE int rv_bare_ended(void) { return rv_bare_end; }
/* 0 mstatus 1 mie 2 mip 3 mtvec 4 mepc 5 mcause 6 mtval 7 mscratch 8 mtime 9 mtimecmp 10 instructions 11 the end code */
EMSCRIPTEN_KEEPALIVE uint64_t *rv_bare_csrs(void)
{
    static uint64_t c[12];
    RISCVCPUState *s = G;
    extern uint32_t rv_bare_code;
    c[0] = s->mstatus; c[1] = s->mie; c[2] = s->mip; c[3] = s->mtvec; c[4] = s->mepc; c[5] = s->mcause;
    c[6] = s->mtval; c[7] = s->mscratch; c[8] = rv_rdtime(); c[9] = *rv_bare_timecmp();
    c[10] = s->insn_counter; c[11] = rv_bare_code;
    return c;
}
/* Memory of the bare machine, by physical address: only its RAM. Gives how many bytes. */
EMSCRIPTEN_KEEPALIVE int rv_bare_mem(double address, uint8_t *buf, int len, int wr)
{
    uint64_t a = (uint64_t)address;
    int i;
    for (i = 0; i < len; i++, a++) {
        uint8_t *p = phys_mem_get_ram_ptr(G->mem_map, a, wr);
        if (!p) return i;
        if (wr) *p = buf[i]; else buf[i] = *p;
    }
    return i;
}
