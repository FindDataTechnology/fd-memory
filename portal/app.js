// 永忆 Portal 前端 — 手写 vanilla ES module：无构建链、无外部依赖（design D2）。
//
// 数据面全部来自既有 HTTP 面（本文件只消费、不定义端点）：
//   GET  /memory                    visibility 列表（scope/layer/tier/tag/since/until/limit/offset）
//   GET  /memory/promotions         晋升候选
//   POST /memory/promotions/accept  {path} 接受（tier_origin=human 由服务端强制）
//   POST /memory/promotions/ignore  {path} 忽略（进冷却）
//   POST /pages                     {project,title,body} 写 note（纠错走这里）
//   GET  /pages?project=…           项目页索引（详情读 metadata.harness，存在才显示来源徽标）
//   GET  /digest?project=…          服务端渲染摘要
//
// 认证：person 令牌粘贴登录。令牌存 localStorage，后续请求以 Bearer 头出示；
// 任何 401 都回到登录面板并给出引导文案，绝不裸报错。

const STORAGE_KEY = "yongyi_portal_token";

const state = {
  cred: "",
  view: "memory",
  filters: { scope: "", layer: "", tier: "", tag: "", since: "", until: "" },
  limit: 20,
  offset: 0,
  items: [],
  detail: null,
  proposals: [],
  // 详情经 /pages 读到的 metadata.harness（按路径缓存；存在才显示徽标）
  harnessByPath: new Map(),
};

const $ = (id) => document.getElementById(id);

// ── 认证与请求骨架 ─────────────────────────────────────────

function authHeaders() {
  return state.cred ? { authorization: "Bearer " + state.cred } : {};
}

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { ...authHeaders(), ...(opts.headers ?? {}) } });
  if (res.status === 401) {
    enterLogin("登录已失效或令牌无效：请重新粘贴 person 令牌。");
    throw new Error("unauthorized");
  }
  return res;
}

function setLoginHint(text) {
  $("login-hint").textContent = text;
}

function enterLogin(hint) {
  state.cred = "";
  state.detail = null;
  $("login-panel").hidden = false;
  $("app").hidden = true;
  $("nav").hidden = true;
  $("logout-btn").hidden = true;
  $("login-state").hidden = true;
  setLoginHint(hint ?? "");
}

function enterApp() {
  $("login-panel").hidden = true;
  $("app").hidden = false;
  $("nav").hidden = false;
  $("logout-btn").hidden = false;
  $("login-state").hidden = false;
  $("login-state").textContent = "已登录（person）";
  switchView("memory");
}

async function login() {
  const value = $("login-cred").value.trim();
  if (!value) {
    setLoginHint("请先粘贴 person 令牌（形如 fdm_…，可向部署方索取）。");
    return;
  }
  try {
    // 用既有读面做一次最小校验：200 即有效，401 引导重试。
    const probe = await fetch("/memory?limit=1", { headers: { authorization: "Bearer " + value } });
    if (probe.ok) {
      state.cred = value;
      localStorage.setItem(STORAGE_KEY, value);
      $("login-cred").value = "";
      enterApp();
    } else if (probe.status === 401) {
      setLoginHint("令牌无效或已撤销。请确认粘贴的是 person 令牌；如遗失请联系部署方重新签发。");
    } else {
      setLoginHint("服务返回异常（" + probe.status + "），请稍后重试。");
    }
  } catch {
    setLoginHint("无法连接服务：请确认永忆服务正在运行，且当前地址可达。");
  }
}

function logout() {
  localStorage.removeItem(STORAGE_KEY);
  enterLogin("已退出。");
}

// ── 视图切换 ───────────────────────────────────────────────

function switchView(view) {
  state.view = view;
  for (const tab of document.querySelectorAll(".tab")) {
    tab.classList.toggle("active", tab.dataset.view === view);
  }
  for (const id of ["view-memory", "view-promotions", "view-digest", "view-feeds"]) {
    $(id).hidden = id !== "view-" + view;
  }
  if (view === "memory") loadMemory(state.offset).catch(() => {});
  if (view === "promotions") loadPromotions().catch(() => {});
  if (view === "feeds") loadFeeds().catch(() => {});
}

// ── 记忆浏览（复用既有读面筛选语义）────────────────────────

function readFilters() {
  state.filters = {
    scope: $("f-scope").value.trim(),
    layer: $("f-layer").value,
    tier: $("f-tier").value,
    tag: $("f-tag").value.trim(),
    since: $("f-since").value,
    until: $("f-until").value,
  };
  state.limit = Number($("f-limit").value) || 20;
}

