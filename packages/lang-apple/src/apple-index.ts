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

interface Text {
  bytes: Uint8Array;
  starts: number[]; // 编译器各行起点的字节偏移
  lines: number[]; // LANG-5 各行起点的字节偏移（只按 LF 分行，第一行跳过 BOM）
}
// Swift 文件中有单独的 CR 时得到 undefined：索引在它之后从头计列、行号却不加一，位置有歧义（LANG-5），
// 整个文件记 index-stale。
function textOf(bytes: Uint8Array, swift: boolean): Text | undefined {
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const starts = [0];
  const lines = [bom];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x0a) {
      starts.push(i + 1);
      lines.push(i + 1);
    } else if (b === 0x0d && bytes[i + 1] !== 0x0a) {
      if (swift) {
        return undefined;
      }
      starts.push(i + 1);
    }
  }
  return { bytes, starts, lines };
}
// 出现在 LANG-5 中的行与列，以及所在行的文字（核对名字用）。
interface Place {
  row: number;
  column: number;
  line: string;
}
// list 按位置排好序：行号只增不减，每行只解码一次，列从本行上一个出现处往后累加，总耗时与文件长度成线性
// （裁定 32）。位置越出行尾或落在 BOM 中的出现没有结果。
function placesOf(text: Text, list: readonly Mention[]) {
  const places = new Map<Mention, Place>();
  let index = 0; // LANG-5 的行，从 0 起
  let byte = -1; // 本行已经解码到的字节偏移，-1 表示本行还没有解码
  let line = '';
  let column = 0;
  for (const m of list) {
    const begin = text.starts[m.line - 1];
    const offset = begin === undefined ? -1 : begin + m.column - 1;
    const end = text.starts[m.line] ?? text.bytes.length + 1;
    if (
      begin === undefined ||
      offset < begin ||
      offset >= end - 1 ||
      offset < (text.lines[0] as number)
    ) {
      continue;
    }
    while ((text.lines[index + 1] ?? Number.POSITIVE_INFINITY) <= offset) {
      index++;
      byte = -1;
    }
    if (byte < 0) {
      byte = text.lines[index] as number;
      const next = text.bytes.indexOf(0x0a, byte);
      line = decoder.decode(text.bytes.subarray(byte, next < 0 ? undefined : next));
      column = 0;
    }
    column += decoder.decode(text.bytes.subarray(byte, offset)).length;
    byte = offset;
    places.set(m, { row: index + 1, column, line });
  }
  return places;
}

// 标识符字符：C11 附录 D.1 的范围（与 Swift 的标识符字符相同）加 ASCII 字母、数字、_ 与 $。
// 两个字符类都只用来逐个检查码位，组合附加符号本身就是其中的字符。
const IDENTIFIER =
  // biome-ignore lint/suspicious/noMisleadingCharacterClass: 逐个码位检查，见上
  /[\w$\u00A8\u00AA\u00AD\u00AF\u00B2-\u00B5\u00B7-\u00BA\u00BC-\u00BE\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u167F\u1681-\u180D\u180F-\u1FFF\u200B-\u200D\u202A-\u202E\u203F\u2040\u2054\u2060-\u206F\u2070-\u218F\u2460-\u24FF\u2776-\u2793\u2C00-\u2DFF\u2E80-\u2FFF\u3004-\u3007\u3021-\u302F\u3031-\u303F\u3040-\uD7FF\uF900-\uFD3D\uFD40-\uFDCF\uFDF0-\uFE44\uFE47-\uFFFD\u{10000}-\u{EFFFD}]/u;
// Swift 的运算符字符（运算符首字符与后续字符），不含 .：. 只出现在以 . 开头的运算符中。
const OPERATOR =
  // biome-ignore lint/suspicious/noMisleadingCharacterClass: 逐个码位检查，见上
  /[-/=+!*%<>&|^~?\u00A1-\u00A7\u00A9\u00AB\u00AC\u00AE\u00B0\u00B1\u00B6\u00BB\u00BF\u00D7\u00F7\u2016\u2017\u2020-\u2027\u2030-\u203E\u2041-\u2053\u2055-\u205E\u2190-\u23FF\u2500-\u2775\u2794-\u2BFF\u2E00-\u2E7F\u3001-\u3003\u3008-\u3020\u3030\u0300-\u036F\u1DC0-\u1DFF\u20D0-\u20FF\uFE00-\uFE0F\uFE20-\uFE2F\u{E0100}-\u{E01EF}]/u;
