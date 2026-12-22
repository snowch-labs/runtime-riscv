/* SPDX-License-Identifier: MIT */
/* The helper inside Linux. It is the first program (init). The page sends it
   commands on the console, and it answers with framed output.

   W <path> <length>\n<bytes>   write a file
   X <token> <command...>\n     run a tool and send its output
   S <token> <command...>\n     the same, through the shell
   D <token> <path>\n           run the learner's program: announce its entry
                                point, wait for one byte, then start it
   Answers: \x01R\n ready; \x01W\n written; \x01G<entry, hex>\n; and for a
   command \x01B, its output, then \x01E<token> <status>\n, or
   \x01E<token> s<signal>\n when a signal ended it. The page makes up a new token
   for each command. A program does not know it, so it cannot fake its own end. */
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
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

static void run(const char *token, char **args, int learner)
{
    char b[128];
    int status = 0;
    pid_t pid;
    if (learner) {
        uint64_t entry = 0;
        int f = open(args[0], O_RDONLY);
        if (f >= 0) { if (pread(f, &entry, 8, 24) != 8) entry = 0; close(f); }
        put(b, sprintf(b, "\x01G%lx\n", (unsigned long)entry));
        get();
    }
    put("\x01" "B", 2);
    pid = vfork();
    if (!pid) {
        int f = open("/dev/null", O_RDONLY);
        dup2(f, 0);
        if (f > 2) close(f);
        /* a session of its own has no terminal, so it cannot read the page's commands */
        setsid();
        if (learner && (setgid(LEARNER) || setuid(LEARNER))) _exit(126);
        execvp(args[0], args);
        _exit(127);
    }
    waitpid(pid, &status, 0);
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
    if (WIFSIGNALED(status)) put(b, sprintf(b, "\x01" "E%.32s s%d\n", token, WTERMSIG(status)));
    else put(b, sprintf(b, "\x01" "E%.32s %d\n", token, WEXITSTATUS(status)));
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

int main(void)
{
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
    personality(ADDR_NO_RANDOMIZE);
    mkdir("/work", 0755);
    if (chdir("/work")) return 1;
    tcgetattr(0, &raw);
    cfmakeraw(&raw);
    tcsetattr(0, TCSANOW, &raw);
    put("\x01R\n", 3);
    for (;;) {
        int n = 0, c, k = 0;
        char *t, *token, *rest;
        while ((c = get()) != '\n') if (n < (int)sizeof line - 1) line[n++] = c;
        line[n] = 0;
        if (line[0] == 'W') { write_file(); continue; }
        token = line + 2;
        rest = n > 2 ? strchr(token, ' ') : 0;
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
