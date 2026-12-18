// Distillation plugin seam. The default auto-tiered plugin does not invent a
// second distiller: it delegates capture triggers to the existing scheduler and
// exposes the promotion rule as an explicit, configurable decision.

import { pluginKey, type HealthStatus, type MemoryPlugin, type PluginConfig } from "../plugins.js";

export type DistillMode = "auto-tiered" | "human-reviewed" | "entity-centric" | "off";

export interface UsageEvidence {
  modelConfidence: number;
  retrievalHits: number;
  injectionSelections?: number;
}

export interface PromotionDecision {
  action: "promote" | "keep-draft" | "conflict";
  reason: string;
  newTier?: "stable" | "canonical";
}

export interface DistillBatch {
  mode: DistillMode;
  scheduled: boolean;
  stats: {input: number; promoted: number; conflicts: number};
}

export interface DistillationPlugin extends MemoryPlugin {
  type: "distillation";
  distill(input: {count: number; mode?: DistillMode}): Promise<DistillBatch>;
  promote(draft: {id: string}, evidence: UsageEvidence): Promise<PromotionDecision>;
}

export class AutoTieredDistillationPlugin implements DistillationPlugin {
  readonly name = pluginKey("distillation", "auto-tiered");
  readonly version = "1.0.0";
  readonly type = "distillation" as const;

  private configured = false;
  private readonly confidenceThreshold: number;
  private readonly hitThreshold: number;

  constructor(config?: PluginConfig) {
    const confidence = Number(config?.options.confidenceThreshold ?? 0.7);
    const hits = Number(config?.options.hitThreshold ?? 10);
    this.confidenceThreshold = Number.isFinite(confidence) ? confidence : 0.7;
    this.hitThreshold = Number.isFinite(hits) && hits >= 0 ? hits : 10;
    this.configured = Boolean(config);
  }

  async initialize(config: PluginConfig): Promise<void> {
    this.configured = true;
    void config;
  }

  async shutdown(): Promise<void> {
    this.configured = false;
  }

  async healthCheck(): Promise<HealthStatus> {
    return {healthy: this.configured};
  }

  async distill(input: {count: number; mode?: DistillMode}): Promise<DistillBatch> {
    const mode = input.mode ?? "auto-tiered";
    return {
      mode,
      scheduled: mode === "auto-tiered" && input.count > 0,
      stats: {input: input.count, promoted: 0, conflicts: 0},
    };
  }

  async promote(_draft: {id: string}, evidence: UsageEvidence): Promise<PromotionDecision> {
    const confident = evidence.modelConfidence >= this.confidenceThreshold;
    const used = evidence.retrievalHits >= this.hitThreshold || (evidence.injectionSelections ?? 0) > 0;
    if (confident && used) return {action: "promote", reason: "model confidence and usage evidence both met", newTier: "stable"};
    if (confident !== used) {
      return {action: "conflict", reason: confident ? "confident but no usage evidence" : "used but model did not endorse"};
    }
    return {action: "keep-draft", reason: "neither model nor usage evidence met"};
  }
}

export class HumanReviewedDistillationPlugin extends AutoTieredDistillationPlugin {
  override readonly name = pluginKey("distillation", "human-reviewed");

  override async distill(input: {count: number; mode?: DistillMode}): Promise<DistillBatch> {
    return {mode: "human-reviewed", scheduled: false, stats: {input: input.count, promoted: 0, conflicts: 0}};
  }

  override async promote(_draft?: {id: string}, _evidence?: UsageEvidence): Promise<PromotionDecision> {
    return {action: "keep-draft", reason: "human-reviewed preset requires explicit human verification"};
  }
}

export class DistillationOffPlugin extends AutoTieredDistillationPlugin {
  override readonly name = pluginKey("distillation", "off");

  override async distill(input: {count: number; mode?: DistillMode}): Promise<DistillBatch> {
    return {mode: "off", scheduled: false, stats: {input: input.count, promoted: 0, conflicts: 0}};
  }

  override async promote(_draft?: {id: string}, _evidence?: UsageEvidence): Promise<PromotionDecision> {
    return {action: "keep-draft", reason: "distillation is off for this preset"};
  }
}
