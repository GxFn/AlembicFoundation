// 示例线程入口：模拟一个只能串行访问的本地索引。
import { serveWorker } from '@alembic/foundation-node/worker';

export interface Lookup {
  project: string;
  key: string;
}

serveWorker<{ prefix: string }, Lookup, string>(({ prefix }) => {
  return {
    handle({ project, key }) {
      return `${prefix}:${project}:${key}`;
    },
    close() {
      // 示例没有需要释放的句柄；真实入口在这里同步关闭数据库等资源。
    },
  };
});
