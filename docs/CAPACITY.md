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
| `FD_MEMORY_OBSERVE_FLUSH_MS` | `250` | 合并页的延迟写回去抖（窗口内后续事件缓冲后合并写，减少写次数）。 |
| `FD_MEMORY_OBSERVE_RETENTION_DAYS` | `30` | 保留窗口（天）。早于窗口的 observation 页进入淘汰候选。 |
| `FD_MEMORY_OBSERVE_MAX_PAGES` | `20000` | 每 project 的 observation 页数上限；超限时从最旧页开始淘汰。 |
| `FD_MEMORY_ARCHIVE_DIR` | `~/.fd-memory-archive` | 冷归档根目录（超窗页移到这里，而非删除）。 |
| `FD_MEMORY_RETENTION_INTERVAL_MS` | `21600000`（6h） | 服务内保留淘汰的周期；`0` 关闭服务内淘汰。 |
| `FD_MEMORY_RETENTION_BATCH` | `200` | 服务内每轮每 root 最多淘汰的页数（把积压分摊到多轮）。 |
| `FD_MEMORY_SCALE_REFRESH_MS` | `15000` | `/healthz` 规模快照的后台刷新周期（dbstat 在 worker 里算）。 |
| `FD_MEMORY_MAX_DB_BYTES` | `2147483648`（2GB） | `storage-doctor` 的数据库体积阈值。 |
| `FD_MEMORY_MAX_FTS_BYTES` | `536870912`（512MB） | `storage-doctor` 的 FTS 体积阈值。 |
| `FD_MEMORY_PROVIDER_FAIL_THRESHOLD` | `5` | 蒸馏 provider 连续失败多少次后熔断。 |
| `FD_MEMORY_PROVIDER_FAIL_COOLDOWN_MS` | `300000` | 熔断冷却时间（之后半开、单探针重试）。 |
| `FD_MEMORY_WRITER_MODE` | `sync` | `/healthz` 报告的写者模式标签。 |

`FD_MEMORY_DATA`（数据目录）、`FD_MEMORY_PORT`（默认 49375）、`FD_MEMORY_PEPPER`
（token 散列 pepper）见 `docs/DEPLOYMENT.md`。

## 保留与归档语义

- **窗口与上限取先到者**：任一被满足即产生淘汰候选。
- **蒸馏游标门（按游标位置，不按时间）**：一个 project 只有在蒸馏已消费完它的材料时才可淘汰——
  即 `observations` 表的最大 rowid ≤ `obs_cursor`、notes 的最新 `updated_at` ≤ `note_cursor`、
  handoffs 的最新 `created_at` ≤ `handoff_cursor`。任一游标落后于其流的水位即视为「仍有未蒸馏材料」，
  **该 project 一律不淘汰**。绝不使用 `distill_state.updated_at`：它在每次 upsert（含失败/预算停/
  tag/promotion）都会刷新，曾导致一次失败的蒸馏被误判成「已消费」而误归档未蒸馏数据。失败的运行
  不推进任何游标，因此 pending 保持为真、淘汰被挡住——这正是数据安全所需的语义。
- **冷归档**：被淘汰页从 wiki 移到 `<FD_MEMORY_ARCHIVE_DIR>/<rootKey>/<YYYY-MM-DD>/<原相对路径>`，
  原字节完整保留，可人工还原。
- **压缩摘要页**：每个 `(project, 日期)` 留一个 `type: observation_summary` 的页
  （`<project>/observations/_summary/_summary-<date>.md`），列出当天被归档页的标题与
  归档路径，召回仍能命中该时段的结论。
- **谁在淘汰**：服务内有一个保留定时器（默认每 6h，批量 `FD_MEMORY_RETENTION_BATCH`），
  以服务自身为单写者运行，所以无需额外取锁；`storage-doctor prune --apply` 是**服务停止时**
  的兜底路径，它必须取得同一单写锁，服务在跑时会 `exit 0` 跳过并说明由服务内定时器负责。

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

本机用 launchd 每 6 小时跑 `scripts/storage-health-cron.sh`（`storage-doctor` 检查 + `prune --apply`
兜底），失败写日志供告警读取：`docs/launchd/com.finddata.yongyi-storage-doctor.plist`
（`plutil -lint` 校验）。上产到集群时应按 `closed-loop-must-have-probe-and-reader` 在
`fd-infra-deploy/tools/chain-probes.json` 登记存储健康探针与每日读者（当前登记为
`probe_only`：本机 launchd reader 已就位，集群 CronJob reader 未部署）。

## 健康面的阻塞上界

`/healthz` 不在请求路径上做数据库工作：`db_bytes` / `fts_bytes` / `pages_by_type` 由服务在
后台定时（`FD_MEMORY_SCALE_REFRESH_MS`）用 worker_thread 计算并缓存，`/healthz` 只读缓存
（O(1)）。FTS 迁移只发生在启动期（`SCHEMA_VERSION` 升级或开库自愈时），不进请求路径；
实测重建约 0.36ms/页（10,000 页 3.6s），启动阻塞可接受且可预期。