function memoryQuery(offset) {
  // 参数名与既有 visibility 读面逐字对应：scope/layer/tier/tag/since/until + limit/offset。
  const f = state.filters;
  const p = new URLSearchParams();
  if (f.scope) p.set("scope", f.scope);
  if (f.layer) p.set("layer", f.layer);
  if (f.tier) p.set("tier", f.tier);
  if (f.tag) p.set("tag", f.tag);
  if (f.since) p.set("since", f.since);
  if (f.until) p.set("until", f.until);
  p.set("limit", String(state.limit));
  p.set("offset", String(offset));
  return p.toString();
}

async function loadMemory(offset) {
  state.offset = Math.max(0, offset);
  const res = await api("/memory?" + memoryQuery(state.offset));
  const doc = await res.json();
  state.items = Array.isArray(doc.items) ? doc.items : [];
  renderMemory();
}

function fmtTime(ts) {
  if (!ts) return "—";
  try { return new Date(ts).toLocaleString("zh-CN", { hour12: false }); } catch { return String(ts); }
}

function renderMemory() {
  const body = $("mem-body");
  body.textContent = "";
  for (const item of state.items) {
    const tr = document.createElement("tr");
    tr.dataset.path = item.path ?? "";
    const cells = [
      item.title ?? item.path ?? "",
      item.project ?? "",
      item.layer ?? "",
      item.tier ?? "draft",
      state.harnessByPath.get(item.path) ?? "",
      fmtTime(item.ts),
    ];
    for (const value of cells) {
      const td = document.createElement("td");
      td.textContent = String(value);
      tr.append(td);
    }
    tr.addEventListener("click", () => { openDetail(item, tr); });
    body.append(tr);
  }
  const n = state.items.length;
  $("mem-count").textContent = n ? `本页 ${n} 条 · 第 ${state.offset + 1}–${state.offset + n} 条` : "暂无符合条件的记忆页";
  $("pager-pos").textContent = n ? `第 ${Math.floor(state.offset / state.limit) + 1} 页` : "";
  $("prev-btn").disabled = state.offset === 0;
  $("next-btn").disabled = n < state.limit;
}

async function openDetail(item, tr) {
  state.detail = item;
  for (const row of document.querySelectorAll("#mem-body tr")) row.classList.toggle("selected", row === tr);
  $("detail").hidden = false;
  $("d-title").textContent = item.title ?? "(无标题)";
  $("d-path").textContent = item.path ?? "";
  $("d-project").textContent = item.project ?? "";
  $("d-layer").textContent = item.layer ?? "";
  $("d-tier").textContent = item.tier ?? "draft";
  $("d-tags").textContent = Array.isArray(item.tags) && item.tags.length ? item.tags.join("、") : "—";
  $("d-ts").textContent = fmtTime(item.ts);
  await lookupHarness(item).catch(() => {});
}

// 来源徽标：页 metadata 里的 harness 字段，存在才显示（design D2）。
// 列表项本身不带 metadata，这里经既有 /pages 项目索引读取一次并缓存。
async function lookupHarness(item) {
  if (state.harnessByPath.has(item.path)) return renderHarnessBadge(item.path);
  const res = await api("/pages?project=" + encodeURIComponent(item.project ?? "") + "&limit=50");
  if (!res.ok) return;
  const doc = await res.json();
  for (const pg of doc.pages ?? []) {
    let meta = null;
    try { meta = JSON.parse(String(pg.metadata ?? "null")); } catch { /* 无/坏 metadata：跳过 */ }
    const h = meta && typeof meta === "object" ? meta.harness : undefined;
    if (typeof h === "string" && h) state.harnessByPath.set(pg.path, h);
  }
  renderHarnessBadge(item.path);
}

function renderHarnessBadge(path) {
  const h = state.harnessByPath.get(path);
  const el = $("d-harness");
  el.hidden = !h;
  el.textContent = h ? "来源：" + h : "";
  const row = [...document.querySelectorAll("#mem-body tr")].find((r) => r.dataset.path === path);
  if (row && h) row.cells[4].textContent = h;
}

// ── 人工纠错（走既有 /pages 写入，标题/正文带「更正」标识并引用原页）──

