// lang-apple 的读取程序（架构 5.17“lang-apple 的约定”）。运行时用 dlopen 加载工具链中的 libIndexStore，
// 只调用只读的接口；Xcode 不提供头文件，下面的声明按 libIndexStore 导出的 C 接口手写。
// 用法：apple-index-reader <libIndexStore.dylib> <索引库目录> <宿主的进程号>
// 输出每行一个 JSON 数组。第一段列出全部非系统单元：每个单元先输出各个依赖 ["D", ...]，再输出单元本身
// ["U", ...]，以 ["E", 格式版本] 结束；随后从标准输入读入以 NUL 分隔的记录名（记录名取自源文件名，
// 可能含换行），输出记录中的出现，每个记录以 ["R", 名字, 摘要或 null, 是否完整读出] 结束。
#include <CommonCrypto/CommonDigest.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

typedef void *ref;
typedef struct { const char *data; size_t length; } text;

static unsigned (*format_version)(void);
static ref (*store_create)(const char *, ref *);
static const char *(*error_text)(ref);
static bool (*units_apply)(ref, unsigned, void *, bool (*)(void *, text));
static ref (*unit_create)(ref, const char *, ref *);
static void (*unit_dispose)(ref);
static bool (*unit_system)(ref);
static text (*unit_main)(ref), (*unit_target)(ref), (*unit_output)(ref);
static bool (*deps_apply)(ref, void *, bool (*)(void *, ref));
static int (*dep_kind)(ref);
static bool (*dep_system)(ref);
static text (*dep_name)(ref), (*dep_path)(ref);
static ref (*record_create)(ref, const char *, ref *);
static void (*record_dispose)(ref);
static bool (*occurrences_apply)(ref, void *, bool (*)(void *, ref));
static ref (*occurrence_symbol)(ref);
static uint64_t (*occurrence_roles)(ref);
static void (*occurrence_line_col)(ref, unsigned *, unsigned *);
static bool (*relations_apply)(ref, void *, bool (*)(void *, ref));
static ref (*relation_symbol)(ref);
static uint64_t (*relation_roles)(ref);
static int (*symbol_kind)(ref), (*symbol_subkind)(ref), (*symbol_language)(ref);
static uint64_t (*symbol_properties)(ref);
static text (*symbol_name)(ref), (*symbol_usr)(ref);

enum { IMPLICIT = 1 << 8, DECLARATION = 1 << 0, DEFINITION = 1 << 1, PARAMETER = 25, LOCAL = 1 << 7 };

static ref store;
static const char *root;
static unsigned version;
static pid_t host;

// 宿主退出后自行退出（LANG-8）：索引很大时第一段可能持续较久，输出还在缓冲区里，管道断开不会立即察觉。
// 宿主的进程号由命令行给出：宿主若在本程序启动前就已退出，此时的父进程号已经不是它。
static void orphaned(void) {
  if (getppid() != host) {
    _exit(1);
  }
}

static void string(text s) {
  putchar('"');
  for (size_t i = 0; i < s.length; i++) {
    unsigned char c = (unsigned char)s.data[i];
    if (c == '"' || c == '\\') {
      printf("\\%c", c);
    } else if (c < 0x20) {
      printf("\\u%04x", c);
    } else {
      putchar(c);
    }
  }
  putchar('"');
}

static text of(const char *s) { return (text){s, strlen(s)}; }

// 读出整个文件并计算 sha256。以 O_NONBLOCK 打开、fstat 确认是普通文件之后才读，否则当作不存在，
// 也不再交给 libIndexStore 打开（FIFO 会让它阻塞）。读完后调用方按路径再 stat 一次，与这里的结果比较，
// 不同说明文件在读取途中被替换（Xcode 写索引时先写临时文件再改名）。
static bool digest(const char *path, char hex[65], struct stat *seen) {
  int fd = open(path, O_RDONLY | O_NONBLOCK);
  if (fd < 0) {
    return false;
  }
  if (fstat(fd, seen) != 0 || !S_ISREG(seen->st_mode)) {
    close(fd);
    return false;
  }
  CC_SHA256_CTX context;
  CC_SHA256_Init(&context);
  char buffer[1 << 16];
  ssize_t n;
  while ((n = read(fd, buffer, sizeof buffer)) > 0) {
    CC_SHA256_Update(&context, buffer, (CC_LONG)n);
  }
  close(fd);
  unsigned char sum[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256_Final(sum, &context);
  for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) {
    snprintf(hex + 2 * i, 3, "%02x", sum[i]);
  }
  return n == 0;
}

