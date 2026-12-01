// Keyboard input is sent to the SDL renderer process on the test runner.
#import <AppKit/AppKit.h>
#import <Carbon/Carbon.h>
#include <stdio.h>
#include <unistd.h>

static NSString *sourceID(TISInputSourceRef source) {
    return (__bridge NSString *)TISGetInputSourceProperty(source, kTISPropertyInputSourceID);
}

static int selectSource(NSString *identifier) {
    NSDictionary *filter = @{(__bridge NSString *)kTISPropertyInputSourceID: identifier};
    NSArray *sources = CFBridgingRelease(TISCreateInputSourceList((__bridge CFDictionaryRef)filter, false));
    if (!sources.count) {
        fprintf(stderr, "Input source is not enabled: %s\n", identifier.UTF8String);
        return 1;
    }
    OSStatus result = TISSelectInputSource((__bridge TISInputSourceRef)sources.firstObject);
    if (result != noErr) fprintf(stderr, "TISSelectInputSource returned %d\n", (int)result);
    return result == noErr ? 0 : 1;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc == 2 && !strcmp(argv[1], "current")) {
            TISInputSourceRef source = TISCopyCurrentKeyboardInputSource();
            if (!source) return 1;
            puts(sourceID(source).UTF8String);
            CFRelease(source);
            return 0;
        }
        if (argc == 3 && !strcmp(argv[1], "select")) return selectSource(@(argv[2]));
        if (argc < 4 || !CGPreflightPostEventAccess()) {
            fprintf(stderr, "The macOS window test needs permission to post input events\n");
            return 1;
        }
        pid_t pid = atoi(argv[2]);
        NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
        if (!app) return 1;
        if (strcmp(argv[1], "keys")) return 1;
        fprintf(stderr, "Quartz to SDL PID %d, active %d, frontmost %s\n", pid, app.active,
                NSWorkspace.sharedWorkspace.frontmostApplication.localizedName.UTF8String);
        for (int i = 3; i < argc; i++) {
            char *end = NULL;
            long code = strtol(argv[i], &end, 10);
            if (end == argv[i] || *end || code < 0 || code > 127) return 1;
            for (int down = 1; down >= 0; down--) {
                CGEventRef event = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)code, down);
                if (!event) return 1;
                CGEventSetFlags(event, 0);
                CGEventPostToPid(pid, event);
                CFRelease(event);
                usleep(30000);
            }
        }
        return 0;
    }
}
