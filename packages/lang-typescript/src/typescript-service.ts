// TypeScript 适配器的子进程（决定 L5）。宿主以 process.execPath 启动本文件，经 IPC 收发。
// 只读取 files、readRoots、变体的配置链与自带的标准库（LANG-1、LANG-2），不写任何文件。
import { constants } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  constants as modes,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type {
  Declaration,
  DeclarationKind,
  FileCoverage,
  FileDigest,
  Gap,
  Occurrence,
  Role,
  Span,
  Unresolved,
} from '@alembic/foundation/language';
import { mapBounded } from '@alembic/foundation/map';
import { openInputRoot } from '@alembic/foundation-node/input';
import ts from 'typescript';

// 未公开的匹配函数：在 files 构成的虚拟目录上求 tsconfig 的 include 与 exclude，
// 不列举真实目录。typescript 按精确版本锁定。
declare module 'typescript' {
  function matchFiles(
    path: string,
    extensions: readonly string[] | undefined,
    excludes: readonly string[] | undefined,
    includes: readonly string[] | undefined,
    useCaseSensitiveFileNames: boolean,
    currentDirectory: string,
    depth: number | undefined,
    getFileSystemEntries: (path: string) => {
      readonly files: readonly string[];
      readonly directories: readonly string[];
    },
    realpath: (path: string) => string
  ): string[];
  // 第 4 个参数是未公开的内部标志，见 receiverText。
  interface TypeChecker {
    typeToTypeNode(
      type: ts.Type,
      enclosingDeclaration: ts.Node | undefined,
      flags: ts.NodeBuilderFlags | undefined,
      internalFlags: number
    ): ts.TypeNode | undefined;
  }
}

export interface Request {
  root: string;
  files: readonly FileDigest[]; // 按路径排序
  readRoots: readonly string[];
  tsconfig: string;
  scope: readonly string[] | null; // 按路径排序
}
// 回复中的声明与出现按行编码：键、路径与名字大量重复，放进字符串表只传一次，宿主解码后共用
// 同一字符串；属性名也不再逐条传输。AlembicCore 全仓的回复由 17 MB 降到 6 MB，宿主分析后的
// 常驻内存增量由 101 MB 降到 76 MB。Ref 是 strings 的下标，-1 表示没有这个字段。
type Ref = number;
type SpanRow = [number, number, number, number]; // 起行、起列、止行、止列
// 键、名字、种类、文件、范围、外层、签名、是否导出（null 为未给出）、有无实现体。
export type DeclarationRow = [Ref, Ref, DeclarationKind, Ref, ...SpanRow, Ref, Ref, Flag, boolean];
// 角色、文件、范围、外层、目标、未解析的原因、接收者。
export type OccurrenceRow = [Role, Ref, ...SpanRow, Ref, Ref[], Unresolved | null, Ref];
type Flag = boolean | null;
export interface Reply {
  strings: string[];
  reads: FileDigest[];
  declarations: DeclarationRow[];
  occurrences: OccurrenceRow[];
  coverage: FileCoverage[];
}

function encode(declarations: Declaration[], occurrences: Occurrence[]) {
  const strings: string[] = [];
  const index = new Map<string, Ref>();
  const ref = (text: string | undefined): Ref => {
    if (text === undefined) {
      return -1;
    }
    let i = index.get(text);
    if (i === undefined) {
      i = strings.push(text) - 1;
      index.set(text, i);
    }
    return i;
  };
  const row = (s: Span): SpanRow => [s.startLine, s.startColumn, s.endLine, s.endColumn];
  return {
    strings,
    declarations: declarations.map((d): DeclarationRow => {
      const { key, name, kind, file, span, container, signature, exported, body } = d;
      return [
        ref(key),
        ref(name),
        kind,
        ref(file),
        ...row(span),
        ref(container),
        ref(signature),
        exported ?? null,
        body,
      ];
    }),
    occurrences: occurrences.map((o): OccurrenceRow => {
      const { role, file, span, from, targets, unresolved, receiver } = o;
      return [
        role,
        ref(file),
        ...row(span),
        ref(from),
        targets.map(ref),
        unresolved ?? null,
        ref(receiver),
      ];
    }),
  };
}

const roles: Role[] = ['call', 'construct', 'import', 'base'];
const consumable = /\.(?:[cm]?tsx?|[cm]?jsx?|json)$/; // 编译器可能需要读取的文件
const reportable = /\.(?:[cm]?ts|tsx)$/; // 输出记录的文件
const libDir = dirname(ts.getDefaultLibFilePath({}));
const registry = ts.createDocumentRegistry();
// 常驻子进程跨分析复用语法树；键含内容摘要与影响解析的编译选项。
const sources = new Map<string, ts.SourceFile>();

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byPath = (a: { path: string }, b: { path: string }) => order(a.path, b.path);
const under = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);
// LANG-5：按 UTF-8 解码，去掉开头的 BOM，无效字节换成 U+FFFD；位置按解码后的文字计算。
const utf8 = new TextDecoder();
const decode = (b: Uint8Array) => utf8.decode(b);

// 5.17：files 之外只读普通文件。以 O_NONBLOCK 打开、fstat 确认后再读：FIFO 与设备视为不存在，
// 打开与读取都不阻塞。
function regular(real: string): Buffer | undefined {
  const fd = openSync(real, modes.O_RDONLY | modes.O_NONBLOCK);
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd) : undefined;
  } finally {
    closeSync(fd);
  }
}

