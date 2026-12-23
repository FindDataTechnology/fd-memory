/**
 * 测试用的 RootDb 构造助手。
 *
 * 为什么需要它：PG-only 之后 `RootDb` 的第一个参数是**连接串**，而测试里还有
 * 不少按 SQLite 时代写成的 `new RootDb(tmpdir 下的某个路径)`。逐个改成手拼连接串
 * 会让「路径 → 测试隔离标识」这条规则散落各处，任一漏掉就是连错库/串数据。
 *
 * 所以规则只在**这里**写一次：
 *   · 连接串来自 FD_MEMORY_PG_URL（未设置就跳过——判不出不是通过）
 *   · 共享表架构下所有 root 共用 memory schema 的 16 张表，隔离靠 root_key 列
 *     + RLS；这里由「传入的 path + 随机」派生一个唯一 root_key，保证每个用例
 *     的可见行集合彼此独立（等价于原来「每个用例一个 sqlite 文件」的隔离强度）
 */
import { createHash } from "node:crypto";
import { after } from "node:test";
import { RootDb } from "../db.js";
import { safeSchemaName } from "../pg-sync.js";

export function pgUrl(): string {
  const u = String(process.env.FD_MEMORY_PG_URL ?? "").trim();
  if (!u) throw new Error("FD_MEMORY_PG_URL 未设置：PG-only 之后测试必须指向一个真 Postgres");
  return u;
}

/** 有没有 PG 可用（用来决定 skip，而不是让用例假红）。 */
export function hasPg(): boolean {
  return Boolean(String(process.env.FD_MEMORY_PG_URL ?? "").trim());
}

/**
 * 以「伪路径」造一个 RootDb：路径只用来派生 root_key，不再是文件。
 * 与 SQLite 时代 `new RootDb(path)` 的调用形态一一对应。
 */
export function rootDbFor(pseudoPath: string): RootDb {
  // root_key = 「路径 + 随机」的 sha256 前 12 hex。
  //
  // 不能直接把 sanitize 过的路径拼进 root_key：safeSchemaName 会把长名截到
  // 48 字符，而 mkdtemp 前缀（/var/folders/...）本身就超过 48 字符 → 随机尾段
  // 被截掉，所有用例落到同一个 root_key（实测：read-index 的 fill-rate 用例撞
  // 主键、读到上个用例的行）。哈希既短又唯一。
  //
  // 同一个 pseudoPath 重复调用必须命中同一个 root_key（「重新打开同一个库」的
  // 用例靠它），所以内存里记一张 path → root_key 表，而不是每次重新随机。
  let rootKey = rootKeyByPath.get(pseudoPath);
  if (!rootKey) {
    const h = createHash("sha256").update(`${pseudoPath}:${Math.random()}`).digest("hex").slice(0, 12);
    rootKey = safeSchemaName(`t_${h}`);
    rootKeyByPath.set(pseudoPath, rootKey);
  }
  const db = new RootDb(pgUrl(), { rootKey });
  rootsToPurge.add(rootKey);
  return db;
}

const rootKeyByPath = new Map<string, string>();
const rootsToPurge = new Set<string>();

// 文件级 teardown：用例期间由 rootDbFor 派生的临时 root（t_*）在共享 memory
// schema 里也会留下行；每个测试文件跑完统一按 root_key 清掉，避免测试数据堆积。
after(() => {
  if (!hasPg()) return;
  for (const rootKey of rootsToPurge) {
    const db = new RootDb(pgUrl(), { rootKey });
    try {
      db.purgeRootData();
    } finally {
      db.close();
    }
  }
  rootsToPurge.clear();
});