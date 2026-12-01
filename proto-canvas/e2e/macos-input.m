// Drive the foreground SDL window on the test runner using Quartz events.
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

static bool foreground(pid_t pid) {
    pid_t active = NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
    if (active == pid) return true;
    fprintf(stderr, "Renderer %d is not active (frontmost PID %d, %s)\n", pid, active,
            NSWorkspace.sharedWorkspace.frontmostApplication.localizedName.UTF8String);
    return false;
}

static int click(pid_t pid, double height, double x, double y) {
    NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly, kCGNullWindowID));
    for (NSDictionary *window in windows) {
        if ([window[(__bridge NSString *)kCGWindowOwnerPID] intValue] != pid ||
            [window[(__bridge NSString *)kCGWindowLayer] intValue] != 0) continue;
        CGRect bounds;
        if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)window[(__bridge NSString *)kCGWindowBounds], &bounds)) continue;
        CGPoint point = CGPointMake(CGRectGetMinX(bounds) + x, CGRectGetMaxY(bounds) - height + y);
        if (!CGRectContainsPoint(bounds, point)) return 1;
        // A real click is what activates an inactive app on macOS. Verify that
        // WindowServer's front-to-back list assigns the location to this renderer.
        for (NSDictionary *visible in windows) {
            CGRect other;
            if (![visible[(__bridge NSString *)kCGWindowAlpha] doubleValue] ||
                !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)visible[(__bridge NSString *)kCGWindowBounds], &other) ||
                !CGRectContainsPoint(other, point)) continue;
            if ([visible[(__bridge NSString *)kCGWindowOwnerPID] intValue] != pid) {
                fprintf(stderr, "Window at %.0f,%.0f belongs to %s (PID %d, layer %d)\n", point.x, point.y,
                        [visible[(__bridge NSString *)kCGWindowOwnerName] UTF8String],
                        [visible[(__bridge NSString *)kCGWindowOwnerPID] intValue], [visible[(__bridge NSString *)kCGWindowLayer] intValue]);
                return 1;
            }
            break;
        }
        fprintf(stderr, "Window %.0f,%.0f %.0fx%.0f, content height %.0f, click %.0f,%.0f\n",
                bounds.origin.x, bounds.origin.y, bounds.size.width, bounds.size.height, height, point.x, point.y);
        CGEventType types[] = { kCGEventMouseMoved, kCGEventLeftMouseDown, kCGEventLeftMouseUp };
        for (size_t i = 0; i < sizeof(types) / sizeof(types[0]); i++) {
            CGEventRef event = CGEventCreateMouseEvent(NULL, types[i], point, kCGMouseButtonLeft);
            if (!event) return 1;
            CGEventSetIntegerValueField(event, kCGMouseEventClickState, 1);
            CGEventPost(kCGHIDEventTap, event);
            CFRelease(event);
            usleep(30000);
        }
        return 0;
    }
    fprintf(stderr, "No visible window for test renderer %d\n", pid);
    return 1;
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
        if (!strcmp(argv[1], "click") && argc == 6) {
            [app activateWithOptions:0];
            usleep(150000);
            int result = click(pid, atof(argv[3]), atof(argv[4]), atof(argv[5]));
            if (result) return result;
            for (int i = 0; i < 25 && !app.active; i++) usleep(50000);
            return foreground(pid) ? 0 : 1;
        }
        if (strcmp(argv[1], "keys") || !foreground(pid)) return 1;
        for (int i = 3; i < argc; i++) {
            char *end = NULL;
            long code = strtol(argv[i], &end, 10);
            if (end == argv[i] || *end || code < 0 || code > 127) return 1;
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