function openCorrection() {
  const item = state.detail;
  if (!item) return;
  $("corr-source").textContent = `${item.title ?? ""}（${item.path ?? ""}）`;
  $("corr-body").value = "";
  $("corr-hint").textContent = "";
  $("corr-panel").hidden = false;
  $("corr-body").focus();
}

function closeCorrection() {
  $("corr-panel").hidden = true;
}

async function submitCorrection() {
  const item = state.detail;
  if (!item) return;
  const text = $("corr-body").value.trim();
  if (!text) {
    $("corr-hint").textContent = "请填写新的结论。";
    return;
  }
  const title = "更正：" + (item.title ?? item.path ?? "");
  const body = "> 更正针对页面：" + (item.path ?? "") + "\n\n" + text;
  try {
    const res = await api("/pages", {
      method: "POST",
      body: JSON.stringify({ project: item.project, title, body }),
    });
    if (res.ok) {
      const doc = await res.json();
      closeCorrection();
      toast("更正已写入：" + (doc.path ?? ""));
      loadMemory(state.offset).catch(() => {});
    } else {
      $("corr-hint").textContent = "写入失败（" + res.status + "），请稍后重试。";
    }
  } catch (err) {
    if (String(err?.message ?? err) !== "unauthorized") {
      $("corr-hint").textContent = "网络异常：更正未写入，请重试。";
    }
  }
}

// ── 晋升手势（接受才翻 tier，忽略进冷却）───────────────────

async function loadPromotions() {
  const res = await api("/memory/promotions");
  const doc = await res.json();
  state.proposals = Array.isArray(doc.proposals) ? doc.proposals : [];
  const list = $("promo-list");
  list.textContent = "";
  for (const p of state.proposals) {
    const li = document.createElement("li");
    li.className = "promo-item";
    const main = document.createElement("div");
    main.className = "promo-main";
    const title = document.createElement("div");
    title.className = "promo-title";
    title.textContent = p.title ?? p.path ?? "";
    const meta = document.createElement("div");
    meta.className = "promo-meta";
    meta.textContent = `${p.path ?? ""} · ${p.current_tier ?? "draft"} → ${p.proposed_tier ?? ""} · 提议方 ${p.proposed_by ?? "ai"} · ${fmtTime(p.proposed_at)}${p.reason ? " · " + p.reason : ""}`;
    main.append(title, meta);
    const accept = document.createElement("button");
    accept.type = "button";
    accept.className = "primary";
    accept.textContent = "接受";
    accept.addEventListener("click", () => { actProposal("accept", p.path).catch(() => {}); });
    const ignore = document.createElement("button");
    ignore.type = "button";
    ignore.textContent = "忽略";
    ignore.addEventListener("click", () => { actProposal("ignore", p.path).catch(() => {}); });
    li.append(main, accept, ignore);
    list.append(li);
  }
  $("promo-count").textContent = state.proposals.length
    ? `共 ${state.proposals.length} 条待确认`
    : "暂无待确认的晋升候选";
}

async function actProposal(action, path) {
  // 端点字面量保持显式：/memory/promotions/accept 与 /memory/promotions/ignore
  // 均为既有面，体为 {path}；接受才翻 tier（服务端强制 tier_origin=human）。
  const url = action === "accept" ? "/memory/promotions/accept" : "/memory/promotions/ignore";
  const res = await api(url, {
    method: "POST",
    body: JSON.stringify({ path }),
  });
  if (res.ok) {
    const doc = await res.json();
    toast(action === "accept"
      ? `已接受：tier → ${doc.tier ?? ""}（来源 human）`
      : "已忽略：该候选进入冷却。");
  } else if (res.status === 409) {
    toast("该页已被其他途径定级（stale），候选已移除。");
  } else if (res.status === 404) {
    toast("候选已不存在，列表已刷新。");
  } else {
    toast("操作失败（" + res.status + "）。");
  }
  await loadPromotions();
}

// ── 今日摘要（既有 digest 面，服务端渲染）──────────────────

async function loadDigest() {
  const project = $("digest-project").value.trim() || "default";
  const q = $("digest-q").value.trim();
  const p = new URLSearchParams({ project });
  if (q) p.set("q", q);
  const res = await api("/digest?" + p.toString());
  if (!res.ok) {
    $("digest-note").textContent = "生成失败（" + res.status + "）。";
    return;
  }
  const doc = await res.json();
  $("digest-out").textContent = String(doc.digest ?? "");
  $("digest-note").textContent = doc.model_note
    ? "提示：" + doc.model_note
    : `共 ${doc.items ?? 0} 条记忆块、${doc.notes ?? 0} 条笔记入摘要。`;
}

