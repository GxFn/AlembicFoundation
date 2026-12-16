// 测试用子进程。按行与父进程通信：父进程靠输出的行决定何时杀死或放行，不靠 sleep。
import { writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createReceipts } from '@alembic/foundation-node/receipts';
import { openSqlite, sqliteErrorCode } from '@alembic/foundation-node/sqlite';

const [mode, path] = process.argv.slice(2);
const say = (line) => writeSync(1, `${line}\n`);
const stdin = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const hear = async () => (await stdin.next()).value;
// 同步阻塞到被父进程杀死。
const block = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
const order = (connection, op, payload) => {
  connection.prepare('INSERT INTO orders(op, payload) VALUES (?, ?)').run(op, payload);
  return { op, payload };
};

if (mode === 'hold-lock') {
  const connection = openSqlite({ path, mode: 'write', busyTimeoutMs: 0 });
  connection.exec('BEGIN IMMEDIATE');
  order(connection, 'holder', 'held');
  say('locked');
  await hear();
  connection.exec('ROLLBACK');
  await connection.close();
} else if (mode === 'kill-in-work') {
  const connection = openSqlite({ path, mode: 'write', busyTimeoutMs: 1000 });
  createReceipts(connection).commitOnce({ scope: 's', id: 'k', fingerprint: 'f' }, () => {
    order(connection, 'k', 'first');
    say('in-work');
    block();
  });
} else if (mode === 'kill-after-commit') {
  let armed = false;
  const connection = openSqlite({
    path,
    mode: 'write',
    busyTimeoutMs: 1000,
    // onFact 在 COMMIT 之后、atomic() 返回之前调用，正好落在“提交后、返回前”。
    onFact: (fact) => {
      if (armed && fact.outcome === 'OK') {
        say('committed');
        block();
      }
    },
  });
  const receipts = createReceipts(connection);
  armed = true;
  receipts.commitOnce({ scope: 's', id: 'k', fingerprint: 'f' }, () =>
    order(connection, 'k', 'first')
  );
} else if (mode === 'race') {
  const [label, keys] = process.argv.slice(4);
  const connection = openSqlite({ path, mode: 'write', busyTimeoutMs: 10_000 });
  const receipts = createReceipts(connection);
  const tally = {};
  say('ready');
  await hear();
  for (let i = 0; i < Number(keys); i++) {
    const id = `race-${i}`;
    const { status } = receipts.commitOnce({ scope: 's', id, fingerprint: 'f' }, () =>
      order(connection, id, label)
    );
    tally[status] = (tally[status] ?? 0) + 1;
  }
  say(JSON.stringify(tally));
  await connection.close();
} else if (mode === 'commit-io-error') {
  // 父进程以文件大小上限启动本进程：提交时 WAL 写不下，COMMIT 以 I/O 错误失败。
  const connection = openSqlite({ path, mode: 'write', busyTimeoutMs: 0 });
  try {
    createReceipts(connection).commitOnce({ scope: 's', id: 'big', fingerprint: 'f' }, () => {
      for (let i = 0; i < 200; i++) {
        order(connection, 'big', 'x'.repeat(1000));
      }
      return 'done';
    });
    say('applied');
  } catch (error) {
    say(`${error?.code} ${sqliteErrorCode(error?.cause)} ${connection.inTransaction}`);
  }
  await connection.close();
} else if (mode === 'open') {
  // 收到 go 后以默认 WAL 打开（必要时新建），输出实际的日志模式或失败的错误码。
  say('ready');
  await hear();
  try {
    const connection = openSqlite({ path, mode: 'write', create: true, busyTimeoutMs: 10_000 });
    say(connection.prepare('PRAGMA journal_mode').get().journal_mode);
    await connection.close();
  } catch (error) {
    say(`failed ${error?.code} ${sqliteErrorCode(error)}`);
  }
}
process.exit(0);