function attempt<T>(read: () => T, otherwise: T): T {
  // LANG-1：读取边界之外、不存在或读不到的路径都视为不存在，与 ts.sys 的处理相同。
  try {
    return read();
  } catch {
    return otherwise;
  }
}

// LANG-5：只有 LF 换行，CRLF 的 CR 属于换行；单独的 CR、U+2028、U+2029 不换行。TypeScript 的
// 行表把它们都当作换行，所以行列在这里按 LF 计算：行从 1 起，列按 UTF-16 码元从 0 起。
const lineStarts = new WeakMap<ts.SourceFile, number[]>();
function position(file: ts.SourceFile, at: number) {
  let starts = lineStarts.get(file);
  if (starts === undefined) {
    starts = [0];
    for (let i = file.text.indexOf('\n'); i !== -1; i = file.text.indexOf('\n', i + 1)) {
      starts.push(i + 1);
    }
    lineStarts.set(file, starts);
  }
  // 最后一个不大于 at 的行首。
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if ((starts[middle] as number) <= at) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return { line: low + 1, column: at - (starts[low] as number) };
}
const spanOf = (file: ts.SourceFile, start: number, end: number): Span => {
  const a = position(file, start);
  const b = position(file, end);
  return { startLine: a.line, startColumn: a.column, endLine: b.line, endColumn: b.column };
};
const bySpan = (a: Span, b: Span) =>
  a.startLine - b.startLine ||
  a.startColumn - b.startColumn ||
  b.endLine - a.endLine ||
  b.endColumn - a.endColumn;
// 5.17：出现的范围是名字；字符串形式的名字（模块说明符等）不含引号。
const nameSpan = (file: ts.SourceFile, name: ts.Node) =>
  ts.isStringLiteralLike(name)
    ? spanOf(file, name.getStart(file) + 1, name.end - 1)
    : spanOf(file, name.getStart(file), name.end);
const label = (name: ts.Node, file: ts.SourceFile) =>
  ts.isIdentifier(name) ||
  ts.isPrivateIdentifier(name) ||
  ts.isStringLiteralLike(name) ||
  ts.isNumericLiteral(name)
    ? name.text
    : name.getText(file);
const unwrap = (node: ts.Node): ts.Node =>
  ts.isParenthesizedExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isTypeAssertionExpression(node)
    ? unwrap(node.expression)
    : node;
const declared = (node: ts.Node) =>
  ts.canHaveModifiers(node) &&
  (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword) ?? false);

// 有无实现体（5.17），结构声明与按需登记的声明共用：函数类看有没有函数体；环境上下文中的
// 声明、类型成员、接口、类型别名、带 declare 的声明与抽象属性没有。
const hasBody = (node: ts.Node, ambient: boolean) =>
  ts.isFunctionLike(node)
    ? 'body' in node && node.body !== undefined
    : !ambient &&
      !ts.isTypeElement(node) &&
      !ts.isInterfaceDeclaration(node) &&
      !ts.isTypeAliasDeclaration(node) &&
      !declared(node) &&
      !(
        ts.isPropertyDeclaration(node) &&
        (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Abstract) !== 0
      );

type Signed =
  | ts.FunctionDeclaration
  | ts.MethodDeclaration
  | ts.MethodSignature
  | ts.ConstructorDeclaration
  | ts.FunctionExpression;