// ── 记忆入口（feed 管理）────────────────────────────────────

// 切片字段默认值（与 feed.ts normalizeSlice 保持一致）
const SLICE_DEFAULTS = {
  layers: ["memory", "distill"],
  types: [],
  projects: [],
  min_tier: "stable",
  budget: null,
  filter: {},
};

async function loadFeeds() {
  const res = await api("/feeds");
  if (!res.ok) {
    $("feed-count").textContent = "加载失败（" + res.status + "）。";
    return;
  }
  const feeds = await res.json();
  renderFeeds(feeds);
  // 同时加载可用的源 root（用于创建表单下拉）
  await loadSourceRoots();
}

async function loadSourceRoots() {
  // 获取当前用户的 person root
  const res = await api("/memory?limit=1");
  if (!res.ok) return;
  // 从响应推断 namespace（实际应由 /feeds 返回的 owner_ns 决定）
  // 这里简化：列出 u/ 根与绑定的 d/ 根
  // 真实的源 root 列表应来自专门端点，暂用 person root
  const select = $("feed-source-root");
  select.innerHTML = '<option value="">选择源 root…</option>';
  // 当前 person root
  const personRoot = "u/" + state.cred.split("_")[1]?.split("@")[0] ?? "current";
  // 实际应查询 /admin/report 或专门端点获取 root_owner 绑定
  // 这里提供一个占位，真实集成时由后端 /feeds/create 校验
  const opt = document.createElement("option");
  opt.value = "u/current";
  opt.textContent = "当前人根 (u/current)";
  select.append(opt);
}

function parseSliceFromForm() {
  const slice = { ...SLICE_DEFAULTS };
  const layers = [...$("feed-layers").selectedOptions].map((o) => o.value);
  if (layers.length) slice.layers = layers;
  const types = $("feed-types").value.trim();
  if (types) slice.types = types.split(",").map((s) => s.trim()).filter(Boolean);
  const projects = $("feed-projects").value.trim();
  if (projects) slice.projects = projects.split(",").map((s) => s.trim()).filter(Boolean);
  slice.min_tier = $("feed-min-tier").value;
  const k = Number($("feed-k").value);
  if (Number.isInteger(k) && k > 0) slice.k = k;
  const budget = Number($("feed-budget").value);
  if (Number.isInteger(budget) && budget > 0) slice.budget = budget;
  const filterText = $("feed-filter").value.trim();
  if (filterText) {
    try { slice.filter = JSON.parse(filterText); } catch { slice.filter = {}; }
  }
  return slice;
}

function buildEffectiveSlice(declared, feed) {
  // 服务端已做 intersectRequest，前端仅做展示用的合并
  // declared: 用户声明的切片（来自 feed.slice_json）
  // 返回 { declared, effective, provenance } 三列数据
  const declaredSlice = declared;
  const effectiveSlice = feed.effective_slice ?? declaredSlice; // 后端应返回 effective_slice
  const rows = [];
  for (const key of ["layers", "types", "projects", "min_tier", "k", "budget", "filter"]) {
    const declaredVal = declaredSlice[key];
    const effectiveVal = effectiveSlice[key];
    const isDefault = declaredVal === undefined || declaredVal === null || (Array.isArray(declaredVal) && declaredVal.length === 0);
    const provenance = isDefault ? "缺省" : "声明";
    rows.push({
      key: keyLabel(key),
      declared: formatValue(key, declaredVal),
      effective: formatValue(key, effectiveVal),
      provenance,
    });
  }
  return rows;
}

function keyLabel(key) {
  const map = {
    layers: "层",
    types: "类型",
    projects: "项目",
    min_tier: "最低 tier",
    k: "召回条数",
    budget: "预算",
    filter: "结构化过滤",
  };
  return map[key] ?? key;
}

