#import "Stores.h"

int consume(id unknown, Store *store) {
    [unknown load];
    [store extra];
    return [store readKey] + [activeStore() readKey];
}
