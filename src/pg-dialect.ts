/**
 * SQLite 方言 → Postgres 方言。
 *
 * 为什么需要这一层：`RootDb` 有 139 处 `prepare()`、627 个 `?` 占位符，全部按
 * SQLite 写（`?`、`instr()`、`fts5 MATCH`、`INSERT OR IGNORE`、`PRAGMA`、
 * `sqlite_master`）。逐处手改等于重写整个数据层，而每漏一处就是一个只在生产
 * 才炸的语法错误。
 *
 * 这个转换器只做**语法**转换——数据的家在 PG，没有第二份 SQLite 真源。
 * 判据：转换后的 SQL 能在真 PG 上跑出与 SQLite 相同的结果（见
 * src/test/pg-dialect.test.ts，跑在真 PG17 上）。
 *
 * 刻意**不**做的事：猜测语义。遇到不认识的构造时抛错而不是静默放过——一个
 * 被吞掉的 SQLite 语法在 PG 上会变成语法错误，而那正是我们想早发现的。
 */

/** `?` → `$1, $2, ...`（按出现顺序）。跳过字符串字面量里的 `?`。 */
export function positionalToNumbered(sql: string): string {
  let out = "";
  let n = 0;
  let i = 0;
  let quote: string | null = null;
  while (i < sql.length) {
    const ch = sql[i];
    if (quote === null && (ch === "'" || ch === '"')) {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        if (sql[i + 1] === quote) {
          out += ch + ch;
          i += 2;
          continue;
        }
        quote = null;
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === "?") {
      n += 1;
      out += `$${n}`;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * 从 `start` 处的左括号开始，找到配对的右括号下标（考虑嵌套与字符串）。
 * 找不到返回 -1。`instr(...)` 的参数里常套着 `lower(...)`，所以必须数括号深度
 * ——早先的 `[^,()]+` 正则会停在 `lower(` 处，把 `instr(lower(body), lower(?))`
 * 整个漏掉（实测：PG 报 `function instr(text, text) does not exist`）。
 */
function matchingParen(sql: string, start: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < sql.length; i++) {
    const ch = sql[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 在顶层（深度 0）按逗号切分参数。 */
function splitArgs(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote !== null) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** `instr(haystack, needle)` → `position(needle in haystack)`（参数顺序相反）。 */
function rewriteInstr(sql: string): string {
  const re = /\binstr\s*\(/gi;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = matchingParen(sql, open);
    if (close < 0) return sql; // 括号不配对：交回原文，让 PG 报语法错
    const args = splitArgs(sql.slice(open + 1, close));
    if (args.length !== 2) return sql;
    out += sql.slice(last, m.index) + `position(${args[1]} in ${args[0]})`;
    last = close + 1;
    re.lastIndex = close + 1;
  }
  return out + sql.slice(last);
}

/** 逐条替换：每项都是「SQLite 写法 → PG 写法」，带注释说明为什么。 */
const REWRITES: Array<[RegExp, string, string]> = [
  // INSERT OR IGNORE → INSERT（冲突处理由调用点的 ON CONFLICT DO NOTHING 承担）
  [/\binsert\s+or\s+ignore\s+into\b/gi, "INSERT INTO", "INSERT OR IGNORE → INSERT"],
  [/\binsert\s+or\s+replace\s+into\b/gi, "INSERT INTO", "INSERT OR REPLACE → INSERT"],
  [/\bglob\b/gi, "LIKE", "GLOB → LIKE"],
];

/** 标量 `max(a, b)` / `min(a, b)` → `GREATEST` / `LEAST`（PG 的 max/min 只有聚合形态）。
 *
 * 只能用括号匹配而不是正则：真实调用是 `max(1, instr(lower(body), lower(?)) - 40)`，
 * 参数里套着两层括号，`[^(),]+` 类正则会停在 `instr(` 处漏掉整处（实测 PG 报
 * `function max(integer, integer) does not exist`）。
 * 只改**恰有两个参数**的调用：单参数的 `max(x)` 是聚合，必须原样留给 PG。
 */
function rewriteScalarMinMax(sql: string): string {
  const re = /\b(max|min)\s*\(/gi;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    const fn = m[1].toLowerCase();
    const open = m.index + m[0].length - 1;
    const close = matchingParen(sql, open);
    if (close < 0) return sql;
    const args = splitArgs(sql.slice(open + 1, close));
    if (args.length !== 2) {
      // 单参数 = 聚合函数，原样保留（跳过这次替换，继续往后找）
      out += sql.slice(last, close + 1);
      last = close + 1;
      re.lastIndex = close + 1;
      continue;
    }
    out += sql.slice(last, m.index) + `${fn === "max" ? "GREATEST" : "LEAST"}(${args[0]}, ${args[1]})`;
    last = close + 1;
    re.lastIndex = close + 1;
  }
  return out + sql.slice(last);
}

export function rewriteDialect(sql: string): string {
  // 顺序重要：instr / min-max 都要在 `?` 还是 `?` 的时候切分参数（占位符变成
  // `$1` 后仍是合法实参，但先做更容易推理）。
  let out = rewriteInstr(sql);
  out = rewriteScalarMinMax(out);
  for (const [re, to] of REWRITES) out = out.replace(re, to);
  return positionalToNumbered(out);
}

/** 这条 SQL 是否属于「PG 上没有对应物、必须由调用点特殊处理」的类别。 */
export function unsupportedInPg(sql: string): string | null {
  const s = sql.trim().toLowerCase();
  if (s.startsWith("pragma")) return "PRAGMA 在 PG 上无对应物（journal_mode/busy_timeout 由连接参数负责）";
  if (/sqlite_master|sqlite_schema/.test(s)) return "sqlite_master 无对应物（PG 用 information_schema / pg_catalog）";
  if (/\bfts5\b|pages_fts\s+match/.test(s)) return "fts5 MATCH 无对应物（PG 用 pg_trgm 的 ILIKE）";
  if (/\bautoincrement\b/.test(s)) return "AUTOINCREMENT 无对应物（PG 用 IDENTITY）";
  return null;
}
