# tasks

- [x] 1.1 检索切片脚本 + 内嵌小样本测试（不联网）+ report 形状。
  验证：`npx tsc -p tsconfig.json && node --test dist/test/longmemeval-retrieval.test.js` → 3 pass / 0 fail；
  红绿对照：把 query 面换回整句单短语后该测试 1 fail（旧面在真实子集上 recall@5=0.002）；
  真数据跑：`node scripts/longmemeval-retrieval.mjs --data-dir <含 longmemeval_oracle.json 的目录> --out bench/longmemeval-report.json`
  → questions=500 recall@5=0.9980 recall@10=0.9980 MRR=0.9980（`store_is_only_evidence=1`，report 自述为上界口径）；
  负例：同命令加 `--empty-index` → recall@5/10=0、MRR=0，rc=0。
- [ ] 2.1 verify：真 LongMemEval oracle 子集 ≥500 问 + 空库负例 recall=0。
  （env-gated：需在 verify 卡的环境跑；1.1 的真数据跑已在本机产出 500 问 report，空库负例亦已实测 0。）
