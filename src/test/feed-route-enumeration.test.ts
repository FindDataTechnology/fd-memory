import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FEED_ALLOWED, FEED_DENIED_EXPLICIT } from "../http.js";

test("feed-route-enumeration: 所有路由字面量要么在 FEED_ALLOWED 要么在 FEED_DENIED_EXPLICIT", () => {
  // Read from src directory (works both from src/ and dist/ via __dirname)
  const srcPath = new URL("../../src/http.ts", import.meta.url);
  const src = readFileSync(srcPath, "utf-8");

  // 正则提取所有 path === "..." / path.startsWith("...") 字面量
  const routeLiterals = new Set<string>();

  // 匹配 path === "xxx" 或 path === 'xxx' 或 path.startsWith("xxx") 或 path.startsWith('xxx')
  const pathEqRegex = /path\s*===?\s*["']([^"']+)["']/g;
  const pathStartsRegex = /path\s*\.\s*startsWith\s*\(\s*["']([^"']+)["']/g;

  for (const match of src.matchAll(pathEqRegex)) {
    routeLiterals.add(match[1]);
  }
  for (const match of src.matchAll(pathStartsRegex)) {
    routeLiterals.add(match[1] + "*"); // 标记为前缀匹配
  }

  // 过滤掉动态路径（含变量的），只保留字面量
  const staticRoutes = Array.from(routeLiterals).filter((r) => !r.includes("${") && !r.includes("$"));

  // 每个静态路由必须在 FEED_ALLOWED 或 FEED_DENIED_EXPLICIT 中
  // 支持前缀匹配：如果 FEED_DENIED_EXPLICIT 包含 "/admin/*"，则 "/admin/mint" 也算覆盖
  const missing: string[] = [];
  for (const route of staticRoutes) {
    const base = route.endsWith("*") ? route.slice(0, -1) : route;
    const inAllowed = FEED_ALLOWED.has(base);
    const inDenied = FEED_DENIED_EXPLICIT.has(base);
    // 前缀匹配：检查是否有父路径在 FEED_DENIED_EXPLICIT 中带有 *
    const inDeniedPrefix = route.endsWith("*") && FEED_DENIED_EXPLICIT.has(route);
    // 检查父路径前缀匹配
    let hasParentPrefix = false;
    if (!inAllowed && !inDenied && !inDeniedPrefix) {
      for (const denied of FEED_DENIED_EXPLICIT) {
        if (denied.endsWith("*")) {
          const prefix = denied.slice(0, -1);
          if (base.startsWith(prefix)) {
            hasParentPrefix = true;
            break;
          }
        }
      }
    }
    if (!inAllowed && !inDenied && !inDeniedPrefix && !hasParentPrefix) {
      missing.push(route);
    }
  }

  if (missing.length > 0) {
    console.log("Missing routes:", missing);
    console.log("FEED_ALLOWED:", [...FEED_ALLOWED]);
    console.log("FEED_DENIED_EXPLICIT:", [...FEED_DENIED_EXPLICIT]);
  }
  assert.equal(missing.length, 0, `以下路由未在 FEED_ALLOWED/FEED_DENIED_EXPLICIT 中分类: ${missing.join(", ")}`);
});

test("feed-route-enumeration: 扫描到的路由数 ≥ 20（防正则失效静默通过）", () => {
  // Read from src directory (works both from src/ and dist/ via __dirname)
  const srcPath = new URL("../../src/http.ts", import.meta.url);
  const src = readFileSync(srcPath, "utf-8");

  const routeLiterals = new Set<string>();
  const pathEqRegex = /path\s*===?\s*["']([^"']+)["']/g;
  const pathStartsRegex = /path\s*\.\s*startsWith\s*\(\s*["']([^"']+)["']/g;

  for (const match of src.matchAll(pathEqRegex)) {
    routeLiterals.add(match[1]);
  }
  for (const match of src.matchAll(pathStartsRegex)) {
    routeLiterals.add(match[1] + "*");
  }

  const staticRoutes = Array.from(routeLiterals).filter((r) => !r.includes("${") && !r.includes("$"));
  assert.ok(staticRoutes.length >= 20, `扫描到的路由数 ${staticRoutes.length} < 20，正则可能失效`);
});
