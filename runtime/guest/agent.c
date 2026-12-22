/* SPDX-License-Identifier: MIT */
/* The helper inside Linux. It is the first program (init). The page sends it
   commands on the console, and it answers with framed output.

   W <path> <length>\n<bytes>   write a file
   X <token> <command...>\n     run a tool and send its output
   S <token> <command...>\n     the same, through the shell
   D <token> <path>\n           run the learner's program: announce its entry
                                point, wait for one byte, then start it
   While something runs:
   I <length>\n<bytes>          give the program input
   Z\n                          end its input
   C\n                          interrupt it, as Ctrl+C does
   K\n                          end it and everything it started
   Answers: \x01R\n ready; \x01W\n written; \x01G<entry, hex>\n; and for a
   command \x01B, its output, then \x01E<token> <status>\n, or
   \x01E<token> s<signal>\n when a signal ended it. " m" at the end of either says
   that Linux ran out of memory and ended something. The page makes up a new token
   for each command. A program does not know it, so it cannot fake its own end. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/klog.h>
#include <linux/random.h>
#include <sys/mount.h>
#include <sys/personality.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

#define LEARNER 1000   /* the learner's program does not run as root */

static char line[4096], input[4096];
static int next, filled;
static struct termios raw;
static sigset_t child_ended;

/* Whether Linux ran out of memory since the last call. It says so only in its log. */
static int memory_ran_out(void)
{
    static char log[16384];
    int n = klogctl(4, log, sizeof log - 1);      /* read, and clear for the next call */
    log[n > 0 ? n : 0] = 0;
    return strstr(log, "Out of memory: Killed process") != 0;
}

static int get(void)
{
    while (next == filled) {
        next = 0;
        filled = read(0, input, sizeof input);
        if (filled <= 0) { filled = 0; usleep(1000); }
    }
    return (unsigned char)input[next++];
}

static void put(const char *s, int n)
{
    while (n > 0) {
        int k = write(1, s, n);
        if (k <= 0) return;
        s += k; n -= k;
    }
}

static void write_text(const char *path, const char *text)
{
    int f = open(path, O_WRONLY);
    if (f < 0) return;
    if (write(f, text, strlen(text)) < 0) { /* the default stays */ }
    close(f);
}

static void woken(int number) { (void)number; }

static void get_line(void)
{
    int n = 0, c;
    while ((c = get()) != '\n') if (n < (int)sizeof line - 1) line[n++] = c;
    line[n] = 0;
}

/* Input for the program: to its pipe, or nowhere when f is -1. */
static void pass_input(int f)
{
    char b[4096];
    int length = atoi(line + 1);
    while (length > 0) {
        int k = 0;
        while (k < length && k < (int)sizeof b) b[k++] = get();
        if (f >= 0 && write(f, b, k) != k) f = -1;
        length -= k;
    }
}

/* Wait for the program to end, and do what the page asks meanwhile. */
static int follow(pid_t pid, int to)
{
    struct pollfd page = {0, POLLIN, 0};
    sigset_t none;
    int status = 0;
    sigemptyset(&none);
    while (waitpid(pid, &status, WNOHANG) != pid) {
        /* The signal of a child that ends is held back except in here, so none is missed. */
        if (next == filled && ppoll(&page, 1, 0, &none) <= 0) continue;
        get_line();
        if (line[0] == 'I') pass_input(to);
        else if (line[0] == 'Z' && to >= 0) { close(to); to = -1; }
        else if (line[0] == 'C') kill(-pid, SIGINT);
        else if (line[0] == 'K') kill(getpid() == 1 ? -1 : -pid, SIGKILL);
    }
    if (to >= 0) close(to);
    return status;
}

