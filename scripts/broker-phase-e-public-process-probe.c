// Ordinary-permission macOS libproc observations. No task ports, private API,
// entitlement changes, or elevation. Task CPU counters are Mach time values;
// retain the public mach_timebase_info ratio rather than assume nanoseconds.
#include <errno.h>
#include <limits.h>
#include <libproc.h>
#include <mach/mach_time.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc_info.h>

static void json_string(const char *value) {
    putchar('"');
    for (const unsigned char *p = (const unsigned char *)value; *p; ++p) {
        if (*p == '"' || *p == '\\') { putchar('\\'); putchar(*p); }
        else if (*p < 32) { printf("\\u%04x", *p); }
        else { putchar(*p); }
    }
    putchar('"');
}

static int identity(int pid, struct proc_bsdinfo *info, char *path) {
    memset(info, 0, sizeof(*info));
    memset(path, 0, PROC_PIDPATHINFO_MAXSIZE);
    errno = 0;
    int bytes = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, info, sizeof(*info));
    if (bytes != sizeof(*info)) {
        printf("{\"status\":\"unavailable\",\"pid\":%d,\"errno\":%d,\"bytes\":%d}", pid, errno, bytes);
        return 3;
    }
    errno = 0;
    if (proc_pidpath(pid, path, PROC_PIDPATHINFO_MAXSIZE) <= 0) {
        printf("{\"status\":\"path-unavailable\",\"pid\":%d,\"errno\":%d}", pid, errno);
        return 4;
    }
    return 0;
}

static void print_identity(const struct proc_bsdinfo *info, const char *path) {
    printf("{\"status\":\"pass\",\"api\":\"proc_pidinfo:PROC_PIDTBSDINFO\",\"pid\":%u,\"parentPid\":%u,\"uid\":%u,\"startSeconds\":%llu,\"startMicroseconds\":%llu,\"executablePath\":",
        info->pbi_pid, info->pbi_ppid, info->pbi_uid,
        (unsigned long long)info->pbi_start_tvsec, (unsigned long long)info->pbi_start_tvusec);
    json_string(path); putchar('}');
}

// Enumerate only descendants of explicit app/XPC seeds. A full buffer, failed
// identity or raced parent is an error; none is treated as an empty subtree.
struct process_inventory { int count; int pids[64]; struct proc_bsdinfo identities[64]; };

static int compare_pid(const void *left, const void *right) {
    const int a = *(const int *)left, b = *(const int *)right;
    return (a > b) - (a < b);
}

static int collect_inventory(const int *seeds, int seed_count, struct process_inventory *inventory) {
    memset(inventory, 0, sizeof(*inventory));
    inventory->count = seed_count;
    memcpy(inventory->pids, seeds, seed_count * sizeof(int));
    for (int index = 0; index < inventory->count; ++index) {
        int children[65] = {0}; errno = 0;
        int bytes = proc_listpids(PROC_PPID_ONLY, (uint32_t)inventory->pids[index], children, sizeof(children));
        if (errno || bytes < 0 || bytes >= (int)sizeof(children) || bytes % (int)sizeof(int)) return 4;
        for (int child = 0; child < bytes / (int)sizeof(int); ++child) {
            if (children[child] <= 0) return 4;
            struct proc_bsdinfo info; memset(&info, 0, sizeof(info)); errno = 0;
            if (proc_pidinfo(children[child], PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info) ||
                info.pbi_pid != (uint32_t)children[child] || info.pbi_ppid != (uint32_t)inventory->pids[index]) return 4;
            int found = 0;
            for (int prior = 0; prior < inventory->count; ++prior) if (inventory->pids[prior] == children[child]) found = 1;
            if (!found) {
                if (inventory->count == 64) return 4;
                inventory->pids[inventory->count++] = children[child];
            }
        }
    }
    qsort(inventory->pids, inventory->count, sizeof(int), compare_pid);
    for (int index = 0; index < inventory->count; ++index) {
        struct proc_bsdinfo *info = &inventory->identities[index]; errno = 0;
        if (proc_pidinfo(inventory->pids[index], PROC_PIDTBSDINFO, 0, info, sizeof(*info)) != sizeof(*info) ||
            info->pbi_pid != (uint32_t)inventory->pids[index]) return 4;
    }
    return 0;
}

static void print_inventory_rows(const struct process_inventory *inventory) {
    putchar('[');
    for (int index = 0; index < inventory->count; ++index) {
        if (index) putchar(',');
        const struct proc_bsdinfo *info = &inventory->identities[index];
        printf("{\"pid\":%u,\"parentPid\":%u,\"uid\":%u,\"startSeconds\":%llu,\"startMicroseconds\":%llu}",
            info->pbi_pid, info->pbi_ppid, info->pbi_uid,
            (unsigned long long)info->pbi_start_tvsec, (unsigned long long)info->pbi_start_tvusec);
    }
    putchar(']');
}