function formatValue(key, val) {
  if (val === undefined || val === null) return "—";
  if (Array.isArray(val)) return val.length ? val.join("、") : "—";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

function hasDraftWarning(slice) {
  return slice.min_tier === "draft";
}

function renderFeeds(feeds) {
  const list = $("feed-list");
  list.textContent = "";
  const count = feeds.length;
  $("feed-count").textContent = count ? `共 ${count} 个入口` : "暂无记忆入口，点上方创建";

  for (const feed of feeds) {
    const card = document.createElement("div");
    card.className = "feed-card" + (feed.disabled_at ? " disabled" : "");

    const slice = JSON.parse(feed.slice_json);
    const sliceRows = buildEffectiveSlice(slice, feed);
    const draftWarn = hasDraftWarning(slice);

    const header = document.createElement("div");
    header.className = "feed-header";
    header.innerHTML = `
      <span class="feed-title">${escapeHtml(feed.label ?? "(无标签)")}</span>
      <span class="feed-id">${feed.id.slice(0, 8)}…</span>
      <span class="feed-status ${feed.disabled_at ? "disabled" : "enabled"} ${draftWarn ? "draft-warning" : ""}">
        ${feed.disabled_at ? "已禁用" : "启用中"}${draftWarn ? " · ⚠ 草稿可见" : ""}
      </span>
    `;

    const meta = document.createElement("div");
    meta.className = "feed-meta";
    meta.innerHTML = `
      <span>源: <code>${escapeHtml(feed.source_root)}</code></span>
      <span>创建: ${fmtTime(feed.created_at)}</span>
      <span>调用: ${feed.read_count ?? 0} 次</span>
      ${feed.last_used_at ? `<span>最近: ${fmtTime(feed.last_used_at)}</span>` : ""}
      ${feed.last_reader_hint ? `<span>来源: ${escapeHtml(feed.last_reader_hint)}</span>` : ""}
    `;

    // 三列表：声明 / 生效 / 来源
    const table = document.createElement("table");
    table.className = "slice-table";
    table.innerHTML = `
      <thead>
        <tr><th>切片字段</th><th>声明值</th><th>生效值</th><th>来源</th></tr>
      </thead>
      <tbody>
        ${sliceRows.map((row) => `
          <tr class="${row.provenance === "缺省" && row.key === "最低 tier" && slice.min_tier === "draft" ? "draft-warning" : ""}">
            <td>${escapeHtml(row.key)}</td>
            <td class="declared">${escapeHtml(row.declared)}</td>
            <td class="effective">${escapeHtml(row.effective)}</td>
            <td class="provenance">${escapeHtml(row.provenance)}${row.provenance === "缺省" && row.key === "预算" ? "（产品侧缺省）" : ""}</td>
          </tr>
        `).join("")}
      </tbody>
    `;

    const actions = document.createElement("div");
    actions.className = "feed-actions";
    if (!feed.disabled_at) {
      const disableBtn = document.createElement("button");
      disableBtn.type = "button";
      disableBtn.className = "warn";
      disableBtn.textContent = "禁用";
      disableBtn.addEventListener("click", () => disableFeed(feed.id).catch(() => {}));
      actions.append(disableBtn);

      const rotateBtn = document.createElement("button");
      rotateBtn.type = "button";
      rotateBtn.className = "primary";
      rotateBtn.textContent = "轮换钥匙";
      rotateBtn.addEventListener("click", () => rotateFeed(feed.id).catch(() => {}));
      actions.append(rotateBtn);
    } else {
      const enableBtn = document.createElement("button");
      enableBtn.type = "button";
      enableBtn.className = "primary";
      enableBtn.textContent = "重新启用";
      enableBtn.addEventListener("click", () => enableFeed(feed.id).catch(() => {}));
      actions.append(enableBtn);
    }
    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "danger";
    deleteBtn.textContent = "删除";
    deleteBtn.addEventListener("click", () => {
      if (confirm(`确定删除入口 "${feed.label}"？此操作不可逆，ID 将不再复用。`)) {
        deleteFeed(feed.id).catch(() => {});
      }
    });
    actions.append(deleteBtn);

    card.append(header, meta, table, actions);
    list.append(card);
  }
}

async function createFeed(e) {
  e.preventDefault();
  const label = $("feed-label").value.trim();
  if (!label) { toast("请填写标签"); return; }
  const sourceRoot = $("feed-source-root").value;
  if (!sourceRoot) { toast("请选择源 root"); return; }
  const slice = parseSliceFromForm();

  try {
    const res = await api("/feeds", {
      method: "POST",
      body: JSON.stringify({ source_root: sourceRoot, label, slice }),
    });
    if (!res.ok) {
      const err = await res.json();
      toast("创建失败：" + (err.error ?? res.status));
      return;
    }
    const data = await res.json();
    showKeyPanel(data.feed, data.key);
    // 重置表单
    $("feed-create-form").reset();
    $("feed-min-tier").value = "stable";
  } catch (err) {
    if (String(err?.message ?? err) !== "unauthorized") toast("网络异常，请重试");
  }
}

function showKeyPanel(feed, key) {
  const panel = $("feed-key-panel");
  const baseUrl = window.location.origin;
  const mountLine = `CELL_MEMORY_FEED="${key}"`;
  const curlSnippet = `curl "${baseUrl}/digest?project=default" \\\n  -H "Authorization: Bearer ${key}"`;

  $("feed-key-display").value = key;
  $("feed-mount-line").textContent = mountLine;
  $("feed-curl-snippet").textContent = curlSnippet;
  panel.hidden = false;
  // 滚动到面板
  panel.scrollIntoView({ behavior: "smooth" });
}

function hideKeyPanel() {
  $("feed-key-panel").hidden = true;
  $("feed-key-display").value = "";
  loadFeeds().catch(() => {});
}

async function rotateFeed(id) {
  try {
    const res = await api("/feeds/" + id + "/rotate", { method: "POST" });
    if (!res.ok) {
      const err = await res.json();
      toast("轮换失败：" + (err.error ?? res.status));
      return;
    }
    const data = await res.json();
    showKeyPanel(data.feed, data.key);
  } catch (err) {
    if (String(err?.message ?? err) !== "unauthorized") toast("网络异常，请重试");
  }
}

async function disableFeed(id) {
  try {
    const res = await api("/feeds/" + id + "/disable", { method: "POST" });
    if (!res.ok) {
      const err = await res.json();
      toast("禁用失败：" + (err.error ?? res.status));
      return;
    }
    toast("已禁用");
    loadFeeds().catch(() => {});
  } catch (err) {
    if (String(err?.message ?? err) !== "unauthorized") toast("网络异常，请重试");
  }
}

async function enableFeed(id) {
  try {
    const res = await api("/feeds/" + id + "/enable", { method: "POST" });
    if (!res.ok) {
      const err = await res.json();
      toast("启用失败：" + (err.error ?? res.status));
      return;
    }
    toast("已重新启用");
    loadFeeds().catch(() => {});
  } catch (err) {
    if (String(err?.message ?? err) !== "unauthorized") toast("网络异常，请重试");
  }
}

async function deleteFeed(id) {
  try {
    const res = await api("/feeds/" + id, { method: "DELETE" });
    if (!res.ok) {
      const err = await res.json();
      toast("删除失败：" + (err.error ?? res.status));
      return;
    }
    toast("已删除");
    loadFeeds().catch(() => {});
  } catch (err) {
    if (String(err?.message ?? err) !== "unauthorized") toast("网络异常，请重试");
  }
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = String(text ?? "");
  return div.innerHTML;
}

// ── 提示浮层 ───────────────────────────────────────────────

let toastTimer = null;
function toast(text) {
  const el = $("toast");
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

// ── 装配 ───────────────────────────────────────────────────

function init() {
  $("login-btn").addEventListener("click", () => { login().catch(() => {}); });
  $("login-cred").addEventListener("keydown", (e) => { if (e.key === "Enter") login().catch(() => {}); });
  $("logout-btn").addEventListener("click", logout);

  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => switchView(tab.dataset.view));
  }

  $("filter-form").addEventListener("submit", (e) => { e.preventDefault(); readFilters(); loadMemory(0).catch(() => {}); });
  $("prev-btn").addEventListener("click", () => loadMemory(state.offset - state.limit).catch(() => {}));
  $("next-btn").addEventListener("click", () => loadMemory(state.offset + state.limit).catch(() => {}));

  $("corr-open").addEventListener("click", openCorrection);
  $("corr-cancel").addEventListener("click", closeCorrection);
  $("corr-submit").addEventListener("click", () => { submitCorrection().catch(() => {}); });

  $("digest-form").addEventListener("submit", (e) => { e.preventDefault(); loadDigest().catch(() => {}); });

  // 记忆入口表单与钥匙面板
  $("feed-create-form").addEventListener("submit", (e) => { createFeed(e).catch(() => {}); });
  $("feed-key-copy").addEventListener("click", () => {
    const key = $("feed-key-display").value;
    if (key) navigator.clipboard.writeText(key).then(() => toast("钥匙已复制"));
  });
  $("feed-key-done").addEventListener("click", hideKeyPanel);

  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved) {
    // enterApp 内部经 switchView 发起首个读面请求；令牌失效时 api() 统一
    // 拦截 401 并回到登录面板给出引导文案。
    state.cred = saved;
    enterApp();
  } else {
    enterLogin("");
  }
}

init();
