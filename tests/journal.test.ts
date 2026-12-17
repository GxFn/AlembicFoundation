import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isFault } from '@alembic/foundation/fault';
import {
  type Holder,
  type Journal,
  openJournal,
  type TakeOver,
} from '@alembic/foundation-node/journal';
import type { JsonValue } from '@alembic/foundation-node/receipts';
import {
  openSqlite,
  type SqliteConnection,
  sqliteErrorCode,
} from '@alembic/foundation-node/sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { journalChild, reap } from './child.ts';
import { flush } from './helpers.ts';

type State = { phase: string; n?: number };
type Event = { kind: string; n?: number };

let dir: string;
let path: string;
let locks: string;
const connections: SqliteConnection[] = [];
const journals: { close(): Promise<void> }[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'alembic-journal-'));
  path = join(dir, 'db.sqlite');
  locks = join(dir, 'locks');
});
afterEach(async () => {
  // 先结束子进程（被暂停的先恢复），再关闭本进程的对象，最后删除临时目录。
  await reap();
  await Promise.allSettled(journals.splice(0).map((j) => j.close()));
  await Promise.allSettled(connections.splice(0).map((c) => c.close()));
  rmSync(dir, { recursive: true, force: true });
});

function connect(mode: 'read' | 'write' = 'write', journalMode: 'wal' | 'delete' = 'wal') {
  const connection =
    mode === 'read'
      ? openSqlite({ path, mode, busyTimeoutMs: 5000 })
      : openSqlite({ path, mode, create: true, busyTimeoutMs: 5000, journalMode });
  connections.push(connection);
  return connection;
}
function open<S extends JsonValue = State, E extends JsonValue = Event>(
  host = 'daemon',
  options: { connection?: SqliteConnection; maxEvents?: number; lockDirectory?: string } = {}
) {
  const journal = openJournal<S, E>({
    connection: options.connection ?? connect(),
    host,
    lockDirectory: options.lockDirectory ?? locks,
    maxEvents: options.maxEvents ?? 100,
  });
  journals.push(journal);
  return journal;
}
const lockFile = (record: { instance: string }) => join(locks, `${record.instance}.lock`);
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);
const ticks = (from: number, to: number) => range(from, to).map((n) => ({ kind: 'tick', n }));
function taken<S, E>(result: TakeOver<S, E>) {
  if (result.status !== 'taken') {
    throw new Error(`expected taken, got ${result.status}`);
  }
  return result;
}
function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected an error');
}
// 事件页里的序号；不是 ok 时原样返回，断言失败时能看到实际结果。
function seqs(page: { status: string; events?: { seq: number }[] }) {
  return page.events?.map((event) => event.seq) ?? page;
}
// 等子进程真的停下：ps 报告的状态以 T 开头。
async function stopped(pid: number) {
  while (
    !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })
      .trim()
      .startsWith('T')
  ) {
    await flush(1);
  }
}
async function started(host = 'daemon') {
  const proc = journalChild(path, locks, host);
  expect(await proc.reply()).toBe('ready');
  return proc;
}

