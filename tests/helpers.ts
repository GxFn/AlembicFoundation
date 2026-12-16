// 可控的 Promise：测试用它决定先后，不用固定时长的 sleep。
export function defer<T = void>() {
  return Promise.withResolvers<T>();
}

// 让已排定的微任务和 I/O 回调跑完；只用于推进，不用于判断先后。
export function flush(rounds = 3) {
  let chain = Promise.resolve();
  for (let i = 0; i < rounds; i++) {
    chain = chain.then(() => new Promise<void>((resolve) => setImmediate(resolve)));
  }
  return chain;
}

// 固定种子的伪随机数（mulberry32），让随机模型测试可复现。
export function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function settledState(promise: Promise<unknown>) {
  const state = { done: false, value: undefined as unknown, error: undefined as unknown };
  promise.then(
    (value) => {
      state.done = true;
      state.value = value;
    },
    (error) => {
      state.done = true;
      state.error = error;
    }
  );
  return state;
}
