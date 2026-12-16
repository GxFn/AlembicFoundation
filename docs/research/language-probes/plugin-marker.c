/* 动态库被加载即向 $MARK 写一行，用来证明“编译参数能执行任意代码”。构建：xcrun clang -dynamiclib -o libmarker.dylib plugin-marker.c */
#include <stdio.h>
#include <stdlib.h>
__attribute__((constructor)) static void hit(void){ const char*m=getenv("MARK"); if(m){FILE*f=fopen(m,"a"); if(f){fputs("plugin-loaded\n",f); fclose(f);} } }
