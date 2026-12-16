import { isFault } from '@alembic/foundation/fault';
import { createContext } from '@alembic/foundation-node/context';
import { createGate } from '@alembic/foundation-node/gate';
import { describe, expect, test } from 'vitest';
import { defer, flush, seeded, settledState } from './helpers.ts';

// 每个工作由测试手动结束，并记录开始顺序。
function works() {
  const started: number[] = [];
  const finish = new Map<number, () => void>();
  const work = (id: number) => () => {
    started.push(id);
    const done = defer<number>();
    finish.set(id, () => done.resolve(id));
    return done.promise;
  };
  return { started, finish, work };
}

describe('gate', () => {
  test('GATE-1 同时执行不超过 concurrency，名额在工作真正结束时归还', async () => {
    const { started, finish, work } = works();
    const gate = createGate({ concurrency: 2, maxPending: 5 });
    const c = new AbortController();
    const first = settledState(gate.run(work(1), { signal: c.signal }));
    const rest = [2, 3, 4].map((id) => gate.run(work(id)));
    expect(started).toEqual([1, 2]);
    expect([gate.running, gate.pending]).toEqual([2, 2]);
    // 调用方取消已开始的工作不归还名额，调用方仍得到真实结果。
    c.abort();
    await flush();
    expect(started).toEqual([1, 2]);
    expect(first.done).toBe(false);
    finish.get(1)!();
    await flush();
    expect(first.value).toBe(1);
    expect(started).toEqual([1, 2, 3]);
    finish.get(2)!();
    await flush();
    finish.get(3)!();
    finish.get(4)!();
    expect(await Promise.all(rest)).toEqual([2, 3, 4]);
    expect([gate.running, gate.pending]).toEqual([0, 0]);
  });

  test('GATE-1 工作在同步阶段再次提交时也不超过 concurrency', async () => {
    const gate = createGate({ concurrency: 1, maxPending: 0 });
    let inner: Promise<unknown> | undefined;
    const outer = gate.run(() => {
      inner = gate.run(() => 'inner');
      return 'outer';
    });
    await expect(inner).rejects.toSatisfy((e) => isFault(e, 'BUSY'));
    expect(await outer).toBe('outer');
  });

  test('GATE-2 等待数已达 maxPending 时立即 BUSY，工作不被调用', async () => {
    const { started, work } = works();
    const gate = createGate({ concurrency: 1, maxPending: 1 });
    void gate.run(work(1));
    void gate.run(work(2));
    let called = false;
    await expect(
      gate.run(() => {
        called = true;
      })
    ).rejects.toSatisfy((e) => isFault(e, 'BUSY') && e.effect === 'none');
    expect(called).toBe(false);
    expect(started).toEqual([1]);
    const none = createGate({ concurrency: 1, maxPending: 0 });
    void none.run(work(3));
    await expect(none.run(work(4))).rejects.toSatisfy((e) => isFault(e, 'BUSY'));
  });

  test('GATE-3 取消的排队项立即让出位置，后来者不得到 BUSY（原型缺陷回归）', async () => {
    const { started, finish, work } = works();
    const gate = createGate({ concurrency: 1, maxPending: 1 });
    void gate.run(work(1));
    const c = new AbortController();
    const queued = gate.run(work(2), { signal: c.signal });
    const reason = new Error('cancel');
    c.abort(reason);
    expect(gate.pending).toBe(0);
    await expect(queued).rejects.toBe(reason);
    const later = gate.run(work(3));
    finish.get(1)!();
    await flush();
    finish.get(3)!();
    expect(await later).toBe(3);
    expect(started).toEqual([1, 3]);
  });

  test('GATE-4 排队项按提交顺序开始', async () => {
    const { started, finish, work } = works();
    const gate = createGate({ concurrency: 1, maxPending: 10 });
    const all = [1, 2, 3, 4, 5].map((id) => gate.run(work(id)));
    for (const id of [1, 2, 3, 4, 5]) {
      await flush();
      finish.get(id)!();
    }
    await Promise.all(all);
    expect(started).toEqual([1, 2, 3, 4, 5]);
  });

  test('GATE-5 工作在提交者的异步上下文中运行', async () => {
    const ctx = createContext<{ who: string }>();
    const gate = createGate({ concurrency: 1, maxPending: 5 });
    const hold = defer();
    const first = ctx.run({ who: 'a' }, () =>
      gate.run(async () => {
        await hold.promise;
        return ctx.current()?.who;
      })
    );
    const second = ctx.run({ who: 'b' }, () => gate.run(() => ctx.current()?.who));
    hold.resolve();
    expect(await Promise.all([first, second])).toEqual(['a', 'b']);
  });

  test('GATE-6 close 后新提交和排队项得到 CLOSED，并等待运行中的工作结束', async () => {
    const { started, finish, work } = works();
    const gate = createGate({ concurrency: 1, maxPending: 5 });
    const running = gate.run(work(1));
    const queued = gate.run(work(2));
    const closing = settledState(gate.close());
    await expect(queued).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
    await expect(gate.run(work(3))).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
    await flush();
    expect(closing.done).toBe(false);
    finish.get(1)!();
    expect(await running).toBe(1);
    await flush();
    expect(closing.done).toBe(true);
    expect(started).toEqual([1]);
    await gate.close();
  });

  test('GATE-6 在工作内调用 close 仍等待该工作结束', async () => {
    const { finish, work } = works();
    const gate = createGate({ concurrency: 1, maxPending: 0 });
    let closing: ReturnType<typeof settledState> | undefined;
    const running = gate.run(() => {
      closing = settledState(gate.close());
      return work(1)();
    });
    await flush();
    expect(closing?.done).toBe(false);
    finish.get(1)!();
    expect(await running).toBe(1);
    await flush();
    expect(closing?.done).toBe(true);
  });

  test('GATE-1 GATE-2 GATE-3 GATE-4 随机操作与队列模型对照（固定种子）', async () => {
    for (const seed of [3, 11, 99, 2026]) {
      const random = seeded(seed);
      const concurrency = 1 + Math.floor(random() * 3);
      const maxPending = Math.floor(random() * 4);
      const gate = createGate({ concurrency, maxPending });
      const { started, finish, work } = works();
      const model = { running: [] as number[], queue: [] as number[], order: [] as number[] };
      const controllers = new Map<number, AbortController>();
      const outcomes = new Map<number, ReturnType<typeof settledState>>();
      for (let id = 1; id <= 300; id++) {
        const roll = random();
        if (roll < 0.5) {
          const c = new AbortController();
          controllers.set(id, c);
          outcomes.set(id, settledState(gate.run(work(id), { signal: c.signal })));
          if (model.running.length < concurrency && model.queue.length === 0) {
            model.running.push(id);
            model.order.push(id);
          } else if (model.queue.length < maxPending) {
            model.queue.push(id);
          } else {
            await flush(1);
            expect(isFault(outcomes.get(id)!.error, 'BUSY'), `seed ${seed} id ${id}`).toBe(true);
          }
        } else if (roll < 0.7 && controllers.size > 0) {
          const ids = [...controllers.keys()];
          const target = ids[Math.floor(random() * ids.length)]!;
          controllers.get(target)!.abort();
          controllers.delete(target);
          const at = model.queue.indexOf(target);
          if (at >= 0) {
            model.queue.splice(at, 1);
          }
        } else if (model.running.length > 0) {
          const target = model.running[Math.floor(random() * model.running.length)]!;
          finish.get(target)!();
          model.running.splice(model.running.indexOf(target), 1);
          while (model.running.length < concurrency && model.queue.length > 0) {
            const next = model.queue.shift()!;
            model.running.push(next);
            model.order.push(next);
          }
        }
        await flush(2);
        expect(started, `seed ${seed} id ${id}`).toEqual(model.order);
        expect([gate.running, gate.pending]).toEqual([model.running.length, model.queue.length]);
      }
    }
  });
});
