import { createHash } from "node:crypto";

// ── FeedSlice 类型定义 ───────────────────────────────────────────────────
//
// 切片只收窄、不放大：有效视野 = feed.slice ∩ 该令牌本来能看的
// 键集与 spec 一致（yongyi-memory-feed「切片键集闭合且每个键有消费方」）：
// - layers: L1 / L2 的子集，缺省两页都读（映射到既有 layer→types）
// - min_tier: 最低可见 tier（draft / stable / canonical），缺省 "stable"
// - projects: 读哪些 project，缺省不限
// - k: 召回条数，缺省不限
// - budget: 渲染 token 预算，缺省与产品侧知识画像一致（1200）
// - filter: 结构化过滤器（与既有 PageFilter 同一词表）
//
// 未知键会在 normalizeSlice 时被点名报错，防止拼写错误静默失效。

export type FeedLayer = "L1" | "L2";
export type FeedTier = "draft" | "stable" | "canonical";

export interface FeedSlice {
  layers?: FeedLayer[];
  min_tier?: FeedTier;
  projects?: string[];
  k?: number;
  budget?: number;
  filter?: Record<string, unknown>;
}

export interface NormalizedFeedSlice {
  layers: FeedLayer[];
  min_tier: FeedTier;
  projects: string[];
  k: number | null;
  budget: number;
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

const ALLOWED_LAYERS = new Set<FeedLayer>(["L1", "L2"]);
const ALLOWED_TIERS = new Set<FeedTier>(["draft", "stable", "canonical"]);
// 与产品侧 knowledge-profile 的 budget 界一致：64 下限，2000 是 /digest 的服务端上限
export const FEED_BUDGET_MIN = 64;
export const FEED_BUDGET_MAX = 2000;
export const FEED_BUDGET_DEFAULT = 1200;
// /memory 的 limit 上界 200；/digest 自己再夹到 8
export const FEED_K_MIN = 1;
export const FEED_K_MAX = 200;

// L1/L2 → 既有 page.type 映射（与 http.ts / mcp.ts 的 layer 过滤同表）
function typesForLayers(layers: FeedLayer[]): string[] {
  const types: string[] = [];
  if (layers.includes("L1")) types.push("note", "handoff");
  if (layers.includes("L2")) types.push("fact", "experience", "reference");
  return types;
}

// 错误类：normalizeSlice 报错用
export class FeedSliceError extends Error {
  constructor(message: string, public readonly field: string) {
    super(message);
    this.name = "FeedSliceError";
  }
}

/**
 * 规范化切片：键集闭合、未知键点名、越界拒绝、缺省值填充。
 * 越界值被拒，不静默夹到边界——静默夹紧会让创建者以为自己拿到了声称的视野。
 */
export function normalizeSlice(raw: FeedSlice): NormalizedFeedSlice {
  const allowedKeys = new Set(["layers", "min_tier", "projects", "k", "budget", "filter"]);
  for (const k of Object.keys(raw)) {
    if (!allowedKeys.has(k)) {
      throw new FeedSliceError(`未知切片键: ${k}（已知: ${[...allowedKeys].join(", ")}）`, k);
    }
  }

  const rawLayers = raw.layers ?? ["L1", "L2"];
  if (!Array.isArray(rawLayers)) {
    throw new FeedSliceError("layers 必须是数组", "layers");
  }
  const layers: FeedLayer[] = [];
  for (const l of rawLayers) {
    if (!ALLOWED_LAYERS.has(l as FeedLayer)) {
      throw new FeedSliceError(`未知层: ${String(l)}（允许: L1, L2）`, "layers");
    }
    if (!layers.includes(l as FeedLayer)) layers.push(l as FeedLayer);
  }

  const min_tier = (raw.min_tier ?? "stable") as FeedTier;
  if (!ALLOWED_TIERS.has(min_tier)) {
    throw new FeedSliceError(`非法 min_tier: ${String(min_tier)}（允许: draft, stable, canonical）`, "min_tier");
  }

  if (raw.projects !== undefined && !Array.isArray(raw.projects)) {
    throw new FeedSliceError("projects 必须是数组", "projects");
  }
  const projects = [...new Set(
    (raw.projects ?? [])
      .filter((s): s is string => typeof s === "string" && s.trim() !== "")
      .map((s) => s.trim())
  )];

  let k: number | null = null;
  if (raw.k !== undefined && raw.k !== null) {
    const n = Number(raw.k);
    if (!Number.isInteger(n) || n < FEED_K_MIN || n > FEED_K_MAX) {
      throw new FeedSliceError(`k 必须是 ${FEED_K_MIN}..${FEED_K_MAX} 的整数`, "k");
    }
    k = n;
  }

  const budget = raw.budget === undefined || raw.budget === null ? FEED_BUDGET_DEFAULT : Number(raw.budget);
  if (!Number.isInteger(budget) || budget < FEED_BUDGET_MIN || budget > FEED_BUDGET_MAX) {
    throw new FeedSliceError(`budget 必须是 ${FEED_BUDGET_MIN}..${FEED_BUDGET_MAX} 的整数`, "budget");
  }

  const filter = raw.filter ?? {};

  return { layers, min_tier, projects, k, budget, filter };
}

/**
 * 计算切片的 sha256 hash（规范化 JSON，键序不敏感）。
 * 用于响应回显与审计。
 */
export function sliceHash(slice: NormalizedFeedSlice): string {
  const canonical = JSON.stringify({
    layers: slice.layers,
    min_tier: slice.min_tier,
    projects: slice.projects,
    k: slice.k,
    budget: slice.budget,
    filter: slice.filter,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * 将 FeedSlice 转换为 PageFilter 兼容的结构（供 db.ts / mcp.ts 读取层使用）。
 * - layers → 既有 layer→types 词表
 * - min_tier → min_tier（下游 SQL 过滤 tier）
 * - filter → metadata 过滤
 */
export function sliceToFilter(slice: NormalizedFeedSlice): {
  types?: string[];
  min_tier?: FeedTier;
  projects?: string[];
  filter?: Record<string, unknown>;
  budget?: number;
  k?: number;
} {
  const types = typesForLayers(slice.layers);
  return {
    types: types.length > 0 ? types : undefined,
    min_tier: slice.min_tier,
    projects: slice.projects.length > 0 ? slice.projects : undefined,
    filter: Object.keys(slice.filter).length > 0 ? slice.filter : undefined,
    budget: slice.budget,
    k: slice.k ?? undefined,
  };
}

const TIER_RANK: Record<FeedTier, number> = { draft: 0, stable: 1, canonical: 2 };

/**
 * 求交：将请求参数与切片合并，返回有效视野或需要放宽的字段。
 * - 请求比切片宽（更大 k/budget、切片外 projects/layers、更低 min_tier）→ widen 并指名
 * - 请求更窄 → 允许，按请求收窄
 * 不静默取最严：静默会让调用方误以为放宽成功。
 */
export function intersectRequest(slice: NormalizedFeedSlice, req: {
  layers?: FeedLayer[];
  projects?: string[];
  min_tier?: FeedTier;
  k?: number;
  budget?: number;
}): SliceIntersect {
  const widen: string[] = [];

  if (req.layers) {
    for (const l of req.layers) {
      if (!slice.layers.includes(l)) widen.push("layers");
    }
  }

  if (req.projects && slice.projects.length > 0) {
    for (const p of req.projects) {
      if (!slice.projects.includes(p)) widen.push("projects");
    }
  }

  if (req.min_tier && TIER_RANK[req.min_tier] < TIER_RANK[slice.min_tier]) widen.push("min_tier");

  if (req.k !== undefined && slice.k !== null && req.k > slice.k) widen.push("k");

  if (req.budget !== undefined && req.budget > slice.budget) widen.push("budget");

  if (widen.length > 0) {
    return { ok: false, widen: [...new Set(widen)] };
  }

  const effectiveLayers = req.layers ?? slice.layers;
  const effectiveProjects = slice.projects.length > 0
    ? (req.projects ?? slice.projects).filter((p) => slice.projects.includes(p))
    : (req.projects ?? slice.projects);
  const effectiveMinTier = req.min_tier && TIER_RANK[req.min_tier] > TIER_RANK[slice.min_tier]
    ? req.min_tier
    : slice.min_tier;
  const effectiveK = slice.k !== null
    ? (req.k !== undefined ? Math.min(req.k, slice.k) : slice.k)
    : req.k ?? null;
  const effectiveBudget = req.budget !== undefined ? Math.min(req.budget, slice.budget) : slice.budget;

  return {
    ok: true,
    effective: {
      layers: effectiveLayers,
      min_tier: effectiveMinTier,
      projects: effectiveProjects,
      k: effectiveK,
      budget: effectiveBudget,
      filter: slice.filter,
    },
  };
}
