/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026, the copyright holder named in LICENSE
 * Debug hooks for TinyEMU's interpreter. */
#define DBG_STEP 1   /* return after one instruction */
#define DBG_USER 2   /* stop on return to user mode in the watched address space */
#define DBG_BP   4   /* stop at user-mode breakpoints */
#define DBG_CALL 8   /* stop before a system call of the watched address space */
#define DBG_NBP  64
int dbg_mode, dbg_hit, dbg_nbp;
uint64_t dbg_satp;       /* page-table root of the watched process, 0 = any */
uint64_t dbg_bp[DBG_NBP];
#define SATP_PPN(x) ((x) & (((uint64_t)1 << 44) - 1))

static BOOL dbg_ours(RISCVCPUState *s)
{
    return s->priv == PRV_U && (!dbg_satp || SATP_PPN(s->satp) == dbg_satp);
}
static no_inline BOOL dbg_check(RISCVCPUState *s)
{
    int i;
    if (!dbg_ours(s)) return FALSE;
    if (dbg_mode & DBG_USER) return TRUE;
    if (dbg_mode & DBG_BP)
        for (i = 0; i < dbg_nbp; i++)
            if (dbg_bp[i] == s->pc) return TRUE;
    return FALSE;
}
static no_inline uint8_t *dbg_code_end(RISCVCPUState *s, uint8_t *p, uint8_t *end)
{
    int i;
    if (dbg_mode & DBG_STEP) return p + 1;
    if ((dbg_mode & DBG_BP) && dbg_ours(s))
        for (i = 0; i < dbg_nbp; i++)
            if (dbg_bp[i] > s->pc && dbg_bp[i] - s->pc < (uint64_t)(end - p))
                end = p + (dbg_bp[i] - s->pc);
    return end;
}
