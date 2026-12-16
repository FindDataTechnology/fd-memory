# memory-recall-bench — Tasks

## 1. 实现

- [ ] 1.1 基准生成器 + 四阶段执行器 + 三项分数输出。
  > 判据：干净跑 rc=0、三分数齐全且在 [0,1]；同一语料两次跑分数一致（确定性）。

- [ ] 1.2 基线比对 + --poison 自证。
  > 判据：poison 使 temporal_accuracy 下降且 rc=1 点名；基线劣化 2pp 触发红。

## 2. 验收

- [ ] 2.1 review + strict validate。
