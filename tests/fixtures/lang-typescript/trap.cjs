// 经 NODE_OPTIONS 被加载时留下标记（LANG-2）。
require('node:fs').writeFileSync(require('node:path').join(__dirname, 'TRAP-node-options'), '');
