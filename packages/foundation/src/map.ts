// 同时执行的回调不超过 width；输入与结果数组本身仍是 O(N)。
export async function mapBounded<T, R>(
  values: readonly T[],
  width: number,
  fn: (value: T, index: number, signal: AbortSignal) => R | Promise<R>,
  options: { signal?: AbortSignal } = {}
): Promise<R[]> {
  if (!Number.isSafeInteger(width) || width < 1) {
    throw new RangeError('invalid width');
  }
  const stop = new AbortController();
  // 外部取消与首个失败共用一个信号；AbortSignal.any 保留最先到达的原因。
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  signal.throwIfAborted();
  const results = new Array<R>(values.length);
  let next = 0;
  const consume = async () => {
    try {
      while (!signal.aborted && next < values.length) {
        const index = next++;
        results[index] = await fn(values[index] as T, index, signal);
      }
    } catch (error) {
      // MAP-2：首个失败停止取项并通知在途回调，原因由最终的 throwIfAborted 交出。
      if (!signal.aborted) {
        stop.abort(error);
      }
    }
  };
  // 等所有在途回调真正结束后才决定结果，避免调用方以为已停止而回调仍在运行。
  await Promise.all(Array.from({ length: Math.min(width, values.length) }, consume));
  signal.throwIfAborted();
  return results;
}
