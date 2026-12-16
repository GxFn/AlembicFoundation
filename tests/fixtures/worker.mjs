// 测试用线程入口。init 控制初始化行为，请求的 kind 控制每次处理的行为。
import { serveWorker } from '@alembic/foundation-node/worker';

serveWorker((init = {}) => {
  if (init.failInit) {
    throw Object.assign(new Error('init failed'), { code: 'E_INIT' });
  }
  const seen = [];
  return {
    handle(request) {
      seen.push(request.id);
      switch (request.kind) {
        case 'echo':
          return { id: request.id, body: request.body, seen: [...seen] };
        case 'hold': {
          // 通知宿主已进入，然后阻塞直到宿主放行。
          const cells = new Int32Array(request.barrier);
          Atomics.store(cells, 0, 1);
          Atomics.notify(cells, 0);
          Atomics.wait(cells, 1, 0);
          return { id: request.id, released: true };
        }
        case 'throw':
          throw Object.assign(new RangeError('bad input'), { code: 'E_BAD' });
        case 'throwObjectCode':
          throw Object.assign(new Error('object code'), { code: { f() {} } });
        case 'throwNumericCode':
          throw Object.assign(new Error('numeric code'), { code: 7 });
        case 'exit':
          process.exit(3);
          break;
        case 'promise':
          return Promise.resolve(1);
        case 'function':
          return { id: request.id, run() {} };
        default:
          return seen.length;
      }
    },
    close() {
      if (init.closeMarker) {
        const cells = new Int32Array(init.closeMarker);
        Atomics.store(cells, 0, seen.length + 100);
      }
      if (init.failClose) {
        throw new Error('close failed');
      }
    },
  };
});
