export type Level = 'debug' | 'info' | 'warn' | 'error';
export type Fields = Readonly<Record<string, unknown>>;
export type LogPort = Readonly<Record<Level, (event: string, fields?: Fields) => void>>;
export interface LoggerOptions<T, C> {
    min?: Level;
    context?: () => C | undefined;
    project(input: {
        event: string;
        fields: Fields;
        context: C | undefined;
    }): T | null;
    write(entry: {
        level: Level;
        at: number;
        data: T;
    }): void;
    onFault?: () => void;
}
export declare function createLogger<T, C = unknown>(options: LoggerOptions<T, C>): LogPort;
