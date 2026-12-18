# Presets Guide

五个内置预设的适用场景与切换方式。

## 预设对比

| 维度 | agent-work | knowledge-curation | episodic-trace | graph-rag | vector-only |
|---|---|---|---|---|---|
| 定位 | 岗位日常工作 | 知识策展发布 | 会话复盘调试 | 复杂推理问答 | 边缘/离线轻量 |
| 存储 | sqlite-local | sqlite-shared | append-only-log | graph-db | vector-ann |
| 检索 | hybrid-fts-vector | structure-aware | bitemporal | graph-vector-hybrid | ann-only |
| 蒸馏 | auto-tiered | human-reviewed | off | entity-centric | off |
| 交接件 | standard | standard | standard | standard | standard |
| Feed | ephemeral-readonly | curated-slices | replay-slices | graph-snapshots | vector-snapshots |
| 可见性 | pack-scoped | public-capable | private-only | pack-scoped | private-only |
| 领域键 | task-context | instrument-party-case | session-trace | entity-relation | none |
| 知库类型 | 4 种 | 11 种全开 | 仅 Note | 4 种 | 仅 Note |
| 通知档案 | standard (inbox+ws) | curator (inbox+email+mm) | realtime (inbox+ws+sse) | operator (inbox+webhook) | silent (inbox) |

> 说明：当前实现中，五个预设的所有插件实现都由同一组内置类按别名提供（如 `storage:graph-db` 内部分派到 SQLite 存储）。差异首先落在**知库策略、通知档案、蒸留行为**上；专用的向量/图存储实现属于 P2 扩展，替换时只需注册新插件并在预设别名表换名，不改调用方。

## 选择决策树

```
需要完整知识发布流程（公开/审核/新鲜度）？ → knowledge-curation
需要完整会话复盘（时间旅行/因果链）？      → episodic-trace
需要复杂推理（实体关系/多跳）？             → graph-rag
边缘/移动/离线/极简资源？                   → vector-only
其余（标准 Agent 日常工作）                 → agent-work
```

## 切换方式

```bash
# 方式 1：环境变量（启动生效）
export FD_MEMORY_MODE=knowledge-curation
yongyi serve

# 方式 2：CLI（运行时热切换，5s 内完成，失败自动回滚旧预设）
yongyi preset list
yongyi preset get --id knowledge-curation
yongyi preset set knowledge-curation

# 方式 3：潮汐岗位配置（派发时自动）
# fleet-packs/tide/tide-coding-roles/memory-scopes.json:
#   "memoryMode": "knowledge-curation"
```

## 常见问题

| 问题 | 答案 |
|---|---|
| 切换预设会丢数据吗？ | 不会。存储真源（Markdown/JSONL）不变，切换的是插件栈与策略。 |
| 能混用两个预设的插件吗？ | 预设是原子整体；要定制就注册新插件并以新预设定名。 |
| 知库类型不在白名单？ | 切到允许该类型的预设，或改 Pack 的 `memoryPreset.allowedModes`。 |
| 切换失败怎么办？ | `switch()` 在 healthCheck 失败时回滚并抛错；原预设继续服务。 |