static void run(const char *given, char **args, int learner)
{
    char b[128], token[33];      /* what comes while the program runs overwrites the line */
    int in[2] = {-1, -1};
    int status;
    const char *memory;
    pid_t pid;
    snprintf(token, sizeof token, "%.32s", given);
    if (learner) {
        uint64_t entry = 0;
        int f = open(args[0], O_RDONLY);
        if (f >= 0) { if (pread(f, &entry, 8, 24) != 8) entry = 0; close(f); }
        put(b, sprintf(b, "\x01G%lx\n", (unsigned long)entry));
        get();
    }
    if (learner && pipe2(in, O_CLOEXEC)) in[0] = in[1] = -1;
    /* A program that never reads can fill the pipe. Then input is lost, but K still works. */
    if (in[1] >= 0) fcntl(in[1], F_SETFL, O_NONBLOCK);
    put("\x01" "B", 2);
    pid = vfork();
    if (!pid) {
        /* The learner's program reads what the page types. The tools read nothing. */
        int f = in[0] >= 0 ? in[0] : open("/dev/null", O_RDONLY | O_CLOEXEC);
        dup2(f, 0);
        signal(SIGPIPE, SIG_DFL);
        sigprocmask(SIG_UNBLOCK, &child_ended, 0);
        /* a session of its own has no terminal, so it cannot read the page's commands */
        setsid();
        if (learner && (setgid(LEARNER) || setuid(LEARNER))) _exit(126);
        execvp(args[0], args);
        _exit(127);
    }
    if (in[0] >= 0) close(in[0]);
    status = follow(pid, in[1]);
    /* End whatever it left behind, so nothing reaches the next program. */
    if (getpid() == 1) {
        kill(-1, SIGKILL);
        while (waitpid(-1, 0, 0) > 0 || errno == EINTR) ;
    }
    /* The program shares this terminal and may have changed it. Put it back before
       the answer, so it is right for the next command. */
    tcflow(1, TCOON);
    tcdrain(1);
    tcsetattr(1, TCSANOW, &raw);
    memory = memory_ran_out() ? " m" : "";
    if (WIFSIGNALED(status)) put(b, sprintf(b, "\x01" "E%.32s s%d%s\n", token, WTERMSIG(status), memory));
    else put(b, sprintf(b, "\x01" "E%.32s %d%s\n", token, WEXITSTATUS(status), memory));
}

static void write_file(void)
{
    char path[256], b[4096];
    int length = 0, f;
    if (sscanf(line + 2, "%255s %d", path, &length) != 2) return;
    f = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0755);
    while (length > 0) {
        int k = 0;
        while (k < length && k < (int)sizeof b) b[k++] = get();
        if (f >= 0 && write(f, b, k) != k) { close(f); f = -1; }
        length -= k;
    }
    if (f >= 0) close(f);
    put("\x01W\n", 3);
}

/* Linux takes 7.5 seconds to trust its own randomness here, because nothing in this
   machine happens by chance. Give it a fixed seed, so that getrandom answers at once.
   The bytes were never secret: each fresh start gives the same ones. */
static void seed(void)
{
    struct { int bits, size; char bytes[64]; } s = {512, 64, "runtime-riscv: a fixed seed, not a secret"};
    int f = open("/dev/random", O_WRONLY);
    if (f < 0) return;
    ioctl(f, RNDADDENTROPY, &s);
    close(f);
}

int main(void)
{
    struct sigaction ends = {.sa_handler = woken};
    char *args[64];
    mount("proc", "/proc", "proc", 0, 0);
    mount("sysfs", "/sys", "sysfs", 0, 0);
    mount("devtmpfs", "/dev", "devtmpfs", 0, 0);
    mount("tmpfs", "/tmp", "tmpfs", 0, 0);
    if (getpid() == 1) {
        int f = open("/dev/hvc0", O_RDWR);
        if (f >= 0) {
            setsid();
            dup2(f, 0); dup2(f, 1); dup2(f, 2);
            ioctl(0, TIOCSCTTY, 1);
            if (f > 2) close(f);
        }
    }
    setenv("PATH", "/usr/bin:/bin:/sbin", 1);
    setenv("HOME", "/root", 1);
    write_text("/proc/sys/debug/exception-trace", "0");
    /* Linux's own messages would look like the program's output. Only a panic still shows. */
    klogctl(8, 0, 1);
    personality(ADDR_NO_RANDOMIZE);
    seed();
    sigemptyset(&child_ended);
    sigaddset(&child_ended, SIGCHLD);
    sigprocmask(SIG_BLOCK, &child_ended, 0);
    sigaction(SIGCHLD, &ends, 0);
    signal(SIGPIPE, SIG_IGN);
    mkdir("/work", 0755);
    if (chdir("/work")) return 1;
    tcgetattr(0, &raw);
    cfmakeraw(&raw);
    tcsetattr(0, TCSANOW, &raw);
    put("\x01R\n", 3);
    for (;;) {
        int k = 0;
        char *t, *token, *rest;
        get_line();
        if (line[0] == 'W') { write_file(); continue; }
        if (line[0] == 'I') { pass_input(-1); continue; }     /* the program has just ended */
        token = line + 2;
        rest = strlen(line) > 2 ? strchr(token, ' ') : 0;
        if (!rest || rest - token > 32) continue;
        *rest++ = 0;
        if (line[0] == 'S') {
            args[0] = "sh"; args[1] = "-c"; args[2] = rest; args[3] = 0;
            run(token, args, 0);
        } else if (line[0] == 'X' || line[0] == 'D') {
            for (t = strtok(rest, " "); t && k < 63; t = strtok(0, " ")) args[k++] = t;
            args[k] = 0;
            if (k) run(token, args, line[0] == 'D');
        }
    }
}
