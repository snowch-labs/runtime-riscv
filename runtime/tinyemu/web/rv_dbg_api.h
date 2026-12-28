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

/* One user instruction. 0 = done, 1 = the kernel is still working (system call):
   keep ticking until rv_hit(). A page fault or timer interrupt is not a step. */
EMSCRIPTEN_KEEPALIVE int rv_step(void)
{
    RISCVCPUState *s = G;
    int tries;
    if (!dbg_ours(s)) return -1;
    for (tries = 0; tries < 8; tries++) {
        uint64_t pc0 = s->pc;
        BOOL call;
        dbg_mode = DBG_STEP; dbg_hit = 0;
        riscv_cpu_interp64(s, 1);
        if (dbg_ours(s)) { dbg_mode = 0; return 0; }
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
