import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

test('examples/host.ts 装配、观测与“先 close、到期 abort”的关闭可以实际运行', () => {
  const host = fileURLToPath(new URL('../examples/host.ts', import.meta.url));
  const output = JSON.parse(execFileSync(process.execPath, [host], { encoding: 'utf8' }));
  expect(output.answers).toEqual([
    'idx:alpha:a',
    'idx:alpha:a',
    'idx:beta:a',
    'idx:beta:b',
    'idx:alpha:a',
  ]);
  // 两个项目各自加载：alpha 的 a 因 invalidate 重新加载一次，共 4 次线程调用。
  expect(output.ops.filter((op: string) => op === 'worker.run:OK')).toHaveLength(4);
  expect(output.ops.filter((op: string) => op.startsWith('cache.get'))).toHaveLength(5);
  expect(output.delivery).toMatchObject({ dropped: 0, rejected: 0, failed: 0 });
  expect(output.delivery.accepted).toBe(output.ops.length);
});