int main(int argc, char **argv) {
    const int identity_only = argc == 3 && strcmp(argv[1], "--identity") == 0;
    const int resources = argc >= 3 && argc <= 66 && strcmp(argv[1], "--resources") == 0;
    const int owned_resources = argc >= 3 && argc <= 66 && strcmp(argv[1], "--owned-resources") == 0;
    int pids[64];
    if (!identity_only && !resources && !owned_resources) { puts("{\"status\":\"invalid-input\"}"); return 2; }
    for (int index = 2; index < argc; ++index) {
        char *end = NULL; errno = 0;
        long value = strtol(argv[index], &end, 10);
        if (errno || !end || *end || value <= 0 || value > INT_MAX || argv[index][0] < '1' || argv[index][0] > '9') {
            puts("{\"status\":\"invalid-input\"}"); return 2;
        }
        for (int digit = 0; argv[index][digit]; ++digit) if (argv[index][digit] < '0' || argv[index][digit] > '9') {
            puts("{\"status\":\"invalid-input\"}"); return 2;
        }
        pids[index - 2] = (int)value;
        for (int prior = 0; prior < index - 2; ++prior) if (pids[prior] == pids[index - 2]) {
            puts("{\"status\":\"invalid-input\"}"); return 2;
        }
    }
    if (identity_only) {
        struct proc_bsdinfo info; char path[PROC_PIDPATHINFO_MAXSIZE];
        int result = identity(pids[0], &info, path);
        if (!result) print_identity(&info, path);
        putchar('\n'); return result;
    }
    int seed_count = argc - 2; int seeds[64];
    memcpy(seeds, pids, seed_count * sizeof(int));
    int process_count = seed_count;
    struct process_inventory inventory_before, inventory_after;
    if (owned_resources) {
        if (collect_inventory(seeds, seed_count, &inventory_before)) {
            puts("{\"status\":\"owned-inventory-unavailable\"}"); return 4;
        }
        process_count = inventory_before.count;
        memcpy(pids, inventory_before.pids, process_count * sizeof(int));
    }
    mach_timebase_info_data_t timebase;
    if (mach_timebase_info(&timebase) != KERN_SUCCESS || !timebase.numer || !timebase.denom) {
        puts("{\"status\":\"timebase-unavailable\"}"); return 4;
    }
    unsigned long long start = mach_absolute_time();
    printf("{\"schemaVersion\":\"phase-e-public-resources-v1\",\"status\":\"pass\",\"timebase\":{\"numerator\":%u,\"denominator\":%u},\"startedAtTicks\":\"%llu\",\"processes\":[",
        timebase.numer, timebase.denom, start);
    int exit_code = 0;
    for (int index = 0; index < process_count; ++index) {
        if (index) putchar(',');
        struct proc_bsdinfo before, after;
        char before_path[PROC_PIDPATHINFO_MAXSIZE], after_path[PROC_PIDPATHINFO_MAXSIZE];
        printf("{\"identityBefore\":");
        int result = identity(pids[index], &before, before_path);
        if (result) { putchar('}'); exit_code = 4; continue; }
        print_identity(&before, before_path);
        struct proc_taskinfo task;
        memset(&task, 0, sizeof(task)); errno = 0;
        int bytes = proc_pidinfo(pids[index], PROC_PIDTASKINFO, 0, &task, sizeof(task));
        if (bytes != sizeof(task)) {
            printf(",\"task\":{\"status\":\"unavailable\",\"errno\":%d,\"bytes\":%d}}", errno, bytes);
            exit_code = 4; continue;
        }
        unsigned long long sampled = mach_absolute_time();
        printf(",\"task\":{\"api\":\"proc_pidinfo:PROC_PIDTASKINFO\",\"rssBytes\":\"%llu\",\"userTicks\":\"%llu\",\"systemTicks\":\"%llu\",\"sampledAtTicks\":\"%llu\"},\"identityAfter\":",
            (unsigned long long)task.pti_resident_size, (unsigned long long)task.pti_total_user,
            (unsigned long long)task.pti_total_system, sampled);
        result = identity(pids[index], &after, after_path);
        if (!result) print_identity(&after, after_path);
        else exit_code = 4;
        putchar('}');
    }
    printf("],\"finishedAtTicks\":\"%llu\"", (unsigned long long)mach_absolute_time());
    if (owned_resources) {
        printf(",\"inventory\":{\"api\":\"proc_listpids:PROC_PPID_ONLY+PROC_PIDTBSDINFO\",\"seeds\":[");
        for (int index = 0; index < seed_count; ++index) { if (index) putchar(','); printf("%d", seeds[index]); }
        printf("],\"before\":"); print_inventory_rows(&inventory_before);
        printf(",\"after\":");
        if (collect_inventory(seeds, seed_count, &inventory_after)) { printf("null"); exit_code = 4; }
        else print_inventory_rows(&inventory_after);
        putchar('}');
    }
    puts("}");
    return exit_code;
}
