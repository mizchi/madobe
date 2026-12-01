#import <AppKit/AppKit.h>
#import <Carbon/Carbon.h>
#include <stdio.h>

int main(void) {
    @autoreleasepool {
        NSApplication *application = [NSApplication sharedApplication];
        [application setActivationPolicy:NSApplicationActivationPolicyRegular];
        NSRect frame = NSMakeRect(20, 20, 480, 200);
        NSWindow *window = [[NSWindow alloc] initWithContentRect:frame styleMask:NSWindowStyleMaskTitled
                                                        backing:NSBackingStoreBuffered defer:NO];
        NSTextView *field = [[NSTextView alloc] initWithFrame:window.contentView.bounds];
        [window.contentView addSubview:field];
        [window setTitle:@"Madobe input test"];
        [application finishLaunching];
        [window makeKeyAndOrderFront:nil];
        [window makeFirstResponder:field];
        [application activate];
        __block NSString *previous;
        [NSTimer scheduledTimerWithTimeInterval:0.08 repeats:YES block:^(NSTimer *timer) {
            NSDictionary *row = @{@"text":field.string, @"marked":@(field.hasMarkedText),
                                  @"source":field.inputContext.selectedKeyboardInputSource ?: @"",
                                  @"active":@(application.active), @"focused":@(window.firstResponder == field)};
            NSString *json = [[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:row options:NSJSONWritingSortedKeys error:NULL] encoding:NSUTF8StringEncoding];
            if (![json isEqualToString:previous]) {
                puts(json.UTF8String);
                fflush(stdout);
                previous = json;
            }
        }];
        [application run];
    }
    return 0;
}
