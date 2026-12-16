export interface Context<C extends object> {
    run<T>(values: C, fn: () => T): T;
    current(): Readonly<C> | undefined;
}
export declare function createContext<C extends object>(): Context<C>;
