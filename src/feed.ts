import { createHash } from "node:crypto";

// ── FeedSlice 类型定义 ───────────────────────────────────────────────────
//
// 切片只收窄、不放大：有效视野 = feed.slice ∩ 该令牌本来能看的
// - layers: 读哪些层（memory / distill / …），缺省 ["memory", "distill"]
// - types: 读哪些 page.type（session / note / …），缺省不限
// - projects: 读哪些 project，缺省不限
// - min_tier: 最低可见 tier（stable / draft），缺省 "stable"
// - budget: 单次读取 token 预算，缺省无限
// - filter: 结构化过滤器（key/value 前缀/精确/范围），缺省 {}
//
// 未知键会在 normalizeSlice 时被点名报错，防止拼写错误静默失效。

export interface FeedSlice {
  layers?: string[];
  types?: string[];
  projects?: string[];
  min_tier?: "stable" | "draft";
  budget?: number;
  filter?: Record<string, unknown>;
}

export interface NormalizedFeedSlice {
  layers: string[];
  types: string[];
  projects: string[];
  min_tier: "stable" | "draft";
  budget: number | null;
  filter: Record<string, unknown>;
}

export interface SliceIntersectResult {
  ok: true;
  effective: NormalizedFeedSlice;
}
export interface SliceIntersectWiden {
  ok: false;
  widen: string[]; // 请求中超出切片的字段名
}
export type SliceIntersect = SliceIntersectResult | SliceIntersectWiden;

// 允许的层名集合（防拼写错误）
const ALLOWED_LAYERS = new Set(["memory", "distill", "handoff"]);
// 允许的 tier 值
const ALLOWED_TIERS = new Set(["stable", "draft"] as const);

// 错误类：normalizeSlice 报错用
export class FeedSliceError extends Error {
  constructor(message: string, public readonly field: string) {
    super(message);
    this.name = "FeedSliceError";
  }
}

/**
 * 规范化切片：键集闭合、未知键点名、越界拒绝、缺省值填充。
 * - 未知顶层键 → 抛错并点名
 * - min_tier 低于下限（stable）被拒
 * - budget 必须为正整数
 * - layers/types/projects 去重、过滤空串
 */
export function normalizeSlice(raw: FeedSlice): NormalizedFeedSlice {
  const allowedKeys = new Set(["layers", "types", "projects", "min_tier", "budget", "filter"]);
  for (const k of Object.keys(raw)) {
    if (!allowedKeys.has(k)) {
      throw new FeedSliceError(`未知切片键: ${k}`, k);
    }
  }

  // layers：过滤空串、去重、验证允许值
  const layers = (raw.layers ?? ["memory", "distill"])
    .filter((s): s is string => typeof s === "string" && s.trim() !== "")
    .map((s) => s.trim());
  for (const l of layers) {
    if (!ALLOWED_LAYERS.has(l)) {
      throw new FeedSliceError(`未知层: ${l}（允许: ${[...ALLOWED_LAYERS].join(", ")})`, "layers");
    }
  }
  const uniqLayers = [...new Set(layers)];

  // types：去重、过滤空串
  const types = [...new Set(
    (raw.types ?? [])
      .filter((s): s is string => typeof s === "string" && s.trim() !== "")
      .map((s) => s.trim())
  )];

  // projects：去重、过滤空串
  const projects = [...new Set(
    (raw.projects ?? [])
      .filter((s): s is string => typeof s === "string" && s.trim() !== "")
      .map((s) => s.trim())
  )];

  // min_tier：缺省 stable，只接受 stable/draft
  const min_tier = (raw.min_tier ?? "stable") as "stable" | "draft";
  if (!ALLOWED_TIERS.has(min_tier)) {
    throw new FeedSliceError(`非法 min_tier: ${min_tier}（允许: stable, draft）`, "min_tier");
  }

  // budget：缺省 null（无限），必须为正整数
  let budget: number | null = null;
  if (raw.budget !== undefined && raw.budget !== null) {
    const n = Number(raw.budget);
    if (!Number.isInteger(n) || n <= 0) {
      throw new FeedSliceError("budget 必须为正整数", "budget");
    }
    budget = n;
  }

  // filter：任意结构，缺省空对象
  const filter = raw.filter ?? {};

  return { layers: uniqLayers, types, projects, min_tier, budget, filter };
}

