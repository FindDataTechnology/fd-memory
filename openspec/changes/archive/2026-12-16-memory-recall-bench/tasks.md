# memory-recall-bench — Tasks

## 1. 实现

- [x] 1.1 基准生成器 + 四阶段执行器 + 三项分数输出。
  > 判据：干净跑 rc=0、三分数齐全且在 [0,1]；同一语料两次跑分数一致（确定性）。
  > 验证：`npm run build && node --test dist/test/memory-bench.test.js` → 7/7 pass（双跑逐问返回行
  > 全等、隔进程输出逐字节相同、源码无 Date.now/Math.random、打分器对更差返回集会降分）。
  > CLI：`npm run bench:memory` → rc=0，scores {recall_at_k:1, temporal_accuracy:1, noise_rate:0.25}，20 问。

- [ ] 1.2 基线比对 + --poison 自证。
  > 判据：poison 使 temporal_accuracy 下降且 rc=1 点名；基线劣化 2pp 触发红。

## 2. 验收

- [ ] 2.1 review + strict validate。
