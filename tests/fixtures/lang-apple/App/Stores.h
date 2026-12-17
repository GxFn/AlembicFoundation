#import <objc/NSObject.h>

@protocol Loader <NSObject>
- (int)load;
@end

@interface Store : NSObject
- (int)readKey;
- (void)saveKey:(int)key value:(int)value;
@end

@interface Store (Extra)
- (void)extra;
@end

@interface LocalStore : Store <Loader>
@end

Store *activeStore(void);