const signed = (node: ts.Node): node is Signed =>
  ts.isFunctionDeclaration(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isMethodSignature(node) ||
  ts.isConstructorDeclaration(node) ||
  ts.isFunctionExpression(node);
// 5.17：键的组成部分中有含义的字符写成 %XX：名字中的 % # . ~ @，路径中的 % #；名字中孤立的
// 代理项写成 %uD800 的形式（路径已校验为良构字符串）。
const percent = (c: string) => {
  const code = c.charCodeAt(0);
  return `%${code >= 0xd800 ? 'u' : ''}${code.toString(16).toUpperCase()}`;
};
const special = /[%#.~@]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const nameKey = (name: string) => name.replace(special, percent);
const pathKey = (path: string) => path.replace(/[%#]/g, percent);

// 源码中从类型参数或参数表到返回类型的部分，空白合并为一个空格。没有返回类型时止于右括号：
// 参数表之后跳过注释的第一个记号（注释里也可能有括号）。
const scanner = ts.createScanner(ts.ScriptTarget.Latest, true);
const signatureOf = (node: Signed, text: string) => {
  const start = (node.typeParameters ?? node.parameters).pos - 1;
  let end = node.type?.end;
  if (end === undefined) {
    scanner.setText(text, node.parameters.end);
    scanner.scan();
    end = scanner.getTokenEnd();
  }
  return text.slice(start, end).replace(/\s+/g, ' ');
};

// 匿名函数、类、函数类型与调用签名没有名字，归属于直接以它为初值或类型的声明。
function owner(node: ts.Declaration): ts.Declaration {
  if (
    !(
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isClassExpression(node) ||
      ts.isFunctionTypeNode(node) ||
      ts.isConstructorTypeNode(node) ||
      ts.isCallSignatureDeclaration(node) ||
      ts.isConstructSignatureDeclaration(node)
    )
  ) {
    return node;
  }
  let at: ts.Node = node;
  while (
    ts.isParenthesizedExpression(at.parent) ||
    ts.isParenthesizedTypeNode(at.parent) ||
    ts.isAsExpression(at.parent) ||
    ts.isSatisfiesExpression(at.parent) ||
    ts.isTypeLiteralNode(at.parent) ||
    ts.isUnionTypeNode(at.parent) ||
    ts.isIntersectionTypeNode(at.parent)
  ) {
    at = at.parent;
  }
  const p = at.parent;
  if (
    ((ts.isVariableDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isParameter(p)) &&
      (p.initializer === at || p.type === at)) ||
    (ts.isPropertyAssignment(p) && p.initializer === at) ||
    ((ts.isPropertySignature(p) || ts.isTypeAliasDeclaration(p)) && p.type === at) ||
    ts.isInterfaceDeclaration(p)
  ) {
    return p;
  }
  return node;
}

function kindOf(node: ts.Node): DeclarationKind {
  if (ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) {
    return 'method';
  }
  if (ts.isConstructorDeclaration(node)) {
    return 'constructor';
  }
  if (
    ts.isAccessor(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isPropertySignature(node) ||
    ts.isPropertyAssignment(node) ||
    ts.isShorthandPropertyAssignment(node)
  ) {
    return 'property';
  }
  if (ts.isClassLike(node)) {
    return 'class';
  }
  if (ts.isInterfaceDeclaration(node)) {
    return 'interface';
  }
  if (ts.isTypeAliasDeclaration(node)) {
    return 'type';
  }
  if (ts.isEnumDeclaration(node)) {
    return 'enum';
  }
  if (ts.isModuleDeclaration(node) || ts.isSourceFile(node)) {
    return 'module';
  }
  return ts.isFunctionLike(node) ? 'function' : 'variable';
}

interface Area {
  given: string;
  real: string;
}
interface Parent {
  key?: string;
  prefix: string;
}
type Fields = { signature?: string; exported?: boolean };

async function analyze(request: Request): Promise<Reply> {
  const base = resolve(request.root);
  const abs = (path: string) => `${base}/${path}`;
  const listed = new Set(request.files.map((f) => abs(f.path)));
  const gaps = new Map<string, Gap>();
  const texts = new Map<string, string>(); // 与摘要一致的 files 内容，按绝对路径
  const reads = new Map<string, FileDigest['digest']>(); // files 之外读到的文件：相对 root 的路径 → 摘要

  // LANG-5：根目录打不开时，没有文件能与摘要核对。
  const root = await openInputRoot(base).catch(() => undefined);
  await mapBounded(request.files, 32, async ({ path, digest }) => {
    if (!consumable.test(path)) {
      gaps.set(path, 'unsupported-language');
      return;
    }
    // LANG-5：读不到（包括权限不足等 IO 错误）同样无法与摘要核对。
    const read = await root
      ?.readFile(path, { maxBytes: constants.MAX_STRING_LENGTH })
      .catch(() => undefined);
    if (read?.kind === 'file' && read.digest === digest) {
      texts.set(abs(path), decode(read.bytes));
      if (!reportable.test(path)) {
        gaps.set(path, 'unsupported-language');
      }
    } else {
      const tooLarge = read?.kind === 'refused' && read.reason === 'too-large';
      gaps.set(path, tooLarge ? 'too-large' : 'input-changed');
    }
  });
  const reply = (
    declarations: Declaration[],
    occurrences: Occurrence[],
    emitted: Set<string>
  ): Reply => ({
    ...encode(declarations, occurrences),
    reads: [...reads].map(([path, digest]) => ({ path, digest })).sort(byPath),
    coverage: request.files.map(({ path }): FileCoverage => {
      const gap = gaps.get(path);
      if (gap !== undefined) {
        return { path, declarations: false, roles: [], gap };
      }
      return emitted.has(path)
        ? { path, declarations: true, roles }
        : { path, declarations: false, roles: [] };
    }),
  });
  const everyFile = (gap: Gap) => {
    for (const { path } of request.files) {
      if (!gaps.has(path)) {
        gaps.set(path, gap);
      }
    }
    return reply([], [], new Set());
  };

  // 由 files 构成的虚拟目录，供 include 与 exclude 匹配，也回答经链接到达的 files 中的目录。
  const tree = new Map<string, { files: string[]; directories: string[] }>();
  const entry = (dir: string) => {
    const found = tree.get(dir) ?? { files: [], directories: [] };
    tree.set(dir, found);
    return found;
  };
  for (const { path } of request.files) {
    if (texts.has(abs(path))) {
      const parts = path.split('/');
      let dir = base;
      for (const [i, part] of parts.entries()) {
        if (i === parts.length - 1) {
          entry(dir).files.push(part);
        } else {
          if (!tree.has(`${dir}/${part}`)) {
            entry(dir).directories.push(part);
          }
          dir = `${dir}/${part}`;
          entry(dir);
        }
      }
    }
  }

  // 读取边界：路径与真实路径都在允许的目录内才读（LANG-1、LANG-2）。
  const areas = (dirs: readonly string[]): Area[] =>
    dirs.flatMap((given) => {
      const real = attempt(() => realpathSync(given), undefined);
      return real === undefined ? [] : [{ given, real }];
    });
  const readRoots = areas(request.readRoots.map((r) => resolve(r)));
  const rootArea = areas([base]);
  const configAreas = [...rootArea, ...readRoots];
  // 真实路径换回调用方的写法，root 优先：root 本身可能经过符号链接（如 /var 与 /private/var），
  // reads 的路径要相对 root（LANG-6）。
  const lexical = (real: string) => {
    const area = configAreas.find((a) => under(real, a.real));
    return area === undefined ? real : join(area.given, relative(area.real, real));
  };
  // 5.17：经链接（如 node_modules 中的工作区包）到达的真实路径是 files 中的文件或所在目录时，
  // 按 files 对待：内容取核对过摘要的那一份，不记入 reads；目录按 files 构成的目录树回答。
  const inFiles = (real: string) => {
    const path = lexical(real);
    return listed.has(path) || tree.has(path) ? path : undefined;
  };
  const located = new Map<string, string | undefined>();
  const locate = (path: string, list: Area[]) => {
    const cacheKey = `${list === readRoots ? 'r' : 'c'}${path}`;
    if (!located.has(cacheKey)) {
      const real = list.some((a) => under(path, a.given) || under(path, a.real))
        ? attempt(() => realpathSync(path), undefined)
        : undefined;
      const allowed =
        real !== undefined &&
        (list.some((a) => under(real, a.real)) || inFiles(real) !== undefined);
      located.set(cacheKey, allowed ? real : undefined);
    }
    return located.get(cacheKey);
  };
  const external = (path: string, list: Area[]) => {
    const real = locate(path, list);
    const own = real === undefined ? undefined : inFiles(real);
    if (real === undefined || own !== undefined) {
      return own === undefined ? undefined : texts.get(own);
    }
    return attempt(() => {
      const bytes = regular(real);
      if (bytes === undefined) {
        return undefined;
      }
      reads.set(relative(base, path), `sha256:${sha256(bytes)}`);
      return decode(bytes);
    }, undefined);
  };
  const isFile = (real: string | undefined) => {
    const own = real === undefined ? undefined : inFiles(real);
    return own === undefined
      ? real !== undefined && attempt(() => statSync(real).isFile(), false)
      : texts.has(own);
  };

  // 变体：tsconfig 及其 extends 链可以在 root 内读取；读不到任何一环时整个变体不成立。
  const configPath = abs(request.tsconfig);
  const configText = (path: string) =>
    texts.get(path) ?? (listed.has(path) ? undefined : external(path, configAreas));
  const configSource = configText(configPath);
  if (configSource === undefined) {
    return everyFile('variant-mismatch');
  }
  const parsed = ts.parseJsonSourceFileConfigFileContent(
    ts.parseJsonText(configPath, configSource),
    {
      useCaseSensitiveFileNames: true,
      readDirectory: (dir, extensions, excludes, includes, depth) =>
        ts.matchFiles(
          dir,
          extensions,
          excludes,
          includes,
          true,
          base,
          depth,
          (d) => {
            return tree.get(d) ?? { files: [], directories: [] };
          },
          (p) => p
        ),
      fileExists: (path) =>
        texts.has(path) || (!listed.has(path) && isFile(locate(path, configAreas))),
      readFile: configText,
    },
    dirname(configPath),
    undefined,
    configPath
  );
  // 5083 读不到文件，6053 找不到 extends 指向的配置。
  if (parsed.errors.some((d) => d.code === 5083 || d.code === 6053)) {
    return everyFile('variant-mismatch');
  }

  const options = parsed.options;
  const settings = registry.getKeyForCompilationSettings(options);
  const used = new Set<string>();
  const parseFailed = new Set<string>();
  const programText = (path: string) => {
    orphaned();
    if (texts.has(path) || listed.has(path)) {
      return texts.get(path);
    }
    return under(path, libDir)
      ? attempt(() => readFileSync(path, 'utf8'), undefined)
      : external(path, readRoots);
  };
  const parse = (
    fileName: string,
    text: string,
    how: ts.ScriptTarget | ts.CreateSourceFileOptions
  ) => {
    const mode =
      typeof how === 'object'
        ? [how.languageVersion, how.impliedNodeFormat, how.jsDocParsingMode]
        : [how];
    const cacheKey = JSON.stringify([fileName, sha256(text), settings, ...mode]);
    let file = sources.get(cacheKey);
    if (file === undefined) {
      try {
        file = ts.createSourceFile(fileName, text, how, true);
      } catch {
        // LANG-3：解析失败（如嵌套过深导致栈溢出）只影响这一个文件。
        parseFailed.add(fileName);
        return undefined;
      }
      sources.set(cacheKey, file);
    }
    used.add(cacheKey);
    return file;
  };
  const host: ts.CompilerHost = {
    getSourceFile: (fileName, how) => {
      const text = programText(fileName);
      return text === undefined ? undefined : parse(fileName, text, how);
    },
    getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
    writeFile: () => {
      throw new Error('LANG-1: the analysis never writes files');
    },
    getCurrentDirectory: () => base,
    getCanonicalFileName: (fileName) => fileName,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (path) =>
      texts.has(path) ||
      (!listed.has(path) &&
        (under(path, libDir)
          ? attempt(() => statSync(path).isFile(), false)
          : isFile(locate(path, readRoots)))),
    readFile: programText,
    directoryExists: (dir) => {
      const real = locate(dir, readRoots);
      const own = real === undefined ? undefined : inFiles(real);
      return (
        tree.has(dir) ||
        under(dir, libDir) ||
        (own === undefined
          ? real !== undefined && attempt(() => statSync(real).isDirectory(), false)
          : tree.has(own))
      );
    },
    getDirectories: (dir) => {
      const own = tree.get(dir)?.directories ?? [];
      const real = locate(dir, readRoots);
      if (real === undefined) {
        return own;
      }
      const mine = inFiles(real);
      const names = mine === undefined ? attempt(() => readdirSync(real), []) : [];
      const dirs = names.filter((n) => attempt(() => statSync(join(real, n)).isDirectory(), false));
      return [...new Set([...own, ...dirs, ...(mine ? (tree.get(mine)?.directories ?? []) : [])])];
    },
    realpath: (path) => {
      const real = listed.has(path) ? undefined : locate(path, readRoots);
      return real === undefined ? path : lexical(real);
    },
  };

  let program: ts.Program;
  let checker: ts.TypeChecker;
  try {
    program = ts.createProgram({ rootNames: parsed.fileNames, options, host });
    checker = program.getTypeChecker();
  } catch {
    // LANG-3：编译器自身失败时没有可信的记录；缓存的语法树可能已绑定一半，一并丢弃。
    sources.clear();
    return everyFile('tool-failed');
  }
  for (const key of sources.keys()) {
    if (!used.has(key)) {
      sources.delete(key);
    }
  }

  // analyzed：files 中编译器用到的文件，目标在其中时有键（包括 .js 等不输出记录的文件）；
  // fileOf：其中输出记录的文件。
  const analyzed = new Map<ts.SourceFile, string>();
  const fileOf = new Map<string, ts.SourceFile>();
  for (const { path } of request.files) {
    const file = texts.has(abs(path)) ? program.getSourceFile(abs(path)) : undefined;
    if (file !== undefined) {
      analyzed.set(file, path);
    }
    if (!gaps.has(path)) {
      if (file === undefined) {
        gaps.set(path, parseFailed.has(abs(path)) ? 'parse-failed' : 'variant-mismatch');
      } else {
        fileOf.set(path, file);
      }
    }
  }

  const alias = (symbol: ts.Symbol | undefined) =>
    symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const exportsOf = (node: ts.SourceFile | ts.ModuleDeclaration) => {
    const symbol = ts.isSourceFile(node)
      ? checker.getSymbolAtLocation(node)
      : node.flags & ts.NodeFlags.GlobalAugmentation
        ? undefined
        : checker.getSymbolAtLocation(node.name);
    if (symbol === undefined) {
      return undefined;
    }
    // 5.17：export = 导出的实体也算导出；getExportsOfModule 给出的是它的成员。
    const equals = symbol.exports?.get(ts.InternalSymbolName.ExportEquals);
    const nodes = new Set<ts.Node>();
    for (const s of [...checker.getExportsOfModule(symbol), ...(equals ? [equals] : [])]) {
      for (const d of alias(s)?.declarations ?? []) {
        nodes.add(d);
      }
    }
    return nodes;
  };

  // 结构声明：文件、模块与命名空间层的声明及其成员，不进入函数体。键为 路径#限定名，同名依次加 ~2、~3。
  const structures = new Map<ts.SourceFile, Map<ts.Node, Declaration>>();
  const structure = (file: ts.SourceFile, path: string) => {
    const cached = structures.get(file);
    if (cached) {
      return cached;
    }
    const map = new Map<ts.Node, Declaration>();
    const counts = new Map<string, number>();
    const text = file.text;
    const add = (
      node: ts.Node,
      name: string,
      kind: DeclarationKind,
      parent: Parent,
      ambient: boolean,
      fields: Fields = {}
    ) => {
      const prefix = parent.prefix === '' ? nameKey(name) : `${parent.prefix}.${nameKey(name)}`;
      const count = (counts.get(prefix) ?? 0) + 1;
      counts.set(prefix, count);
      const key = `${pathKey(path)}#${prefix}${count > 1 ? `~${count}` : ''}`;
      const span = spanOf(file, node.getStart(file), node.end);
      const container = parent.key === undefined ? {} : { container: parent.key };
      const body = hasBody(node, ambient);
      // 5.17：name 是良构字符串，孤立代理项换成 U+FFFD；原样的名字只在键中（%uD800）。
      const shown = name.toWellFormed();
      map.set(node, { key, name: shown, kind, file: path, span, ...container, ...fields, body });
      return { key, prefix };
    };
    const flag = (exports: Set<ts.Node> | undefined, node: ts.Node) =>
      exports === undefined ? {} : { exported: exports.has(node) };
    const signature = (node: Signed) => ({ signature: signatureOf(node, text) });

    const literal = (object: ts.ObjectLiteralExpression, parent: Parent, ambient: boolean) => {
      for (const p of object.properties) {
        if (ts.isMethodDeclaration(p)) {
          add(p, label(p.name, file), 'method', parent, ambient, signature(p));
        } else if (ts.isAccessor(p)) {
          add(p, label(p.name, file), 'property', parent, ambient);
        } else if (ts.isPropertyAssignment(p)) {
          const inner = add(p, label(p.name, file), 'property', parent, ambient);
          const value = unwrap(p.initializer);
          if (ts.isObjectLiteralExpression(value)) {
            literal(value, inner, ambient);
          }
        }
      }
    };
    const variable = (
      name: ts.BindingName,
      node: ts.VariableDeclaration | ts.BindingElement,
      parent: Parent,
      ambient: boolean,
      exports: Set<ts.Node> | undefined
    ) => {
      if (ts.isIdentifier(name)) {
        const inner = add(node, name.text, 'variable', parent, ambient, flag(exports, node));
        const value =
          ts.isVariableDeclaration(node) && node.initializer && unwrap(node.initializer);
        if (value && ts.isObjectLiteralExpression(value)) {
          literal(value, inner, ambient);
        }
      } else {
        for (const element of name.elements) {
          if (ts.isBindingElement(element)) {
            variable(element.name, element, parent, ambient, exports);
          }
        }
      }
    };
    const typeMembers = (
      members: ts.NodeArray<ts.TypeElement>,
      parent: Parent,
      ambient: boolean
    ) => {
      for (const m of members) {
        if (ts.isMethodSignature(m)) {
          add(m, label(m.name, file), 'method', parent, ambient, signature(m));
        } else if (ts.isPropertySignature(m) || ts.isAccessor(m)) {
          add(m, label(m.name, file), 'property', parent, ambient);
        }
      }
    };
    const classMembers = (
      members: ts.NodeArray<ts.ClassElement>,
      parent: Parent,
      ambient: boolean
    ) => {
      for (const m of members) {
        if (ts.isMethodDeclaration(m)) {
          add(m, label(m.name, file), 'method', parent, ambient, signature(m));
        } else if (ts.isConstructorDeclaration(m)) {
          add(m, 'constructor', 'constructor', parent, ambient, signature(m));
          for (const p of m.parameters) {
            if (ts.isParameterPropertyDeclaration(p, m)) {
              add(p, label(p.name, file), 'property', parent, ambient);
            }
          }
        } else if (ts.isPropertyDeclaration(m) || ts.isAccessor(m)) {
          add(m, label(m.name, file), 'property', parent, ambient);
        }
      }
    };
    const statements = (
      list: ts.NodeArray<ts.Statement>,
      parent: Parent,
      outerAmbient: boolean,
      exports: Set<ts.Node> | undefined
    ) => {
      for (const s of list) {
        const ambient = outerAmbient || declared(s);
        if (ts.isFunctionDeclaration(s)) {
          const fields = { ...signature(s), ...flag(exports, s) };
          add(s, s.name?.text ?? 'default', 'function', parent, ambient, fields);
        } else if (ts.isClassDeclaration(s)) {
          const name = s.name?.text ?? 'default';
          const inner = add(s, name, 'class', parent, ambient, flag(exports, s));
          classMembers(s.members, inner, ambient);
        } else if (ts.isInterfaceDeclaration(s)) {
          const inner = add(s, s.name.text, 'interface', parent, ambient, flag(exports, s));
          typeMembers(s.members, inner, ambient);
        } else if (ts.isTypeAliasDeclaration(s)) {
          const inner = add(s, s.name.text, 'type', parent, ambient, flag(exports, s));
          if (ts.isTypeLiteralNode(s.type)) {
            typeMembers(s.type.members, inner, ambient);
          }
        } else if (ts.isEnumDeclaration(s)) {
          add(s, s.name.text, 'enum', parent, ambient, flag(exports, s));
        } else if (ts.isModuleDeclaration(s)) {
          namespace(s, parent, ambient, exports);
        } else if (ts.isVariableStatement(s)) {
          for (const d of s.declarationList.declarations) {
            variable(d.name, d, parent, ambient, exports);
          }
        }
      }
    };
    const namespace = (
      node: ts.ModuleDeclaration,
      parent: Parent,
      ambient: boolean,
      exports: Set<ts.Node> | undefined
    ) => {
      const inner = add(node, node.name.text, 'module', parent, ambient, flag(exports, node));
      const own = exportsOf(node);
      if (node.body && ts.isModuleDeclaration(node.body)) {
        namespace(node.body, inner, ambient, own);
      } else if (node.body && ts.isModuleBlock(node.body)) {
        statements(node.body.statements, inner, ambient, own);
      }
    };

    map.set(file, {
      key: pathKey(path),
      name: path,
      kind: 'module',
      file: path,
      span: spanOf(file, 0, file.end),
      body: !file.isDeclarationFile,
    });
    statements(file.statements, { prefix: '' }, file.isDeclarationFile, exportsOf(file));
    structures.set(file, map);
    return map;
  };

  // 出现与其他声明的外层：最近的结构声明，文件级为 undefined。
  const enclosing = (node: ts.Node, file: ts.SourceFile, path: string) => {
    const map = structure(file, path);
    for (let at = node.parent; at !== undefined && !ts.isSourceFile(at); at = at.parent) {
      const found = map.get(at);
      if (found) {
        return found;
      }
    }
    return undefined;
  };
  // 目标不是结构声明时（函数体内的声明、参数、匿名函数）随出现登记，键含名字所在的行列。
  // 遍历一个文件时先登记在 pending 中，遍历成功后才并入 extra：遍历失败（tool-failed）时
  // 丢弃的出现不会留下只被它们引用的声明。
  const extra = new Map<ts.Node, Declaration>();
  const extras = new Map<string, Declaration[]>();
  const keyOf = (node: ts.Declaration, pending: Map<ts.Node, Declaration>) => {
    const file = node.getSourceFile();
    const path = analyzed.get(file);
    if (path === undefined) {
      return undefined;
    }
    const known = structure(file, path).get(node) ?? extra.get(node) ?? pending.get(node);
    if (known) {
      return known.key;
    }
    const name = ts.getNameOfDeclaration(node);
    const at = position(file, (name ?? node).getStart(file));
    const text = name ? label(name, file) : '<anonymous>';
    const kind = kindOf(node);
    const container = enclosing(node, file, path);
    const declaration: Declaration = {
      key: `${pathKey(path)}#${nameKey(text)}@${at.line}:${at.column}`,
      name: text.toWellFormed(), // 5.17：孤立代理项换成 U+FFFD，原样的名字在键中
      kind,
      file: path,
      span: spanOf(file, node.getStart(file), node.end),
      ...(container ? { container: container.key } : {}),
      ...(signed(node) ? { signature: signatureOf(node, file.text) } : {}),
      body: hasBody(node, file.isDeclarationFile),
    };
    pending.set(node, declaration);
    return declaration.key;
  };

  const walked = new Map<string, Occurrence[]>();
  const walk = (file: ts.SourceFile, path: string) => {
    const list: Occurrence[] = [];
    const pending = new Map<ts.Node, Declaration>();
    const emit = (
      role: Role,
      at: ts.Node,
      name: ts.Node,
      nodes: readonly ts.Declaration[],
      receiver?: ts.Node
    ) => {
      const targets: string[] = [];
      let outside = false;
      for (const node of nodes) {
        const key = keyOf(owner(node), pending);
        if (key === undefined) {
          outside = true;
        } else {
          targets.push(key);
        }
      }
      // LANG-6：目标按键排序；联合类型的成员顺序取决于检查器创建类型的先后。
      targets.sort(order);
      const from = enclosing(at, file, path);
      const occurrence: Occurrence = { role, file: path, span: nameSpan(file, name), targets };
      if (from) {
        occurrence.from = from.key;
      }
      const type = receiver && checker.getTypeAtLocation(receiver);
      if (type && role === 'call') {
        occurrence.receiver = receiverText(checker, type, at);
      }
      // LANG-4：工具给出的目标有在输入之外的，targets 只留输入内的，同时标 outside-input。
      if (outside) {
        occurrence.unresolved = 'outside-input';
      } else if (targets.length === 0) {
        occurrence.unresolved =
          type && type.flags & ts.TypeFlags.Any ? 'untyped-receiver' : 'no-target';
      }
      list.push(occurrence);
    };
    const call = (role: Role, node: ts.CallLikeExpression, callee: ts.Node) => {
      const target = unwrap(callee);
      const member =
        ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)
          ? target
          : undefined;
      const name = member
        ? ts.isPropertyAccessExpression(member)
          ? member.name
          : member.argumentExpression
        : target;
      // 5.17：下标不是字面量时不知道调用的是哪个成员（下标的符号是下标变量本身），没有目标。
      if (
        ts.isElementAccessExpression(target) &&
        !ts.isStringLiteralLike(name) &&
        !ts.isNumericLiteral(name)
      ) {
        emit(role, node, name, [], target.expression);
        return;
      }
      const symbol = alias(checker.getSymbolAtLocation(name));
      const roots = symbol ? checker.getRootSymbols(symbol) : [];
      // 联合类型的接收者：工具给出每个成员类型上的声明。
      if (roots.length > 1) {
        emit(
          role,
          node,
          name,
          roots.flatMap((s) => s.declarations ?? []),
          member?.expression
        );
        return;
      }
      const declaration = checker.getResolvedSignature(node)?.declaration;
      const nodes =
        declaration && !ts.isJSDocSignature(declaration)
          ? [declaration]
          : (symbol?.declarations ?? []);
      emit(role, node, name, nodes, member?.expression);
    };
    const imported = (specifier: ts.Node) => {
      const symbol = ts.isStringLiteralLike(specifier)
        ? checker.getSymbolAtLocation(specifier)
        : undefined;
      emit('import', specifier, specifier, symbol?.declarations ?? []);
    };
    const base = (expression: ts.Expression) => {
      const target = unwrap(expression);
      const name = ts.isPropertyAccessExpression(target) ? target.name : target;
      emit('base', expression, name, alias(checker.getSymbolAtLocation(name))?.declarations ?? []);
    };
    const intrinsic = (tag: ts.JsxTagNameExpression) =>
      ts.isJsxNamespacedName(tag) || (ts.isIdentifier(tag) && /^[a-z]|-/.test(tag.text));
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        if (node.expression.kind !== ts.SyntaxKind.ImportKeyword) {
          call('call', node, node.expression);
        } else if (node.arguments[0]) {
          imported(node.arguments[0]);
        }
      } else if (ts.isNewExpression(node)) {
        call('construct', node, node.expression);
      } else if (ts.isTaggedTemplateExpression(node)) {
        call('call', node, node.tag);
      } else if (ts.isDecorator(node) && !ts.isCallExpression(unwrap(node.expression))) {
        call('call', node, node.expression);
      } else if (
        (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        !intrinsic(node.tagName)
      ) {
        call('call', node, node.tagName);
      } else if (ts.isImportDeclaration(node)) {
        imported(node.moduleSpecifier);
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
        imported(node.moduleSpecifier);
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference)
      ) {
        imported(node.moduleReference.expression);
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        imported(node.argument.literal);
      } else if (ts.isHeritageClause(node)) {
        for (const type of node.types) {
          base(type.expression);
        }
      }
    };
    // 先序遍历用显式的栈：深层嵌套的表达式不会让遍历本身耗尽调用栈（检查器仍可能，见 5.17
    // 已知限制）。
    const stack: ts.Node[] = [file];
    for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
      visit(node);
      const children: ts.Node[] = [];
      ts.forEachChild(node, (child) => {
        children.push(child);
      });
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push(children[i] as ts.Node);
      }
    }
    walked.set(path, list);
    for (const [node, declaration] of pending) {
      extra.set(node, declaration);
      const own = extras.get(declaration.file) ?? [];
      own.push(declaration);
      extras.set(declaration.file, own);
    }
  };

  const emitted = request.scope ?? request.files.map((f) => f.path);
  for (const path of emitted) {
    const file = fileOf.get(path);
    orphaned();
    if (file !== undefined) {
      try {
        walk(file, path);
      } catch {
        // LANG-3：单个文件上工具出错（如检查器栈溢出）时，只把这个文件记为 tool-failed。
        gaps.set(path, 'tool-failed');
      }
    }
  }
  const declarations: Declaration[] = [];
  const occurrences: Occurrence[] = [];
  for (const path of emitted) {
    const file = fileOf.get(path);
    if (file !== undefined && !gaps.has(path)) {
      declarations.push(...structure(file, path).values(), ...(extras.get(path) ?? []));
      occurrences.push(...(walked.get(path) ?? []));
    }
  }
  // LANG-6：固定顺序。按文件（UTF-16 码元序）、位置（外层在前）、键或角色排序。
  declarations.sort(
    (a, b) => order(a.file, b.file) || bySpan(a.span, b.span) || order(a.key, b.key)
  );
  occurrences.sort(
    (a, b) => order(a.file, b.file) || bySpan(a.span, b.span) || order(a.role, b.role)
  );
  return reply(declarations, occurrences, new Set(emitted));
}

