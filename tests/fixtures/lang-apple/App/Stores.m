#import "Stores.h"

@interface Store ()
- (void)hidden;
@end

@implementation Store
- (int)readKey { [self hidden]; return 1; }
- (void)saveKey:(int)key value:(int)value { }
- (void)hidden { }
@end

@implementation Store (Extra)
- (void)extra { [self saveKey:1 value:2]; }
@end

@implementation LocalStore
- (int)load { return [super readKey]; }
@end

Store *activeStore(void) { return [[LocalStore alloc] init]; }
