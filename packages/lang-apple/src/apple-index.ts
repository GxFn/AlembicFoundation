// 把读取程序的输出解释为声明、出现与缺口（架构 5.17“lang-apple 的约定”）。只做计算，不读文件。
import type {
  Declaration,
  DeclarationKind,
  Gap,
  Occurrence,
  Role,
  Span,
} from '@alembic/foundation/language';

export interface Dependency {
  kind: number; // 1 单元，2 记录，3 文件
  system: boolean;
  name: string;
  path: string;
}
export interface Unit {
  name: string;
  digest: string | null; // 读取途中被替换时为 null
  main: string;
  target: string;
  output: string;
  time: bigint; // 单元文件的修改时间，纳秒
  deps: Dependency[];
  complete: boolean; // 依赖是否读全：libIndexStore 解析到一半出错时为假
}
interface IndexSymbol {
  kind: number;
  subkind: number;
  language: number;
  name: string;
  usr: string;
}
interface Relation extends IndexSymbol {
  roles: number;
}
export interface Mention {
  line: number; // 编译器的行与 UTF-8 字节列，都从 1 起
  column: number;
  roles: number;
  symbol: IndexSymbol;
  relations: Relation[];
}
type SymbolRow = [number, number, number, number, string, string];
type UnitRow = ['U', string, string | null, string, string, string, number, number, number];
type DependencyRow = ['D', number, number, string, string];
type MentionRow = ['O', number, number, number, ...SymbolRow, [number, ...SymbolRow][]];
// 读取程序输出的一行，格式见 native/apple-index-reader.c。
export type Row =
  | UnitRow
  | DependencyRow
  | ['E', number]
  | MentionRow
  | ['R', string, string | null, number];

const symbolOf = ([kind, subkind, language, , name, usr]: SymbolRow): IndexSymbol => ({
  kind,
  subkind,
  language,
  name,
  usr,
});
export const unitOf = (
  [, name, digest, main, target, output, s, ns, complete]: UnitRow,
  deps: Dependency[]
): Unit => ({
  name,
  digest,
  main,
  target,
  output,
  time: BigInt(s) * 1_000_000_000n + BigInt(ns),
  deps,
  complete: complete === 1,
});
export const dependencyOf = ([, kind, system, name, path]: DependencyRow): Dependency => ({
  kind,
  system: system === 1,
  name,
  path,
});
export const mentionOf = (row: MentionRow): Mention => {
  const [, line, column, roles, k, sk, lang, props, name, usr, relations] = row;
  return {
    line,
    column,
    roles,
    symbol: symbolOf([k, sk, lang, props, name, usr]),
    relations: relations.map(([roles, ...symbol]) => ({ roles, ...symbolOf(symbol) })),
  };
};

// 角色与关系的位，取自 libIndexStore 的 indexstore_symbol_role_t。
const DECLARATION = 1;
const DEFINITION = 2;
const CALL = 32;
const DYNAMIC = 64;
const IMPLICIT = 256;
const CHILD_OF = 512;
const BASE_OF = 1024;
const RECEIVED_BY = 4096;
const CALLED_BY = 8192;
const ACCESSOR_OF = 32768;
const CONTAINED_BY = 65536;
const MODULE = 1;
const MACRO = 4;
const PROTOCOL = 8;
const EXTENSION = 9;
const CONSTRUCTOR = 22;
const DESTRUCTOR = 23;
const OBJC = 1;
const SWIFT = 100;
const SUBSCRIPT = 1011;
const ACCESSORS = new Set([3, 4, 1000, 1001, 1002, 1003, 1014, 1015, 1016]);
const KINDS: Record<number, DeclarationKind> = {
  5: 'enum',
  6: 'struct',
  7: 'class',
  8: 'interface',
  10: 'struct',
  11: 'type',
  12: 'function',
  13: 'variable',
  14: 'property',
  15: 'property',
  16: 'method',
  17: 'method',
  18: 'method',
  19: 'property',
  20: 'property',
  21: 'property',
  22: 'constructor',
  23: 'method',
};
const EXTENDED: Record<number, DeclarationKind> = {
  1004: 'struct',
  1005: 'class',
  1006: 'enum',
  1007: 'interface',
};
const TYPES = new Set([5, 6, 7, 8, 10, 11]);

// 输出为声明的符号种类。访问器归属于属性，泛型参数不是声明；Objective-C 的类别与类扩展按类输出。
function kindOf({ kind, subkind }: IndexSymbol): DeclarationKind | undefined {
  if (kind === EXTENSION) {
    return EXTENDED[subkind] ?? 'class';
  }
  if (ACCESSORS.has(subkind) || subkind === 1013) {
    return undefined;
  }
  return subkind === SUBSCRIPT ? 'method' : KINDS[kind];
}

