#import <AppKit/AppKit.h>
#import <Carbon/Carbon.h>
#include <stdio.h>

int main(void) {
    @autoreleasepool {
        printf("Post permission: %d, accessibility: %d, display: %zu x %zu\n",
               CGPreflightPostEventAccess(), AXIsProcessTrusted(), CGDisplayPixelsWide(CGMainDisplayID()), CGDisplayPixelsHigh(CGMainDisplayID()));
        NSArray *sources = CFBridgingRelease(TISCreateInputSourceList(NULL, true));
        for (id item in sources) {
            TISInputSourceRef source = (__bridge TISInputSourceRef)item;
            NSString *identifier = (__bridge NSString *)TISGetInputSourceProperty(source, kTISPropertyInputSourceID);
            if ([identifier containsString:@"Japanese"] || [identifier containsString:@"Kotoeri"] || [identifier isEqualToString:@"com.apple.keylayout.US"]) {
                NSNumber *enabled = (__bridge NSNumber *)TISGetInputSourceProperty(source, kTISPropertyInputSourceIsEnabled);
                NSNumber *selectable = (__bridge NSNumber *)TISGetInputSourceProperty(source, kTISPropertyInputSourceIsSelectCapable);
                printf("%s enabled=%d selectable=%d\n", identifier.UTF8String, enabled.boolValue, selectable.boolValue);
            }
        }
    }
    return 0;
}