// LANG-6：接收者类型按 checker.typeToString 的写法（同样的标志，去掉注释，长度达到 320 时截成
// 317 个字符加 ...），但在出现的位置生成，结果不含 root 与 readRoots 的绝对路径。
// typeToTypeNode 的第 4 个参数取值 4，是 typescript 5.9.3 内部枚举 InternalNodeBuilderFlags 的
// DoNotIncludeSymbolChain（定义在 lib/typescript.js，公开的 typescript.d.ts 中没有）。它有两个作用：
// - 节点构造器带上模块说明符的解析宿主，模块类型（命名空间导入、await import() 的值、类型参数中的
//   typeof import）写成相对出现位置的导入路径；
// - 不查找出现位置可访问的符号链，名字不加限定（如 z.ZodString），也不换成局部别名（如 typeof fs）。
// 公开的 typeToString(type, 出现的位置) 没有前一个作用：出现的位置没有可用的别名时，模块类型仍写成
// 模块文件的绝对路径（AlembicCore 快照 27 处，Alembic 快照 2 处）；同时有符号链带来的限定。
// typescript 按精确版本锁定。升级后这个标志的取值或作用变了时，lang-typescript 测试中的“LANG-6
// 模块类型的接收者写成相对出现位置的导入路径，不含绝对路径”与契约测试中的“LANG-6 结果不随 root 的
// 位置变化……”会先失败（去掉这个参数时这两条失败）。
const printer = ts.createPrinter({ removeComments: true });
function receiverText(checker: ts.TypeChecker, type: ts.Type, at: ts.Node) {
  const flags =
    ts.NodeBuilderFlags.AllowUniqueESSymbolType |
    ts.NodeBuilderFlags.UseAliasDefinedOutsideCurrentScope |
    ts.NodeBuilderFlags.IgnoreErrors;
  // 带 IgnoreErrors 时总能生成（typeToString 同样如此假定）。
  const node = checker.typeToTypeNode(type, at, flags, 4) as ts.TypeNode;
  const text = printer.printNode(ts.EmitHint.Unspecified, node, at.getSourceFile());
  // 5.17：receiver 是良构字符串。字面量类型中的孤立代理项原样打印，截断也可能切开代理对。
  return (text.length >= 320 ? `${text.slice(0, 317)}...` : text).toWellFormed();
}

// 5.17：宿主死亡后没有人接收结果。创建程序与遍历文件都是同步的，处理不了 IPC 断开的事件，
// 所以在读文件的回调里与文件之间查看父进程是否变了（被系统收养），变了就立即退出。
const parent = process.ppid;
function orphaned() {
  if (process.ppid !== parent) {
    process.exit();
  }
}

process.on('message', (request) => {
  // 宿主只发送 Request。分析中未隔离的错误使子进程退出，宿主据此把全部文件记为 tool-failed（LANG-3）。
  void analyze(request as Request).then((reply) => process.send?.(reply));
});
