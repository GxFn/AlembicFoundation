// 检查脚本的自检：先在干净副本上通过，再注入一处违规，确认脚本报错。
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';

const repo = resolve(import.meta.dirname, '..');
const copies: string[] = [];
const skip = new Set(['node_modules', '.git', 'research', 'tasks']);

function copyRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'alembic-selftest-'));
  copies.push(dir);
  cpSync(repo, dir, {
    recursive: true,
    filter: (src) =>
      !relative(repo, src)
        .split(/[\\/]/)
        .some((part) => skip.has(part)),
  });
  return dir;
}

function check(script: string, dir: string) {
  const result = spawnSync(process.execPath, [join(repo, 'scripts', script), dir], {
    encoding: 'utf8',
  });
  return { code: result.status, output: result.stdout + result.stderr };
}

function edit(dir: string, file: string, change: (text: string) => string) {
  const path = join(dir, file);
  const before = readFileSync(path, 'utf8');
  const after = change(before);
  expect(after).not.toBe(before);
  writeFileSync(path, after);
}

// 每个用例：干净副本通过，注入后失败且报告指向注入点。
function proves(
  script: string,
  inject: (dir: string) => void,
  message: RegExp,
  setup?: (dir: string) => void
) {
  const dir = copyRepo();
  setup?.(dir);
  expect(check(script, dir)).toMatchObject({ code: 0 });
  inject(dir);
  const result = check(script, dir);
  expect(result.code).toBe(1);
  expect(result.output).toMatch(message);
}