static bool same(const char *path, const struct stat *seen) {
  struct stat now;
  return stat(path, &now) == 0 && now.st_ino == seen->st_ino && now.st_size == seen->st_size &&
         now.st_mtimespec.tv_sec == seen->st_mtimespec.tv_sec &&
         now.st_mtimespec.tv_nsec == seen->st_mtimespec.tv_nsec;
}

static bool dependency(void *context, ref d) {
  (void)context;
  printf("[\"D\",%d,%d,", dep_kind(d), dep_system(d) ? 1 : 0);
  string(dep_name(d));
  putchar(',');
  string(dep_path(d));
  puts("]");
  return true;
}

// 系统单元（SDK 与工具链中的模块）不输出；其余单元输出依赖，再输出摘要、主文件、目标三元组、输出路径、
// 修改时间与依赖是否读全（LANG-7：libIndexStore 解析到一半出错时为 0）。libIndexStore 打不开的单元
// 读不出主文件，当作不存在；读出之后被替换的单元摘要记 null。
static bool unit(void *context, text name) {
  (void)context;
  orphaned();
  char id[1024], path[4096], hex[65];
  snprintf(id, sizeof id, "%.*s", (int)name.length, name.data);
  snprintf(path, sizeof path, "%s/v%u/units/%s", root, version, id);
  struct stat seen;
  if (!digest(path, hex, &seen)) {
    return true;
  }
  ref error = NULL;
  ref u = unit_create(store, id, &error);
  if (u == NULL) {
    return true;
  }
  if (!unit_system(u)) {
    bool complete = deps_apply(u, NULL, dependency);
    printf("[\"U\",");
    string(name);
    putchar(',');
    if (same(path, &seen)) {
      printf("\"%s\",", hex);
    } else {
      printf("null,");
    }
    string(unit_main(u));
    putchar(',');
    string(unit_target(u));
    putchar(',');
    string(unit_output(u));
    printf(",%lld,%ld,%d]\n", (long long)seen.st_mtimespec.tv_sec, seen.st_mtimespec.tv_nsec,
           complete);
  }
  unit_dispose(u);
  return true;
}

static void symbol(ref s) {
  printf("%d,%d,%d,%llu,", symbol_kind(s), symbol_subkind(s), symbol_language(s),
         (unsigned long long)symbol_properties(s));
  string(symbol_name(s));
  putchar(',');
  string(symbol_usr(s));
}

static bool relation(void *context, ref r) {
  bool *first = context;
  printf("%s[%llu,", *first ? "" : ",", (unsigned long long)relation_roles(r));
  symbol(relation_symbol(r));
  putchar(']');
  *first = false;
  return true;
}

// 隐式的引用（编译器补出的访问器调用等）在源码中没有对应文字，只在这里过滤；隐式的声明留给宿主找所属类型。
// 宏的引用照常输出：宏展开中的调用位置是宏名，宿主核对名字时要用到。返回假时 libIndexStore 停止遍历。
static bool occurrence(void *context, ref o) {
  (void)context;
  ref s = occurrence_symbol(o);
  uint64_t roles = occurrence_roles(o);
  int kind = symbol_kind(s);
  if (((roles & IMPLICIT) && !(roles & (DECLARATION | DEFINITION))) || kind == PARAMETER ||
      (symbol_properties(s) & LOCAL)) {
    return true;
  }
  unsigned line, column;
  occurrence_line_col(o, &line, &column);
  printf("[\"O\",%u,%u,%llu,", line, column, (unsigned long long)roles);
  symbol(s);
  printf(",[");
  bool first = true;
  bool read = relations_apply(o, &first, relation);
  puts("]]");
  return read;
}

