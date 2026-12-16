import { AsyncLocalStorage } from 'node:async_hooks';

export interface Context<C extends object> {
  run<T>(values: C, fn: () => T): T;
  current(): Readonly<C> | undefined;
}

// 只用于关联与诊断，不能当作授权凭据。每个实例独立存储，没有全局默认实例。
export function createContext<C extends object>(): Context<C> {
  const local = new AsyncLocalStorage<Readonly<C>>();
  return {
    run<T>(values: C, fn: () => T): T {
      // 浅冻结副本：调用方事后修改原对象不影响已进入的上下文。
      return local.run(Object.freeze({ ...values }), fn);
    },
    current: () => local.getStore(),
  };
}
