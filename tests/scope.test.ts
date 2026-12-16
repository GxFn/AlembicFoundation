import { isFault } from '@alembic/foundation/fault';
import { createContext } from '@alembic/foundation-node/context';
import { createScope } from '@alembic/foundation-node/scope';
import { describe, expect, test } from 'vitest';
import { defer, flush, settledState } from './helpers.ts';

const closed = (e: unknown) => isFault(e, 'CLOSED');

describe('context', () => {
  test('CTX-1 并发异步调用各自读到自己的值，值被浅冻结', async () => {
    const ctx = createContext<{ id: string; tags: string[] }>();
    const gates = [defer(), defer()];
    const read = (i: number) =>
      ctx.run({ id: `r${i}`, tags: [] }, async () => {
        await gates[i]!.promise;
        return ctx.current();
      });
    const a = read(0);
    const b = read(1);
    gates[1]!.resolve();
    gates[0]!.resolve();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra?.id).toBe('r0');
    expect(rb?.id).toBe('r1');
    expect(Object.isFrozen(ra)).toBe(true);
    expect(Object.isFrozen(ra?.tags)).toBe(false);
    const values = { id: 'x', tags: [] };
    ctx.run(values, () => {
      values.id = 'changed';
      expect(ctx.current()?.id).toBe('x');
    });
    expect(ctx.current()).toBeUndefined();
  });

  test('CTX-2 两个实例互不影响', () => {
    const a = createContext<{ a: number }>();
    const b = createContext<{ b: number }>();
    a.run({ a: 1 }, () => {
      expect(b.current()).toBeUndefined();
      b.run({ b: 2 }, () => {
        expect(a.current()).toEqual({ a: 1 });
        expect(b.current()).toEqual({ b: 2 });
      });
    });
  });
});

describe('scope', () => {
  test('SCOPE-1 close 同步让自身和后代停止接纳', async () => {
    const root = createScope();
    const child = root.child();
    const grandchild = child.child();
    const held = defer();
    void root.run(() => held.promise);
    const closing = root.close();
    expect([root.phase, child.phase, grandchild.phase]).toEqual(['closing', 'closing', 'closing']);
    for (const s of [root, child, grandchild]) {
      await expect(s.run(() => 1)).rejects.toSatisfy(closed);
      await expect(
        s.acquire(
          () => 1,
          () => {}
        )
      ).rejects.toSatisfy(closed);
      expect(() => s.defer(() => {})).toThrow(expect.objectContaining({ code: 'CLOSED' }));
      expect(() => s.child()).toThrow(expect.objectContaining({ code: 'CLOSED' }));
    }
    held.resolve();
    await closing;
    expect([root.phase, child.phase, grandchild.phase]).toEqual(['closed', 'closed', 'closed']);
  });

  test('SCOPE-2 后代先关闭，在途工作结束，再按取得顺序逆序释放', async () => {
    const order: string[] = [];
    const root = createScope();
    root.defer(() => order.push('root:first'));
    const child = root.child();
    child.defer(() => order.push('child'));
    await root.acquire(
      () => 'r',
      () => order.push('root:acquired')
    );
    const work = defer();
    void root.run(async () => {
      await work.promise;
      order.push('work');
    });
    root.defer(async () => {
      await flush(1);
      order.push('root:last');
    });
    const closing = root.close();
    await flush();
    expect(order).toEqual(['child']);
    work.resolve();
    await closing;
    expect(order).toEqual(['child', 'work', 'root:last', 'root:acquired', 'root:first']);
  });

  test('SCOPE-3 单项释放失败不影响其余释放，多个错误合并为 AggregateError', async () => {
    const released: number[] = [];
    const one = createScope();
    one.defer(() => released.push(1));
    one.defer(() => {
      throw new Error('a');
    });
    one.defer(() => released.push(3));
    await expect(one.close()).rejects.toThrow('a');
    expect(released).toEqual([3, 1]);

    const many = createScope();
    many.child().defer(() => {
      throw new Error('child');
    });
    many.defer(() => Promise.reject(new Error('b')));
    many.defer(() => {
      throw new Error('c');
    });
    const error = await many.close().catch((e) => e);
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.errors.map((e: Error) => e.message)).toEqual(['child', 'c', 'b']);
  });

  test('SCOPE-4 重复或并发 close 得到同一结果，释放只执行一次', async () => {
    let count = 0;
    const scope = createScope();
    scope.defer(() => {
      count++;
      throw new Error('once');
    });
    const a = scope.close();
    const b = scope.close();
    expect(a).toBe(b);
    await expect(a).rejects.toThrow('once');
    await expect(scope.close()).rejects.toThrow('once');
    await expect(scope[Symbol.asyncDispose]()).rejects.toThrow('once');
    expect(count).toBe(1);
  });

  test('SCOPE-5 acquire 打开途中开始关闭，资源仍被释放，调用方得到 CLOSED', async () => {
    const scope = createScope();
    const opening = defer<string>();
    const released: string[] = [];
    const acquired = scope.acquire(
      () => opening.promise,
      (r) => released.push(r)
    );
    const closing = settledState(scope.close());
    await flush();
    expect(closing.done).toBe(false);
    opening.resolve('conn');
    await expect(acquired).rejects.toSatisfy(closed);
    await flush();
    expect(closing.done).toBe(true);
    expect(closing.error).toBeUndefined();
    expect(released).toEqual(['conn']);
  });

  test('SCOPE-6 abort 通知自身和后代，可在 close 之后催促，单纯 close 不触发 signal', async () => {
    const root = createScope();
    const child = root.child();
    const seen: unknown[] = [];
    const stuck = root.run(
      (signal) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            seen.push(signal.reason);
            reject(signal.reason);
          });
        })
    );
    stuck.catch(() => {});
    const closing = settledState(root.close());
    await flush();
    expect(root.signal.aborted).toBe(false);
    expect(child.signal.aborted).toBe(false);
    expect(closing.done).toBe(false);
    const reason = new Error('deadline');
    const aborted = root.abort(reason);
    expect(child.signal.reason).toBe(reason);
    expect(seen).toEqual([reason]);
    await aborted;
    expect(closing.done).toBe(true);
    // 只中止后代不影响祖先。
    const other = createScope();
    const leaf = other.child();
    await leaf.abort();
    expect(leaf.signal.aborted).toBe(true);
    expect(other.signal.aborted).toBe(false);
    expect(other.phase).toBe('open');
  });

  test('SCOPE-7 run 的失败只交给调用方，不出现在 close 的错误里', async () => {
    const scope = createScope();
    await expect(scope.run(() => Promise.reject(new Error('work')))).rejects.toThrow('work');
    await expect(
      scope.run(() => {
        throw new Error('sync');
      })
    ).rejects.toThrow('sync');
    expect(scope.phase).toBe('open');
    expect(await scope.run((signal) => signal.aborted)).toBe(false);
    await expect(scope.close()).resolves.toBeUndefined();
  });
});
