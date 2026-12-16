export type FaultCode = 'BUSY' | 'CLOSED' | 'HANDLER_FAILED' | 'OUTCOME_UNKNOWN';
export type Effect = 'none' | 'possible';

// effect 只由 code 决定，调用方据此判断能否安全重提。
const effects: Record<FaultCode, Effect> = {
  BUSY: 'none',
  CLOSED: 'none',
  HANDLER_FAILED: 'possible',
  OUTCOME_UNKNOWN: 'possible',
};

// FAULT-2：五仓以 file: 互相引用，同一进程可能有多份包副本，因此用全局注册的符号作标记，不用 instanceof。
const brand = Symbol.for('alembic.foundation.fault');

export class Fault extends Error {
  readonly code: FaultCode;
  readonly effect: Effect;

  constructor(code: FaultCode, message: string = code, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'Fault';
    this.code = code;
    this.effect = effects[code];
    Object.defineProperty(this, brand, { value: true });
  }
}

export function isFault(error: unknown, code?: FaultCode): error is Fault {
  // FAULT-3：输入可能是代理或带异常 getter 的对象，识别本身绝不能抛错。
  try {
    if (typeof error !== 'object' || error === null) {
      return false;
    }
    if (Object.getOwnPropertyDescriptor(error, brand)?.value !== true) {
      return false;
    }
    const own = Object.getOwnPropertyDescriptor(error, 'code')?.value;
    return Object.hasOwn(effects, own) && (code === undefined || own === code);
  } catch {
    return false;
  }
}
