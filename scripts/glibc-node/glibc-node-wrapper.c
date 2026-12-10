/*
 * glibc-node-wrapper — Userland exec for running glibc Node on Termux
 *
 * Adapted from bun-termux. Maps glibc's ld.so into memory, constructs
 * a stack with argv/envp/auxv, and jumps to the entry point.
 *
 * /proc/self/exe points to THIS binary, so when Node reads process.execPath
 * and forks+execs for child_process.fork(), it re-enters this wrapper.
 *
 * The Node binary is the sibling "node-current" (a symlink to the versioned
 * binary), resolved from /proc/self/exe, so upgrading Node is a symlink change.
 *
 * Build: clang -O2 -Wall -o glibc-node glibc-node-wrapper.c
 * Usage: glibc-node [node args...]
 */

#define _GNU_SOURCE
#include <elf.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <signal.h>
#include <sys/auxv.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#include <limits.h>
#include <errno.h>

#ifndef SYS_getrandom
#define SYS_getrandom 278
#endif

/* glibc loader location; override at build time with -DGLIBC_PREFIX=... */
#ifndef GLIBC_PREFIX
#define GLIBC_PREFIX  "/data/data/com.termux/files/usr/glibc"
#endif
#define GLIBC_LD_SO   GLIBC_PREFIX "/lib/ld-linux-aarch64.so.1"
#define GLIBC_LIB     GLIBC_PREFIX "/lib"
#define NODE_SIBLING  "node-current"
#define STACK_SIZE (10 * 1024 * 1024)

static void die(const char *msg) {
    fprintf(stderr, "glibc-node: %s: %s\n", msg, strerror(errno));
    _exit(1);
}

/* --- ELF loading (from bun-termux) --- */

typedef struct {
    size_t base_addr, entry, phdr_addr;
    uint16_t phnum, phent;
    size_t pagesz;
} elf_info_t;

static size_t pg_dn(size_t v, size_t ps) { return v & ~(ps - 1); }
static size_t pg_up(size_t v, size_t ps) { return (v + ps - 1) & ~(ps - 1); }

static void load_segs(int fd, const Elf64_Ehdr *eh, uint8_t *base,
                      size_t vmin, size_t ps) {
    for (int i = 0; i < eh->e_phnum; i++) {
        const Elf64_Phdr *ph = (const Elf64_Phdr *)((uint8_t *)eh + eh->e_phoff + i * eh->e_phentsize);
        if (ph->p_type != PT_LOAD) continue;
        size_t off_a = pg_dn(ph->p_offset, ps);
        size_t va_a = pg_dn(ph->p_vaddr, ps);
        size_t diff = ph->p_offset - off_a;
        size_t mapsz = pg_up(ph->p_filesz + diff, ps);
        int prot = ((ph->p_flags & PF_R) ? PROT_READ : 0) |
                   ((ph->p_flags & PF_W) ? PROT_WRITE : 0) |
                   ((ph->p_flags & PF_X) ? PROT_EXEC : 0);
        void *seg = mmap(base + va_a - vmin, mapsz, prot | PROT_WRITE,
                         MAP_PRIVATE | MAP_FIXED, fd, off_a);
        if (seg == MAP_FAILED) die("segment map failed");
        if (ph->p_memsz > ph->p_filesz) {
            uint8_t *bss = base + (ph->p_vaddr - vmin) + ph->p_filesz;
            size_t bsz = ph->p_memsz - ph->p_filesz;
            size_t in_pg = pg_up((size_t)bss, ps) - (size_t)bss;
            if (in_pg > bsz) in_pg = bsz;
            memset(bss, 0, in_pg);
            if (bsz > in_pg &&
                mmap(bss + in_pg, pg_up(bsz - in_pg, ps), prot | PROT_WRITE,
                     MAP_PRIVATE | MAP_ANON | MAP_FIXED, -1, 0) == MAP_FAILED)
                die("bss map failed");
        }
        if (!(ph->p_flags & PF_W) && mprotect(seg, mapsz, prot) != 0)
            die("segment mprotect failed");
    }
}

