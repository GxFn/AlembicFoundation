// search 测试用线程入口：反复删除并重建同一组全文与向量索引，删除与重建各自提交，
// 直到宿主置位停止标志。cells[0] 为停止标志，cells[1] 为已完成的轮数，cells[2] 在出错时置位；
// 完成第一轮时通知宿主。
import { parentPort, workerData } from 'node:worker_threads';
import { openTextIndexes, openVectorIndexes } from '@alembic/foundation-node/search';
import { openSqlite } from '@alembic/foundation-node/sqlite';

const { path, cells: buffer, textIdentity, vectorIdentity } = workerData;
const cells = new Int32Array(buffer);
const connection = openSqlite({ path, mode: 'write', busyTimeoutMs: 5000 });
const texts = openTextIndexes(connection, { name: 'kb' });
const vectors = openVectorIndexes(connection, { name: 'kb' });
const text = texts.use(textIdentity);
const vector = vectors.use(vectorIdentity);
try {
  while (Atomics.load(cells, 0) === 0) {
    connection.atomic(() => {
      texts.drop(text.id);
      vectors.drop(vector.id);
    });
    connection.atomic(() => {
      for (const id of ['a', 'b']) {
        text.put({ id, revision: 'r1', terms: { body: ['x'] } });
        vector.put({ id, revision: 'r1', vector: Float32Array.from([1, 0]) });
      }
      text.markReady();
      vector.markReady();
    });
    if (Atomics.add(cells, 1, 1) === 0) {
      parentPort.postMessage('started');
    }
  }
} catch (error) {
  // 宿主在同步循环里等轮数增加，收不到 error 事件；不置位就会一直等下去。
  Atomics.store(cells, 2, 1);
  throw error;
}
await connection.close();