static void record(const char *name) {
  size_t length = strlen(name);
  char path[4096], hex[65];
  snprintf(path, sizeof path, "%s/v%u/records/%s/%s", root, version,
           name + (length < 2 ? 0 : length - 2), name);
  struct stat seen;
  bool read = digest(path, hex, &seen);
  ref error = NULL;
  ref r = read ? record_create(store, name, &error) : NULL;
  // LANG-7：打不开，或遍历出现时解析出错（截断、损坏），都不算完整读出。
  bool complete = r != NULL && occurrences_apply(r, NULL, occurrence);
  if (r != NULL) {
    record_dispose(r);
  }
  printf("[\"R\",");
  string(of(name));
  if (read && same(path, &seen)) {
    printf(",\"%s\",%d]\n", hex, complete);
  } else {
    puts(",null,0]");
  }
}

#define LOAD(name, symbol)                                \
  if ((*(void **)&name = dlsym(library, symbol)) == NULL) { \
    fprintf(stderr, "missing %s\n", symbol);              \
    return 2;                                             \
  }

int main(int argc, char **argv) {
  if (argc != 4) {
    fprintf(stderr, "usage: apple-index-reader <libIndexStore.dylib> <store> <host pid>\n");
    return 2;
  }
  host = (pid_t)strtol(argv[3], NULL, 10);
  orphaned();
  void *library = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
  if (library == NULL) {
    fprintf(stderr, "%s\n", dlerror());
    return 2;
  }
  LOAD(format_version, "indexstore_format_version")
  LOAD(store_create, "indexstore_store_create")
  LOAD(error_text, "indexstore_error_get_description")
  LOAD(units_apply, "indexstore_store_units_apply_f")
  LOAD(unit_create, "indexstore_unit_reader_create")
  LOAD(unit_dispose, "indexstore_unit_reader_dispose")
  LOAD(unit_system, "indexstore_unit_reader_is_system_unit")
  LOAD(unit_main, "indexstore_unit_reader_get_main_file")
  LOAD(unit_target, "indexstore_unit_reader_get_target")
  LOAD(unit_output, "indexstore_unit_reader_get_output_file")
  LOAD(deps_apply, "indexstore_unit_reader_dependencies_apply_f")
  LOAD(dep_kind, "indexstore_unit_dependency_get_kind")
  LOAD(dep_system, "indexstore_unit_dependency_is_system")
  LOAD(dep_name, "indexstore_unit_dependency_get_name")
  LOAD(dep_path, "indexstore_unit_dependency_get_filepath")
  LOAD(record_create, "indexstore_record_reader_create")
  LOAD(record_dispose, "indexstore_record_reader_dispose")
  LOAD(occurrences_apply, "indexstore_record_reader_occurrences_apply_f")
  LOAD(occurrence_symbol, "indexstore_occurrence_get_symbol")
  LOAD(occurrence_roles, "indexstore_occurrence_get_roles")
  LOAD(occurrence_line_col, "indexstore_occurrence_get_line_col")
  LOAD(relations_apply, "indexstore_occurrence_relations_apply_f")
  LOAD(relation_symbol, "indexstore_symbol_relation_get_symbol")
  LOAD(relation_roles, "indexstore_symbol_relation_get_roles")
  LOAD(symbol_kind, "indexstore_symbol_get_kind")
  LOAD(symbol_subkind, "indexstore_symbol_get_subkind")
  LOAD(symbol_language, "indexstore_symbol_get_language")
  LOAD(symbol_properties, "indexstore_symbol_get_properties")
  LOAD(symbol_name, "indexstore_symbol_get_name")
  LOAD(symbol_usr, "indexstore_symbol_get_usr")
  root = argv[2];
  version = format_version();
  ref error = NULL;
  store = store_create(root, &error);
  if (store == NULL) {
    fprintf(stderr, "%s\n", error_text(error));
    return 3;
  }
  setvbuf(stdout, NULL, _IOFBF, 1 << 16);
  units_apply(store, 1, NULL, unit);
  printf("[\"E\",%u]\n", version);
  fflush(stdout);
  char *line = NULL;
  size_t size = 0;
  ssize_t n;
  while ((n = getdelim(&line, &size, '\0', stdin)) > 0) {
    orphaned();
    record(line);
  }
  fflush(stdout);
  return 0;
}
