export type FaultCode = 'BUSY' | 'CLOSED' | 'HANDLER_FAILED' | 'OUTCOME_UNKNOWN';
export type Effect = 'none' | 'possible';
export declare class Fault extends Error {
    readonly code: FaultCode;
    readonly effect: Effect;
    constructor(code: FaultCode, message?: string, options?: {
        cause?: unknown;
    });
}
export declare function isFault(error: unknown, code?: FaultCode): error is Fault;
