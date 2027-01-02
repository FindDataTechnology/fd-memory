#!/usr/bin/env node
// Cross-domain end-to-end answer QA (`memory-domain-qa-report/1`).
//
// Domain snapshots: question -> profile retrieval (recallWithProfile over a
// throwaway StoreRoot seeded from bench/domain-eval.json) -> answer model ->
// LLM judge against the reference answer. Code: question -> live code symbol
// recall (codeRecall keyword over the indexed repo) -> answer -> judge.
// The report pins dataset hashes, model ids and prompt versions so the eval
// matrix can count answer_qa coverage without inventing a number.

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { StoreRoot } from "../dist/store.js";
import { newPage } from "../dist/okf.js";
import { codeRecall } from "../dist/code-recall.js";
import { evaluateMemoryProfile } from "../dist/memory-profile.js";

const ANSWER_PROMPT_VERSION = "domain-answer-batch/1";
const JUDGE_PROMPT_VERSION = "domain-judge-batch/1";
const RECIPES_DIR = resolve("docs/memory-recipes");

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function argOf(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
}

async function callLlm({ baseUrl, apiKey, model, prompt, maxTokens = 512 }, attempt = 0) {
  const body = JSON.stringify({
    model,
    max_tokens: maxTokens,
    temperature: 0,
    thinking: { type: "disabled" },
    messages: [{ role: "user", content: prompt }],
  });
  let res;
  try {
    res = await fetch(`${baseUrl.replace(/\/+$/, "")}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body,
      signal: AbortSignal.timeout(90_000),
    });
  } catch (e) {
    if (attempt < 10) {
      const wait = Math.min(12000, 2000 * (attempt + 1));
      process.stderr.write(`[domain-qa] fetch error (${String(e?.cause?.code ?? e?.message ?? e)}), retry in ${wait}ms\n`);
      await new Promise((r) => setTimeout(r, wait));
      return callLlm({ baseUrl, apiKey, model, prompt, maxTokens }, attempt + 1);
    }
    throw e;
  }
  if ((res.status === 429 || res.status >= 500) && attempt < 10) {
    const wait = Math.min(12000, 2000 * (attempt + 1));
    process.stderr.write(`[domain-qa] HTTP ${res.status}, retry in ${wait}ms\n`);
    await new Promise((r) => setTimeout(r, wait));
    return callLlm({ baseUrl, apiKey, model, prompt, maxTokens }, attempt + 1);
  }
  if (!res.ok) throw new Error(`llm ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const d = await res.json();
  const text = String((d.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("")).trim();
  if (!text) {
    if (d.stop_reason === "max_tokens" && attempt < 4 && maxTokens < 4096) {
      return callLlm({ baseUrl, apiKey, model, prompt, maxTokens: Math.min(maxTokens * 2, 4096) }, attempt + 1);
    }
    if (attempt < 4) {
      await new Promise((r) => setTimeout(r, 2000));
      return callLlm({ baseUrl, apiKey, model, prompt, maxTokens }, attempt + 1);
    }
    throw new Error(`empty LLM response model=${model} stop=${d.stop_reason}`);
  }
  return text;
}

function answerPrompt(question, excerpts) {
  const context = excerpts.map((e, i) => `[${i + 1}] ${e.title}\n${e.text}`).join("\n\n");
  return `你是领域记忆问答助手。请仅依据下面检索到的记忆上下文回答问题。\n` +
    `规则：只使用上下文中的信息，不要补充未出现的常识或猜测；若上下文不足以回答，请直接回答「无法从上下文确定」；回答简洁完整。\n\n` +
    `上下文：\n${context}\n\n问题：${question}\n回答：`;
}

function judgePrompt(question, reference, prediction) {
  return `你是严格评分员。请判断模型回答与参考答案在语义上是否一致。\n` +
    `只要模型回答包含参考答案的核心事实即可判 yes；关键数字、名称、限制或结论缺失/错误则判 no；仅措辞不同不扣分。\n\n` +
    `Question: ${question}\n\nReference Answer: ${reference}\n\nModel Response: ${prediction}\n\n` +
    `Is the model response correct? Answer yes or no only.`;
}

function parseVerdict(text) {
  const t = String(text || "").toLowerCase().trim();
  const m = t.match(/^(yes|no)\b/);
  if (m) return m[1] === "yes";
  const yes = /\byes\b/.test(t);
  const no = /\bno\b/.test(t);
  if (yes && !no) return true;
  if (no && !yes) return false;
  return null;
}

const STOP_BIGRAMS = new Set([
  "什么", "怎么", "哪些", "是否", "可以", "以及", "这个", "那个", "有什", "么要", "如何",
  "的时", "时候", "应该", "需要", "目前", "分别", "多少", "怎么", "么办", "还是", "或者",
]);
function extractTerms(question) {
  const terms = new Set();
  const q = String(question ?? "").toLowerCase();
  for (const m of q.matchAll(/[a-z0-9][a-z0-9._-]*/g)) {
    const t = m[0];
    if (t.length >= 2 && !/^(the|and|for|with|from|what|when|which|that|this|is|are)$/.test(t)) terms.add(t);
  }
  for (const run of q.match(/[\u3400-\u9fff]+/g) ?? []) {
    const chars = [...run];
    if (chars.length <= 4) terms.add(run);
    else {
      for (let i = 0; i < chars.length - 1; i++) {
        const bg = chars[i] + chars[i + 1];
        if (!STOP_BIGRAMS.has(bg)) terms.add(bg);
      }
    }
  }
  return [...terms].slice(0, 40);
}

function recallTerms(root, recipe, question, project, k, now) {
  const terms = extractTerms(question);
  if (!terms.length) return { hits: [], terms, report: { admitted: 0, excludedTotal: 0 } };
  const pats = terms.map((t) => `%${t.replace(/[%_\\]/g, (m) => "\\" + m)}%`);
  const orClause = pats.map(() => "(title ILIKE ? OR body ILIKE ?)").join(" OR ");
  const hitScore = pats.map(() => "(CASE WHEN title ILIKE ? OR body ILIKE ? THEN 1 ELSE 0 END)").join(" + ");
  const rows = root.db.db
    .prepare(
      `SELECT path, title, project, type, sources, metadata, updated_at, body FROM pages WHERE project = ? AND (${orClause}) ` +
      `ORDER BY (${hitScore}) DESC, updated_at DESC LIMIT 50`,
    )
    .all(project, ...pats.flatMap((p) => [p, p]), ...pats.flatMap((p) => [p, p]));
  const decision = evaluateMemoryProfile(recipe, rows, now);
  return { hits: decision.hits.slice(0, k), terms, report: decision.report };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

function parseJsonArray(text) {
  let t = String(text ?? "").trim();
  t = t.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = t.indexOf("[");
  const end = t.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  try {
    const arr = JSON.parse(t.slice(start, end + 1));
    return Array.isArray(arr) ? arr : null;
  } catch {
    return null;
  }
}

async function batchAnswer(jobs, llm, model) {
  const blocks = jobs.map(({ qc, excerpts }) => {
    const ctx = excerpts.map((e, i) => `[${i + 1}] ${e.title}\n${e.text}`).join("\n\n");
    return `### ${qc.id}\n问题：${qc.question}\n上下文：\n${ctx}`;
  }).join("\n\n");
  const prompt = `你是领域记忆问答助手。请逐题仅依据该题下方给出的记忆上下文回答问题。\n` +
    `规则：只使用该题上下文中的信息，不要补充未出现的常识或猜测；若上下文不足以回答，请直接回答「无法从上下文确定」；回答简洁完整。\n` +
    `只输出一个 JSON 数组，每项形如 {"id":"题号","answer":"回答文本"}，不要输出其他内容。\n\n${blocks}`;
  const raw = await llm(prompt, model, 1800);
  const arr = parseJsonArray(raw);
  if (!arr) throw new Error("batch answer returned no JSON array");
  const map = new Map();
  for (const x of arr) {
    if (x && typeof x.id === "string" && typeof x.answer === "string") map.set(x.id, x.answer.trim());
  }
  if (jobs.some((j) => !map.get(j.qc.id))) throw new Error("batch answer missing some ids");
  return { map, raw };
}

async function batchJudge(jobs, answers, llm, model) {
  const blocks = jobs.map(({ qc }) => {
    const prediction = answers.get(qc.id);
    return `### ${qc.id}\nQuestion: ${qc.question}\nReference Answer: ${qc.reference_answer}\nModel Response: ${prediction}`;
  }).join("\n\n");
  const prompt = `你是严格评分员。请逐题判断模型回答与参考答案在语义上是否一致。\n` +
    `只要模型回答包含参考答案的核心事实即可判 true；关键数字、名称、限制或结论缺失/错误则判 false；仅措辞不同不扣分。\n` +
    `只输出一个 JSON 数组，每项形如 {"id":"题号","correct":true} 或 {"id":"题号","correct":false}，不要输出其他内容。\n\n${blocks}`;
  const raw = await llm(prompt, model, 800);
  const arr = parseJsonArray(raw);
  if (!arr) throw new Error("batch judge returned no JSON array");
  const map = new Map();
  for (const x of arr) {
    if (!x || typeof x.id !== "string") continue;
    if (typeof x.correct === "boolean") map.set(x.id, x.correct);
    else if (typeof x.correct === "string") {
      const v = parseVerdict(x.correct);
      if (v !== null) map.set(x.id, v);
    }
  }
  if (jobs.some((j) => !map.has(j.qc.id))) throw new Error("batch judge missing some ids");
  return { map, raw };
}

async function evaluateJobs(jobs, llm, answerModel, judgeModel, concurrency) {
  try {
    const ans = await batchAnswer(jobs, llm, answerModel);
    const verdict = await batchJudge(jobs, ans.map, llm, judgeModel);
    return jobs.map(({ qc }) => ({
      id: qc.id,
      question: qc.question,
      reference_answer: qc.reference_answer,
      expected_paths: qc.expected_paths ?? null,
      expected: qc.expected ?? null,
      retrieved_paths: null,
      retrieved_refs: null,
      prediction: ans.map.get(qc.id),
      verdict_raw: JSON.stringify({ id: qc.id, correct: verdict.map.get(qc.id) }),
      correct: verdict.map.get(qc.id) === true,
      judge_unparsed: false,
      error: null,
    }));
  } catch (e) {
    process.stderr.write(`[domain-qa] batch mode fallback to per-case (${String(e?.message ?? e)})\n`);
    return mapLimit(jobs, concurrency, ({ qc, results, excerpts }) => judgeCase({
      kase: qc,
      question: qc.question,
      reference: qc.reference_answer,
      retrieval: { paths: results, excerpts },
      llm, answerModel, judgeModel,
      idKey: "id",
      expectedKey: "expected_paths",
      retrievedKey: "retrieved_paths",
    }));
  }
}

function summarize(cases) {
  const n = cases.length;
  const errors = cases.filter((c) => c.error).length;
  const judgeUnparsed = cases.filter((c) => c.judge_unparsed).length;
  const correct = cases.filter((c) => c.correct).length;
  const evidenceHits = cases.filter((c) => c.evidence_hit).length;
  return {
    questions: n,
    correct,
    errors,
    judge_unparsed: judgeUnparsed,
    qa_accuracy: n ? correct / n : null,
    evidence_hit_rate: n ? evidenceHits / n : null,
  };
}

async function judgeCase({ kase, question, reference, retrieval, llm, answerModel, judgeModel, idKey, expectedKey, retrievedKey }) {
  const base = {
    id: kase.id ?? kase.question,
    question,
    reference_answer: reference,
    [expectedKey]: kase[expectedKey] ?? [],
    [retrievedKey]: retrieval.paths,
    evidence_hit: (kase[expectedKey] ?? []).some((p) => retrieval.paths.includes(p)),
  };
  try {
    const prediction = await llm(answerPrompt(question, retrieval.excerpts), answerModel, 512);
    let verdictRaw = await llm(judgePrompt(question, reference, prediction), judgeModel, 16);
    let correct = parseVerdict(verdictRaw);
    if (correct === null) {
      verdictRaw = await llm(judgePrompt(question, reference, prediction), judgeModel, 64);
      correct = parseVerdict(verdictRaw);
    }
    const judgeUnparsed = correct === null;
    if (judgeUnparsed) correct = false;
    return { ...base, prediction, verdict_raw: verdictRaw, correct, judge_unparsed: judgeUnparsed, error: null, [idKey]: base.id };
  } catch (e) {
    return {
      ...base,
      prediction: "",
      verdict_raw: "",
      correct: false,
      judge_unparsed: false,
      error: String(e?.message ?? e),
    };
  }
}

async function runDomain(domain, k, llm, answerModel, judgeModel, concurrency) {
  const dataDir = mkdtempSync(join(tmpdir(), "fd-memory-domain-qa-"));
  const rootKey = `u-domain-qa-${process.pid}-${sha256(domain.profile + dataDir).slice(0, 8)}`;
  let root = null;
  try {
    root = new StoreRoot(dataDir, rootKey);
    const project = "domain-eval";
    root.ensureProject(project);
    const recipeFile = join(RECIPES_DIR, `${domain.profile}.profile.json`);
    const recipe = JSON.parse(readFileSync(recipeFile, "utf8"));
    root.declareMemoryProfile(recipe);
    const pagesByPath = new Map();
    for (const page of domain.pages) {
      const pageDoc = newPage("note", page.title, page.body, {
        metadata: page.metadata,
        sources: [`domain-eval:${domain.source_instance}`],
      });
      const rel = root.writePage(project, "corpus", page.slug, pageDoc);
      pagesByPath.set(rel, { title: page.title, body: page.body });
    }
    const now = new Date("2027-01-02T00:00:00Z");
    const jobs = [];
    for (const qc of domain.qa_cases ?? []) {
      const out = recallTerms(root, recipe, qc.question, project, k, now);
      const results = out.hits.map((h) => String(h.path));
      const excerpts = results.map((p) => {
        const pg = pagesByPath.get(p);
        return { title: pg?.title ?? p, text: String(pg?.body ?? "").slice(0, 1800) };
      });
      jobs.push({ qc, out, results, excerpts });
    }
    const rows = await evaluateJobs(jobs, llm, answerModel, judgeModel, concurrency);
    const cases = rows.map((row, i) => {
      const job = jobs[i];
      const out = job.out;
      const results = job.results;
      const normalized = {
        ...row,
        expected_paths: job.qc.expected_paths ?? [],
        retrieved_paths: results,
        evidence_hit: (job.qc.expected_paths ?? []).some((p) => results.includes(p)),
      };
      delete normalized.expected;
      process.stderr.write(`[domain-qa] ${domain.domain} ${normalized.id} ${normalized.correct ? "yes" : "no"} hit=${normalized.evidence_hit}\n`);
      return {
        ...normalized,
        profile: domain.profile,
        terms: out.terms,
        admitted: Number(out.report.admitted ?? 0),
        excluded: Number(out.report.excludedTotal ?? 0),
      };
    });
    return {
      domain: domain.domain,
      profile: domain.profile,
      source_instance: domain.source_instance,
      retrieval_face: "profile term-OR keyword recall (evaluateMemoryProfile over per-term ILIKE candidates)",
      ...summarize(cases),
      cases,
    };
  } finally {
    try { root?.db?.purgeRootData?.(); } catch {}
    try { root?.db?.close?.(); } catch {}
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function runCode(datasetFile, dataset, k, llm, answerModel, judgeModel, concurrency) {
  const rootKey = argOf(process.argv.slice(2), "--code-root") ?? process.env.FD_MEMORY_QA_CODE_ROOT;
  if (!rootKey) throw new Error("code QA needs --code-root or FD_MEMORY_QA_CODE_ROOT (a live root key)");
  const repo = argOf(process.argv.slice(2), "--code-repo") ?? dataset.repo;
  const srcRoot = argOf(process.argv.slice(2), "--code-src-root") ?? process.env.FD_MEMORY_QA_CODE_SRC_ROOT;
  const root = new StoreRoot(process.env.FD_MEMORY_DATA, rootKey);
  try {
    const jobs = [];
    for (const c of dataset.cases ?? []) {
      const out = await codeRecall({
        root,
        query: c.question,
        limit: k,
        mechanisms: ["keyword"],
        repo,
        embed: null,
        budget: 2000,
      });
      const refs = out.hits.map((h) => h.ref);
      const excerpts = out.hits.map((h) => {
        let body = String(h.snippet ?? "");
        if (srcRoot) {
          try {
            const file = join(srcRoot, h.repo, h.path);
            const lines = readFileSync(file, "utf8").split(/\r?\n/);
            const sig = String(h.signature ?? "").trim().split(/\r?\n/)[0];
            let from = lines.findIndex((line) => sig && line.trim().startsWith(sig));
            if (from < 0 && h.name) {
              const name = String(h.name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              const def = new RegExp(`(^|[\\s])(export\\s+)?(async\\s+)?function\\s+${name}\\b|(^|[\\s])class\\s+${name}\\b|(^|[\\s])(const|let|var)\\s+${name}\\b`);
              from = lines.findIndex((line) => def.test(line));
              if (from < 0) from = lines.findIndex((line) => line.trim().startsWith(`${h.name}(`));
              if (from < 0) from = lines.findIndex((line) => line.includes(`${h.name}(`));
            }
            if (from >= 0) {
              // Indexed line numbers can lag behind the working tree; locate the
              // signature and read its brace-balanced body instead of trusting them.
              let depth = 0, opened = false, end = from;
              for (let i = from; i < lines.length && i < from + 320; i++) {
                for (const ch of lines[i]) {
                  if (ch === "{") { depth++; opened = true; }
                  else if (ch === "}") depth--;
                }
                end = i + 1;
                if (opened && depth <= 0) break;
              }
              let lead = from;
              while (lead > 0 && /^\s*(\/\/|\/\*|\*|\*\/)/.test(lines[lead - 1])) lead--;
              const full = lines.slice(lead, end).join("\n");
              if (full.trim()) body = full;
            }
          } catch { /* keep indexed snippet when source checkout is not supplied */ }
        }
        return { title: h.ref, text: `${h.signature}\n${body.slice(0, 2600)}` };
      });
      jobs.push({ c, out, refs, excerpts });
    }
    const qaJobs = jobs.map((j) => ({ qc: { ...j.c, expected_paths: j.c.expected ?? [] }, results: j.refs, excerpts: j.excerpts }));
    const rows = await evaluateJobs(qaJobs, llm, answerModel, judgeModel, concurrency);
    const cases = rows.map((row, i) => {
      const job = jobs[i];
      const normalized = {
        ...row,
        expected: job.c.expected ?? [],
        retrieved_refs: job.refs,
        evidence_hit: (job.c.expected ?? []).some((p) => job.refs.includes(p)),
      };
      delete normalized.expected_paths;
      delete normalized.retrieved_paths;
      process.stderr.write(`[domain-qa] code ${normalized.id} ${normalized.correct ? "yes" : "no"} hit=${normalized.evidence_hit}\n`);
      return { ...normalized, family: "code", unindexed: job.out.unindexed, used_tokens: job.out.used_tokens };
    });
    return {
      domain: "code",
      profile: "code-repo",
      source_instance: (() => { const rel = relative(process.cwd(), datasetFile); return rel && !rel.startsWith("..") ? rel : datasetFile; })(),
      retrieval_face: "codeRecall keyword (live code symbol graph)",
      ...summarize(cases),
      cases,
    };
  } finally {
    try { root?.db?.close?.(); } catch {}
  }
}

async function main() {
  const args = process.argv.slice(2);
  const datasetFile = resolve(argOf(args, "--dataset") ?? "bench/domain-eval.json");
  const codeDatasetFile = resolve(argOf(args, "--code-dataset") ?? "bench/code-qa.json");
  const outPath = resolve(argOf(args, "--out") ?? "bench/domain-qa-report.json");
  const k = Math.max(1, Number(argOf(args, "--k") ?? "5") || 5);
  const answerModel = argOf(args, "--answer-model") ?? "deepseek-v4.1-flash";
  const judgeModel = argOf(args, "--judge-model") ?? "deepseek-v4.1-flash";
  const concurrency = Math.max(1, Number(argOf(args, "--concurrency") ?? "3") || 3);
  const baseUrl = process.env.FD_QA_BASE_URL || process.env.ANTHROPIC_BASE_URL || "http://127.0.0.1:15721";
  const apiKey = process.env.FD_QA_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || (new URL(baseUrl).hostname === "127.0.0.1" ? "local-bridge" : "");
  if (!apiKey) throw new Error("FD_QA_API_KEY or ANTHROPIC_AUTH_TOKEN is required");
  const llm = (prompt, model, maxTokens) => callLlm({ baseUrl, apiKey, model, prompt, maxTokens });

  const raw = readFileSync(datasetFile, "utf8");
  const dataset = JSON.parse(raw);
  if (dataset?.schema !== "memory-domain-eval/1") throw new Error("domain dataset must be memory-domain-eval/1");

  const onlyArg = argOf(args, "--only-domains");
  const only = onlyArg ? new Set(onlyArg.split(",").map((x) => x.trim()).filter(Boolean)) : null;
  let domains = [];
  for (const domain of dataset.domains) {
    if (!Array.isArray(domain.qa_cases) || domain.qa_cases.length === 0) continue;
    if (only && !only.has(domain.domain)) continue;
    domains.push(await runDomain(domain, k, llm, answerModel, judgeModel, concurrency));
  }

  let codeDataset = null;
  let codeRaw = null;
  if (!args.includes("--no-code") && (!only || only.has("code"))) {
    codeRaw = readFileSync(codeDatasetFile, "utf8");
    codeDataset = JSON.parse(codeRaw);
    if (codeDataset?.schema !== "code-qa-dataset/1") throw new Error("code QA dataset must be code-qa-dataset/1");
    domains.push(await runCode(codeDatasetFile, codeDataset, k, llm, answerModel, judgeModel, concurrency));
  }

  const mergeFile = argOf(args, "--merge");
  if (mergeFile) {
    const prev = JSON.parse(readFileSync(mergeFile, "utf8"));
    if (prev?.schema !== "memory-domain-qa-report/1" || !Array.isArray(prev.domains)) throw new Error("--merge expects a memory-domain-qa-report/1 file");
    const fresh = new Map(domains.map((d) => [d.domain, d]));
    const merged = prev.domains.map((d) => fresh.get(d.domain) ?? d);
    for (const d of domains) if (!prev.domains.some((p) => p.domain === d.domain)) merged.push(d);
    domains = merged;
  }

  const allCases = domains.flatMap((d) => d.cases);
  const report = {
    schema: "memory-domain-qa-report/1",
    generated_at: new Date().toISOString(),
    dataset_file: datasetFile.replace(process.cwd() + "/", ""),
    dataset_sha256: sha256(raw),
    code_dataset_file: codeDataset ? codeDatasetFile.replace(process.cwd() + "/", "") : null,
    code_dataset_sha256: codeRaw ? sha256(codeRaw) : null,
    answer_model: answerModel,
    judge_model: judgeModel,
    prompt_versions: { answer: ANSWER_PROMPT_VERSION, judge: JUDGE_PROMPT_VERSION },
    k,
    domains,
    aggregate: summarize(allCases),
  };
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ out: outPath, aggregate: report.aggregate, domains: domains.map((d) => ({ domain: d.domain, ...summarize(d.cases) })) }, null, 1));
}

main().catch((e) => { console.error(e); process.exit(1); });
