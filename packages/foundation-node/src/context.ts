import { AsyncLocalStorage } from 'node:async_hooks';

export interface Context<C extends object> {
  run<T>(values: C, fn: () => T): T;
  current(): Readonly<C> | undefined;
}

// 只用于关联与诊断，不能当作授权凭据。每个实例独立存储，没有全局默认实例。
export function createContext<C extends object>(): Context<C> {
  const local = new AsyncLocalStorage<C>();
  return {
    // CTX-1：原样传递，不复制、不冻结；只读由类型表达。
    run: (values, fn) => local.run(values, fn),
    current: () => local.getStore(),
  };
}
