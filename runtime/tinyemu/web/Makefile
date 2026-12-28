# SPDX-License-Identifier: MIT
# Builds the emulator for the page. The memory size is fixed: a phone never has
# to grow it, and the saved machine is a copy of it.
MEMORY ?= 50331648
CF = -O3 -D_FILE_OFFSET_BITS=64 -D_LARGEFILE_SOURCE -fno-strict-aliasing -DCONFIG_DBG \
	-DMAX_XLEN=64 -DCONFIG_RISCV_MAX_XLEN=64 -DCONFIG_VERSION=\"2019-12-21\" -Wno-everything \
	-ffile-prefix-map=$(CURDIR)=.
SRC = rv_main.c riscv_cpu.c riscv_machine.c softfp.c virtio.c iomem.c cutils.c simplefb.c pci.c fs.c
HDR = rv_dbg.h rv_dbg_api.h riscv_vector.h riscv_cpu_priv.h riscv_cpu_template.h riscv_cpu_fp_template.h softfp.h softfp_template.h
rvemu.mjs: $(SRC) $(HDR)
	emcc $(CF) $(SRC) -o $@ -s MODULARIZE=1 -s EXPORT_ES6=1 -s ENVIRONMENT=web,worker,node \
	  -s INITIAL_MEMORY=$(MEMORY) -s FILESYSTEM=0 -s EXPORTED_FUNCTIONS=_malloc,_free \
	  -s EXPORTED_RUNTIME_METHODS=HEAPU8,HEAPU64,stringToUTF8 -s WASM_BIGINT