static elf_info_t load_elf(int fd, size_t ps) {
    struct stat st;
    if (fstat(fd, &st) != 0) die("fstat ld.so failed");
    uint8_t *fdata = mmap(NULL, st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
    if (fdata == MAP_FAILED) die("mmap ld.so failed");
    const Elf64_Ehdr *eh = (const Elf64_Ehdr *)fdata;
    size_t vmin = (size_t)-1, vmax = 0;
    for (int i = 0; i < eh->e_phnum; i++) {
        const Elf64_Phdr *ph = (const Elf64_Phdr *)(fdata + eh->e_phoff + i * eh->e_phentsize);
        if (ph->p_type == PT_LOAD) {
            if (ph->p_vaddr < vmin) vmin = ph->p_vaddr;
            size_t e = ph->p_vaddr + ph->p_memsz;
            if (e > vmax) vmax = e;
        }
    }
    vmin = pg_dn(vmin, ps); vmax = pg_up(vmax, ps);
    uint8_t *base = mmap(NULL, vmax - vmin, PROT_NONE, MAP_PRIVATE | MAP_ANON, -1, 0);
    if (base == MAP_FAILED) die("reserve failed");
    load_segs(fd, eh, base, vmin, ps);
    size_t ba = (size_t)base - vmin;
    /* find phdr */
    size_t phdr = 0;
    for (int i = 0; i < eh->e_phnum; i++) {
        const Elf64_Phdr *ph = (const Elf64_Phdr *)(fdata + eh->e_phoff + i * eh->e_phentsize);
        if (ph->p_type == PT_PHDR) { phdr = ba + ph->p_vaddr; break; }
        if (ph->p_type == PT_LOAD && !phdr) phdr = ba + ph->p_vaddr + eh->e_phoff;
    }
    elf_info_t info = { ba, ba + eh->e_entry, phdr, eh->e_phnum, eh->e_phentsize, ps };
    munmap(fdata, st.st_size);
    close(fd);
    return info;
}

__attribute__((noreturn))
static void userland_exec(const char *ldso, const char **argv, size_t argc,
                          const char **envp, size_t envc) {
    int fd = open(ldso, O_RDONLY);
    if (fd < 0) die("open ld.so");
    size_t ps = sysconf(_SC_PAGESIZE);
    elf_info_t elf = load_elf(fd, ps);

    uint8_t *stk = mmap(NULL, STACK_SIZE, PROT_READ | PROT_WRITE,
                        MAP_PRIVATE | MAP_ANON | MAP_STACK, -1, 0);
    if (stk == MAP_FAILED) die("stack alloc");

    uint8_t *sp = stk + STACK_SIZE;

    #define PUSH_STR(s) ({ size_t _l = strlen(s)+1; sp -= _l; memcpy(sp, s, _l); (size_t)sp; })
    #define PUSH_VAL(v) do { size_t _v = (v); sp -= 8; memcpy(sp, &_v, 8); } while(0)

    size_t plat_addr = PUSH_STR("aarch64");
    uint8_t rnd[16]; ssize_t got = 0;
    while (got < 16) { ssize_t n = syscall(SYS_getrandom, rnd+got, 16-got, 0); if (n>0) got+=n; }
    sp -= 16; memcpy(sp, rnd, 16); size_t rnd_addr = (size_t)sp;

    size_t *argv_a = malloc((argc + 1) * sizeof *argv_a);
    size_t *envp_a = malloc((envc + 1) * sizeof *envp_a);
    if (!argv_a || !envp_a) die("malloc");
    for (size_t i = 0; i < argc; i++) argv_a[i] = PUSH_STR(argv[i]);
    size_t execfn = argc ? argv_a[0] : 0;
    for (size_t i = 0; i < envc; i++) envp_a[i] = PUSH_STR(envp[i]);

    size_t auxv[][2] = {
        { AT_PHDR, elf.phdr_addr }, { AT_PHENT, elf.phent }, { AT_PHNUM, elf.phnum },
        { AT_PAGESZ, elf.pagesz }, { AT_BASE, elf.base_addr }, { AT_FLAGS, 0 },
        { AT_ENTRY, elf.entry }, { AT_UID, getuid() }, { AT_EUID, geteuid() },
        { AT_GID, getgid() }, { AT_EGID, getegid() },
        { AT_HWCAP, getauxval(AT_HWCAP) }, { AT_HWCAP2, getauxval(AT_HWCAP2) },
        { AT_CLKTCK, sysconf(_SC_CLK_TCK) }, { AT_RANDOM, rnd_addr },
        { AT_SECURE, getauxval(AT_SECURE) }, { AT_SYSINFO_EHDR, getauxval(AT_SYSINFO_EHDR) },
        { AT_EXECFN, execfn }, { AT_PLATFORM, plat_addr }, { AT_NULL, 0 },
    };
    size_t auxc = sizeof(auxv)/sizeof(auxv[0]);
    size_t nwords = 1 + (argc+1) + (envc+1) + auxc*2;
    sp = (uint8_t *)(((size_t)sp - nwords*8) & ~(size_t)15);
    size_t *w = (size_t *)sp;
    *w++ = argc;
    for (size_t i = 0; i < argc; i++) *w++ = argv_a[i];
    *w++ = 0;
    for (size_t i = 0; i < envc; i++) *w++ = envp_a[i];
    *w++ = 0;
    for (size_t i = 0; i < auxc; i++) { *w++ = auxv[i][0]; *w++ = auxv[i][1]; }

    sigset_t all; sigfillset(&all); sigprocmask(SIG_BLOCK, &all, NULL);

    __asm__ volatile(
        "mov sp, %[sp]\n" "mov x0, sp\n"
        "mov x1, xzr\n" "mov x2, xzr\n" "mov x3, xzr\n"
        "mov x4, xzr\n" "mov x5, xzr\n" "mov x30, xzr\n"
        "br  %[entry]\n"
        : : [sp] "r"((size_t)sp), [entry] "r"(elf.entry)
        : "x0","x1","x2","x3","x4","x5","x6","x7","x8","x9","x10",
          "x11","x12","x13","x14","x15","x16","x17","x30","memory"
    );
    __builtin_unreachable();
}

/* Drop the bionic loader's variables: libtermux-exec.so is a bionic library and
 * breaks glibc's ld.so if preloaded. Returns a NULL-terminated copy. */
static const char **filter_envp(char **src, size_t *out_n) {
    size_t total = 0;
    while (src[total]) total++;
    const char **dst = malloc((total + 1) * sizeof *dst);
    if (!dst) die("malloc");
    size_t n = 0;
    for (char **e = src; *e; e++) {
        if (strncmp(*e, "LD_PRELOAD=", 11) == 0) continue;
        if (strncmp(*e, "LD_LIBRARY_PATH=", 16) == 0) continue;
        dst[n++] = *e;
    }
    dst[n] = NULL;
    *out_n = n;
    return dst;
}

/* Path of the Node binary that sits next to this wrapper. */
static char *sibling_node_path(void) {
    static char path[PATH_MAX];
    ssize_t len = readlink("/proc/self/exe", path, sizeof path - 1);
    if (len < 0) die("readlink /proc/self/exe");
    path[len] = '\0';
    char *slash = strrchr(path, '/');
    if (!slash) { errno = EINVAL; die("unexpected /proc/self/exe"); }
    size_t dir_len = (size_t)(slash - path) + 1;
    if (dir_len + sizeof NODE_SIBLING > sizeof path) { errno = ENAMETOOLONG; die("node path"); }
    memcpy(path + dir_len, NODE_SIBLING, sizeof NODE_SIBLING);
    return path;
}

int main(int argc, char **argv, char **envp) {
    /* ld.so --library-path <glibc lib> <node> [user args...]; argv[0] (us) is dropped */
    const size_t fixed = 4;
    const char **new_argv = malloc((fixed + (size_t)argc) * sizeof *new_argv);
    if (!new_argv) die("malloc");
    size_t na = 0;
    new_argv[na++] = GLIBC_LD_SO;
    new_argv[na++] = "--library-path";
    new_argv[na++] = GLIBC_LIB;
    new_argv[na++] = sibling_node_path();
    for (int i = 1; i < argc; i++) new_argv[na++] = argv[i];
    new_argv[na] = NULL;

    size_t ne;
    const char **new_envp = filter_envp(envp, &ne);
    userland_exec(GLIBC_LD_SO, new_argv, na, new_envp, ne);
}