describe('journal', () => {
  test('JRN-1 create 把初始状态和事件在同一事务写入，记录归本实例持有，代次为 1', () => {
    const journal = open();
    const holder = journal.create('job-1', { phase: 'queued' }, [
      { kind: 'created' },
      { kind: 'queued' },
    ]);
    expect(holder.key).toBe('job-1');
    const reader = open();
    const record = reader.get('job-1')!;
    expect(record).toMatchObject({
      key: 'job-1',
      host: 'daemon',
      epoch: 1,
      version: 1,
      finished: false,
      state: { phase: 'queued' },
    });
    expect(record.updatedAt).toBe(record.createdAt);
    expect(journal.holding().map((h) => h.key)).toEqual(['job-1']);
    expect(reader.holding()).toEqual([]);
    expect(reader.isOwnerAlive(record)).toBe(true);
    expect(reader.events('job-1', { after: 0, limit: 10 })).toEqual({
      status: 'ok',
      events: [
        { seq: 1, at: record.createdAt, data: { kind: 'created' } },
        { seq: 2, at: record.createdAt, data: { kind: 'queued' } },
      ],
      next: 2,
      more: false,
    });
    // 事件写不成（循环引用让 JSON.stringify 抛错）时，记录也不写入。
    const cyclic: { [key: string]: JsonValue } = { kind: 'cyclic' };
    cyclic.self = cyclic;
    const loose = open<JsonValue, JsonValue>();
    expect(() => loose.create('job-2', { phase: 'queued' }, [{ kind: 'fine' }, cyclic])).toThrow(
      TypeError
    );
    expect(reader.get('job-2')).toBeUndefined();
    expect(reader.events('job-2', { after: 0, limit: 10 })).toEqual({ status: 'missing' });
    // 已存在的键：唯一约束错误原样抛出，原记录不变。
    expect(sqliteErrorCode(thrown(() => journal.create('job-1', { phase: 'again' })))).toBe(2067);
    expect(reader.get('job-1')).toEqual(record);
  });

  test('JRN-2 持有者被暂停时锁文件被外部删除、记录被接管，它恢复后的提交得到 stale，不写入任何内容', async () => {
    const first = await started();
    first.call('create', 'job', { phase: 'running' }, [{ kind: 'started' }]);
    const created = await first.reply();
    first.signal('SIGSTOP');
    await stopped(first.pid);
    const journal = open();
    expect(journal.takeOver('job')).toEqual({ status: 'alive' });
    // 模拟定期清理临时目录：锁文件不在了，暂停中的持有者被判为已退出。
    rmSync(lockFile(created));
    const result = taken(journal.takeOver('job'));
    expect(
      result.holder.commit({ state: { phase: 'failed' }, events: [{ kind: 'interrupted' }] })
    ).toEqual({ status: 'committed', version: 2 });
    const record = journal.get('job');
    const events = journal.events('job', { after: 0, limit: 10 });
    first.signal('SIGCONT');
    first.call('commit', 'job', {
      state: { phase: 'done' },
      events: [{ kind: 'done' }],
      finish: true,
    });
    expect(await first.reply()).toEqual({ status: 'stale' });
    expect(journal.get('job')).toEqual(record);
    expect(journal.get('job')).toMatchObject({ epoch: 2, version: 2, finished: false });
    expect(journal.events('job', { after: 0, limit: 10 })).toEqual(events);
    // 新的持有者照常提交。
    expect(result.holder.commit({ finish: true })).toEqual({ status: 'committed', version: 3 });
  });

  test('JRN-2 取得所在的事务回滚后，留下的持有者提交得到 stale，同一实例重新取得后也一样', async () => {
    const connection = connect();
    const journal = open('daemon', { connection });
    const rolledBack = (acquire: () => Holder<State, Event>) => {
      let ghost: Holder<State, Event> | undefined;
      expect(() =>
        connection.atomic(() => {
          ghost = acquire();
          throw new Error('rolled back');
        })
      ).toThrow('rolled back');
      return ghost!;
    };
    // 批量创建，每条放在嵌套的 atomic 中，失败的一条随保存点回滚，外层照常提交；
    // 回滚的插入不占用 id，下一条复用它（评审 p1b）。
    const holders = new Map<string, Holder<State, Event>>();
    connection.atomic(() => {
      for (const key of ['bad', 'good']) {
        try {
          connection.atomic(() => {
            holders.set(key, journal.create(key, { phase: 'queued' }));
            if (key === 'bad') {
              throw new Error('invalid job');
            }
          });
        } catch (error) {
          expect((error as Error).message).toBe('invalid job');
        }
      }
    });
    expect(journal.list({ limit: 10 }).map((r) => r.key)).toEqual(['good']);
    const good = journal.get('good');
    expect(
      holders
        .get('bad')!
        .commit({ state: { phase: 'bad' }, events: [{ kind: 'bad' }], finish: true })
    ).toEqual({ status: 'stale' });
    expect(journal.get('good')).toEqual(good);
    expect(seqs(journal.events('good', { after: 0, limit: 10 }))).toEqual([]);
    expect(holders.get('good')!.commit({ finish: true })).toEqual({
      status: 'committed',
      version: 2,
    });

    // 同一实例回滚后重新创建同一个键：id、实例、代次都与留下的持有者相同。
    const ghost = rolledBack(() => journal.create('again', { phase: 'ghost' }));
    const again = journal.create('again', { phase: 'running' });
    expect(ghost.commit({ state: { phase: 'ghost' }, finish: true })).toEqual({ status: 'stale' });
    expect(again.commit({ events: [{ kind: 'mine' }] })).toEqual({
      status: 'committed',
      version: 2,
    });
    expect(journal.get('again')).toMatchObject({ state: { phase: 'running' }, finished: false });

    // 接管同理：回滚的接管之后，同一实例再次接管，代次与留下的持有者相同。
    const previous = open('daemon', { connection });
    previous.create('job', { phase: 'running' });
    await previous.close();
    const stray = rolledBack(() => taken(journal.takeOver('job')).holder);
    expect(journal.get('job')).toMatchObject({ epoch: 1 });
    const result = taken(journal.takeOver('job'));
    expect(result.record.epoch).toBe(2);
    expect(stray.commit({ state: { phase: 'stray' } })).toEqual({ status: 'stale' });
    expect(result.holder.commit({ state: { phase: 'resumed' } })).toEqual({
      status: 'committed',
      version: 2,
    });
    expect(journal.holding().map((h) => h.key)).toEqual(['again', 'job']);
  });

  test('JRN-2 另一个进程在回滚的事务中取得记录，本进程随后正常取得，它留下的持有者提交得到 stale', async () => {
    const journal = open();
    journal.create('seed', { phase: 'running' });
    const other = await started();
    // 对方回滚的 create('a')；本进程随后 create('b')，复用同一个 id、实例不同、代次同为 1。
    other.call('acquireRolledBack', 'create', 'a', { phase: 'other' });
    expect(await other.reply()).toBe('taken');
    expect(journal.get('a')).toBeUndefined();
    journal.create('b', { phase: 'mine' }, [{ kind: 'b' }]);
    const b = journal.get('b');
    other.call('commitGhost', 'a', {
      state: { phase: 'ghost' },
      events: [{ kind: 'x' }],
      finish: true,
    });
    expect(await other.reply()).toEqual({ status: 'stale' });
    expect(journal.get('b')).toEqual(b);
    expect(seqs(journal.events('b', { after: 0, limit: 10 }))).toEqual([1]);

    // 已退出实例的记录：对方回滚的接管，本进程随后正常接管，得到相同的代次。
    const previous = open();
    previous.create('job', { phase: 'running' });
    await previous.close();
    other.call('acquireRolledBack', 'takeOver', 'job');
    expect(await other.reply()).toBe('taken');
    expect(journal.get('job')).toMatchObject({ epoch: 1 });
    const result = taken(journal.takeOver('job'));
    expect(result.record.epoch).toBe(2);
    other.call('commitGhost', 'job', { state: { phase: 'ghost' } });
    expect(await other.reply()).toEqual({ status: 'stale' });
    expect(result.holder.commit({ state: { phase: 'mine' } })).toEqual({
      status: 'committed',
      version: 2,
    });
    expect(journal.get('job')).toMatchObject({ state: { phase: 'mine' }, epoch: 2 });
  });

  test('JRN-3 进程在提交途中或提交之后被 SIGKILL，状态、事件与结束标记要么都没生效，要么都已生效', async () => {
    const change = {
      state: { phase: 'done' },
      events: [{ kind: 'a' }, { kind: 'b' }],
      finish: true,
    };
    // 提交途中：持有者的提交已在外层事务中完成，外层事务还没有提交。
    const inside = await started();
    inside.call('create', 'inside', { phase: 'running' }, [{ kind: 'started' }]);
    await inside.reply();
    inside.call('commitInside', 'inside', change);
    expect(await inside.reply()).toBe('inside');
    expect(await inside.kill()).toBe('SIGKILL');
    // 提交之后、返回之前。
    const after = await started();
    after.call('create', 'after', { phase: 'running' }, [{ kind: 'started' }]);
    await after.reply();
    after.call('commitAfter', 'after', change);
    expect(await after.reply()).toBe('committed');
    expect(await after.kill()).toBe('SIGKILL');

    const connection = connect();
    const journal = open('daemon', { connection });
    expect(journal.get('inside')).toMatchObject({
      version: 1,
      finished: false,
      state: { phase: 'running' },
    });
    expect(seqs(journal.events('inside', { after: 0, limit: 10 }))).toEqual([1]);
    expect(journal.get('after')).toMatchObject({
      version: 2,
      finished: true,
      state: { phase: 'done' },
    });
    const page = journal.events('after', { after: 0, limit: 10 });
    expect(page.status === 'ok' && page.events.map((e) => e.data.kind)).toEqual([
      'started',
      'a',
      'b',
    ]);
    expect(Object.values(connection.prepare('PRAGMA integrity_check').get()!)).toEqual(['ok']);

    // 同一进程内：事件写不成时，状态与结束标记也不生效。
    const cyclic: { [key: string]: JsonValue } = {};
    cyclic.self = cyclic;
    const loose = open<JsonValue, JsonValue>('daemon', { connection });
    const holder = loose.create('loose', { phase: 'running' });
    expect(() =>
      holder.commit({ state: { phase: 'done' }, events: [{ kind: 'x' }, cyclic], finish: true })
    ).toThrow(TypeError);
    expect(loose.get('loose')).toMatchObject({ version: 1, finished: false });
    expect(loose.events('loose', { after: 0, limit: 10 })).toMatchObject({ next: 0 });
  });

  test('JRN-3 不停提交的进程在任意时刻被 SIGKILL，状态、版本与事件始终一致', async () => {
    const journal = open();
    for (const target of [3, 17, 41]) {
      const key = `loop-${target}`;
      const looper = await started();
      looper.call('create', key, { phase: 'running', n: 0 });
      await looper.reply();
      looper.call('loop', key, true);
      let count = 0;
      while (count < target) {
        count = await looper.reply();
      }
      expect(await looper.kill()).toBe('SIGKILL');
      const record = journal.get(key)!;
      const n = record.state.n!;
      expect(n).toBeGreaterThanOrEqual(target);
      expect(record.version).toBe(n + 1);
      // 每次提交写一条事件：保留的事件连续，最后一条就是最后一次提交。
      const first = journal.events(key, { after: 0, limit: 1 });
      const floor = first.status === 'reset' ? first.floor : 1;
      const page = journal.events(key, { after: floor - 1, limit: 100_000 });
      expect(seqs(page)).toEqual(range(floor, n));
      expect(page.status === 'ok' && page.events.every((e) => e.data.n === e.seq)).toBe(true);
    }
  });

  test('JRN-4 结束后的记录不可再写，也不可接管', async () => {
    const journal = open();
    const holder = journal.create('job', { phase: 'running' }, [{ kind: 'started' }]);
    const twin = journal.holding()[0]!; // 同一代次的另一个持有者对象
    expect(
      holder.commit({ state: { phase: 'done' }, events: [{ kind: 'done' }], finish: true })
    ).toEqual({ status: 'committed', version: 2 });
    const finished = journal.get('job');
    expect(finished).toMatchObject({ finished: true, version: 2 });
    expect(holder.commit({ state: { phase: 'again' } })).toEqual({ status: 'stale' });
    expect(twin.commit({ events: [{ kind: 'late' }], finish: true })).toEqual({ status: 'stale' });
    expect(journal.get('job')).toEqual(finished);
    expect(seqs(journal.events('job', { after: 0, limit: 10 }))).toEqual([1, 2]);
    expect(journal.holding()).toEqual([]);
    // 持有者退出之后，同宿主种类的实例也不能接管。
    const other = open();
    await journal.close();
    expect(other.takeOver('job')).toEqual({ status: 'finished' });
    expect(other.get('job')).toEqual(finished);
  });

  test('JRN-5 takeOver 只在宿主种类相同、原实例已退出且记录未结束时成功，代次加一；几个条件同时成立时得到判定次序中最先的一个', async () => {
    const first = open('daemon');
    const plugin = open('plugin');
    first.create('d1', { phase: 'running' }, [{ kind: 'started' }]);
    plugin.create('p1', { phase: 'running' });
    const second = open('daemon');
    expect(second.takeOver('d1')).toEqual({ status: 'alive' });
    expect(second.takeOver('nope')).toEqual({ status: 'missing' });
    expect(second.takeOver('p1')).toEqual({ status: 'foreign' });
    // 判定次序为 missing、finished、foreign、alive：已结束的先于宿主种类不同与存活，宿主种类不同先于存活。
    first.create('d2', { phase: 'running' }).commit({ finish: true });
    plugin.create('p2', { phase: 'running' }).commit({ finish: true });
    expect(second.takeOver('d2')).toEqual({ status: 'finished' });
    expect(second.takeOver('p2')).toEqual({ status: 'finished' });
    const old = second.get('d1')!;
    await first.close();
    await plugin.close();
    expect(second.takeOver('p1')).toEqual({ status: 'foreign' });
    const result = taken(second.takeOver('d1'));
    // 接管只改变实例与代次。
    expect(result.record).toEqual({ ...old, epoch: 2, instance: result.record.instance });
    expect(result.record.instance).not.toBe(old.instance);
    expect(second.get('d1')).toEqual(result.record);
    expect(second.holding().map((h) => h.key)).toEqual(['d1']);
    expect(result.holder.commit({ events: [{ kind: 'resumed' }] })).toEqual({
      status: 'committed',
      version: 2,
    });
    // 现在归一个存活的实例持有。
    const third = open('daemon');
    expect(third.isOwnerAlive(second.get('d1')!)).toBe(true);
    expect(third.takeOver('d1')).toEqual({ status: 'alive' });
  });

  test('JRN-5 daemon 重启并正常关闭后，plugin 的记录与事件不变，并能正常提交完成', async () => {
    const plugin = open('plugin');
    const job = plugin.create('p', { phase: 'running' }, [{ kind: 'started' }]);
    const daemon = open('daemon');
    daemon.create('d', { phase: 'running' }, [{ kind: 'started' }]);
    const snapshot = () => [plugin.get('p'), plugin.events('p', { after: 0, limit: 100 })];
    const before = snapshot();

    // 重启：旧实例退出，新实例收尾同宿主种类留下的任务。
    await daemon.close();
    const connection = connect();
    const restarted = open('daemon', { connection });
    for (const record of restarted.list({ host: 'daemon', finished: false, limit: 1000 })) {
      const result = restarted.takeOver(record.key);
      if (result.status === 'taken') {
        result.holder.commit({
          state: { phase: 'interrupted' },
          events: [{ kind: 'restarted' }],
          finish: true,
        });
      }
    }
    expect(restarted.takeOver('p')).toEqual({ status: 'foreign' });
    // 正常关闭：一次提交内收尾自己仍持有的任务。
    restarted.create('d2', { phase: 'running' });
    connection.atomic(() => {
      for (const holder of restarted.holding()) {
        holder.commit({
          state: { phase: 'shutdown' },
          events: [{ kind: 'stopped' }],
          finish: true,
        });
      }
    });
    await restarted.close();

    expect(snapshot()).toEqual(before);
    expect(plugin.get('d')).toMatchObject({ finished: true, state: { phase: 'interrupted' } });
    expect(plugin.get('d2')).toMatchObject({ finished: true, state: { phase: 'shutdown' } });
    expect(
      job.commit({ state: { phase: 'done' }, events: [{ kind: 'done' }], finish: true })
    ).toEqual({ status: 'committed', version: 2 });
  });

  test('JRN-5 持有者进程被 SIGKILL 后，四个进程同时接管它的每一条记录，每条恰好一个得到 taken', async () => {
    const victim = await started();
    const keys = range(1, 30).map((n) => `job-${n}`);
    for (const key of keys) {
      victim.call('create', key, { phase: 'running' }, [{ kind: 'started' }]);
    }
    const created = await victim.reply();
    for (const _ of keys.slice(1)) {
      await victim.reply();
    }
    expect(await victim.kill()).toBe('SIGKILL');
    const racers = await Promise.all([1, 2, 3, 4].map(() => started()));
    const journal = open();
    // 每一轮四个进程同时接管同一条记录；判定与改写不在同一事务时，几轮之内就会出现两个 taken。
    for (const key of keys) {
      for (const racer of racers) {
        racer.call('takeOver', key);
      }
      const results = await Promise.all(racers.map((racer) => racer.reply()));
      expect(results.map((r) => r.status).sort()).toEqual(['alive', 'alive', 'alive', 'taken']);
      const winner = results.find((r) => r.status === 'taken');
      expect(winner.record).toMatchObject({ key, epoch: 2, version: 1, finished: false });
      expect(journal.get(key)).toEqual(winner.record);
      expect(journal.isOwnerAlive(winner.record)).toBe(true);
    }
    // 原实例的锁文件随接管删除。
    expect(existsSync(lockFile(created))).toBe(false);
  });

  test('JRN-6 进程被 SIGKILL 或不关闭就退出后判定为已退出，被暂停或卡住时始终判定为存活，判活不删除锁文件', async () => {
    const journal = open();
    const holder = await started();
    holder.call('create', 'job', { phase: 'running' });
    const record = await holder.reply();
    expect(journal.isOwnerAlive(record)).toBe(true);
    holder.signal('SIGSTOP');
    await stopped(holder.pid);
    for (const _ of [1, 2, 3]) {
      expect(journal.isOwnerAlive(record)).toBe(true);
    }
    expect(journal.takeOver('job')).toEqual({ status: 'alive' });
    holder.signal('SIGCONT');
    // 卡住：同步阻塞，不再处理任何事件。
    holder.call('hang');
    expect(await holder.reply()).toBe('hanging');
    expect(journal.isOwnerAlive(record)).toBe(true);
    expect(journal.takeOver('job')).toEqual({ status: 'alive' });
    expect(await holder.kill()).toBe('SIGKILL');
    expect(journal.isOwnerAlive(record)).toBe(false);
    // 判活不删除任何文件，锁文件在接管时才删除。
    expect(existsSync(lockFile(record))).toBe(true);

    const quitter = await started();
    quitter.call('create', 'other', { phase: 'running' });
    const other = await quitter.reply();
    expect(journal.isOwnerAlive(other)).toBe(true);
    quitter.call('exit');
    expect(await quitter.exit()).toBe(0);
    expect(journal.isOwnerAlive(other)).toBe(false);
    expect(existsSync(lockFile(other))).toBe(true);
    expect(journal.takeOver('job').status).toBe('taken');
    expect(journal.takeOver('other').status).toBe('taken');
    expect(existsSync(lockFile(record))).toBe(false);
    expect(existsSync(lockFile(other))).toBe(false);
  });

  test('JRN-6 多个进程同时反复判活，已退出的实例都判为已退出，存活的都判为存活', async () => {
    const owner = await started();
    owner.call('create', 'live', { phase: 'running' });
    const live = await owner.reply();
    const victim = await started();
    victim.call('create', 'dead', { phase: 'running' });
    const dead = await victim.reply();
    expect(await victim.kill()).toBe('SIGKILL');
    const probers = await Promise.all([1, 2, 3, 4].map(() => started()));
    for (const prober of probers) {
      prober.call('probe', dead, 500);
    }
    expect(await Promise.all(probers.map((p) => p.reply()))).toEqual([0, 0, 0, 0]);
    for (const prober of probers) {
      prober.call('probe', live, 200);
    }
    expect(await Promise.all(probers.map((p) => p.reply()))).toEqual([200, 200, 200, 200]);
  });

  test('JRN-6 另一个连接正在读取已退出实例的锁文件时（如同另一个进程正在判活），判活与接管仍得到已退出', async () => {
    const victim = await started();
    victim.call('create', 'job', { phase: 'running' });
    const record = await victim.reply();
    expect(await victim.kill()).toBe('SIGKILL');
    // 持有共享锁直到关闭。判活若要独占锁，就会把这里误判为存活。
    const reader = new DatabaseSync(lockFile(record), { readOnly: true, timeout: 0 });
    try {
      reader.exec('BEGIN');
      reader.prepare('SELECT 1 FROM sqlite_schema').get();
      const journal = open();
      expect(journal.isOwnerAlive(record)).toBe(false);
      expect(journal.takeOver('job').status).toBe('taken');
    } finally {
      reader.close();
    }
  });

  test('JRN-6 持有者所在的进程对自己的记录反复判活、尝试接管之后，另一个进程判活仍为存活', async () => {
    const connection = connect();
    const owner = open('daemon', { connection });
    const sibling = open('daemon', { connection });
    owner.create('job', { phase: 'running' });
    const record = owner.get('job')!;
    for (const _ of range(1, 20)) {
      expect(owner.isOwnerAlive(record)).toBe(true);
      expect(sibling.isOwnerAlive(record)).toBe(true);
      expect(sibling.takeOver('job')).toEqual({ status: 'alive' });
    }
    // 本进程内的判活经 SQLite 自己的锁表，即使文件锁已丢失也会得到存活，只有另一个进程能看出来。
    const prober = await started();
    prober.call('probe', record, 1);
    expect(await prober.reply()).toBe(1);
    prober.call('takeOver', 'job');
    expect(await prober.reply()).toEqual({ status: 'alive' });
  });

  test('JRN-6 锁目录无权访问、锁文件不可读或不是 SQLite 库时，判活与接管原样抛出错误，不当作已退出或存活', async () => {
    const journal = open();
    journal.create('job', { phase: 'running' });
    const record = journal.get('job')!;
    const reader = open('plugin', { connection: connect('read') });
    const other = open();
    if (process.getuid?.() !== 0) {
      chmodSync(locks, 0o600);
      try {
        expect(() => reader.isOwnerAlive(record)).toThrow(
          expect.objectContaining({ code: 'EACCES' })
        );
        expect(() => other.takeOver('job')).toThrow(expect.objectContaining({ code: 'EACCES' }));
      } finally {
        chmodSync(locks, 0o755);
      }
      expect(journal.get('job')).toEqual(record);
      expect(reader.isOwnerAlive(record)).toBe(true);
    }
    // 实例已退出，锁文件的位置上却有一个文件：不可读时得到“无法打开”，不是 SQLite 库时得到
    // “不是数据库”，都原样抛出。持有者在本进程时，SQLite 会复用本进程已打开的描述符，所以先关闭。
    await journal.close();
    writeFileSync(lockFile(record), '', { mode: 0 });
    if (process.getuid?.() !== 0) {
      expect(sqliteErrorCode(thrown(() => reader.isOwnerAlive(record)))).toBe(14);
      expect(sqliteErrorCode(thrown(() => other.takeOver('job')))).toBe(14);
      expect(other.get('job')).toEqual(record);
    }
    chmodSync(lockFile(record), 0o644);
    writeFileSync(lockFile(record), 'not a lock file\n'.repeat(64));
    expect(sqliteErrorCode(thrown(() => reader.isOwnerAlive(record)))).toBe(26);
  });

  test('JRN-6 锁目录在打开时按工作目录解析为文件路径，file: 开头的也是普通目录名', async () => {
    const name = 'file:locks?mode=memory#x';
    const previous = process.cwd();
    process.chdir(dir);
    let journal: Journal<State, Event>;
    try {
      journal = open('daemon', { lockDirectory: name });
    } finally {
      process.chdir(previous);
    }
    journal.create('job', { phase: 'running' });
    const record = journal.get('job')!;
    expect(readdirSync(join(dir, name))).toEqual([`${record.instance}.lock`]);
    const other = open('daemon', { lockDirectory: join(dir, name) });
    expect(other.isOwnerAlive(record)).toBe(true);
    expect(journal.isOwnerAlive(record)).toBe(true);
    await journal.close();
    expect(other.isOwnerAlive(record)).toBe(false);
  });

  test('JRN-7 写入 10 条事件后重启并再写 1 条，用游标 10 读取恰好得到第 11 条，序号经接管不回退、不重复', async () => {
    const connection = connect();
    const first = open('daemon', { connection });
    const holder = first.create('job', { phase: 'running' }, ticks(1, 3));
    holder.commit({ events: ticks(4, 10) });
    const page = first.events('job', { after: 0, limit: 100 });
    expect(page).toMatchObject({ status: 'ok', next: 10, more: false });
    // 重启：journal 与连接都关闭，新实例重新打开并接管。
    await first.close();
    await connection.close();
    const restarted = open();
    taken(restarted.takeOver('job')).holder.commit({ events: [{ kind: 'resumed' }] });
    expect(restarted.events('job', { after: 10, limit: 10 })).toEqual({
      status: 'ok',
      events: [{ seq: 11, at: restarted.get('job')!.updatedAt, data: { kind: 'resumed' } }],
      next: 11,
      more: false,
    });
    expect(seqs(restarted.events('job', { after: 0, limit: 100 }))).toEqual(range(1, 11));
  });

  test('JRN-8 events 按页返回 after 之后的事件与下一次的游标，游标早于保留范围或晚于最新序号时得到 reset', () => {
    const journal = open('daemon', { maxEvents: 5 });
    const holder = journal.create('job', { phase: 'running' }, ticks(1, 3));
    holder.commit({ events: ticks(4, 5) });
    const first = journal.events('job', { after: 0, limit: 2 });
    expect(first).toMatchObject({ status: 'ok', next: 2, more: true });
    expect(seqs(first)).toEqual([1, 2]);
    const rest = journal.events('job', { after: 2, limit: 10 });
    expect(rest).toMatchObject({ status: 'ok', next: 5, more: false });
    // 恰好剩 limit 条：这一页满了，但之后没有更多。
    expect(journal.events('job', { after: 2, limit: 3 })).toMatchObject({ next: 5, more: false });
    expect(journal.events('job', { after: 1, limit: 3 })).toMatchObject({ next: 4, more: true });
    expect(seqs(rest)).toEqual([3, 4, 5]);
    expect(rest.status === 'ok' && rest.events.map((e) => e.data)).toEqual(ticks(3, 5));
    expect(journal.events('job', { after: 5, limit: 10 })).toEqual({
      status: 'ok',
      events: [],
      next: 5,
      more: false,
    });
    expect(journal.events('job', { after: 6, limit: 10 })).toEqual({
      status: 'reset',
      floor: 1,
      head: 5,
    });
    // 裁剪之后：早于保留范围的游标得到 reset，从 floor - 1 开始读取得到全部保留的事件。
    holder.commit({ events: ticks(6, 8) });
    expect(journal.events('job', { after: 2, limit: 10 })).toEqual({
      status: 'reset',
      floor: 4,
      head: 8,
    });
    expect(seqs(journal.events('job', { after: 3, limit: 10 }))).toEqual([4, 5, 6, 7, 8]);
    expect(journal.events('missing', { after: 0, limit: 10 })).toEqual({ status: 'missing' });
    // 没有事件的记录：游标 0 有效，更晚的游标得到 reset。
    journal.create('empty', { phase: 'queued' });
    expect(journal.events('empty', { after: 0, limit: 10 })).toEqual({
      status: 'ok',
      events: [],
      next: 0,
      more: false,
    });
    expect(journal.events('empty', { after: 1, limit: 10 })).toEqual({
      status: 'reset',
      floor: 1,
      head: 0,
    });
  });

  test('JRN-8 另一个进程不停提交并裁剪时，读到的每一页都与保留范围一致，不跳过事件', async () => {
    // 先打开：建表要取写锁，不停提交的进程会让等写锁的一方一直等不到。
    const journal = open();
    const writer = journalChild(path, locks, 'daemon', '1');
    expect(await writer.reply()).toBe('ready');
    writer.call('create', 'job', { phase: 'running', n: 0 });
    await writer.reply();
    writer.call('loop', 'job', false);
    while (journal.get('job')!.version < 10) {
      await flush(1);
    }
    let cursor = 0;
    const seen = { pages: 0, resets: 0 };
    for (const _ of range(1, 3000)) {
      const page = journal.events('job', { after: cursor, limit: 1 });
      if (page.status === 'reset') {
        seen.resets++;
        cursor = page.floor - 1;
      } else if (page.status === 'ok') {
        // 只保留最新的一条：本页若有事件，必须正好接在游标之后。
        expect(seqs(page)).toEqual(page.events.length ? [cursor + 1] : []);
        seen.pages += page.events.length;
        cursor = page.next;
      }
    }
    expect(seen.pages).toBeGreaterThan(0);
    expect(seen.resets).toBeGreaterThan(0);
  });

  test('JRN-9 每条记录最多保留 maxEvents 条事件，超出时在提交的同一事务中裁剪最旧的', () => {
    const connection = connect();
    const journal = open('daemon', { connection, maxEvents: 240 });
    const holder = journal.create('job', { phase: 'running' }, ticks(1, 100));
    holder.commit({ events: ticks(101, 200) });
    holder.commit({ events: ticks(201, 300) });
    const window = { status: 'reset', floor: 61, head: 300 };
    expect(journal.events('job', { after: 0, limit: 1 })).toEqual(window);
    const kept = journal.events('job', { after: 60, limit: 1000 });
    expect(seqs(kept)).toEqual(range(61, 300));
    expect(kept.status === 'ok' && kept.events.every((e) => e.data.n === e.seq)).toBe(true);
    // 提交被外层回滚时，裁剪一起撤销。
    expect(() =>
      connection.atomic(() => {
        holder.commit({ events: ticks(301, 310) });
        throw new Error('rolled back');
      })
    ).toThrow('rolled back');
    expect(journal.events('job', { after: 0, limit: 1 })).toEqual(window);
    // 创建时一次写入超过上限，同样只保留最新的。
    journal.create('big', { phase: 'running' }, ticks(1, 300));
    expect(journal.events('big', { after: 0, limit: 1 })).toEqual(window);
  });

  test('JRN-10 prune 只删除本宿主种类、已结束且早于 finishedBefore 的记录及其事件，从最早结束的开始，单次不超过 limit 条', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const connection = connect();
      const daemon = open('daemon', { connection });
      const plugin = open('plugin', { connection });
      const at = <T>(ms: number, run: () => T) => {
        vi.setSystemTime(ms);
        return run();
      };
      const running = { phase: 'running' };
      // 结束的先后与创建的先后、键的字母序都不同：b 最早结束，其次 c，a 最晚。
      const a = at(100, () => daemon.create('a', running, ticks(1, 1)));
      const b = at(200, () => daemon.create('b', running, ticks(1, 2)));
      const c = at(300, () => daemon.create('c', running));
      at(400, () => daemon.create('d', running, ticks(1, 1)));
      const p = at(500, () => plugin.create('p', running, ticks(1, 1)));
      at(600, () => p.commit({ finish: true }));
      at(1000, () => b.commit({ finish: true }));
      at(2000, () => c.commit({ finish: true, events: ticks(1, 1) }));
      at(3000, () => a.commit({ finish: true }));
      const keys = () => daemon.list({ limit: 10 }).map((r) => r.key);
      const events = () =>
        connection
          .prepare<{ n: number }>('SELECT count(*) AS n FROM foundation_journal_event')
          .get()!.n;
      expect(keys()).toEqual(['p', 'd', 'c', 'b', 'a']);
      expect(events()).toBe(6);
      // 早于而不是不晚于：2000 结束的 c 保留。
      expect(daemon.prune({ finishedBefore: 2000, limit: 10 })).toBe(1);
      expect(keys()).toEqual(['p', 'd', 'c', 'a']);
      // 从最早结束的开始：只删一条时删的是 c，不是先创建的 a。
      expect(daemon.prune({ finishedBefore: 3001, limit: 1 })).toBe(1);
      expect(keys()).toEqual(['p', 'd', 'a']);
      expect(daemon.events('c', { after: 0, limit: 10 })).toEqual({ status: 'missing' });
      expect(events()).toBe(3);
      // 未结束的 d 与另一宿主种类的 p 都不删。
      expect(daemon.prune({ finishedBefore: 10_000, limit: 10 })).toBe(1);
      expect(keys()).toEqual(['p', 'd']);
      expect(events()).toBe(2);
      expect(daemon.list({ host: 'plugin', limit: 10 }).map((r) => r.key)).toEqual(['p']);
      expect(daemon.list({ finished: false, limit: 10 }).map((r) => r.key)).toEqual(['d']);
      expect(plugin.prune({ finishedBefore: 10_000, limit: 10 })).toBe(1);
      expect(keys()).toEqual(['d']);
    } finally {
      vi.useRealTimers();
    }
  });

  test('JRN-11 只读连接上的 journal 不建表、不建锁文件，不能创建、接管或清理，尚无任务表时读取结果为空', () => {
    // delete 日志模式：只读连接读取 WAL 库时 SQLite 自己会建 -wal、-shm（5.10），与 journal 无关。
    const setup = connect('write', 'delete');
    setup.exec('CREATE TABLE other(x)');
    const files = () => readdirSync(dir).map((f) => [f, readFileSync(join(dir, f))]);
    const before = files();
    const connection = connect('read');
    const reader = open('plugin', { connection });
    expect(reader.get('job')).toBeUndefined();
    expect(reader.list({ limit: 10 })).toEqual([]);
    expect(reader.holding()).toEqual([]);
    expect(reader.events('job', { after: 0, limit: 10 })).toEqual({ status: 'missing' });
    expect(() => reader.create('job', { phase: 'running' })).toThrow(TypeError);
    expect(() => reader.takeOver('job')).toThrow(TypeError);
    expect(() => reader.prune({ finishedBefore: Date.now() + 1, limit: 10 })).toThrow(TypeError);
    expect(files()).toEqual(before);
    expect(connection.prepare('SELECT name FROM sqlite_schema').all()).toEqual([{ name: 'other' }]);

    // 可写的实例建表之后，只读实例照常读取与判活，自己仍不建锁文件。
    const writer = open('daemon', { connection: setup });
    writer.create('job', { phase: 'running' }, [{ kind: 'started' }]);
    const record = reader.get('job')!;
    expect(record).toMatchObject({ key: 'job', host: 'daemon', epoch: 1 });
    expect(reader.list({ limit: 10 })).toEqual([record]);
    expect(reader.events('job', { after: 0, limit: 10 })).toMatchObject({ status: 'ok', next: 1 });
    expect(reader.isOwnerAlive(record)).toBe(true);
    expect(reader.holding()).toEqual([]);
    expect(readdirSync(locks)).toEqual([`${record.instance}.lock`]);
  });

  test('JRN-12 多个 commit 放进同一个外层 atomic 时一起提交或一起回滚', () => {
    const connection = connect();
    const journal = open('daemon', { connection });
    journal.create('a', { phase: 'running' });
    journal.create('b', { phase: 'running' });
    const shutdown = () => {
      for (const holder of journal.holding()) {
        holder.commit({
          state: { phase: 'shutdown' },
          events: [{ kind: 'stopped' }],
          finish: true,
        });
      }
    };
    const before = journal.list({ limit: 10 });
    expect(() =>
      connection.atomic(() => {
        shutdown();
        throw new Error('outer failed');
      })
    ).toThrow('outer failed');
    expect(journal.list({ limit: 10 })).toEqual(before);
    expect(journal.holding().map((h) => h.key)).toEqual(['a', 'b']);
    connection.atomic(shutdown);
    expect(journal.list({ limit: 10 }).map((r) => [r.key, r.finished, r.version])).toEqual([
      ['b', true, 2],
      ['a', true, 2],
    ]);
    expect(seqs(journal.events('a', { after: 0, limit: 10 }))).toEqual([1]);
    expect(journal.holding()).toEqual([]);
  });

  test('JRN-13 close 释放存活标记，不修改记录，不关闭宿主的连接，之后的调用得到 CLOSED', async () => {
    const connection = connect();
    const journal = open('daemon', { connection });
    const holder = journal.create('job', { phase: 'running' }, [{ kind: 'started' }]);
    const record = journal.get('job')!;
    const other = open();
    expect(other.isOwnerAlive(record)).toBe(true);
    const closing = journal.close();
    const closed = (run: () => unknown) => expect(isFault(thrown(run), 'CLOSED')).toBe(true);
    closed(() => journal.get('job'));
    await closing;
    await journal.close();
    expect(other.isOwnerAlive(record)).toBe(false);
    expect(existsSync(lockFile(record))).toBe(false);
    expect(other.get('job')).toEqual(record);
    expect(seqs(other.events('job', { after: 0, limit: 10 }))).toEqual([1]);
    closed(() => holder.commit({ finish: true }));
    closed(() => journal.create('new', { phase: 'running' }));
    closed(() => journal.holding());
    closed(() => journal.list({ limit: 1 }));
    closed(() => journal.isOwnerAlive(record));
    closed(() => journal.takeOver('job'));
    closed(() => journal.events('job', { after: 0, limit: 1 }));
    closed(() => journal.prune({ finishedBefore: Date.now() + 1, limit: 1 }));
    // 宿主的连接仍然打开，可以照常使用。
    expect(connection.prepare('SELECT count(*) AS n FROM foundation_journal').get()).toEqual({
      n: 1,
    });
    expect(other.get('job')).toEqual(record);
    expect(taken(other.takeOver('job')).record.epoch).toBe(2);
  });

  test('JRN-13 close 关闭锁连接、判活关闭探测连接：反复打开、判活、关闭之后，本进程打开的文件描述符数不增长', async () => {
    const connection = connect();
    const victim = await started();
    victim.call('create', 'dead', { phase: 'running' });
    const dead = await victim.reply();
    expect(await victim.kill()).toBe('SIGKILL');
    const owner = open('daemon', { connection });
    owner.create('live', { phase: 'running' });
    const live = owner.get('live')!;
    const options = { connection, host: 'daemon', lockDirectory: locks, maxEvents: 1 };
    const cycle = async () => {
      const journal = openJournal<State, Event>(options);
      expect(journal.isOwnerAlive(dead)).toBe(false);
      expect(journal.isOwnerAlive(live)).toBe(true);
      await journal.close();
    };
    const descriptors = () => readdirSync('/dev/fd').length;
    await cycle();
    const before = descriptors();
    for (const _ of range(1, 100)) {
      await cycle();
    }
    // 每次泄漏一个就会多出 100 个；留一点余量给测试进程自己的活动。
    expect(descriptors() - before).toBeLessThan(10);
  });

  test('JRN-13 锁文件删除失败时 close 以该错误拒绝，存活标记已经释放，锁文件留在目录中', async () => {
    const journal = open();
    journal.create('job', { phase: 'running' });
    const record = journal.get('job')!;
    const other = open();
    if (process.getuid?.() !== 0) {
      chmodSync(locks, 0o555);
      try {
        await expect(journal.close()).rejects.toMatchObject({ code: 'EACCES' });
        await expect(journal.close()).rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        chmodSync(locks, 0o755);
      }
      expect(existsSync(lockFile(record))).toBe(true);
      expect(other.isOwnerAlive(record)).toBe(false);
      expect(
        isFault(
          thrown(() => journal.get('job')),
          'CLOSED'
        )
      ).toBe(true);
      expect(taken(other.takeOver('job')).record.epoch).toBe(2);
      expect(existsSync(lockFile(record))).toBe(false);
    }
  });

  test('JRN-14 键、宿主种类不是非空的良构字符串或锁目录为空串时抛 TypeError，数值不合法或锁文件路径过长时抛 RangeError，都不写入', () => {
    const connection = connect();
    const options = { connection, host: 'daemon', lockDirectory: locks, maxEvents: 1 };
    for (const host of ['', '\uD800', 'a\uDFFFb']) {
      expect(() => openJournal({ ...options, host })).toThrow(TypeError);
    }
    for (const maxEvents of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(() => openJournal({ ...options, maxEvents })).toThrow(RangeError);
    }
    expect(() => openJournal({ ...options, lockDirectory: '' })).toThrow(TypeError);
    // 锁目录取不含符号链接的真实路径，锁文件路径（目录 + '/' + 36 位标识 + '.lock'）为给定的字节数。
    // 最后一级用两字节的“é”：上限按字节而不是字符计算。
    const deep = (length: number) => {
      let path = realpathSync(dir);
      while (length - 42 - Buffer.byteLength(path) > 102) {
        path += `/${'d'.repeat(100)}`;
      }
      const rest = length - 42 - Buffer.byteLength(path) - 1;
      return `${path}/${'é'.repeat(Math.floor(rest / 2))}${'e'.repeat(rest % 2)}`;
    };
    expect(() => openJournal({ ...options, lockDirectory: deep(505) })).toThrow(RangeError);
    // 校验在任何写入之前：既没有建表，也没有建锁目录。
    expect(connection.prepare('SELECT count(*) AS n FROM sqlite_schema').get()).toEqual({ n: 0 });
    expect(existsSync(locks)).toBe(false);
    expect(existsSync(deep(505))).toBe(false);
    // 504 字节是 SQLite 能打开的上限。
    const edge = open('daemon', { connection, lockDirectory: deep(504) });
    edge.create('edge', { phase: 'running' });
    expect(edge.isOwnerAlive(edge.get('edge')!)).toBe(true);

    const journal = open('daemon', { connection });
    // node:sqlite 会把孤立代理项换成 U+FFFD：不拒绝的话，这些键都会落到这条记录上。
    const holder = journal.create('�', { phase: 'running' });
    for (const key of ['', '\uD800', '\uDC00']) {
      expect(() => journal.create(key, { phase: 'running' })).toThrow(TypeError);
      expect(() => journal.get(key)).toThrow(TypeError);
      expect(() => journal.takeOver(key)).toThrow(TypeError);
      expect(() => journal.events(key, { after: 0, limit: 1 })).toThrow(TypeError);
    }
    for (const host of ['', '\uD800']) {
      expect(() => journal.list({ host, limit: 1 })).toThrow(TypeError);
    }
    holder.commit({ finish: true });
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      expect(() => journal.list({ limit })).toThrow(RangeError);
      expect(() => journal.events('�', { after: 0, limit })).toThrow(RangeError);
      expect(() => journal.prune({ finishedBefore: Date.now() + 1, limit })).toThrow(RangeError);
    }
    for (const after of [-1, 0.5, Number.NaN]) {
      expect(() => journal.events('�', { after, limit: 1 })).toThrow(RangeError);
    }
    // NaN 会让 prune 什么都不删也不报错，Infinity 会删掉全部已结束的。
    for (const finishedBefore of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => journal.prune({ finishedBefore, limit: 10 })).toThrow(RangeError);
    }
    expect(journal.list({ limit: 10 }).map((r) => r.key)).toEqual(['�', 'edge']);
  });

  test('JRN-15 可写连接已在事务中时 openJournal 抛 TypeError，不建表、不建锁文件；只读连接不受限制', () => {
    const connection = connect();
    const options = { connection, host: 'daemon', lockDirectory: locks, maxEvents: 1 };
    expect(() => connection.atomic(() => openJournal(options))).toThrow(TypeError);
    expect(() => connection.read(() => openJournal(options))).toThrow(TypeError);
    connection.exec('BEGIN');
    expect(() => openJournal(options)).toThrow(TypeError);
    connection.exec('ROLLBACK');
    expect(connection.prepare('SELECT count(*) AS n FROM sqlite_schema').get()).toEqual({ n: 0 });
    expect(existsSync(locks)).toBe(false);
    const reader = connect('read');
    const viewer = reader.read(() => openJournal({ ...options, connection: reader }));
    journals.push(viewer);
    expect(viewer.get('job')).toBeUndefined();
    journals.push(openJournal(options));
    expect(readdirSync(locks)).toHaveLength(1);
  });

  test('JRN-16 记录、事件页、事件、持有者与提交、接管的结果都是只含签名字段的普通对象', async () => {
    const plain = (value: unknown, keys: string[]) => {
      expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
      expect(Object.keys(value as object).sort()).toEqual([...keys].sort());
    };
    const array = (value: unknown) => {
      expect(Object.getPrototypeOf(value)).toBe(Array.prototype);
      return value as unknown[];
    };
    const fields = ['key', 'host', 'instance', 'epoch', 'version', 'finished', 'state'];
    const recordKeys = [...fields, 'createdAt', 'updatedAt'];
    const previous = open();
    previous.create('old', { phase: 'running' });
    await previous.close();
    const journal = open('daemon', { maxEvents: 2 });
    const holder = journal.create('job', { phase: 'running' }, ticks(1, 3));
    plain(holder, ['key', 'commit']);
    plain(holder.commit({ events: ticks(4, 4) }), ['status', 'version']);
    const record = journal.get('job')!;
    plain(record, recordKeys);
    plain(record.state, ['phase']);
    for (const item of array(journal.list({ limit: 10 }))) {
      plain(item, recordKeys);
    }
    for (const item of array(journal.holding())) {
      plain(item, ['key', 'commit']);
    }
    const page = journal.events('job', { after: 2, limit: 10 });
    plain(page, ['status', 'events', 'next', 'more']);
    for (const event of array(page.status === 'ok' && page.events)) {
      plain(event, ['seq', 'at', 'data']);
      plain((event as { data: unknown }).data, ['kind', 'n']);
    }
    plain(journal.events('job', { after: 0, limit: 10 }), ['status', 'floor', 'head']);
    plain(journal.events('nope', { after: 0, limit: 10 }), ['status']);
    const result = taken(journal.takeOver('old'));
    plain(result, ['status', 'record', 'holder']);
    plain(result.record, recordKeys);
    plain(result.holder, ['key', 'commit']);
    plain(journal.takeOver('job'), ['status']);
    plain(holder.commit({ finish: true }), ['status', 'version']);
    plain(holder.commit({ finish: true }), ['status']);
  });

  test('SQL-8 create、commit、takeOver、prune 等写锁超时得到 BUSY，不写入任何内容', async () => {
    const waiter = openSqlite({ path, mode: 'write', create: true, busyTimeoutMs: 0 });
    connections.push(waiter);
    const journal = open('daemon', { connection: waiter });
    const holder = journal.create('job', { phase: 'running' }, [{ kind: 'started' }]);
    journal.create('done', { phase: 'running' }).commit({ finish: true });
    // 原实例已退出：接管会走到改写那一步。
    const previous = open();
    previous.create('orphan', { phase: 'running' });
    await previous.close();
    const snapshot = () => ({
      records: journal.list({ limit: 10 }),
      events: journal.events('job', { after: 0, limit: 10 }),
    });
    const before = snapshot();
    const blocker = connect();
    blocker.exec('BEGIN IMMEDIATE');
    const busy = (run: () => unknown) =>
      expect(run).toThrow(expect.objectContaining({ code: 'BUSY' }));
    busy(() => journal.create('new', { phase: 'running' }));
    busy(() => holder.commit({ state: { phase: 'blocked' }, events: [{ kind: 'x' }] }));
    busy(() => journal.takeOver('orphan'));
    busy(() => journal.takeOver('job'));
    busy(() => journal.prune({ finishedBefore: Date.now() + 1000, limit: 10 }));
    blocker.exec('ROLLBACK');
    expect(snapshot()).toEqual(before);
    expect(holder.commit({ finish: true })).toEqual({ status: 'committed', version: 2 });
  });

  test('SQL-8 openJournal 建表要取一次写锁，等待超时得到 BUSY，不留下锁文件', () => {
    const holder = connect();
    holder.exec('BEGIN IMMEDIATE');
    const waiter = openSqlite({ path, mode: 'write', busyTimeoutMs: 0 });
    connections.push(waiter);
    const options = { connection: waiter, host: 'daemon', lockDirectory: locks, maxEvents: 1 };
    expect(() => openJournal(options)).toThrow(expect.objectContaining({ code: 'BUSY' }));
    expect(existsSync(locks)).toBe(false);
    holder.exec('ROLLBACK');
    journals.push(openJournal(options));
    expect(readdirSync(locks)).toHaveLength(1);
  });
});