const WORD = new RegExp(`${IDENTIFIER.source}+`, 'uy');
const RAW = /`([^`]*)`/y;
const PARAMETERS = /^(?:\((?:[^():]*:)*\))?$/; // 空，或者 Swift 符号名末尾的参数表

// line 中 column 处是不是 name，是则返回文字的长度（含反引号），否则为 0。原样出现时，标识符后面不能紧接
// 标识符字符，运算符后面不能紧接运算符字符（以 . 开头的运算符后面也不能接 .）。
function lengthOf(line: string, column: number, name: string) {
  if (name === '') {
    return 0;
  }
  if (line.startsWith(`\`${name}\``, column)) {
    return name.length + 2;
  }
  if (!line.startsWith(name, column)) {
    return 0;
  }
  const last = [...name].at(-1) as string;
  const next = String.fromCodePoint(line.codePointAt(column + name.length) ?? 0x20);
  const joined = IDENTIFIER.test(last)
    ? IDENTIFIER.test(next)
    : (OPERATOR.test(last) || last === '.') &&
      (OPERATOR.test(next) || (next === '.' && name.startsWith('.')));
  return joined ? 0 : name.length;
}

// 名字核对（LANG-7）：记录位置上的文字须是该符号的名字。不加反引号的名字不含 ( 与 :，取符号名中第一个
// ( 或 : 之前的部分；Swift 中反引号括起的名字可含任何字符，与去掉末尾参数表的符号名比较。types 是同一
// 位置上被引用的类型，macros 是同一位置上被引用的宏（宏展开产生的声明与出现，位置是宏名）。
// 相符时返回位置上文字的长度，否则为 0。
function matchOf(
  m: Mention,
  place: Place,
  types: readonly string[],
  macros: readonly string[],
  swift: boolean
) {
  const { symbol } = m;
  const { line, column } = place;
  const declaring = (m.roles & (DECLARATION | DEFINITION)) !== 0;
  const base = symbol.name.split(/[(:]/)[0] as string;
  const setter = symbol.language === OBJC ? /^set(.)([^:]*):$/.exec(symbol.name) : null;
  const names =
    symbol.kind === CONSTRUCTOR
      ? declaring
        ? ['init']
        : ['init', 'Self', '[', ...types]
      : symbol.kind === DESTRUCTOR
        ? ['deinit']
        : symbol.subkind === SUBSCRIPT
          ? [declaring ? 'subscript' : '[']
          : symbol.kind === EXTENSION
            ? [symbol.name, ...types]
            : symbol.name === ''
              ? ['struct', 'union', 'enum'] // typedef 命名的匿名类型，位置上是关键字
              : base === 'callAsFunction' && symbol.language === SWIFT
                ? [base, '(']
                : setter // Objective-C 点语法的赋值：位置上是属性名，首字母大小写不定
                  ? [
                      base,
                      `${setter[1]?.toLowerCase()}${setter[2]}`,
                      `${setter[1]?.toUpperCase()}${setter[2]}`,
                    ]
                  : [base];
  for (const name of [...names, ...macros]) {
    const length = lengthOf(line, column, name);
    if (length > 0) {
      return length;
    }
  }
  RAW.lastIndex = column;
  const raw = swift ? RAW.exec(line)?.[1] : undefined;
  if (
    raw !== undefined &&
    symbol.name.startsWith(raw) &&
    PARAMETERS.test(symbol.name.slice(raw.length))
  ) {
    return raw.length + 2;
  }
  // 泛型参数与局部类型在使用处没有记录：构造接受任何标识符。
  if (symbol.kind === CONSTRUCTOR && !declaring && types.length === 0) {
    WORD.lastIndex = column;
    return WORD.exec(line)?.[0].length ?? 0;
  }
  return 0;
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
// 宏用于宏展开产生的声明与出现（位置是宏名）。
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

// 没有名字的符号的名字（裁定 36）：typedef 命名的匿名结构、联合与枚举，clang 的 USR 以 @SA@X、@UA@X、
// @EA@X 结尾，名字取 X；其他匿名类型没有名字。
const nameOf = (s: IndexSymbol) => s.name || /@[SUE]A@([^@]+)$/.exec(s.usr)?.[1];

// 一个记录中的声明：非隐式的声明与定义。容器是 CHILD_OF 关系指向的符号，访问器换成它所属的属性（owner）。
// 没有名字的类型不输出，它的成员以外层为容器；Objective-C 的类扩展没有名字，取同一位置的类名。
function declarationsOf(
  path: string,
  list: readonly Mention[],
  owner: (usr: string) => string,
  types: (m: Mention) => string[],
  spanOf: (m: Mention) => Span
) {
  const byUsr = new Map<string, Entry[]>();
  const counts = new Map<string, number>();
  const entries: Entry[] = [];
  const implicit = new Map<string, string>(); // 隐式声明（成员逐一构造器等）到所属的类型
  const lifted = new Map<string, Relation | undefined>(); // 不输出的匿名类型到它的容器
  for (const m of list) {
    const kind = kindOf(m.symbol);
    const child = m.relations.find((r) => r.roles & CHILD_OF);
    const parent = child && lifted.has(child.usr) ? lifted.get(child.usr) : child;
    if (!(m.roles & (DECLARATION | DEFINITION)) || kind === undefined) {
      continue;
    }
    if (m.roles & IMPLICIT) {
      if (parent) {
        implicit.set(m.symbol.usr, owner(parent.usr));
      }
      continue;
    }
    const name = m.symbol.kind === EXTENSION ? m.symbol.name || types(m)[0] : nameOf(m.symbol);
    if (!name) {
      lifted.set(m.symbol.usr, parent);
      continue;
    }
    const outer = parent ? byUsr.get(owner(parent.usr))?.at(-1) : undefined;
    const label = parent && nameOf(parent);
    const prefix = outer
      ? `${outer.declaration.key.replace(/~\d+$/, '')}.`
      : `${escapePath(path)}#${label ? `${escapeName(label)}.` : ''}`;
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
  // 出现所在的声明：关系指向的符号在本文件中位置不晚于出现的最后一个声明，没有时取它在本文件中的
  // 第一个声明；本文件中没有它的声明时缺省。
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
  // 访问器归属于它的属性（裁定 38）：任何记录中带 ACCESSOR_OF 关系的访问器，在所有记录中都换成属性。
  // @synthesize 处属性的 ACCESSOR_OF 指向实例变量，属性不是访问器，不算。
  const accessors = new Map<string, string>();
  for (const list of mentions.values()) {
    for (const m of list) {
      const property = m.relations.find((r) => r.roles & ACCESSOR_OF);
      if (property && ACCESSORS.has(m.symbol.subkind)) {
        accessors.set(m.symbol.usr, property.usr);
      }
    }
  }
  const owner = (usr: string) => accessors.get(usr) ?? usr;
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
      learn(declarationsOf(path, list, owner, namesOf(list, TYPES), () => ZERO));
    }
  }
  const stale: string[] = [];
  const files: {
    path: string;
    found: ReturnType<typeof declarationsOf>;
    uses: { mention: Mention; role: Role; span: Span }[];
  }[] = [];
  for (const [path, record] of plan.output) {
    const swift = path.endsWith('.swift');
    const text = textOf((sources.get(path) as Source).bytes as Uint8Array, swift);
    const list = sortedOf(record === undefined ? undefined : mentions.get(record));
    const places = text === undefined ? new Map<Mention, Place>() : placesOf(text, list);
    const types = namesOf(list, TYPES);
    const macros = namesOf(list, MACROS);
    let ok = text !== undefined;
    const spanOf = (m: Mention): Span => {
      const place = places.get(m);
      const length = place === undefined ? 0 : matchOf(m, place, types(m), macros(m), swift);
      if (place === undefined || length === 0) {
        ok = false;
        return ZERO;
      }
      const { row, column } = place;
      return { startLine: row, startColumn: column, endLine: row, endColumn: column + length };
    };
    const found = declarationsOf(path, list, owner, types, spanOf);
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
  // 目标是 USR 在 files 中的全部声明，按键排序；访问器以属性为目标，隐式声明（如成员逐一构造器）
  // 以所属类型为目标。
  const targetsOf = (usr: string) => {
    const own = owner(usr);
    const parent = implicit.get(own);
    return [...(keys.get(own) ?? (parent === undefined ? [] : keys.get(parent)) ?? [])].sort();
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