afterAll(() => {
  for (const dir of copies) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('check scripts fail on injected violations', () => {
  test('boundaries rejects a reverse import', () => {
    proves(
      'boundaries.mjs',
      (dir) =>
        edit(
          dir,
          'packages/foundation/src/map.ts',
          (t) => `import '@alembic/foundation-node/gate';\n${t}`
        ),
      /reverse or self import/
    );
  });

  test('boundaries rejects a third-party import in build output', () => {
    proves(
      'boundaries.mjs',
      (dir) =>
        edit(dir, 'packages/foundation-node/dist/gate.js', (t) => `import 'lru-cache';\n${t}`),
      /third-party/
    );
  });

  test('boundaries rejects node: imports in the base package, even type-only', () => {
    proves(
      'boundaries.mjs',
      (dir) =>
        edit(
          dir,
          'packages/foundation/src/cache.ts',
          (t) => `import type { Worker } from 'node:worker_threads';\n${t}`
        ),
      /foundation must not import node:worker_threads/
    );
  });

  test('boundaries rejects an undeclared internal runtime import', () => {
    proves(
      'boundaries.mjs',
      (dir) => edit(dir, 'packages/foundation/src/cache.ts', (t) => `import './logging.js';\n${t}`),
      /runtime imports .* != declared/
    );
  });

  test('boundaries rejects an undeclared fault code', () => {
    proves(
      'boundaries.mjs',
      (dir) =>
        edit(dir, 'packages/foundation-node/src/scope.ts', (t) =>
          t.replace("new Fault('CLOSED'", "new Fault('BUSY'")
        ),
      /Fault codes/
    );
  });

  test('boundaries rejects error handling without a contract id in its comments', () => {
    proves(
      'boundaries.mjs',
      (dir) =>
        edit(dir, 'packages/foundation/src/map.ts', (t) =>
          t.replace(
            '  signal.throwIfAborted();\n',
            '  signal.throwIfAborted();\n  void Promise.resolve().catch(() => {});\n'
          )
        ),
      /map\.ts:\d+: error handling without a contract id/
    );
  });

  test('boundaries rejects a contract id that belongs to another module', () => {
    proves(
      'boundaries.mjs',
      (dir) =>
        edit(dir, 'packages/foundation-node/src/gate.ts', (t) =>
          t.replace('// OBS-3：观测失败不能影响操作结果。', '// CACHE-1')
        ),
      /gate\.ts:\d+: error handling without a contract id of this module/
    );
  });

  test('boundaries rejects a module over its line budget', () => {
    proves(
      'boundaries.mjs',
      (dir) => edit(dir, 'contract.json', (t) => t.replace('"maxLines": 216', '"maxLines": 100')),
      /cache\.ts: \d+ code lines exceed budget 100/
    );
  });

  test('boundaries rejects a third-party dependency that is not pinned to an exact version', () => {
    proves(
      'boundaries.mjs',
      (dir) =>
        edit(dir, 'packages/lang-typescript/package.json', (t) =>
          t.replace('"typescript": "5.9.3"', '"typescript": "^5.9.3"')
        ),
      /dependency typescript must be pinned to an exact version, got \^5\.9\.3/
    );
  });

  test('boundaries rejects a third-party import in a package that does not declare it', () => {
    proves(
      'boundaries.mjs',
      (dir) =>
        edit(
          dir,
          'packages/foundation-node/src/input.ts',
          (t) => `import type ts from 'typescript';\n${t}`
        ),
      /input\.ts: third-party or upper-layer import: typescript/
    );
  });

  test('boundaries rejects exporting a package-internal module', () => {
    proves(
      'boundaries.mjs',
      (dir) =>
        edit(dir, 'packages/lang-typescript/package.json', (t) =>
          t.replace(
            '"exports": {',
            '"exports": {\n    "./typescript-service": { "types": "./dist/typescript-service.d.ts", "import": "./dist/typescript-service.js" },'
          )
        ),
      /packages\/lang-typescript: exports must be exactly the contract entries/
    );
  });

  test('boundaries accepts ids of the implemented module in catch comments, not of others', () => {
    proves(
      'boundaries.mjs',
      (dir) =>
        edit(dir, 'packages/lang-typescript/src/typescript-service.ts', (t) =>
          t.replace('// LANG-1：读取边界之外', '// INPUT-1：读取边界之外')
        ),
      /typescript-service\.ts:\d+: error handling without a contract id of this module/
    );
  });

  test('contracts rejects a contract id missing from test titles', () => {
    proves(
      'contracts.mjs',
      (dir) => edit(dir, 'tests/cache.test.ts', (t) => t.replace("test('CACHE-4 ", "test('")),
      /no test title: CACHE-4/
    );
  });

  test('contracts does not count skipped, todo or failing-expected tests', () => {
    proves(
      'contracts.mjs',
      (dir) =>
        edit(dir, 'tests/cache.test.ts', (t) =>
          t
            .replace("test('CACHE-4 ", "test.skip('CACHE-4 ")
            .replace("test('CACHE-1 ", "test.fails('CACHE-1 ")
            .concat("test.todo('CACHE-9 todo');\n")
            .replace(/test\('CACHE-9 [^']*'/, "test('")
        ),
      /no test title: CACHE-1, CACHE-4, CACHE-9/
    );
  });

  test('contracts ignores UTF-8 in titles but still rejects an unknown id with a registered prefix', () => {
    proves(
      'contracts.mjs',
      (dir) =>
        edit(dir, 'tests/cache.test.ts', (t) => t.replace("test('CACHE-4 ", "test('CACHE-40 ")),
      /in test titles but not architecture\.md: CACHE-40/,
      (dir) =>
        edit(dir, 'tests/cache.test.ts', (t) =>
          t.concat("test('CACHE-1 键按 UTF-8 编码，长度按 UTF-16 码元计', () => {});\n")
        )
    );
  });

  test('contracts counts titles in reusable contract suites only under their naming rule', () => {
    proves(
      'contracts.mjs',
      (dir) =>
        renameSync(join(dir, 'tests/language-contract.ts'), join(dir, 'tests/language-suite.ts')),
      /no test title: .*LANG-8/
    );
  });

  test('contracts rejects an id absent from the architecture document', () => {
    proves(
      'contracts.mjs',
      (dir) => edit(dir, 'contract.json', (t) => t.replace('"GATE-6"', '"GATE-60"')),
      /GATE-60/
    );
  });

  test('api rejects a public declaration that drifted from its snapshot', () => {
    proves(
      'api.mjs',
      (dir) =>
        appendFileSync(
          join(dir, 'packages/foundation/dist/map.d.ts'),
          'export declare const extra: 1;\n'
        ),
      /api\/foundation\/map\.d\.ts: public API changed/
    );
  });

  test('api rejects a snapshot for a package-internal module', () => {
    proves(
      'api.mjs',
      (dir) =>
        writeFileSync(
          join(dir, 'api/lang-typescript/typescript-service.d.ts'),
          'export interface Request {}\n'
        ),
      /api\/lang-typescript\/typescript-service\.d\.ts: stale snapshot/
    );
  });

  test('privacy rejects local absolute paths and email addresses', () => {
    const user = ['', 'Users', 'someone', 'project'].join('/');
    proves(
      'privacy.mjs',
      (dir) => {
        writeFileSync(join(dir, 'examples', 'leak.ts'), `export const p = '${user}';\n`);
        writeFileSync(join(dir, 'notes.txt'), `mail ${['someone', 'example.com'].join('@')}\n`);
      },
      /examples\/leak\.ts:1: absolute user path[\s\S]*notes\.txt:1: email address/,
      (dir) => {
        spawnSync('git', ['init', '-q'], { cwd: dir });
        // 副本排除与原仓库相同的实验目录（development.md 1.3），否则其中的本机路径让干净副本也不通过。
        const exclude = spawnSync(
          'git',
          ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'],
          { cwd: repo, encoding: 'utf8' }
        ).stdout.trim();
        if (existsSync(exclude)) {
          cpSync(exclude, join(dir, '.git', 'info', 'exclude'));
        }
      }
    );
  });

  test('consumer rejects runtime exports from a types-only entry', { timeout: 180_000 }, () => {
    proves(
      'consumer.mjs',
      (dir) =>
        appendFileSync(
          join(dir, 'packages/foundation/dist/language.js'),
          'export const leaked = 1;\n'
        ),
      /unexpected exports in @alembic\/foundation\/language/
    );
  });

  test('consumer rejects a package that exposes a root entry', { timeout: 120_000 }, () => {
    proves(
      'consumer.mjs',
      (dir) =>
        edit(dir, 'packages/foundation/package.json', (t) =>
          t.replace('"exports": {', '"exports": {\n    ".": "./dist/fault.js",')
        ),
      /importable: @alembic\/foundation"?/
    );
  });
});
