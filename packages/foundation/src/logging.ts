export type Level = 'debug' | 'info' | 'warn' | 'error';
export type Fields = Readonly<Record<string, unknown>>;
export type LogPort = Readonly<Record<Level, (event: string, fields?: Fields) => void>>;

export interface LoggerOptions<T, C> {
  min?: Level;
  context?: () => C | undefined;
  project(input: { event: string; fields: Fields; context: C | undefined }): T | null;
  write(entry: { level: Level; at: number; data: T }): void;
  onFault?: () => void;
}

const levels: readonly Level[] = ['debug', 'info', 'warn', 'error'];

// 只做同步接纳；落盘与刷新由宿主负责，返回不代表已持久化。
export function createLogger<T, C = unknown>(options: LoggerOptions<T, C>): LogPort {
  const min = levels.indexOf(options.min ?? 'info');
  const emit = (level: Level) => {
    const rank = levels.indexOf(level);
    return (event: string, fields: Fields = {}) => {
      // 低于阈值时不调用 context 与 project，避免为丢弃的日志付出投影成本。
      if (rank < min) {
        return;
      }
      try {
        const data = options.project({ event, fields, context: options.context?.() });
        if (data !== null) {
          options.write({ level, at: Date.now(), data });
        }
      } catch {
        // LOG-3：投影或写出失败不影响调用方。
        try {
          options.onFault?.();
        } catch {
          // LOG-3：onFault 自身失败也不外抛，也不递归记录。
        }
      }
    };
  };
  return { debug: emit('debug'), info: emit('info'), warn: emit('warn'), error: emit('error') };
}
