// Finder and the CLI use the same entry point. Resolve resources relative to
// the executable so moving or renaming the app does not change its behavior.
#include <mach-o/dyld.h>
#include <libgen.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

int main(int argc, char **argv) {
    char executable[PATH_MAX], resolved[PATH_MAX], node[PATH_MAX], host[PATH_MAX];
    uint32_t size = sizeof(executable);
    if (_NSGetExecutablePath(executable, &size) || !realpath(executable, resolved)) {
        fputs("Cannot locate Madobe.app\n", stderr);
        return 1;
    }
    const char *directory = dirname(resolved);
    if (snprintf(node, sizeof(node), "%s/../Helpers/node", directory) >= sizeof(node) ||
        snprintf(host, sizeof(host), "%s/../Resources/app/native/host.ts", directory) >= sizeof(host)) {
        fputs("Madobe.app path is too long\n", stderr);
        return 1;
    }
    char **args = calloc((size_t)argc + 2, sizeof(char *));
    if (!args) return 1;
    args[0] = node;
    args[1] = host;
    for (int i = 1; i < argc; i++) args[i + 1] = argv[i];
    execv(node, args);
    perror("Cannot start the bundled Node runtime");
    return 1;
}
