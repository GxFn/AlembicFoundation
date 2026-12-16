import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Fault, isFault } from '@alembic/foundation/fault';
import { createLogger } from '@alembic/foundation/logging';
import { mapBounded } from '@alembic/foundation/map';
import { describe, expect, test } from 'vitest';
import { defer, flush } from './helpers.ts';

describe('fault', () => {
  test('FAULT-1 effect 完全由 code 决定', () => {
    expect(new Fault('BUSY').effect).toBe('none');
    expect(new Fault('CLOSED').effect).toBe('none');
    expect(new Fault('HANDLER_FAILED').effect).toBe('possible');
    expect(new Fault('OUTCOME_UNKNOWN', 'lost', { cause: 1 }).effect).toBe('possible');
  });

  test('FAULT-2 isFault 识别另一份包副本的错误', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fault-copy-'));
    try {
      const source = fileURLToPath(import.meta.resolve('@alembic/foundation/fault'));
      copyFileSync(source, join(dir, 'fault.js'));
      const other = await import(/* @vite-ignore */ pathToFileURL(join(dir, 'fault.js')).href);
      const foreign = new other.Fault('BUSY');
      expect(foreign).not.toBeInstanceOf(Fault);
      expect(isFault(foreign)).toBe(true);
      expect(isFault(foreign, 'BUSY')).toBe(true);
      expect(isFault(foreign, 'CLOSED')).toBe(false);
      expect(other.isFault(new Fault('CLOSED'), 'CLOSED')).toBe(true);
      // 只像 Fault 的普通对象不被识别。
      expect(isFault({ name: 'Fault', code: 'BUSY', effect: 'none' })).toBe(false);
      expect(isFault(Object.create(new Fault('BUSY')))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('FAULT-3 isFault 对任意输入都不抛错', () => {
    const hostile = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('trap');
        },
        getPrototypeOf() {
          throw new Error('trap');
        },
        get() {
          throw new Error('trap');
        },
      }
    );
    const getter = Object.defineProperty({}, 'code', {
      get() {
        throw new Error('getter');
      },
    });
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    for (const input of [
      null,
      undefined,
      0,
      'BUSY',
      Symbol('x'),
      hostile,
      getter,
      revocable.proxy,
    ]) {
      expect(isFault(input)).toBe(false);
    }
  });
});

describe('logging', () => {
  test('LOG-1 低于 min 的调用不执行投影', () => {
    const projected: string[] = [];
    let contextCalls = 0;
    const log = createLogger({
      min: 'warn',
      context: () => {
        contextCalls++;
        return {};
      },
      project: ({ event }) => {
        projected.push(event);
        return event;
      },
      write: () => {},
    });
    log.debug('d');
    log.info('i');
    log.warn('w');
    log.error('e');
    expect(projected).toEqual(['w', 'e']);
    expect(contextCalls).toBe(2);
  });

  test('LOG-2 只有 project 的返回到达 write', () => {
    const written: unknown[] = [];
    const log = createLogger<{ e: string }, { id: string }>({
      context: () => ({ id: 'r1' }),
      project: ({ event, fields, context }) =>
        event === 'drop' ? null : { e: `${event}:${String(fields.n)}:${context?.id}` },
      write: (entry) => written.push(entry),
    });
    log.info('keep', { n: 1, secret: 'x' });
    log.info('drop', { n: 2 });
    log.debug('below', { n: 3 });
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ level: 'info', data: { e: 'keep:1:r1' } });
    expect(JSON.stringify(written)).not.toContain('secret');
  });

  test('LOG-3 投影、写出或 onFault 抛错时日志调用不抛错', () => {
    let faults = 0;
    const boom = () => {
      throw new Error('boom');
    };
    const a = createLogger({ project: boom, write: () => {}, onFault: () => faults++ });
    const b = createLogger({ project: () => 1, write: boom, onFault: () => faults++ });
    const c = createLogger({ project: boom, write: () => {}, onFault: boom });
    const d = createLogger({ context: boom, project: () => 1, write: () => {} });
    expect(() => {
      a.info('x');
      b.error('x');
      c.warn('x');
      d.info('x');
    }).not.toThrow();
    expect(faults).toBe(2);
  });
});

describe('map', () => {
  test('MAP-1 并发不超过 width，结果保持输入顺序，按需取项', async () => {
    const gates = Array.from({ length: 6 }, () => defer<number>());
    const started: number[] = [];
    let running = 0;
    let peak = 0;
    const result = mapBounded([0, 1, 2, 3, 4, 5], 2, async (value, index) => {
      started.push(index);
      running++;
      peak = Math.max(peak, running);
      const out = await gates[value]!.promise;
      running--;
      return out;
    });
    await flush();
    expect(started).toEqual([0, 1]);
    gates[1]!.resolve(10);
    await flush();
    expect(started).toEqual([0, 1, 2]);
    for (const [i, g] of gates.entries()) {
      g.resolve(i * 10);
      await flush();
    }
    expect(await result).toEqual([0, 10, 20, 30, 40, 50]);
    expect(peak).toBe(2);
    expect(await mapBounded([], 3, () => 1)).toEqual([]);
  });

  test('MAP-2 失败后不再取项，通知在途回调并等其结束后以首个原因拒绝', async () => {
    const first = new Error('first');
    const slow = defer();
    const started: number[] = [];
    let slowSignal: AbortSignal | undefined;
    let slowEnded = false;
    const result = mapBounded([0, 1, 2, 3], 2, async (value, index, signal) => {
      started.push(index);
      if (value === 0) {
        slowSignal = signal;
        await slow.promise;
        slowEnded = true;
        throw new Error('second');
      }
      throw first;
    });
    const state = { done: false };
    result.catch(() => {}).finally(() => (state.done = true));
    await flush();
    expect(slowSignal?.aborted).toBe(true);
    expect(state.done).toBe(false);
    slow.resolve();
    await expect(result).rejects.toBe(first);
    expect(slowEnded).toBe(true);
    expect(started).toEqual([0, 1]);
  });

  test('MAP-2 外部取消后不再取项并以取消原因拒绝', async () => {
    const controller = new AbortController();
    const reason = new Error('stop');
    const started: number[] = [];
    const held = defer();
    const result = mapBounded(
      [0, 1, 2],
      1,
      async (_value, index, signal) => {
        started.push(index);
        await held.promise;
        signal.throwIfAborted();
        return index;
      },
      { signal: controller.signal }
    );
    await flush();
    controller.abort(reason);
    held.resolve();
    await expect(result).rejects.toBe(reason);
    expect(started).toEqual([0]);
    await expect(mapBounded([1], 1, (x) => x, { signal: controller.signal })).rejects.toBe(reason);
  });
});
