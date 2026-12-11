/* 競馬予想365｜中央競馬 (JRA) — public PWA shell. Contains NO race data, NO credentials.
   Data is read at runtime from the PRIVATE repo jra-daily-private-feed with a per-device read-only token. */
"use strict";
const APP_VERSION = "1.1.0";
const P = "jra365_";                      // storage prefix: independent from the NAR app (nar_mobile_*)
const K = { repo: P + "repo", token: P + "token", last: P + "last_valid", hidden: P + "hidden_strategies", prefs: P + "prefs" };
const DEFAULT_REPO = "shigetakamatsumoto-ops/jra-daily-private-feed";
const REFRESH_SEC = 30;
const STALE_PUBLISH_MIN = 6;              // feed older than this while races remain = stale warning

const S = {
  repo: localStorage.getItem(K.repo) || DEFAULT_REPO,
  token: localStorage.getItem(K.token) || "",
  today: todayJst(), date: todayJst(), dates: [],
  data: null, cum: null, strategies: null, strategiesDate: null,
  fetchError: "", lastFetchOk: null, fromCache: false,
  tab: "today", filter: "ALL", venue: "ALL", sort: "time", pnlMode: "dedup",
  hidden: new Set(JSON.parse(localStorage.getItem(K.hidden) || "[]")),
  stratQuery: "", stratFamily: "ALL", stratConn: "ALL",
  countdown: REFRESH_SEC, openRace: null,
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const NA = '<span class="small">未算出</span>';

function todayJst() {
  const d = new Date(Date.now() + 9 * 3600e3);
  return d.toISOString().slice(0, 10).replace(/-/g, "");
}
function dLabel(c) {
  if (!c) return "";
  const w = "日月火水木金土"[new Date(Date.UTC(+c.slice(0, 4), +c.slice(4, 6) - 1, +c.slice(6, 8))).getUTCDay()];
  return `${c.slice(0, 4)}/${c.slice(4, 6)}/${c.slice(6, 8)}(${w})`;
}
function hm(iso) { if (!iso) return "—"; const d = new Date(iso); return new Date(d.getTime() + 9*3600e3).toISOString().slice(11, 16); }
function hms(iso) { if (!iso) return "—"; const d = new Date(iso); return new Date(d.getTime() + 9*3600e3).toISOString().slice(11, 19); }
function pct(v, dg = 1) { return v == null ? NA : `${(v * 100).toFixed(dg)}%`; }
function yen(v) { return v == null ? "—" : `${Math.round(v).toLocaleString()}円`; }
function num(v, dg = 1) { return v == null ? NA : Number(v).toFixed(dg); }
function minsTo(iso) { return iso ? (new Date(iso).getTime() - Date.now()) / 60000 : null; }
function remain(iso) {
  const m = minsTo(iso); if (m == null) return "";
  if (m <= 0) return "発走済";
  if (m < 60) return `あと${Math.floor(m)}分`;
  return `あと${Math.floor(m / 60)}時間${Math.floor(m % 60)}分`;
}

/* ---------------- private data access (GitHub contents API, raw, never cached by SW) ---------------- */
// Acceptance-test mode: only on a local dev host, read ./data/ served next to the app (never present in the public repo)
const LOCAL_TEST = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && new URLSearchParams(location.search).get("localdata") === "1";
if (LOCAL_TEST) S.token = S.token || "LOCAL_TEST";

async function getJson(path) {
  if (LOCAL_TEST) {
    const r = await fetch(`./${path}?t=${Date.now()}`, { cache: "no-store" });
    if (r.status === 404) { const e = new Error(`NOT_FOUND ${path}`); e.code = 404; throw e; }
    if (!r.ok) throw new Error(`HTTP_${r.status} ${path}`);
    return r.json();
  }
  if (!S.token) throw new Error("AUTH_REQUIRED");
  const r = await fetch(`https://api.github.com/repos/${S.repo}/contents/${path}?ref=main&t=${Date.now()}`, {
    cache: "no-store",
    headers: { Authorization: `Bearer ${S.token}`, Accept: "application/vnd.github.raw+json", "X-GitHub-Api-Version": "2022-11-28" },
  });
  if (r.status === 404) { const e = new Error(`NOT_FOUND ${path}`); e.code = 404; throw e; }
  if (!r.ok) throw new Error(`HTTP_${r.status} ${path}`);
  return r.json();
}

async function refresh(manual) {
  S.today = todayJst();
  if (!S.token) { $("authPanel").classList.remove("hidden"); render(); return; }
  try {
    try {
      const idx = await getJson("data/index.json");
      S.dates = (idx.available_dates || []).slice().sort().reverse();
    } catch (e) { if (e.code !== 404) throw e; }
    let d = null;
    try { d = await getJson(`data/daily/${S.date}.json`); }
    catch (e) { if (e.code !== 404) throw e; }
    S.data = d;
    S.fromCache = false;
    S.lastFetchOk = new Date().toISOString();
    S.fetchError = d ? "" : `${dLabel(S.date)} の配信データはありません（非開催日または未生成）`;
    if (d && d.date === S.today) { try { localStorage.setItem(K.last, JSON.stringify(d)); } catch {} }
    try { S.cum = await getJson("data/cumulative_stats.json"); } catch {}
    if (S.tab === "strategies" && S.strategiesDate !== S.date) await loadStrategies();
  } catch (e) {
    S.fetchError = `取得失敗: ${e.message}（${hms(new Date().toISOString())}）`;
    if (!S.data) {
      try { const c = JSON.parse(localStorage.getItem(K.last) || "null"); if (c && c.date === S.date) { S.data = c; S.fromCache = true; } } catch {}
    } else S.fromCache = true;
  }
  render();
  if (S.openRace) openRace(S.openRace, true);
}

async function loadStrategies() {
  try {
    const f = S.data && S.data.strategies_file ? S.data.strategies_file : `data/strategies/${S.date}.json`;
    const j = await getJson(f);
    S.strategies = j.strategies || []; S.strategiesDate = S.date;
  } catch (e) { S.strategies = null; S.strategiesDate = null; }
}

/* ---------------- status helpers ---------------- */
const RACE_STATE = {
  BUY_FINAL: ["🟢", "T-5最終確定・仮想購入", "g"], BUY_PROVISIONAL: ["🟡", "暫定購入候補（T-5前）", "y"],
  PENDING: ["🔵", "判定待ち", "b"], SKIP: ["⚪", "見送り", "w"], SKIP_SYSTEM: ["⚪", "見送り（システム側未接続）", "w"],
  STARTED: ["🟣", "発走済み", "p"], SETTLED: ["🟣", "精算済み", "p"], ERROR: ["🔴", "データ異常", "r"], CANCELLED: ["🔴", "開催中止", "r"],
};
function raceState(r) {
  if (r.odds && r.odds.stale && !r.started) return ["🔴", "オッズ古い", "r"];
  return RACE_STATE[r.state] || ["🔴", r.state, "r"];
}
function ticketState(t, r) {
  if (t.result === "HIT") return ["🏆", "的中", "g"];
  if (t.result === "MISS") return ["❌", "不的中", "w"];
  if (t.result === "REFUND") return ["↩", "返還", "y"];
  if (t.scratched) return ["↩", "取消馬を含む（返還予定）", "y"];
  if (r.started) return ["🟣", r.forecast_stage === "T5_FINAL" ? "発走済み（T-5確定）・結果待ち" : "発走済み（暫定のまま）・結果待ち", "p"];
  if (r.forecast_stage === "T5_FINAL") return ["🟢", "T-5最終確定・仮想購入", "g"];
  return ["🟡", "暫定購入候補（T-5前）", "y"];
}
const visibleTickets = (r) => (r.tickets || []).filter((t) => !S.hidden.has(t.strategy_key));

/* ---------------- render ---------------- */
function render() {
  $("countdown").textContent = S.countdown;
  renderDateSelect();
  renderBanner();
  document.querySelectorAll("#mainTabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === S.tab));
  const v = $("view");
  if (!S.token) { v.innerHTML = `<div class="empty">右上の🔑から非公開データ接続を設定してください。</div>`; return; }
  if (!S.data) { v.innerHTML = `<div class="empty">${esc(S.fetchError || "読み込み中…")}</div>` + (S.tab === "results" ? renderCumulative() : ""); return; }
  const fn = { today: viewToday, tickets: viewTickets, results: viewResults, strategies: viewStrategies, methods: viewMethods, info: viewInfo }[S.tab];
  v.innerHTML = fn();
  bindView();
  $("buildInfo").textContent = `アプリ v${APP_VERSION} / データ ${S.data.schema_version || ""} / 配信 ${hms(S.data.published_at_jst)} JST`;
}

function renderDateSelect() {
  const sel = $("dateSelect");
  const ds = Array.from(new Set([S.today, ...S.dates, S.date])).sort().reverse();
  sel.innerHTML = ds.map((d) => `<option value="${d}" ${d === S.date ? "selected" : ""}>${dLabel(d)}${d === S.today ? "（本日）" : ""}</option>`).join("");
}

function renderBanner() {
  const b = $("staleBanner"); const d = S.data; let msg = "", cls = "";
  if (S.fetchError && S.fromCache) { msg = `⚠ 通信障害：${esc(S.fetchError)}。表示は前回取得分（配信 ${hms(d && d.published_at_jst)}）で、最新ではありません。`; }
  else if (S.fetchError && !d) { msg = esc(S.fetchError); cls = "warn"; }
  else if (d && d.date === S.today) {
    const age = (Date.now() - new Date(d.published_at_jst).getTime()) / 60000;
    const remainRaces = (d.races || []).some((r) => !r.started);
    if (age > STALE_PUBLISH_MIN && remainRaces) msg = `⚠ 配信が${Math.floor(age)}分更新されていません（最終配信 ${hms(d.published_at_jst)}）。古い情報の可能性があります。`;
    else if (d.ops && d.ops.health === "ERROR") msg = "🔴 データ異常：" + esc((d.ops.issues || []).map((i) => i.text).join(" / "));
  }
  b.className = "banner" + (cls ? " " + cls : "") + (msg ? "" : " hidden");
  b.innerHTML = msg;
}

function card(k, v, cls = "") { return `<div class="card"><div class="k">${k}</div><div class="v ${cls}">${v}</div></div>`; }

function pnlCards(s) {
  if (!s) return "";
  const net = s.net; const cls = net == null ? "" : net >= 0 ? "pos" : "neg";
  return `<div class="cards">
    ${card("仮想購入金額", yen(s.stake))}${card("払戻金額", s.settled ? yen(s.payout) : "精算待ち")}
    ${card("返還金額", s.settled ? yen(s.refund) : "—")}${card("純収支（精算済）", net == null ? "精算待ち" : yen(net), cls)}
    ${card("回収率", s.roi == null ? "—" : pct(s.roi))}${card("的中率", s.hit_rate == null ? "—" : pct(s.hit_rate))}
    ${card("購入点数", `${s.tickets}点`)}${card("的中点数", s.settled ? `${s.hits}点` : "—")}
  </div><div class="small">精算済み ${s.settled}/${s.tickets}点。回収率＝払戻÷（精算済み購入額−返還額）。全払戻込み（高配当除外なし）${s.settled ? `。最高払戻 ${yen(s.max_payout)}・1万円以上払戻の寄与率 ${pct(s.high_payout_share)}` : ""}。</div>`;
}

function viewToday() {
  const d = S.data, s = d.summary || {}, src = d.sources || {}, ops = d.ops || {};
  const health = { OK: ["正常", "g"], WARN: ["注意", "y"], ERROR: ["異常", "r"], WAITING: ["待機", "b"] }[ops.health] || [ops.health, "w"];
  const next = ops.next_update_jst ? hm(ops.next_update_jst) : "—";
  const odNext = src.odds_next_planned ? `${hm(src.odds_next_planned.planned_at_jst)}（${src.odds_next_planned.slot}）` : "—";
  const pnl = s[S.pnlMode === "dedup" ? "virtual_dedup" : "virtual_by_strategy_raw"];
  return `
  <div class="section-title">本日の運用状況　${dLabel(d.date)}</div>
  <div class="small">開催：${(d.venues || []).map(esc).join("・") || "—"}　自動運用：<span class="badge ${health[1]}">${health[0]}</span> ${(ops.issues || []).map((i) => `<span class="badge ${i.level === "error" ? "r" : i.level === "warn" ? "y" : "b"}">${esc(i.text)}</span>`).join("")}</div>
  <div class="cards">
    ${card("全レース数", s.total_races ?? "—")}${card("予想生成済み", s.predicted_races ?? "—")}
    ${card("買い目あり", `${s.buy_races ?? "—"}<div class="small">🟢確定${s.final_buy_races ?? 0}／🟡暫定${s.provisional_buy_races ?? 0}</div>`)}${card("見送り", s.skip_races ?? "—")}
    ${card("判定待ち", s.pending_races ?? "—")}${card("発走済み", s.started_races ?? "—")}
    ${card("精算済み", s.settled_races ?? "—")}${card("最終データ更新", hms(d.published_at_jst))}
    ${card("最終オッズ取得", hms(s.last_odds_acquired_at_jst))}${card("次回配信更新", next)}
    ${card("次回オッズ取得予定", odNext)}${card("予想封印（暫定）", `${hms(src.bundle && src.bundle.sealed_at_jst)}<div class="small">${esc(src.bundle ? src.bundle.point : "")}</div>`)}
    ${card("T-5確定済み", `${src.t5 ? src.t5.sealed_races : 0}R<div class="small">未封印発走 ${src.t5 ? src.t5.missed_races : 0}R</div>`)}${card("精算", src.settlement && src.settlement.available ? (src.settlement.report_type === "CONFIRMED" ? "確報" : "速報") + " " + hm(src.settlement.settled_at_jst) : "16:58速報・17:30確報予定")}
  </div>
  <div class="section-title">本日の仮想収支</div>
  <div class="chips"><button class="chip ${S.pnlMode === "dedup" ? "active" : ""}" data-pnl="dedup">重複排除後</button><button class="chip ${S.pnlMode === "raw" ? "active" : ""}" data-pnl="raw">戦略別原本合計</button></div>
  ${pnlCards(pnl)}
  <div class="section-title">レース一覧</div>
  ${filterBar()}
  ${raceList()}`;
}

const FILTERS = [["ALL", "全レース"], ["BUY", "買い目のみ"], ["SOON", "発走直前"], ["UPCOMING", "未発走"], ["SKIP", "見送り"], ["PENDING", "判定待ち"], ["STARTED", "発走済み"], ["HIT", "的中レース"]];
function filterBar() {
  const venues = ["ALL", ...(S.data.venues || [])];
  return `<div class="chips">${FILTERS.map(([k, l]) => `<button class="chip ${S.filter === k ? "active" : ""}" data-filter="${k}">${l}</button>`).join("")}</div>
  <div class="chips">${venues.map((v) => `<button class="chip ${S.venue === v ? "active" : ""}" data-venue="${esc(v)}">${v === "ALL" ? "全競馬場" : esc(v)}</button>`).join("")}
  <span style="flex:0 0 10px"></span>${[["time", "発走時刻順"], ["venue", "競馬場別"], ["rno", "R番号順"]].map(([k, l]) => `<button class="chip ${S.sort === k ? "active" : ""}" data-sort="${k}">${l}</button>`).join("")}</div>`;
}
function filteredRaces() {
  let rs = (S.data.races || []).slice();
  if (S.venue !== "ALL") rs = rs.filter((r) => r.venue === S.venue);
  const f = S.filter;
  rs = rs.filter((r) => {
    const m = minsTo(r.post_time_jst);
    if (f === "BUY") return visibleTickets(r).length > 0;
    if (f === "SOON") return !r.started && m != null && m <= 30;
    if (f === "UPCOMING") return !r.started;
    if (f === "SKIP") return r.state === "SKIP" || r.state === "SKIP_SYSTEM";
    if (f === "PENDING") return r.state === "PENDING";
    if (f === "STARTED") return r.started;
    if (f === "HIT") return (r.tickets || []).some((t) => t.result === "HIT");
    return true;
  });
  const t = (r) => r.post_time_jst || "";
  if (S.sort === "time") rs.sort((a, b) => t(a).localeCompare(t(b)) || a.venue.localeCompare(b.venue));
  if (S.sort === "venue") rs.sort((a, b) => a.venue_code.localeCompare(b.venue_code) || a.race_no - b.race_no);
  if (S.sort === "rno") rs.sort((a, b) => a.race_no - b.race_no || t(a).localeCompare(t(b)));
  return rs;
}
function raceList() {
  const rs = filteredRaces();
  if (!rs.length) return `<div class="empty">該当レースなし</div>`;
  return rs.map((r) => {
    const [ic, lb, c] = raceState(r);
    const tv = visibleTickets(r);
    const hit = (r.tickets || []).some((t) => t.result === "HIT");
    const kinds = [r.surface, r.distance_m ? r.distance_m + "m" : "", `${r.starters}頭`].filter(Boolean).join(" ");
    const flags = [r.is_debut ? '<span class="badge">新馬</span>' : "", r.is_jump ? '<span class="badge">障害</span>' : "", r.grade ? `<span class="badge">${esc(r.grade)}</span>` : "",
      r.scratched && r.scratched.length ? `<span class="badge y">取消${r.scratched.length}</span>` : "", r.model_status !== "OK" ? '<span class="badge w">モデル対象外</span>' : "",
      r.odds ? "" : (!r.started ? '<span class="badge w">オッズ未取得</span>' : "")].join("");
    return `<div class="race s-${r.state}" data-race="${r.race_id}">
      <div class="time">${hm(r.post_time_jst)}<small>${r.started ? "発走済" : remain(r.post_time_jst)}</small></div>
      <div><div class="title">${esc(r.venue)}${r.race_no}R ${esc(r.race_name || "")}</div>
        <div class="meta">${esc(kinds)} ${flags}</div>
        <div class="meta">${tv.length ? `買い目 ${tv.length}点（${new Set(tv.map((t) => t.bet_ja + t.combo)).size}組）` : esc(r.state_reason || "")}</div>
        <div class="meta">${r.forecast_stage === "T5_FINAL" ? '<span class="badge g">T-5確定</span>' : r.forecast_stage === "T5_MISSED" ? '<span class="badge r">T-5未封印</span>' : '<span class="badge y">暫定</span>'}${r.volatility ? `<span class="badge">${esc(r.volatility)}</span>` : ""}${r.odds ? `<span class="small">オッズ${esc(r.odds.slot)} ${hm(r.odds.acquired_at_jst)}</span>` : ""}</div></div>
      <div class="state">${hit ? "🏆" : ic}<br><span class="badge ${c}">${lb}</span></div></div>`;
  }).join("");
}

function openRace(id, silent) {
  const r = (S.data.races || []).find((x) => x.race_id === id);
  if (!r) return;
  S.openRace = id;
  const [ic, lb, c] = raceState(r);
  const o = r.odds;
  const hs = (r.horses || []).slice().sort((a, b) => a.num - b.num);
  const rows = hs.map((h) => `<tr class="${h.abnormal ? "scr" : ""}">
      <td>${h.waku ?? ""}</td><td>${h.num}</td><td class="mark">${h.mark || ""}</td><td class="l">${esc(h.name)}${h.abnormal ? ` <span class="badge y">${esc(h.abnormal)}</span>` : ""}</td>
      <td class="l">${esc(h.jockey || "")}</td><td>${h.popularity ?? "—"}</td><td>${h.win_odds ?? "—"}</td>
      <td>${h.fused_rank ?? "—"}</td><td>${h.ai_rank ?? "—"}</td><td>${h.market_rank ?? "—"}</td><td>${pct(h.fused_win_prob)}</td><td>${pct(h.ai_win_prob)}</td><td>${h.win_ev == null ? NA : (h.win_ev * 100).toFixed(0) + "%"}</td></tr>`).join("");
  const det = hs.map((h) => `<details><summary>${h.num} ${esc(h.name)} ${h.mark || ""}</summary>
      <table><tbody>
      <tr><td class="l">枠番／馬番</td><td>${h.waku ?? "—"}／${h.num}</td></tr>
      <tr><td class="l">騎手</td><td>${esc(h.jockey || "—")}</td></tr>
      <tr><td class="l">人気／単勝オッズ</td><td>${h.popularity ?? "—"}／${h.win_odds ?? "—"}</td></tr>
      <tr><td class="l">複勝オッズ 下限／上限</td><td>${h.place_odds_low ?? "—"}／${h.place_odds_high ?? "—"}</td></tr>
      <tr><td class="l">融合／AI／市場 予測順位</td><td>${h.fused_rank ?? "—"}／${h.ai_rank ?? "—"}／${h.market_rank ?? "—"}</td></tr>
      <tr><td class="l">市場校正勝率（方式A）</td><td>${pct(h.p_market)}</td></tr>
      <tr><td class="l">AI単独勝率（F6）</td><td>${pct(h.ai_win_prob)}</td></tr>
      <tr><td class="l">AI単独勝率（F7a）</td><td>${pct(h.ai_f7a_prob)}</td></tr>
      <tr><td class="l">融合後勝率（M12）${r.forecast_stage === "T5_FINAL" ? "・T-5" : "・暫定"}</td><td>${pct(h.fused_win_prob)}</td></tr>
      ${r.forecast_stage === "T5_FINAL" ? `<tr><td class="l">融合後勝率（0834暫定時点）</td><td>${pct(h.fused_win_prob_0834)}</td></tr>` : ""}
      <tr><td class="l">予想基準オッズ（${esc(r.basis_odds ? r.basis_odds.slot : "")}）</td><td>${h.basis_odds ?? "—"}（${h.basis_pop ?? "—"}人気）</td></tr>
      <tr><td class="l">2着以内確率</td><td>${pct(h.top2_prob)}</td></tr>
      <tr><td class="l">3着以内確率${h.top3_model ? `<br><span class="small">${esc(h.top3_model)}</span>` : ""}</td><td>${pct(h.top3_prob)}</td></tr>
      <tr><td class="l">実複勝的中確率</td><td>${pct(h.place_hit_prob)}</td></tr>
      <tr><td class="l">単勝期待回収率（M12×基準オッズ）</td><td>${h.win_ev == null ? NA : pct(h.win_ev, 0)}</td></tr>
      <tr><td class="l">単勝期待回収率（AI単独）</td><td>${h.win_ev_ai == null ? NA : pct(h.win_ev_ai, 0)}</td></tr>
      <tr><td class="l">複勝期待回収率（下限）</td><td>${pct(h.place_ev, 0)}</td></tr>
      <tr><td class="l">予測信頼度（レース）</td><td>${esc(r.confidence || "未算出")}</td></tr>
      <tr><td class="l">使用モデル</td><td>${esc(h.model || "—")}</td></tr>
      ${Object.entries(h.all_models || {}).map(([k, v]) => `<tr><td class="l small">${esc(k)}</td><td>${pct(v)}</td></tr>`).join("")}
      </tbody></table></details>`).join("");
  const tks = visibleTickets(r).map((t) => ticketHtml(t, r)).join("") || `<div class="small">${esc(r.state_reason || "買い目なし")}</div>`;
  const dec = r.decision || {};
  const reasons = (obj) => Object.entries(obj || {}).map(([k, v]) => `<span class="badge">${esc(k)} ${v}</span>`).join("") || "—";
  const res = r.result ? `<div class="section-title">結果・払戻（${r.result.report_type === "CONFIRMED" ? "確定" : r.result.report_type === "PRELIMINARY" ? "速報" : esc(r.result.report_type)}）</div>
      <div class="tablewrap"><table><thead><tr><th class="l">券種</th><th class="l">組番</th><th>払戻(100円)</th><th>人気</th></tr></thead><tbody>
      ${Object.entries(r.result.payouts || {}).flatMap(([b, arr]) => arr.map((p) => `<tr><td class="l">${esc(b)}</td><td class="l">${esc(p.combination)}</td><td>${yen(p.payout_yen_100)}</td><td>${p.popularity ?? "—"}</td></tr>`)).join("")}
      </tbody></table></div><div class="small">返還馬番：${(r.result.refund_horses || []).join(",") || "なし"}</div>` : "";
  $("modalContent").innerHTML = `
    <h2 style="margin:4px 0">${esc(r.venue)}${r.race_no}R ${esc(r.race_name || "")} ${ic}<span class="badge ${c}">${lb}</span></h2>
    <div class="cards">
      ${card("発走時刻", `${hm(r.post_time_jst)} <span class="small">${r.started ? "発走済" : remain(r.post_time_jst)}</span>`)}
      ${card("コース", `${esc(r.surface)} ${r.distance_m ?? "—"}m`)}${card("条件", `${esc(r.grade || "")} <span class="small">条件コード${esc(r.joken_code)}</span>`)}
      ${card("出走頭数", `${r.starters}頭`)}${card("馬場／天候", `${esc(r.going || "—")}／${esc(r.weather || "—")}`)}
      ${card("波乱度", r.volatility ? `${esc(r.volatility)}<div class="small">${esc(r.regime || "")}</div>` : '<span class="small">未算出</span>')}${card("予測信頼度", r.confidence ?? '<span class="small">未算出</span>')}
      ${card("予想段階", `${r.forecast_stage === "T5_FINAL" ? "🟢" : r.forecast_stage === "T5_MISSED" ? "🔴" : "🟡"} <span style="font-size:13px">${esc(r.forecast_stage_label || "")}</span>`)}
      ${card("日中取得", ["T60", "T30", "T10", "T5"].map((k) => `${k}:${r.intraday_slots && r.intraday_slots[k] ? (r.intraday_slots[k] === "CAPTURED" ? "✔" : "✖") : "—"}`).join(" "))}
      ${card("オッズ取得時刻", o ? `${hms(o.acquired_at_jst)}<div class="small">${esc(o.slot)}・発表${hm(o.announced_at_jst)}・${o.age_min}分前${o.stale ? " ⚠古い" : ""}</div>` : '<span class="small">未取得</span>')}
    </div>
    ${r.model_reason ? `<div class="banner warn">${esc(r.model_reason)}</div>` : ""}
    ${r.method_d ? `<div class="small">方式D 生成AI（発走前封印）：${esc(r.method_d.pick)} ${esc(r.method_d.horse)}（${esc(r.method_d.decision)}）${esc(r.method_d.rationale || "")}</div>` : ""}
    ${(r.post_time_changes || []).length ? `<div class="banner warn">発走時刻変更：${r.post_time_changes.map((x) => `${hm(x.from)}→${hm(x.to)}`).join(", ")}</div>` : ""}
    <div class="section-title">買い目</div>${tks}
    <div class="small">判定：評価戦略 ${dec.strategies_evaluated ?? 0}件 / 選択 ${dec.selected ?? 0}件<br>戦略上の見送り：${reasons(dec.strategy_skip_reasons)}<br>システム側（未接続・データ不足）：${reasons(dec.system_reasons)}</div>
    ${res}
    <div class="section-title">全頭予想（${esc(r.primary_model || "—")}・${esc(r.forecast_stage_label || "")}）</div>
    <div class="tablewrap"><table><thead><tr><th>枠</th><th>馬</th><th>印</th><th class="l">馬名</th><th class="l">騎手</th><th>人気</th><th>単勝</th><th>融合順</th><th>AI順</th><th>市場順</th><th>融合勝率</th><th>AI勝率</th><th>単期待</th></tr></thead><tbody>${rows}</tbody></table></div>
    <div class="small">印◎○▲△☆は予想エンジン（${esc(S.data.sources?.bundle?.point || "")}）の出力、注＝印なし馬で単勝期待回収率100%以上の最大（アプリ表示規則）。人気・単勝は最新オッズ（${o ? `${esc(o.slot)} ${hms(o.acquired_at_jst)}` : "未取得"}）、確率・期待値は予想基準オッズ時点。</div>
    <div class="section-title">馬別詳細（タップで展開）</div>${det}`;
  $("modal").classList.remove("hidden");
  if (!silent) $("modal").scrollTop = 0;
}

function ticketHtml(t, r) {
  const [ic, lb, c] = ticketState(t, r);
  const same = t.n_strategies_same_ticket > 1 ? `<span class="badge g">${t.n_strategies_same_ticket}戦略一致</span>` : "";
  return `<div class="ticket"><div class="h"><span>${ic} ${esc(r.venue)}${r.race_no}R ${esc(t.bet_ja)} ${esc(t.combo)} ${esc((t.horse_names || []).join("・"))}</span><span class="badge ${c}">${lb}</span></div>
    <div class="d">発走 ${hm(r.post_time_jst)}　仮想 ${yen(t.stake)}（1点）${same}<br>
    ${esc(t.p_label || "予測的中確率")} ${pct(t.p)}（戦略モデル確率 ${pct(t.p_strategy)}）<br>
    判定時オッズ ${t.decision_odds ?? "—"}（${esc(t.decision_odds_slot || "")}）　期待値 ${t.decision_ev == null ? NA : t.decision_ev.toFixed(3)}　期待回収率 ${t.decision_ev == null ? NA : pct(t.decision_ev, 0)}<br>
    ${t.t5_odds != null ? `T-5：オッズ ${t.t5_odds}　M12 ${pct(t.t5_p)}　期待値 ${t.t5_ev == null ? "—" : t.t5_ev.toFixed(3)}<br>` : ""}
    最新オッズ ${t.current_odds ?? "—"}${r.odds ? `（${esc(r.odds.slot)} ${hms(r.odds.acquired_at_jst)}）` : ""}<br>
    戦略 <b>${esc(t.strategy_key)}</b> ${esc(t.strategy_name || "")}<br>使用モデル ${esc(t.model || "—")}　判定 ${esc(t.decision_point || "")}（${hms(S.data.sources?.bundle?.sealed_at_jst || S.data.sources?.decision?.sealed_at_jst)}封印）${t.upstream_status ? `・エンジン状態「${esc(t.upstream_status)}」` : ""}<br>
    ${t.n_strategies_same_ticket > 1 ? `一致戦略：${t.same_ticket_strategies.map(esc).join(", ")}<br>` : ""}
    ${t.result ? `結果 ${lb}　払戻 ${yen(t.payout)}　返還 ${yen(t.refund)}（${esc(t.report_type || "")}）` : ""}</div></div>`;
}

function viewTickets() {
  const rs = filteredRaces().filter((r) => visibleTickets(r).length);
  const hiddenN = S.hidden.size;
  const body = rs.map((r) => `<div class="section-title">${hm(r.post_time_jst)} ${esc(r.venue)}${r.race_no}R ${esc(r.race_name || "")}</div>` + visibleTickets(r).map((t) => ticketHtml(t, r)).join("")).join("");
  return `${filterBar()}${hiddenN ? `<div class="banner warn">${hiddenN}戦略を非表示中（表示設定のみ。研究記録・集計からは除外されません）</div>` : ""}${body || '<div class="empty">買い目のあるレースはありません</div>'}`;
}

function viewResults() {
  const d = S.data;
  const rs = (d.races || []).filter((r) => r.started || r.result);
  const rows = rs.map((r) => {
    const t = r.tickets || []; const st = t.reduce((a, x) => a + x.stake, 0); const pay = t.reduce((a, x) => a + (x.payout || 0), 0); const rf = t.reduce((a, x) => a + (x.refund || 0), 0);
    const win = r.result && r.result.payouts && r.result.payouts.WIN && r.result.payouts.WIN[0];
    return `<tr data-race="${r.race_id}"><td class="l">${hm(r.post_time_jst)} ${esc(r.venue)}${r.race_no}R</td><td>${win ? esc(win.combination) : "—"}</td><td>${r.result ? (r.result.report_type === "CONFIRMED" ? "確定" : "速報") : "結果待ち"}</td><td>${t.length}</td><td>${yen(st)}</td><td>${r.result ? yen(pay) : "—"}</td><td>${r.result ? yen(rf) : "—"}</td></tr>`;
  }).join("");
  return `<div class="section-title">${dLabel(d.date)} 結果・仮想精算（戦略別原本）</div>
    ${pnlCards(d.summary?.virtual_by_strategy_raw)}
    <div class="section-title">重複排除後</div>${pnlCards(d.summary?.virtual_dedup)}
    <div class="tablewrap"><table><thead><tr><th class="l">レース</th><th>1着</th><th>区分</th><th>点数</th><th>購入</th><th>払戻</th><th>返還</th></tr></thead><tbody>${rows || '<tr><td class="l" colspan="7">発走済みレースはまだありません</td></tr>'}</tbody></table></div>
    ${(d.settlement_history || []).length ? `<div class="section-title">訂正履歴</div><div class="small">${d.settlement_history.map((h) => esc(h.ticket_id)).join("<br>")}</div>` : ""}
    ${renderCumulative()}`;
}

function renderCumulative() {
  const c = S.cum; if (!c) return "";
  const days = (c.days_dedup || []).filter((x) => x.settled);
  let cum = 0; const pts = days.map((x) => (cum += x.net || 0));
  const svg = pts.length ? sparkline(pts) : '<div class="small">精算済みの前向き成績はまだありません（バックテスト成績は「戦略」タブに分離表示）</div>';
  const dimTable = (name, obj) => { const e = Object.entries(obj || {}); if (!e.length) return ""; return `<details><summary>${name}別</summary><div class="tablewrap"><table><thead><tr><th class="l">${name}</th><th>点数</th><th>購入</th><th>払戻</th><th>収支</th><th>回収率</th><th>的中率</th></tr></thead><tbody>${e.map(([k, a]) => `<tr><td class="l">${esc(k)}</td><td>${a.tickets}</td><td>${yen(a.stake)}</td><td>${yen(a.payout)}</td><td>${yen(a.net)}</td><td>${a.roi == null ? "—" : pct(a.roi)}</td><td>${pct(a.hit_rate)}</td></tr>`).join("")}</tbody></table></div></details>`; };
  return `<div class="section-title">累積成績（前向き仮想・精算済みのみ）</div>${svg}
    <div class="tablewrap"><table><thead><tr><th class="l">日付</th><th>点数</th><th>精算</th><th>購入</th><th>払戻</th><th>収支</th><th>回収率</th></tr></thead><tbody>
    ${(c.days_dedup || []).map((x) => `<tr><td class="l">${dLabel(x.date)}</td><td>${x.tickets ?? 0}</td><td>${x.settled ?? 0}</td><td>${yen(x.stake)}</td><td>${x.settled ? yen(x.payout) : "—"}</td><td>${x.net == null ? "—" : yen(x.net)}</td><td>${x.roi == null ? "—" : pct(x.roi)}</td></tr>`).join("")}
    </tbody></table></div>
    ${dimTable("戦略", c.by?.strategy)}${dimTable("競馬場", c.by?.venue)}${dimTable("券種", c.by?.bet)}${dimTable("モデル", c.by?.model)}${dimTable("波乱度", c.by?.volatility)}`;
}
function sparkline(pts) {
  const w = 320, h = 80, mn = Math.min(0, ...pts), mx = Math.max(0, ...pts), sp = mx - mn || 1;
  const xy = pts.map((v, i) => `${(i / Math.max(1, pts.length - 1)) * w},${h - ((v - mn) / sp) * h}`).join(" ");
  return `<svg viewBox="0 0 ${w} ${h}" style="width:100%;height:90px;background:var(--navy2);border-radius:8px"><line x1="0" x2="${w}" y1="${h - ((0 - mn) / sp) * h}" y2="${h - ((0 - mn) / sp) * h}" stroke="#64748b" stroke-dasharray="3"/><polyline fill="none" stroke="#22c55e" stroke-width="2" points="${xy}"/></svg><div class="small">累積純収支（重複排除後）</div>`;
}

function viewStrategies() {
  if (S.strategiesDate !== S.date) { loadStrategies().then(render); return `<div class="empty">戦略一覧を読み込み中…</div>`; }
  const all = S.strategies || [];
  if (!all.length) return `<div class="empty">戦略一覧がありません</div>`;
  const fams = ["ALL", ...Array.from(new Set(all.map((s) => s.family))).sort()];
  const q = S.stratQuery.toLowerCase();
  const list = all.filter((s) => (S.stratFamily === "ALL" || s.family === S.stratFamily) && (S.stratConn === "ALL" || s.connection === S.stratConn) &&
    (!q || `${s.key} ${s.name} ${s.summary} ${s.model}`.toLowerCase().includes(q)));
  const conn = { CONNECTED: ["接続済", "g"], NOT_CONNECTED: ["未接続", "w"], NOT_IN_DAILY_ENGINE: ["日次エンジン対象外", "w"] };
  const cnt = (k) => all.filter((s) => s.connection === k).length;
  const rows = list.slice(0, 300).map((s) => {
    const bt = s.backtest || {}; const td = s.today || {}; const [cl, cc] = conn[s.connection] || [s.connection, "w"];
    return `<details><summary><label class="toggle" onclick="event.stopPropagation()"><input type="checkbox" data-strat="${esc(s.key)}" ${S.hidden.has(s.key) ? "" : "checked"}>表示</label>
      <b>${esc(s.display_id)}</b> <span class="badge ${cc}">${cl}</span> ${esc(s.bet || "")} ${td.tickets ? `<span class="badge g">本日${td.tickets}点</span>` : ""}</summary>
      <table><tbody>
      <tr><td class="l">戦略名称</td><td class="l" style="white-space:normal">${esc(s.name)}</td></tr>
      <tr><td class="l">概要・購入条件</td><td class="l" style="white-space:normal">${esc(s.summary || "—")}</td></tr>
      <tr><td class="l">使用モデル</td><td class="l">${esc(s.model || "—")}</td></tr>
      <tr><td class="l">区分／評価クラス</td><td class="l" style="white-space:normal">${esc(s.lifecycle || "—")}／${esc(s.evaluation_class || "—")}</td></tr>
      <tr><td class="l">オッズ時点</td><td class="l" style="white-space:normal">${esc(s.odds_timing || "—")}</td></tr>
      <tr><td class="l">過去検証（${esc(bt.eval_unit || "")}）</td><td class="l" style="white-space:normal">${bt.races != null ? `${bt.races}R・的中率${pct(bt.hit_rate)}・回収率${bt.roi_pct}%・収支${yen(bt.net_yen)}` : esc(bt.summary || "—")}</td></tr>
      <tr><td class="l">前向き検証</td><td class="l">${(() => { const a = S.cum?.by?.strategy?.[s.key]; return a ? `${a.tickets}点・的中率${pct(a.hit_rate)}・回収率${a.roi == null ? "—" : pct(a.roi)}・収支${yen(a.net)}` : "精算実績なし"; })()}</td></tr>
      <tr><td class="l">本日</td><td class="l" style="white-space:normal">${td.races ? `判定${td.races}R・選択${td.selected}・対象外${td.not_applicable}・未実行${td.not_executed}・買い目${td.tickets}点` : "当日判定なし"}${s.today_main_skip_reason ? `（主な見送り理由：${esc(s.today_main_skip_reason)}）` : ""}</td></tr>
      <tr><td class="l">日次接続可否</td><td class="l" style="white-space:normal">${esc(s.daily_feasibility || "—")}</td></tr>
      </tbody></table></details>`;
  }).join("");
  return `<div class="small">全${all.length}戦略（接続済 ${cnt("CONNECTED")}／未接続 ${cnt("NOT_CONNECTED")}／日次エンジン対象外 ${cnt("NOT_IN_DAILY_ENGINE")}）。一覧は調査対象であり、一律に採用済みではありません。表示ON/OFFは画面表示のみで研究記録を除外しません。</div>
    <input id="stratQ" placeholder="戦略ID・名称・モデルで検索" value="${esc(S.stratQuery)}" style="width:100%;padding:8px;margin:6px 0;border-radius:8px;background:var(--navy2);color:var(--text);border:1px solid var(--line)">
    <div class="chips">${fams.map((f) => `<button class="chip ${S.stratFamily === f ? "active" : ""}" data-fam="${esc(f)}">${f === "ALL" ? "全系列" : esc(f)}</button>`).join("")}</div>
    <div class="chips">${[["ALL", "全接続状態"], ["CONNECTED", "接続済"], ["NOT_CONNECTED", "未接続"], ["NOT_IN_DAILY_ENGINE", "対象外"]].map(([k, l]) => `<button class="chip ${S.stratConn === k ? "active" : ""}" data-conn="${k}">${l}</button>`).join("")}
    <button class="chip" id="btnShowAll">全て表示ON</button></div>
    <div class="small">${list.length}件${list.length > 300 ? "（先頭300件を表示。検索で絞り込んでください）" : ""}</div>${rows}`;
}

function viewMethods() {
  const d = S.data; const m = d.sources?.methods || {};
  const rs = (d.races || []).filter((r) => r.model_status === "OK");
  const M = { A: { hit: 0 }, B: { hit: 0 }, C: { hit: 0 }, D: { hit: 0 } }; let settled = 0, agreeBC = 0;
  const rows = rs.map((r) => {
    const hs = (r.horses || []).filter((h) => !h.abnormal);
    const A = hs.find((h) => h.market_rank === 1), B = hs.find((h) => h.ai_rank === 1), C = hs.find((h) => h.fused_rank === 1);
    const D = r.method_d ? { num: +r.method_d.pick, name: r.method_d.horse } : null;
    if (B && C && B.num === C.num) agreeBC++;
    const w = r.result?.payouts?.WIN?.[0]?.combination;
    if (w) { settled++; [["A", A], ["B", B], ["C", C], ["D", D]].forEach(([k, x]) => { if (x && +w === x.num) M[k].hit++; }); }
    const c = (x) => (x ? `${x.num} ${esc(x.name)}` : "—");
    return `<tr data-race="${r.race_id}"><td class="l">${hm(r.post_time_jst)} ${esc(r.venue)}${r.race_no}R</td><td class="l">${c(A)}</td><td class="l">${c(B)}</td><td class="l">${c(C)}</td><td class="l">${c(D)}</td><td>${w ?? "—"}</td></tr>`;
  }).join("");
  const hr = (k) => (settled ? `${M[k].hit}/${settled}（${((M[k].hit / settled) * 100).toFixed(1)}%）` : "結果待ち");
  return `<div class="section-title">AI予想方式の比較（本命＝各方式の1位）</div>
    <div class="cards">${card("A 市場オッズ単独", esc(m.A_market || "—"))}${card("B 365 AI単独", esc(m.B_ai_only || "—"))}${card("C M12市場融合", esc(m.C_m12_fusion || "—"))}${card("D 生成AI独自", esc(m.D_generative_ai || "—"))}</div>
    <div class="small">同一レース・同一時点（予想封印 ${hms(d.sources?.bundle?.sealed_at_jst)}）で比較。A＝1番人気、B＝F6単独、C＝M12融合（T-5封印後はT-5値）、D＝発走前封印された生成AI判断。未接続の方式は他方式で代用しません。買い目・収支の方式別比較は、本アプリでは購入戦略（PSR）の仮想精算のみ表示し、方式別の仮想購入は未実装です。</div>
    <div class="cards">${card("対象レース", rs.length)}${card("B・C本命一致", `${agreeBC}R`)}${card("本命的中 A", hr("A"))}${card("本命的中 B", hr("B"))}${card("本命的中 C", hr("C"))}${card("本命的中 D", hr("D"))}</div>
    <div class="tablewrap"><table><thead><tr><th class="l">レース</th><th class="l">A 市場</th><th class="l">B AI</th><th class="l">C M12</th><th class="l">D 生成AI</th><th>1着</th></tr></thead><tbody>${rows}</tbody></table></div>
    <div class="section-title">資金配分（研究用）</div><div class="small">均等100円購入のみ実装・表示しています（全買い目1点100円）。個別ケリー・1/4ケリー・同時ケリー・仮想資金別シミュレーションは本アプリでは未実装のため表示しません。</div>`;
}

function viewInfo() {
  const d = S.data, src = d.sources || {};
  return `<div class="section-title">状態アイコン</div><div class="legend">
    🟢 最終判定済み・仮想購入　🟡 暫定購入候補　🔵 判定待ち　⚪ 見送り　🟣 発走済み　🔴 データ異常／オッズ古い　🏆 的中　❌ 不的中　↩ 返還</div>
    <div class="section-title">見送り理由の区別</div><div class="legend">戦略上の見送り：期待値不足・波乱度条件外・オッズ条件外・対象レース条件外<br>システム側：データ不足・モデル未接続・オッズ未接続/取得失敗</div>
    <div class="section-title">データの出所（読み取りのみ）</div><div class="small" style="line-height:1.7">
    出馬表：${esc(src.card?.card_dir)}（取得完了 ${hms(src.card?.acquisition_finished_at)}）<br>
    予測：SP5封印 ${hms(src.predictions?.sealed_at)}・${src.predictions?.rows ?? "—"}頭/${src.predictions?.races ?? "—"}R・SHA一致 ${src.predictions?.predictions_sha256_verified ? "✔" : "✖"}<br>
    購入判定：${esc(src.decision?.point || "—")}・封印 ${hms(src.decision?.sealed_at_jst)}・SHA一致 ${src.decision?.seal_verified ? "✔" : "✖"}<br>
    オッズ：受領${src.odds?.receipts ?? 0}件・単勝O1 ${src.odds?.o1_records ?? 0}件・最終取得 ${hms(src.odds?.latest_acquired_at_jst)}<br>
    結果(HR)：${src.results?.races_with_hr ?? 0}R　変更情報：取消${src.changes?.scratch ?? 0}・時刻変更${src.changes?.post_time_change ?? 0}・騎手変更${src.changes?.jockey_change ?? 0}</div>
    <div class="section-title">ホーム画面への追加</div><div class="small" style="line-height:1.7">iPhone：Safariで開き 共有 → 「ホーム画面に追加」。Android：Chromeのメニュー → 「アプリをインストール／ホーム画面に追加」。PC：アドレスバーのインストールアイコン。</div>
    <div class="section-title">安全設計</div><div class="small" style="line-height:1.7">本アプリ（公開）にはデータ・トークンを含みません。データは非公開リポジトリから端末ごとの読み取り専用トークンで取得し、Service Workerはデータをキャッシュしません。地方競馬版とは別のリポジトリ・保存キー・キャッシュ名を使います。実購入・自動投票の機能はありません。</div>`;
}

/* ---------------- events ---------------- */
function bindView() {
  const v = $("view");
  v.querySelectorAll("[data-filter]").forEach((b) => (b.onclick = () => { S.filter = b.dataset.filter; render(); }));
  v.querySelectorAll("[data-venue]").forEach((b) => (b.onclick = () => { S.venue = b.dataset.venue; render(); }));
  v.querySelectorAll("[data-sort]").forEach((b) => (b.onclick = () => { S.sort = b.dataset.sort; render(); }));
  v.querySelectorAll("[data-pnl]").forEach((b) => (b.onclick = () => { S.pnlMode = b.dataset.pnl; render(); }));
  v.querySelectorAll("[data-race]").forEach((b) => (b.onclick = () => openRace(b.dataset.race)));
  v.querySelectorAll("[data-fam]").forEach((b) => (b.onclick = () => { S.stratFamily = b.dataset.fam; render(); }));
  v.querySelectorAll("[data-conn]").forEach((b) => (b.onclick = () => { S.stratConn = b.dataset.conn; render(); }));
  v.querySelectorAll("[data-strat]").forEach((c) => (c.onchange = () => {
    c.checked ? S.hidden.delete(c.dataset.strat) : S.hidden.add(c.dataset.strat);
    localStorage.setItem(K.hidden, JSON.stringify([...S.hidden]));
  }));
  const q = $("stratQ"); if (q) q.onchange = () => { S.stratQuery = q.value; render(); };
  const all = $("btnShowAll"); if (all) all.onclick = () => { S.hidden.clear(); localStorage.setItem(K.hidden, "[]"); render(); };
}

function init() {
  $("inputRepo").value = S.repo;
  $("btnAuth").onclick = () => $("authPanel").classList.toggle("hidden");
  $("btnCloseAuth").onclick = () => $("authPanel").classList.add("hidden");
  $("btnSaveAuth").onclick = () => {
    S.repo = $("inputRepo").value.trim() || DEFAULT_REPO; S.token = $("inputToken").value.trim();
    localStorage.setItem(K.repo, S.repo); if (S.token) localStorage.setItem(K.token, S.token);
    $("inputToken").value = ""; $("authPanel").classList.add("hidden"); refresh(true);
  };
  $("btnClearAuth").onclick = () => { [K.token, K.last].forEach((k) => localStorage.removeItem(k)); S.token = ""; S.data = null; render(); };
  $("btnRefresh").onclick = () => { S.countdown = REFRESH_SEC; refresh(true); };
  $("dateSelect").onchange = (e) => { S.date = e.target.value; S.data = null; S.strategiesDate = null; refresh(true); };
  const shift = (k) => { const ds = Array.from(new Set([S.today, ...S.dates])).sort(); const i = ds.indexOf(S.date); const j = i + k; if (j >= 0 && j < ds.length) { S.date = ds[j]; S.data = null; S.strategiesDate = null; refresh(true); } };
  $("btnPrevDay").onclick = () => shift(-1); $("btnNextDay").onclick = () => shift(1);
  $("btnToday").onclick = () => { S.date = todayJst(); S.data = null; S.strategiesDate = null; refresh(true); };
  document.querySelectorAll("#mainTabs button").forEach((b) => (b.onclick = () => { S.tab = b.dataset.tab; render(); window.scrollTo(0, 0); }));
  $("btnCloseModal").onclick = () => { $("modal").classList.add("hidden"); S.openRace = null; };
  setInterval(() => {
    S.countdown -= 1;
    if (todayJst() !== S.today && S.date === S.today) { S.date = todayJst(); S.data = null; }   // JST date rollover
    if (S.countdown <= 0) { S.countdown = REFRESH_SEC; if (S.date === todayJst() || !S.data) refresh(false); }
    $("countdown").textContent = S.countdown;
  }, 1000);
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => {});
  refresh(true);
}
init();