// 目标三元组去掉系统版本，macosx 记作 macos，保留环境段（裁定 1）。
export const platformOf = (triple: string) =>
  triple
    .split('-')
    .map((part, i) => (i === 2 ? part.replace(/[\d.]+$/, '').replace(/^macosx$/, 'macos') : part))
    .join('-');

// 输出路径中第一个以 .build 结尾的段之后的那一段，即 $(CONFIGURATION)$(EFFECTIVE_PLATFORM_NAME)。
export function configurationOf(output: string) {
  const parts = output.split('/');
  const i = parts.findIndex((p) => p.endsWith('.build'));
  return i < 0 ? undefined : parts[i + 1];
}

// files 中的每个文件。适配器支持、内容与摘要一致的文件才有内容与修改时间（纳秒）。
export interface Source {
  bytes?: Uint8Array;
  time?: bigint;
}

export interface Plan {
  output: Map<string, string | undefined>; // 输出记录的文件与它的记录名（没有记录时为 undefined）
  keyed: Map<string, string[]>; // 只用来给目标取键的记录：files 中全部有单元的文件
  gaps: Map<string, Gap>;
  units: Unit[];
}

const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key);
  if (list) {
    list.push(value);
  } else {
    map.set(key, [value]);
  }
};
const isHeader = (path: string) => path.endsWith('.h');

// 按变体选择单元与记录（LANG-7）。locate 把索引中的绝对路径换成 files 中的路径，不在 files 中时为 undefined。
export function plan(
  units: readonly Unit[],
  variant: { target: string; configuration: string },
  sources: ReadonlyMap<string, Source>,
  locate: (absolute: string) => string | undefined
): Plan {
  const target = platformOf(variant.target);
  const byName = new Map(units.map((u) => [u.name, u]));
  const mains = new Map<string, Unit[]>();
  for (const u of units) {
    const path = u.main === '' ? undefined : locate(u.main);
    if (
      path !== undefined &&
      platformOf(u.target) === target &&
      configurationOf(u.output) === variant.configuration
    ) {
      push(mains, path, u);
    }
  }
  // 头文件的记录来自匹配单元的依赖，经由桥接头与模块的单元。
  const edges = new Map<string, { unit: Unit; record: string | undefined }[]>();
  const seen = new Set<Unit>();
  const visit = (u: Unit) => {
    if (seen.has(u)) {
      return;
    }
    seen.add(u);
    for (const d of u.deps) {
      // 记录依赖给出头文件的记录；文件依赖是没有符号、因而没有记录的头文件。
      const path = d.kind === 2 || d.kind === 3 ? locate(d.path) : undefined;
      if (path !== undefined && isHeader(path)) {
        push(edges, path, { unit: u, record: d.kind === 2 ? d.name : undefined });
      }
      const next = d.kind === 1 && !d.system ? byName.get(d.name) : undefined;
      if (next) {
        visit(next);
      }
    }
  };
  for (const list of mains.values()) {
    list.forEach(visit);
  }
  const output = new Map<string, string | undefined>();
  const keyed = new Map<string, string[]>();
  const gaps = new Map<string, Gap>();
  const used = new Set<Unit>();
  for (const [path, source] of sources) {
    const header = isHeader(path);
    const found = header
      ? (edges.get(path) ?? [])
      : (mains.get(path) ?? []).map((unit) => ({
          unit,
          record: unit.deps.find((d) => d.kind === 2 && d.path === unit.main)?.name,
        }));
    const records = [...new Set(found.map((e) => e.record))];
    for (const e of found) {
      used.add(e.unit);
    }
    keyed.set(
      path,
      records.filter((r) => r !== undefined)
    );
    if (source.bytes === undefined || source.time === undefined) {
      continue;
    }
    // 头文件只看不比它旧的单元给出的记录；主文件只能有一个单元。读取途中被替换或依赖没读全的单元
    // 不可用，与过期一样（LANG-7）。
    const { time } = source;
    const fresh = found.filter(
      (e) => e.unit.digest !== null && e.unit.complete && e.unit.time >= time
    );
    const names = new Set(fresh.map((e) => e.record));
    if (found.length === 0) {
      gaps.set(path, 'index-missing');
    } else if (!header && found.length > 1) {
      gaps.set(path, 'variant-mismatch');
    } else if (names.size === 0) {
      gaps.set(path, 'index-stale');
    } else if (names.size > 1) {
      gaps.set(path, 'variant-mismatch');
    } else {
      output.set(path, [...names][0]);
    }
  }
  return { output, keyed, gaps, units: [...used] };
}

