/**
 * 测试用的 RootDb 构造助手。
 *
 * 为什么需要它：PG-only 之后 `RootDb` 的第一个参数是**连接串**，而测试里还有
 * 39 处按 SQLite 时代写成的 `new RootDb(tmpdir 下的某个路径)`。逐个改成手拼连接串
 * 会让「路径 → schema」这条规则散落 39 份，任一漏掉就是 `ENOENT .s.PGSQL.5432`
 * （实测：bitemporal 22 项失败全是这一个形态）。
 *
 * 所以规则只在**这里**写一次：
 *   · 连接串来自 FD_MEMORY_PG_URL（未设置就跳过——判不出不是通过）
 *   · schema 名由「传入的 path」派生，保证每个用例一个独立 schema
 *     （也就是原来「每个用例一个 sqlite 文件」的隔离强度）
 */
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
 * 以「伪路径」造一个 RootDb：路径只用来派生 schema 名，不再是文件。
 * 与 SQLite 时代 `new RootDb(path)` 的调用形态一一对应。
 */
export function rootDbFor(pseudoPath: string): RootDb {
  // 用完整路径派生（同目录不同用例 = 不同 schema），并加随机尾段避免重跑撞车。
  const schema = safeSchemaName(
    `${pseudoPath.replace(/[^a-zA-Z0-9]+/g, "_")}_${Math.random().toString(36).slice(2, 8)}`,
  );
  return new RootDb(pgUrl(), { schema });
}
