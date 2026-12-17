import type { LanguageAdapter, ProbeInput, ProbeResult } from '@alembic/foundation/language';
export interface AppleVariant {
    indexStore: string;
    target: string;
    configuration: string;
}
export declare function createAppleAdapter(): LanguageAdapter<AppleVariant>;
export declare function probe(input: ProbeInput): Promise<ProbeResult<AppleVariant>>;
