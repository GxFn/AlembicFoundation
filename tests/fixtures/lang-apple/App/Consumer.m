#import "Stores.h"

int consume(id unknown, Store *store) {
    [unknown load];
    [store extra];
    return [store readKey] + [activeStore() readKey];
}

#define READ_KEY(store) [store readKey]
int consumeMacro(Store *store) { return READ_KEY(store); }
