// 测试用子进程：打开一个 journal，按行读取 JSON 命令，逐条执行并输出一行 JSON 结果。
// 父进程靠输出的行决定何时暂停、恢复或杀死本进程，不靠 sleep。
import { writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { openJournal } from '@alembic/foundation-node/journal';
import { openSqlite } from '@alembic/foundation-node/sqlite';

const [path, lockDirectory, host, maxEvents = '1000'] = process.argv.slice(2);
const say = (value) => writeSync(1, `${JSON.stringify(value)}\n`);
// 同步阻塞到被父进程杀死。
const block = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
let armed = false;
const connection = openSqlite({
  path,
  mode: 'write',
  create: true,
  busyTimeoutMs: 10_000,
  // onFact 在 COMMIT 之后、atomic() 返回之前调用，正好落在“提交后、返回前”。
  onFact: (fact) => {
    if (armed && fact.outcome === 'OK') {
      say('committed');
      block();
    }
  },
});
const journal = openJournal({ connection, host, lockDirectory, maxEvents: Number(maxEvents) });
const holders = new Map();
const ghosts = new Map();
const commands = {
  create(key, state, events) {
    holders.set(key, journal.create(key, state, events));
    return journal.get(key);
  },
  commit: (key, change) => holders.get(key).commit(change),
  takeOver(key) {
    const result = journal.takeOver(key);
    if (result.status === 'taken') {
      holders.set(key, result.holder);
    }
    return result;
  },
  // 在随后回滚的外层事务里取得（create 或 takeOver），留下持有者，返回事务内得到的结果。
  acquireRolledBack(how, key, state) {
    let status;
    try {
      connection.atomic(() => {
        const result =
          how === 'create'
            ? { status: 'taken', holder: journal.create(key, state) }
            : journal.takeOver(key);
        status = result.status;
        ghosts.set(key, result.holder);
        throw new Error('rolled back');
      });
    } catch (error) {
      if (error.message !== 'rolled back') {
        throw error;
      }
    }
    return status;
  },
  commitGhost: (key, change) => ghosts.get(key).commit(change),
  // 在外层事务里提交后阻塞：提交还没有落盘。
  commitInside(key, change) {
    connection.atomic(() => {
      holders.get(key).commit(change);
      say('inside');
      block();
    });
  },
  // 提交落盘之后、返回之前阻塞。
  commitAfter(key, change) {
    armed = true;
    holders.get(key).commit(change);
  },
  // 不停地提交，直到被杀死。report 为真时每次提交返回后报告计数。
  loop(key, report) {
    for (let n = 1; ; n++) {
      holders.get(key).commit({ state: { phase: 'running', n }, events: [{ kind: 'tick', n }] });
      if (report) {
        say(n);
      }
    }
  },
  // 反复判活，返回判为存活的次数。
  probe(record, times) {
    let alive = 0;
    for (let i = 0; i < times; i++) {
      alive += journal.isOwnerAlive(record) ? 1 : 0;
    }
    return alive;
  },
  hang() {
    say('hanging');
    block();
  },
  // 不关闭 journal 与连接，直接退出。
  exit: () => process.exit(0),
};
say('ready');
for await (const line of createInterface({ input: process.stdin })) {
  const [name, ...args] = JSON.parse(line);
  say(commands[name](...args));
}
// stdin 关闭（父进程已经退出）时结束。
process.exit(0);