// 编译器的位置（行、UTF-8 字节列）换成 LANG-5 的位置。clang 把 LF、CRLF、单独的 CR 都算作换行；
// Swift 只按 LF 计行。开头的 BOM 计入编译器第一行的列，不计入 LANG-5 的列。
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const TOKEN = /^(?:`[^`\n\r]*`|[\p{L}\p{N}_$]+|[-+*/%<>=!&|^~?.\p{Sm}\p{So}]+|.)/u;

interface Text {
  bytes: Uint8Array;
  starts: number[]; // 编译器各行起点的字节偏移
  lines: number[]; // LANG-5 各行起点的字节偏移（只按 LF 分行，第一行跳过 BOM）
}
function textOf(bytes: Uint8Array, swift: boolean): Text {
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const starts = [0];
  const lines = [bom];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x0a) {
      starts.push(i + 1);
      lines.push(i + 1);
    } else if (!swift && b === 0x0d && bytes[i + 1] !== 0x0a) {
      starts.push(i + 1);
    }
  }
  return { bytes, starts, lines };
}
// 起点不晚于 offset 的最后一行（二分查找）。
function lineAt(lines: readonly number[], offset: number) {
  let low = 0;
  let high = lines.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if ((lines[middle] as number) <= offset) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
}
function locateIn(text: Text, line: number, column: number) {
  const begin = text.starts[line - 1];
  const offset = begin === undefined ? -1 : begin + column - 1;
  const end = text.starts[line] ?? text.bytes.length + 1;
  if (begin === undefined || offset < begin || offset >= end - 1) {
    return undefined;
  }
  const index = lineAt(text.lines, offset);
  const row = index + 1;
  const start = text.lines[index] as number;
  if (offset < start) {
    return undefined; // 位置落在 BOM 中
  }
  const lineEnd = text.bytes.indexOf(0x0a, offset);
  const token = TOKEN.exec(
    decoder.decode(text.bytes.subarray(offset, lineEnd < 0 ? text.bytes.length : lineEnd))
  )?.[0];
  if (token === undefined) {
    return undefined;
  }
  const startColumn = decoder.decode(text.bytes.subarray(start, offset)).length;
  const span: Span = {
    startLine: row,
    startColumn,
    endLine: row,
    endColumn: startColumn + token.length,
  };
  return { span, token };
}

// 名字核对（LANG-7）：记录位置上的文字须是该符号的名字。Swift 名字取 ( 之前，Objective-C 选择子取第一段。
// colocated 是同一位置上被引用的类型的名字；泛型参数与局部类型在使用处没有记录，这时构造接受任何标识符。
function named(m: Mention, token: string, colocated: readonly string[]) {
  const { symbol } = m;
  const declaring = (m.roles & (DECLARATION | DEFINITION)) !== 0;
  const text = token.startsWith('`') ? token.slice(1, -1) : token;
  const base = symbol.name.split(/[(:]/)[0];
  if (symbol.kind === CONSTRUCTOR) {
    const typeName = colocated.length === 0 ? /^[\p{L}_]/u.test(text) : colocated.includes(text);
    return text === 'init' || (!declaring && (text === 'Self' || text === '[' || typeName));
  }
  if (symbol.kind === DESTRUCTOR) {
    return text === 'deinit';
  }
  if (symbol.subkind === SUBSCRIPT) {
    return text === (declaring ? 'subscript' : '[');
  }
  if (symbol.kind === EXTENSION) {
    return text === symbol.name || colocated.includes(text);
  }
  if (base === 'callAsFunction' && symbol.language === SWIFT) {
    return text === base || text === '(';
  }
  return text === base;
}

// 键（5.17 共用部分）：名字中的 % # . ~ @ 与孤立代理项转义，路径中的 % # 转义。
const hex = (c: string, width: number) =>
  (c.codePointAt(0) as number).toString(16).toUpperCase().padStart(width, '0');