/**
 * 计算切片的 sha256 hash（规范化 JSON，键序不敏感）。
 * 用于响应回显与审计。
 */
export function sliceHash(slice: NormalizedFeedSlice): string {
  // 为保证键序一致，手动按固定顺序序列化
  const canonical = JSON.stringify({
    layers: slice.layers,
    types: slice.types,
    projects: slice.projects,
    min_tier: slice.min_tier,
    budget: slice.budget,
    filter: slice.filter,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * 将 FeedSlice 转换为 PageFilter 兼容的结构（供 db.ts 读取层使用）。
 * - layers → 合并到 types（"memory"+"distill" 映射为类型前缀，此处简化为透传 types）
 * - min_tier → min_tier（downstream SQL 过滤 tier >= min_tier）
 * - filter → 透传
 * - budget → 单次读取上限（在应用层执行，不写入 SQL）
 */
export function sliceToFilter(slice: NormalizedFeedSlice): {
  types?: string[];
  min_tier?: "stable" | "draft" | "canonical";
  projects?: string[];
  filter?: Record<string, unknown>;
  budget?: number;
} {
  return {
    types: slice.types.length > 0 ? slice.types : undefined,
    min_tier: slice.min_tier,
    projects: slice.projects.length > 0 ? slice.projects : undefined,
    filter: Object.keys(slice.filter).length > 0 ? slice.filter : undefined,
    budget: slice.budget ?? undefined,
  };
}

/**
 * 求交：将请求参数与切片合并，返回有效视野或需要放宽的字段。
 * - 请求字段如果在切片外 → widen 包含该字段名
 * - 请求字段如果在切片内 → 取 min(request, slice)
 * - 请求未提供 → 使用切片缺省
 */
export function intersectRequest(slice: NormalizedFeedSlice, req: {
  layers?: string[];
  types?: string[];
  projects?: string[];
  min_tier?: "stable" | "draft";
  budget?: number;
}): SliceIntersect {
  const widen: string[] = [];

  // layers：请求层必须在切片层内
  if (req.layers) {
    for (const l of req.layers) {
      if (!slice.layers.includes(l)) widen.push("layers");
    }
  }

  // types：请求类型必须在切片类型内（切片为空则不限）
  if (req.types && slice.types.length > 0) {
    for (const t of req.types) {
      if (!slice.types.includes(t)) widen.push("types");
    }
  }

  // projects：请求项目必须在切片项目内（切片为空则不限）
  if (req.projects && slice.projects.length > 0) {
    for (const p of req.projects) {
      if (!slice.projects.includes(p)) widen.push("projects");
    }
  }

  // min_tier：请求 tier 低于切片 tier → widen
  if (req.min_tier) {
    const order = { stable: 0, draft: 1 } as const;
    if (order[req.min_tier] > order[slice.min_tier]) widen.push("min_tier");
  }

  // budget：请求预算超过切片预算 → 静默 clamp 到切片上限（不视为 widen）
  // 设计注记：budget 是上限，求交取 min 符合最小权限原则；不拒绝请求，避免调用侧需预知切片上限。

  if (widen.length > 0) {
    return { ok: false, widen };
  }

  // 构建有效视野：取请求与切片的交集（更严格者胜）
  const effectiveLayers = req.layers ?? slice.layers;
  const effectiveTypes = slice.types.length > 0
    ? (req.types ?? []).filter((t) => slice.types.includes(t))
    : (req.types ?? slice.types);
  const effectiveProjects = slice.projects.length > 0
    ? (req.projects ?? []).filter((p) => slice.projects.includes(p))
    : (req.projects ?? slice.projects);
  const effectiveMinTier = req.min_tier ?? slice.min_tier;
  const effectiveBudget = slice.budget !== null
    ? (req.budget !== undefined ? Math.min(req.budget, slice.budget) : slice.budget)
    : req.budget ?? null;

  return {
    ok: true,
    effective: {
      layers: effectiveLayers,
      types: effectiveTypes,
      projects: effectiveProjects,
      min_tier: effectiveMinTier,
      budget: effectiveBudget,
      filter: slice.filter,
    },
  };
}
