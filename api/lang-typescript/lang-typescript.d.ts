import type { LanguageAdapter, ProbeInput, ProbeResult } from '@alembic/foundation/language';
export interface TypeScriptVariant {
    tsconfig: string;
}
export declare function createTypeScriptAdapter(): LanguageAdapter<TypeScriptVariant>;
export declare function probe(input: ProbeInput): Promise<ProbeResult<TypeScriptVariant>>;
