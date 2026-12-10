//go:build darwin

#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>

extern void heinoteMacHandleURL(char *raw);
extern void heinoteMacHandleFile(char *path);

@interface HeiNoteAppleEventHandler : NSObject
- (void)handleGetURLEvent:(NSAppleEventDescriptor *)event withReplyEvent:(NSAppleEventDescriptor *)replyEvent;
- (void)handleOpenDocumentsEvent:(NSAppleEventDescriptor *)event withReplyEvent:(NSAppleEventDescriptor *)replyEvent;
@end

@implementation HeiNoteAppleEventHandler

- (void)handleGetURLEvent:(NSAppleEventDescriptor *)event withReplyEvent:(NSAppleEventDescriptor *)replyEvent {
	(void)replyEvent;
	NSString *urlString = [[event paramDescriptorForKeyword:'----'] stringValue];
	if (urlString != nil && [urlString length] > 0) {
		const char *utf8 = [urlString UTF8String];
		if (utf8 != NULL) {
			heinoteMacHandleURL((char *)utf8);
		}
	}
}

- (void)handleOpenDocumentsEvent:(NSAppleEventDescriptor *)event withReplyEvent:(NSAppleEventDescriptor *)replyEvent {
	(void)replyEvent;
	NSAppleEventDescriptor *list = [event paramDescriptorForKeyword:'----'];
	if (!list) {
		return;
	}
	NSInteger count = [list numberOfItems];
	if (count == 0) {
		NSAppleEventDescriptor *fileDesc = [list coerceToDescriptorType:'furl'];
		NSString *urlStr = [fileDesc stringValue];
		if (urlStr != nil) {
			NSURL *u = [NSURL URLWithString:urlStr];
			if (u != nil && [u isFileURL] && u.path != nil) {
				const char *utf8 = [u.path UTF8String];
				if (utf8 != NULL) {
					heinoteMacHandleFile((char *)utf8);
				}
			}
		}
		return;
	}
	for (NSInteger i = 1; i <= count; i++) {
		NSAppleEventDescriptor *item = [list descriptorAtIndex:i];
		if (!item) {
			continue;
		}
		NSAppleEventDescriptor *fileDesc = [item coerceToDescriptorType:'furl'];
		NSString *urlStr = [fileDesc stringValue];
		if (urlStr != nil) {
			NSURL *u = [NSURL URLWithString:urlStr];
			if (u != nil && [u isFileURL] && u.path != nil) {
				const char *utf8 = [u.path UTF8String];
				if (utf8 != NULL) {
					heinoteMacHandleFile((char *)utf8);
				}
			}
		}
	}
}

@end

static HeiNoteAppleEventHandler *gHeiNoteAEHandler = nil;

void heinoteInstallAppleEventHandlers(void) {
	@autoreleasepool {
		if (gHeiNoteAEHandler != nil) {
			return;
		}
		gHeiNoteAEHandler = [[HeiNoteAppleEventHandler alloc] init];
		NSAppleEventManager *mgr = [NSAppleEventManager sharedAppleEventManager];
		[mgr setEventHandler:gHeiNoteAEHandler
		         andSelector:@selector(handleGetURLEvent:withReplyEvent:)
		       forEventClass:'GURL'
		          andEventID:'GURL'];
		[mgr setEventHandler:gHeiNoteAEHandler
		         andSelector:@selector(handleOpenDocumentsEvent:withReplyEvent:)
		       forEventClass:'aevt'
		          andEventID:'odoc'];
	}
}

int heinoteMacWindowStateForPID(int pid, int doFocus) {
	if (pid <= 0) {
		return 0;
	}
	@autoreleasepool {
		NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)pid];
		if (app == nil || app.terminated) {
			return 0;
		}
		CFArrayRef windowList = CGWindowListCopyWindowInfo(
			kCGWindowListOptionAll | kCGWindowListExcludeDesktopElements,
			kCGNullWindowID
		);
		BOOL foundWindow = NO;
		if (windowList != NULL) {
			CFIndex count = CFArrayGetCount(windowList);
			for (CFIndex i = 0; i < count; i++) {
				NSDictionary *win = (NSDictionary *)CFArrayGetValueAtIndex(windowList, i);
				NSNumber *ownerPID = win[(id)kCGWindowOwnerPID];
				if (ownerPID == nil || [ownerPID intValue] != pid) {
					continue;
				}
				NSNumber *layer = win[(id)kCGWindowLayer];
				if (layer == nil || [layer intValue] != 0) {
					continue;
				}
				NSDictionary *bounds = win[(id)kCGWindowBounds];
				double width = [bounds[@"Width"] doubleValue];
				double height = [bounds[@"Height"] doubleValue];
				if (width < 100.0 || height < 100.0) {
					continue;
				}
				BOOL onScreen = [win[(id)kCGWindowIsOnscreen] boolValue];
				if (onScreen || app.hidden) {
					foundWindow = YES;
					break;
				}
			}
			CFRelease(windowList);
		}
		if (!foundWindow) {
			return 0;
		}
		if (doFocus != 0) {
			if (app.hidden) {
				[app unhide];
			}
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
			[app activateWithOptions:NSApplicationActivateIgnoringOtherApps];
#pragma clang diagnostic pop
		}
		return 1;
	}
}
