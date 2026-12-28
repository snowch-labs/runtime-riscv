/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026, the copyright holder named in LICENSE
 * Web front end for TinyEMU: the page drives it, all state is in wasm memory. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>
#include <inttypes.h>
#include <emscripten.h>
#include "cutils.h"
#include "iomem.h"
#include "virtio.h"
#include "machine.h"
#include "riscv_cpu.h"

extern int dbg_hit;
int rv_skip_idle(VirtMachine *vm);
int rv_idle(void);
EM_JS(void, con_out, (const uint8_t *p, int n), { Module.onconsole(HEAPU8.slice(p, p + n)); });

static VirtMachine *vm;
static uint8_t fifo[65536];
static uint32_t fifo_w, fifo_r;

void vm_error(const char *fmt, ...)
{ va_list ap; va_start(ap, fmt); vfprintf(stderr, fmt, ap); va_end(ap); }

static void con_write(void *o, const uint8_t *buf, int len) { con_out(buf, len); }
static int con_read(void *o, uint8_t *buf, int len)
{
    int n = 0;
    while (n < len && fifo_r != fifo_w) buf[n++] = fifo[fifo_r++ & 65535];
    return n;
}
EMSCRIPTEN_KEEPALIVE int rv_input(const uint8_t *p, int n)
{
    int i;
    for (i = 0; i < n && fifo_w - fifo_r < 65536; i++) fifo[fifo_w++ & 65535] = p[i];
    return i;
}
EMSCRIPTEN_KEEPALIVE void rv_init(uint8_t *bios, int bl, uint8_t *kern, int kl,
                                  uint8_t *initrd, int il, const char *cmd, int ram_mb)
{
    VirtMachineParams *p = mallocz(sizeof(*p));
    CharacterDevice *c = mallocz(sizeof(*c));
    c->write_data = con_write; c->read_data = con_read;
    p->vmc = &riscv_machine_class;
    p->machine_name = "riscv64";
    p->ram_size = (uint64_t)ram_mb << 20;
    p->rtc_real_time = FALSE;
    p->console = c;
    p->cmdline = strdup(cmd);
    p->files[VM_FILE_BIOS].buf = bios; p->files[VM_FILE_BIOS].len = bl;
    p->files[VM_FILE_KERNEL].buf = kern; p->files[VM_FILE_KERNEL].len = kl;
    p->files[VM_FILE_INITRD].buf = initrd; p->files[VM_FILE_INITRD].len = il;
    vm = riscv_machine_class.virt_machine_init(p);
}
/* A machine without firmware or Linux (rv_bare in riscv_machine.c), in a module of its own. */
extern int rv_bare;
void rv_bare_out(uint8_t c) { con_out(&c, 1); }
EMSCRIPTEN_KEEPALIVE void rv_bare_init(int ram_kb)
{
    VirtMachineParams *p = mallocz(sizeof(*p));
    rv_bare = 1;
    p->vmc = &riscv_machine_class;
    p->machine_name = "riscv64";
    p->ram_size = (uint64_t)ram_kb << 10;
    p->rtc_real_time = FALSE;
    vm = riscv_machine_class.virt_machine_init(p);
}
/* Run up to n instructions. 0 = busy, 1 = idle (nothing to do until input), 2 = debugger stop */
EMSCRIPTEN_KEEPALIVE int rv_tick(int n, int skip)
{
    while (n > 0) {
        if (vm->console_dev && fifo_r != fifo_w &&
            virtio_console_can_write_data(vm->console_dev)) {
            uint8_t b[128];
            int len = virtio_console_get_write_len(vm->console_dev);
            len = con_read(NULL, b, len < 128 ? len : 128);
            if (len > 0) virtio_console_write_data(vm->console_dev, b, len);
        }
        virt_machine_get_sleep_duration(vm, 10);   /* raises the timer interrupt if due */
        if (rv_idle()) {
            if (!skip || !rv_skip_idle(vm)) return 1;
            continue;
        }
        virt_machine_interp(vm, 50000);
        n -= 50000;
        if (dbg_hit) return 2;
    }
    return 0;
}