export const escapePath = (path: string) => path.replace(/[%#]/g, (c) => `%${hex(c, 2)}`);
const escapeName = (name: string) =>
  name.replace(
    /[%#.~@]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    (c) => (c.length === 1 && c >= '\uD800' ? `%u${hex(c, 4)}` : `%${hex(c, 2)}`)
  );

const ZERO: Span = { startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 };
const byPosition = (a: Mention, b: Mention) => a.line - b.line || a.column - b.column;
const sortedOf = (list: readonly Mention[] | undefined) => [...(list ?? [])].sort(byPosition);

// 同一位置上某些种类的符号的名字：类型用于构造器与 Objective-C 类扩展的名字核对与命名，
// 宏用于宏展开中的出现（位置是宏名）。
function namesOf(list: readonly Mention[], kinds: ReadonlySet<number>) {
  const names = new Map<string, string[]>();
  for (const m of list) {
    if (kinds.has(m.symbol.kind)) {
      push(names, `${m.line}:${m.column}`, m.symbol.name);
    }
  }
  return (m: Mention) => names.get(`${m.line}:${m.column}`) ?? [];
}
const MACROS = new Set([MACRO]);

interface Entry {
  usr: string;
  mention: Mention;
  declaration: Declaration;
}

// 一个记录中的声明：非隐式的声明与定义。容器是 CHILD_OF 关系指向的符号，访问器换成它所属的属性。
function declarationsOf(
  path: string,
  list: readonly Mention[],
  types: (m: Mention) => string[],
  spanOf: (m: Mention) => Span
) {
  const accessors = new Map<string, string>();
  for (const m of list) {
    const property = m.relations.find((r) => r.roles & ACCESSOR_OF);
    if (property) {
      accessors.set(m.symbol.usr, property.usr);
    }
  }
  const owner = (usr: string) => accessors.get(usr) ?? usr;
  const byUsr = new Map<string, Entry[]>();
  const counts = new Map<string, number>();
  const entries: Entry[] = [];
  const implicit = new Map<string, string>(); // 隐式声明（成员逐一构造器等）到所属的类型
  for (const m of list) {
    const kind = kindOf(m.symbol);
    const parent = m.relations.find((r) => r.roles & CHILD_OF);
    if (!(m.roles & (DECLARATION | DEFINITION)) || kind === undefined) {
      continue;
    }
    if (m.roles & IMPLICIT) {
      if (parent) {
        implicit.set(m.symbol.usr, owner(parent.usr));
      }
      continue;
    }
    const name = m.symbol.name === '' ? (types(m)[0] ?? '') : m.symbol.name;
    const outer = parent ? byUsr.get(owner(parent.usr))?.at(-1) : undefined;
    const prefix = outer
      ? `${outer.declaration.key.replace(/~\d+$/, '')}.`
      : `${escapePath(path)}#${parent ? `${escapeName(parent.name)}.` : ''}`;
    const base = `${prefix}${escapeName(name)}`;
    const count = (counts.get(base) ?? 0) + 1;
    counts.set(base, count);
    const declaration: Declaration = {
      key: count === 1 ? base : `${base}~${count}`,
      name,
      kind,
      file: path,
      span: spanOf(m),
      ...(outer ? { container: outer.declaration.key } : {}),
      body: (m.roles & DEFINITION) !== 0 && parent?.kind !== PROTOCOL,
    };
    const entry = { usr: m.symbol.usr, mention: m, declaration };
    push(byUsr, entry.usr, entry);
    entries.push(entry);
  }
  // 出现所在的声明：关系指向的符号在本文件中、位置不晚于出现的最后一个声明。
  const enclosing = (usr: string | undefined, m: Mention) => {
    const own = usr === undefined ? [] : (byUsr.get(owner(usr)) ?? []);
    return (own.filter((e) => byPosition(e.mention, m) <= 0).at(-1) ?? own[0])?.declaration.key;
  };
  return { entries, implicit, enclosing };
}

// 隐式的引用已由读取程序过滤；隐式的声明不是出现。
const roleOf = (m: Mention): Role | undefined => {
  if (m.roles & (DECLARATION | DEFINITION)) {
    return undefined;
  }
  if (m.symbol.kind === MODULE) {
    return 'import';
  }
  if (m.roles & CALL) {
    return m.symbol.kind === CONSTRUCTOR ? 'construct' : 'call';
  }
  return m.relations.some((r) => r.roles & BASE_OF) ? 'base' : undefined;
};

export interface Interpretation {
  declarations: Declaration[];
  occurrences: Occurrence[];
  stale: string[]; // 名字核对不通过的文件
}

// mentions 以记录名为键。output 中的文件核对名字后输出；keyed 中其余文件的记录只用来给目标取键（裁定 6）。
export function interpret(
  plan: Pick<Plan, 'output' | 'keyed'>,
  sources: ReadonlyMap<string, Source>,
  mentions: ReadonlyMap<string, readonly Mention[]>,
  scope: ReadonlySet<string>
): Interpretation {
  const keys = new Map<string, Set<string>>();
  const implicit = new Map<string, string>();
  const learn = (found: ReturnType<typeof declarationsOf>) => {
    for (const e of found.entries) {
      keys.set(e.usr, (keys.get(e.usr) ?? new Set()).add(e.declaration.key));
    }
    for (const [usr, parent] of found.implicit) {
      implicit.set(usr, parent);
    }
  };
  for (const [path, records] of plan.keyed) {
    for (const record of plan.output.has(path) ? [] : records) {
      const list = sortedOf(mentions.get(record));
      learn(declarationsOf(path, list, namesOf(list, TYPES), () => ZERO));
    }
  }
  const stale: string[] = [];
  const files: {
    path: string;
    found: ReturnType<typeof declarationsOf>;
    uses: { mention: Mention; role: Role; span: Span }[];
  }[] = [];
  for (const [path, record] of plan.output) {
    const text = textOf((sources.get(path) as Source).bytes as Uint8Array, path.endsWith('.swift'));
    const list = sortedOf(record === undefined ? undefined : mentions.get(record));
    const types = namesOf(list, TYPES);
    const macros = namesOf(list, MACROS);
    let ok = true;
    const spanOf = (m: Mention) => {
      const at = locateIn(text, m.line, m.column);
      const expanded =
        !(m.roles & (DECLARATION | DEFINITION)) && macros(m).includes(at?.token ?? '');
      if (at === undefined || !(named(m, at.token, types(m)) || expanded)) {
        ok = false;
        return ZERO;
      }
      return at.span;
    };
    const found = declarationsOf(path, list, types, spanOf);
    const uses = list.flatMap((mention) => {
      const role = roleOf(mention);
      return role === undefined ? [] : [{ mention, role, span: spanOf(mention) }];
    });
    learn(found);
    if (ok) {
      files.push({ path, found, uses });
    } else {
      stale.push(path);
    }
  }
  // 目标是 USR 在 files 中的全部声明，按键排序；隐式声明（如成员逐一构造器）以所属类型为目标。
  const targetsOf = (usr: string) => {
    const parent = implicit.get(usr);
    return [...(keys.get(usr) ?? (parent === undefined ? [] : keys.get(parent)) ?? [])].sort();
  };
  const declarations: Declaration[] = [];
  const occurrences: Occurrence[] = [];
  for (const { path, found, uses } of files.filter((f) => scope.has(f.path))) {
    declarations.push(moduleOf(path, (sources.get(path) as Source).bytes as Uint8Array));
    declarations.push(...found.entries.map((e) => e.declaration));
    for (const { mention: m, role, span } of uses) {
      const related = (bit: number) => m.relations.find((r) => r.roles & bit);
      const from = found.enclosing(
        (role === 'base' ? related(BASE_OF) : (related(CALLED_BY) ?? related(CONTAINED_BY)))?.usr,
        m
      );
      const targets = targetsOf(m.symbol.usr);
      const receiver = related(RECEIVED_BY)?.name;
      occurrences.push({
        role,
        file: path,
        span,
        ...(from === undefined ? {} : { from }),
        targets,
        ...(targets.length === 0 ? { unresolved: 'outside-input' as const } : {}),
        ...(m.roles & DYNAMIC ? { dynamic: true } : {}),
        ...(receiver === undefined ? {} : { receiver }),
      });
    }
  }
  // LANG-6：固定顺序。按文件（UTF-16 码元序）、位置（外层在前）、键或角色排序。
  declarations.sort(
    (a, b) => order(a.file, b.file) || bySpan(a.span, b.span) || order(a.key, b.key)
  );
  occurrences.sort(
    (a, b) => order(a.file, b.file) || bySpan(a.span, b.span) || order(a.role, b.role)
  );
  return { declarations, occurrences, stale };
}

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const bySpan = (a: Span, b: Span) =>
  a.startLine - b.startLine ||
  a.startColumn - b.startColumn ||
  b.endLine - a.endLine ||
  b.endColumn - a.endColumn;

// 文件本身是 module，键是转义后的路径，范围是整个文件（LANG-5：只按 LF 分行，不计 BOM）。
function moduleOf(path: string, bytes: Uint8Array): Declaration {
  const last = bytes.lastIndexOf(0x0a);
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const endLine = bytes.reduce((n, b) => (b === 0x0a ? n + 1 : n), 1);
  const endColumn = decoder.decode(bytes.subarray(last < 0 ? bom : last + 1)).length;
  return {
    key: escapePath(path),
    name: path,
    kind: 'module',
    file: path,
    span: { startLine: 1, startColumn: 0, endLine, endColumn },
    body: !path.endsWith('.h'),
  };
}
