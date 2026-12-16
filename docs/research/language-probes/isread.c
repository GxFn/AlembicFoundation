/* 最小 libIndexStore 读取器。Xcode 只带 dylib 不带头文件，这里手写所需声明（ABI 见 llvm-project indexstore.h）。
   输出：U 行=编译单元（主文件、模块、目标、时间）；O 行=出现（文件、行、列、角色、符号种类、语言、名称、USR、关系）。 */
#include <stdio.h>
#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>
typedef void *ix_err; typedef void *ix_store; typedef void *ix_unit; typedef void *ix_dep;
typedef void *ix_rec; typedef void *ix_occ; typedef void *ix_sym; typedef void *ix_rel;
typedef struct { const char *data; size_t length; } ix_str;
extern ix_store indexstore_store_create(const char *, ix_err *);
extern const char *indexstore_error_get_description(ix_err);
extern bool indexstore_store_units_apply_f(ix_store, unsigned, void *, bool (*)(void *, ix_str));
extern ix_unit indexstore_unit_reader_create(ix_store, const char *, ix_err *);
extern void indexstore_unit_reader_dispose(ix_unit);
extern ix_str indexstore_unit_reader_get_main_file(ix_unit);
extern ix_str indexstore_unit_reader_get_module_name(ix_unit);
extern ix_str indexstore_unit_reader_get_target(ix_unit);
extern void indexstore_unit_reader_get_modification_time(ix_unit, int64_t *, int64_t *);
extern bool indexstore_unit_reader_dependencies_apply_f(ix_unit, void *, bool (*)(void *, ix_dep));
extern int indexstore_unit_dependency_get_kind(ix_dep);
extern ix_str indexstore_unit_dependency_get_filepath(ix_dep);
extern ix_str indexstore_unit_dependency_get_name(ix_dep);
extern bool indexstore_unit_dependency_is_system(ix_dep);
extern ix_rec indexstore_record_reader_create(ix_store, const char *, ix_err *);
extern void indexstore_record_reader_dispose(ix_rec);
extern bool indexstore_record_reader_occurrences_apply_f(ix_rec, void *, bool (*)(void *, ix_occ));
extern ix_sym indexstore_occurrence_get_symbol(ix_occ);
extern uint64_t indexstore_occurrence_get_roles(ix_occ);
extern void indexstore_occurrence_get_line_col(ix_occ, unsigned *, unsigned *);
extern bool indexstore_occurrence_relations_apply_f(ix_occ, void *, bool (*)(void *, ix_rel));
extern ix_sym indexstore_symbol_relation_get_symbol(ix_rel);
extern uint64_t indexstore_symbol_relation_get_roles(ix_rel);
extern int indexstore_symbol_get_kind(ix_sym);
extern int indexstore_symbol_get_language(ix_sym);
extern ix_str indexstore_symbol_get_name(ix_sym);
extern ix_str indexstore_symbol_get_usr(ix_sym);
static ix_store st; static char rec_buf[4096]; static const char *cur_file;
#define S(x) (int)(x).length, (x).data
static bool rel(void *c, ix_rel r) { ix_sym s = indexstore_symbol_relation_get_symbol(r);
  printf("\t%llu|%.*s|%.*s", (unsigned long long)indexstore_symbol_relation_get_roles(r), S(indexstore_symbol_get_name(s)), S(indexstore_symbol_get_usr(s))); return true; }
static bool occ(void *c, ix_occ o) { unsigned l = 0, col = 0; ix_sym s = indexstore_occurrence_get_symbol(o);
  indexstore_occurrence_get_line_col(o, &l, &col);
  printf("O\t%s\t%u\t%u\t%llu\t%d\t%d\t%.*s\t%.*s", cur_file, l, col, (unsigned long long)indexstore_occurrence_get_roles(o),
    indexstore_symbol_get_kind(s), indexstore_symbol_get_language(s), S(indexstore_symbol_get_name(s)), S(indexstore_symbol_get_usr(s)));
  indexstore_occurrence_relations_apply_f(o, NULL, rel); putchar('\n'); return true; }
static bool dep(void *c, ix_dep d) {
  if (indexstore_unit_dependency_get_kind(d) != 2 || indexstore_unit_dependency_is_system(d)) return true; /* 2 = record */
  ix_str n = indexstore_unit_dependency_get_name(d), f = indexstore_unit_dependency_get_filepath(d);
  char file[4096]; snprintf(rec_buf, sizeof rec_buf, "%.*s", S(n)); snprintf(file, sizeof file, "%.*s", S(f)); cur_file = file;
  ix_err e = NULL; ix_rec r = indexstore_record_reader_create(st, rec_buf, &e);
  if (!r) { printf("E\trecord\t%s\t%s\n", rec_buf, indexstore_error_get_description(e)); return true; }
  indexstore_record_reader_occurrences_apply_f(r, NULL, occ); indexstore_record_reader_dispose(r); return true; }
static bool unit(void *c, ix_str name) { char nb[4096]; snprintf(nb, sizeof nb, "%.*s", S(name));
  ix_err e = NULL; ix_unit u = indexstore_unit_reader_create(st, nb, &e);
  if (!u) { printf("E\tunit\t%s\t%s\n", nb, indexstore_error_get_description(e)); return true; }
  int64_t sec = 0, ns = 0; indexstore_unit_reader_get_modification_time(u, &sec, &ns);
  printf("U\t%s\t%.*s\t%.*s\t%.*s\t%lld\n", nb, S(indexstore_unit_reader_get_main_file(u)), S(indexstore_unit_reader_get_module_name(u)), S(indexstore_unit_reader_get_target(u)), (long long)sec);
  indexstore_unit_reader_dependencies_apply_f(u, NULL, dep); indexstore_unit_reader_dispose(u); return true; }
int main(int argc, char **argv) { ix_err e = NULL; st = indexstore_store_create(argv[1], &e);
  if (!st) { fprintf(stderr, "%s\n", indexstore_error_get_description(e)); return 2; }
  indexstore_store_units_apply_f(st, 1, NULL, unit); return 0; }
