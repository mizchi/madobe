// Send keys through the WindowServer keyboard path while the test window owns focus.
#import <AppKit/AppKit.h>
#import <Carbon/Carbon.h>
#include <stdio.h>
#include <unistd.h>

static NSString *sourceID(TISInputSourceRef source) {
    return (__bridge NSString *)TISGetInputSourceProperty(source, kTISPropertyInputSourceID);
}

static int manageSource(const char *operation, NSString *identifier) {
    NSDictionary *filter = @{(__bridge NSString *)kTISPropertyInputSourceID: identifier};
    NSArray *sources = CFBridgingRelease(TISCreateInputSourceList((__bridge CFDictionaryRef)filter, true));
    if (!sources.count) {
        fprintf(stderr, "Input source is not installed: %s\n", identifier.UTF8String);
        return 1;
    }
    TISInputSourceRef source = (__bridge TISInputSourceRef)sources.firstObject;
    CFBooleanRef enabled = TISGetInputSourceProperty(source, kTISPropertyInputSourceIsEnabled);
    if (!strcmp(operation, "enabled")) {
        puts(enabled && CFBooleanGetValue(enabled) ? "true" : "false");
        return 0;
    }
    OSStatus result;
    if (!strcmp(operation, "enable")) result = TISEnableInputSource(source);
    else if (!strcmp(operation, "disable")) result = TISDisableInputSource(source);
    else if (!strcmp(operation, "select")) result = TISSelectInputSource(source);
    else return 1;
    if (result != noErr) fprintf(stderr, "%s %s returned %d\n", operation, identifier.UTF8String, (int)result);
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
        if (argc == 3) return manageSource(argv[1], @(argv[2]));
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
            if (NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier != pid) {
                fprintf(stderr, "The renderer no longer owns keyboard focus\n");
                return 1;
            }
            for (int down = 1; down >= 0; down--) {
                CGEventRef event = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)code, down);
                if (!event) return 1;
                CGEventSetFlags(event, 0);
                CGEventPost(kCGHIDEventTap, event);
                CFRelease(event);
                usleep(30000);
            }
        }
        return 0;
    }
}
