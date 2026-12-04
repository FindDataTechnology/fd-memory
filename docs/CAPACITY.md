# 容量与保留（Capacity & retention）

本文说明永忆如何**把观测页增长关在有界范围**、超窗页去了哪里、如何还原，以及如何用
`storage-doctor` 机检存储不变量。

## 为什么会需要它（2026-12-04 事故）

`/observe` 曾对每个 hook 事件落一个 observation 页，且全仓没有保留窗口或上限：单个
owner 根堆到 **168,790** 个 observation 页，trigram FTS 索引 478MB。`node:sqlite` 的
同步写在事件循环上做 FTS 合并，一次页写入的提交可阻塞数分钟，`/mcp` 5s 握手超时。

本版本从三处收口：

1. **写侧合并**：同一 `(root, project, event type)` 在一个短窗口内的事件合并进一个页
   （页内按事件分条），幂等键仍各自指向它落到的那个页。
2. **保留窗口 + 页数上限**：每 project 超过任一上界即淘汰；淘汰前必须已过蒸馏游标。
3. **FTS 外部内容表**：`pages_fts` 以 `pages` 为内容表，改页用 FTS5 `'delete'`
   点删（O(log n)），重建显式带 `rowid`。

## 环境变量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `FD_MEMORY_OBSERVE_COALESCE_MS` | `5000` | 合并窗口毫秒数；`0` 关闭合并（每事件一页）。 |
| `FD_MEMORY_OBSERVE_RETENTION_DAYS` | `30` | 保留窗口（天）。早于窗口的 observation 页进入淘汰候选。 |
| `FD_MEMORY_OBSERVE_MAX_PAGES` | `20000` | 每 project 的 observation 页数上限；超限时从最旧页开始淘汰。 |
| `FD_MEMORY_ARCHIVE_DIR` | `~/.fd-memory-archive` | 冷归档根目录（超窗页移到这里，而非删除）。 |
| `FD_MEMORY_MAX_DB_BYTES` | `2147483648`（2GB） | `storage-doctor` 的数据库体积阈值。 |
| `FD_MEMORY_MAX_FTS_BYTES` | `536870912`（512MB） | `storage-doctor` 的 FTS 体积阈值。 |
| `FD_MEMORY_PROVIDER_FAIL_THRESHOLD` | `5` | 蒸馏 provider 连续失败多少次后熔断。 |
| `FD_MEMORY_PROVIDER_FAIL_COOLDOWN_MS` | `300000` | 熔断冷却时间（之后半开重试）。 |
| `FD_MEMORY_WRITER_MODE` | `sync` | `/healthz` 报告的写者模式标签。 |

`FD_MEMORY_DATA`（数据目录）、`FD_MEMORY_PORT`（默认 49375）、`FD_MEMORY_PEPPER`
（token 散列 pepper）见 `docs/DEPLOYMENT.md`。

## 保留与归档语义

- **窗口与上限取先到者**：任一被满足即产生淘汰候选。
- **蒸馏游标门**：一个 observation 页只有在 `distill_state.updated_at >= 页.updated_at`
  时才可淘汰。**游标未推进 = 0 淘汰**——尚未蒸馏的知识不会被丢。
- **冷归档**：被淘汰页从 wiki 移到 `<FD_MEMORY_ARCHIVE_DIR>/<rootKey>/<YYYY-MM-DD>/<原相对路径>`，
  原字节完整保留，可人工还原。
- **压缩摘要页**：每个 `(project, 日期)` 留一个 `type: observation_summary` 的页
  （`<project>/observations/_summary/_summary-<date>.md`），列出当天被归档页的标题与
  归档路径，召回仍能命中该时段的结论。

## 命令

```bash
# 检查不变量（违例非零退出）：单实例 / FTS rowid 对齐 / 保留生效 / 体积阈值
yongyi storage-doctor [--root <rootKey>]

# 淘汰（默认 dry-run；--apply 才真正归档）
yongyi storage-doctor prune [--dry-run|--apply] [--root <rootKey>]
```

不变量与判据：

- **单实例**：`.lock` 指向的 PID 仍存活（或没有实例在跑）。
- **FTS 对齐**：`pages_fts_docsize` 的行数 == `pages` 行数，且每个索引行都能 join 到
  一个 pages 行（外部内容表的全表扫描会读内容表，只有 docsize 才能发现"有页无索引"）。
- **保留生效**：没有"已过窗口、已被蒸馏消费、却尚未归档"的 observation 页。
- **体积**：`db_bytes` / `fts_bytes` 低于阈值。

## 定时读者

本机建议用 launchd 每 6 小时跑一次检查，失败写日志供告警读取：
`docs/launchd/com.finddata.yongyi-storage-doctor.plist`（`plutil -lint` 校验）。
上产到集群时应按 `closed-loop-must-have-probe-and-reader` 在探针清单登记存储健康探针与
每日读者。
