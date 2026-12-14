/* 競馬予想365｜中央競馬 (JRA) — public PWA shell. Contains NO race data, NO credentials.
   Data is read at runtime from the PRIVATE repo jra-daily-private-feed with a per-device read-only token. */
"use strict";
const APP_VERSION = "1.2.6";
const P = "jra365_";                      // storage prefix: independent from the NAR app (nar_mobile_*)
const K = { repo: P + "repo", token: P + "token", last: P + "last_valid", hidden: P + "hidden_strategies", prefs: P + "prefs", mode: P + "store_mode" };
// J06: secrets/data can be kept only for this tab (sessionStorage) instead of the device (localStorage).
// Both are per-ORIGIN: other apps on the same github.io origin can read them, see 説明 > 安全設計.
const STORE_MODE = localStorage.getItem(K.mode) === "session" ? "session" : "local";
const SEC = STORE_MODE === "session" ? sessionStorage : localStorage;
const DEFAULT_REPO = "shigetakamatsumoto-ops/jra-daily-private-feed";
const REFRESH_SEC = 30;
const STALE_PUBLISH_MIN = 6;              // feed older than this while races remain = stale warning

const S = {
  repo: localStorage.getItem(K.repo) || DEFAULT_REPO,
  token: SEC.getItem(K.token) || "",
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
function sgn(v) { return v == null ? "—" : (v > 0 ? "+" : "") + yen(v); }
function dt(iso) { if (!iso) return "—"; const d = new Date(new Date(iso).getTime() + 9*3600e3).toISOString(); return `${+d.slice(5, 7)}/${+d.slice(8, 10)} ${d.slice(11, 16)}`; }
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

/* Error classes (never include the token): AUTH 401 / NO_ACCESS repo-404 / FORBIDDEN 403 / RATE_LIMIT / NOT_FOUND file-404 / NETWORK / PARSE / HTTP */
function apiErr(kind, msg, path, status) { const e = new Error(msg); e.kind = kind; e.path = path; e.status = status; if (kind === "NOT_FOUND") e.code = 404; return e; }
const ERR_JA = {
  AUTH: "認証失敗（401）：トークンが無効・期限切れ・入力誤りです。🔑から再設定してください。",
  NO_ACCESS: "アクセス不可（404）：このトークンでは非公開リポジトリが見えません。トークンの対象リポジトリに jra-daily-private-feed が含まれているか、リポジトリ名が正しいか確認してください（GitHubは権限のない非公開リポジトリを「存在しない」と返します）。",
  FORBIDDEN: "権限不足（403）：トークンに Contents: Read-only 権限がありません。",
  RATE_LIMIT: "GitHub API の利用制限に達しました。しばらく待つと自動で再取得します。",
  NETWORK: "通信障害：ネットワークに接続できません。",
  PARSE: "データ解析失敗：配信ファイルを読み取れませんでした（配信途中の可能性）。",
  HTTP: "GitHub API エラー",
};
async function ghFetch(url, path) {
  let r;
  try {
    r = await fetch(url, { cache: "no-store", headers: { Authorization: `Bearer ${S.token}`, Accept: "application/vnd.github.raw+json", "X-GitHub-Api-Version": "2022-11-28" } });
  } catch (e) { throw apiErr("NETWORK", ERR_JA.NETWORK, path, 0); }
  if (r.ok) return r;
  const rem = r.headers.get("x-ratelimit-remaining");
  if (r.status === 401) throw apiErr("AUTH", ERR_JA.AUTH, path, 401);
  if (r.status === 429 || (r.status === 403 && rem === "0")) throw apiErr("RATE_LIMIT", ERR_JA.RATE_LIMIT, path, r.status);
  if (r.status === 403) throw apiErr("FORBIDDEN", ERR_JA.FORBIDDEN, path, 403);
  if (r.status === 404) throw apiErr("NOT_FOUND", `NOT_FOUND ${path}`, path, 404);
  throw apiErr("HTTP", `${ERR_JA.HTTP} HTTP ${r.status}（${path}）`, path, r.status);
}
async function getJson(path) {
  if (LOCAL_TEST) {
    let r;
    try { r = await fetch(`./${path}?t=${Date.now()}`, { cache: "no-store" }); } catch (e) { throw apiErr("NETWORK", ERR_JA.NETWORK, path, 0); }
    if (r.status === 404) throw apiErr("NOT_FOUND", `NOT_FOUND ${path}`, path, 404);
    if (!r.ok) throw apiErr("HTTP", `HTTP_${r.status} ${path}`, path, r.status);
    try { return await r.json(); } catch (e) { throw apiErr("PARSE", ERR_JA.PARSE, path, 200); }
  }
  if (!S.token) throw apiErr("AUTH", "AUTH_REQUIRED", path, 0);
  const r = await ghFetch(`https://api.github.com/repos/${S.repo}/contents/${path}?ref=main&t=${Date.now()}`, path);
  try { return await r.json(); } catch (e) { throw apiErr("PARSE", ERR_JA.PARSE, path, 200); }
}
// A 404 on a file is only "no data" when the repository itself is visible to this token.
async function repoVisible() {
  if (LOCAL_TEST) return true;
  try { await ghFetch(`https://api.github.com/repos/${S.repo}?t=${Date.now()}`, "(repository)"); return true; }
  catch (e) { if (e.kind === "NOT_FOUND") return false; throw e; }
}
async function diagnose() {
  const out = [];
  const step = async (name, fn) => { try { const m = await fn(); out.push(`✔ ${name}${m ? "：" + m : ""}`); return true; } catch (e) { out.push(`✖ ${name}：${e.kind || ""} ${e.status ?? ""} ${e.kind === "NOT_FOUND" ? "なし" : esc(e.message)}`); return false; } };
  out.push(`アプリ v${APP_VERSION}／取得先 https://api.github.com/repos/${esc(S.repo)}/contents/…?ref=main／トークン ${S.token ? "設定済み（内容は表示しません）" : "未設定"}／保存方式 ${STORE_MODE}`);
  if (await step("リポジトリへのアクセス", async () => { if (!(await repoVisible())) throw apiErr("NO_ACCESS", ERR_JA.NO_ACCESS, "(repository)", 404); return S.repo; })) {
    await step("data/index.json", async () => { const j = await getJson("data/index.json"); return `最新 ${j.latest_date}・${(j.available_dates || []).length}日分`; });
    await step(`data/daily/${S.date}.json`, async () => { const j = await getJson(`data/daily/${S.date}.json`); return `${j.schema_version}・${(j.races || []).length}R・配信 ${hms(j.published_at_jst)}`; });
    await step("data/cumulative_stats.json", async () => { const j = await getJson("data/cumulative_stats.json"); return j.schema_version; });
  }
  if ("serviceWorker" in navigator) { const rg = await navigator.serviceWorker.getRegistration("./"); out.push(`Service Worker：${rg ? (rg.active ? "有効" : "登録中") : "未登録"}（データはキャッシュしません）`); }
  return out;
}

async function refresh(manual) {
  S.today = todayJst();
  if (!S.token) { $("authPanel").classList.remove("hidden"); render(); return; }
  try {
    try {
      const idx = await getJson("data/index.json");
      S.dates = (idx.available_dates || []).slice().sort().reverse();
    } catch (e) { if (e.kind !== "NOT_FOUND") throw e; if (!(await repoVisible())) throw apiErr("NO_ACCESS", ERR_JA.NO_ACCESS, "(repository)", 404); }
    let d = null;
    try { d = await getJson(`data/daily/${S.date}.json`); }
    catch (e) { if (e.kind !== "NOT_FOUND") throw e; if (!(await repoVisible())) throw apiErr("NO_ACCESS", ERR_JA.NO_ACCESS, "(repository)", 404); }
    S.data = d;
    S.fromCache = false; S.errKind = "";
    S.lastFetchOk = new Date().toISOString();
    S.fetchError = d ? "" : `${dLabel(S.date)} の配信データはありません（リポジトリ接続は正常。非開催日または未生成）${S.dates.length ? `。配信済みの日付：${S.dates.slice(0, 5).map(dLabel).join("、")}` : ""}`;
    if (d && d.date === S.today) { try { SEC.setItem(K.last, JSON.stringify(d)); } catch {} }
    try { S.cum = await getJson("data/cumulative_stats.json"); } catch {}
    if (S.strategiesDate !== S.date) await loadStrategies();   // purchase conditions are shown on tickets too
  } catch (e) {
    S.errKind = e.kind || "HTTP";
    S.fetchError = `取得失敗：${e.kind === "NOT_FOUND" ? esc(e.message) : e.message}（${hms(new Date().toISOString())}）`;
    if (e.kind === "AUTH" || e.kind === "NO_ACCESS" || e.kind === "FORBIDDEN") $("authPanel").classList.remove("hidden");
    if (!S.data) {
      try { const c = JSON.parse(SEC.getItem(K.last) || "null"); if (c && c.date === S.date) { S.data = c; S.fromCache = true; } } catch {}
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
  if (t.result === "REFUND") return ["↩", t.refund_reason === "RACE_CANCELLED_KUBUN_9" ? "返還（レース中止）" : "返還", "y"];
  if (t.pending_reason) return ["⏸", t.pending_reason.startsWith("RECORD_DELETED") ? "保留（払戻レコード削除・不的中にしない）" : "保留（未定義のデータ区分）", "y"];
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

// The feed is "stopped" when a race day is not finished upstream and nothing has been published for STALE_PUBLISH_MIN.
// Then every live status in the file (総合・上流) is only the state at the last publish and must not be shown as current.
function feedAgeMin(d) { return d && d.published_at_jst ? (Date.now() - new Date(d.published_at_jst).getTime()) / 60000 : null; }
function feedStale(d) {
  if (!d || d.status !== "ACTIVE_RACE_DAY") return false;
  const st = d.ops?.upstream?.state;
  if (st === "FINISHED" || st === "FINISHED_WITH_GAPS") return false;
  const age = feedAgeMin(d);
  return age != null && age > STALE_PUBLISH_MIN;
}
const STALE_LABEL = ["不明（配信停止）", "r"];
function renderBanner() {
  const b = $("staleBanner"); const d = S.data; let msg = "", cls = "";
  if (S.fetchError && S.fromCache) { msg = `⚠ 通信障害：${esc(S.fetchError)}。表示は前回取得分（配信 ${hms(d && d.published_at_jst)}）で、最新ではありません。`; }
  else if (S.fetchError && !d) { msg = esc(S.fetchError); cls = "warn"; }
  else if (d && feedStale(d) && d.date !== S.today) {
    msg = `🔴 この開催日の配信は未完了のまま停止しています（最終配信 ${hms(d.published_at_jst)}）。状態は最終配信時点のものです。`;
  }
  else if (d && d.date === S.today) {
    const age = feedAgeMin(d);
    if (feedStale(d)) msg = `🔴 配信停止：${Math.floor(age)}分更新がありません（最終配信 ${hms(d.published_at_jst)}）。運用状態は不明です。表示中の状態・予想・結果は最終配信時点のもので、現在の状況ではありません。`;
    else if (d.ops && d.ops.health === "ERROR") msg = "🔴 データ異常：" + esc((d.ops.issues || []).map((i) => i.text).join(" / "));
  }
  b.className = "banner" + (cls ? " " + cls : "") + (msg ? "" : " hidden");
  b.innerHTML = msg;
}

const UP_STATE = { NO_RACE_DAY: ["非開催日", "g"], PREPARING: ["朝処理中", "b"], RUNNING: ["稼働中", "g"], DELAYED: ["更新遅延", "y"], STOPPED: ["停止の疑い", "r"], RESULTS_DELAYED: ["結果取得遅延", "r"],
  FINISHED: ["本日完了", "g"], FINISHED_WITH_GAPS: ["完了（欠損あり）", "y"], WAITING_RESULTS: ["結果待ち", "b"] };
const CORR_MON = { MONITORING: ["訂正監視中", "g"], CLOSED: ["訂正監視終了", "w"], FETCH_ERROR: ["訂正監視：取得障害", "r"], OVERDUE: ["訂正監視：確認遅延", "y"] };
const HIST_JA = { PRELIMINARY_TO_CONFIRMED: "速報→確報", CORRECTION: "確報訂正", DELETED_PENDING: "払戻削除→保留", PENDING_RESOLVED: "保留→精算" };
const REV_JA = { INITIAL_CONFIRMED: "初回確報", CORRECTION: "訂正確報", RECORRECTION: "再訂正（以前の版と同額へ）", MANUAL_LATE_CORRECTION: "監視期間後の手動訂正", MANUAL_LATE_RECORRECTION: "監視期間後の手動再訂正" };
const KIND_JA = { PRELIMINARY: "速報", PARTIAL_CONFIRMED: "一部確報（確報と速報が混在）", CONFIRMED: "確報", CORRECTION: "訂正", OWN_HR_CHECK: "自前照合（上流精算前）" };
function okMark(v) { return v === true ? '<span class="badge g">一致</span>' : v === false ? '<span class="badge r">不一致</span>' : '<span class="badge w">照合不可</span>'; }
function rateRow(name, a, extra = "") {
  if (!a) return "";
  return `<tr><td class="l">${name}</td><td>${a.races ?? a.tickets ?? "—"}</td><td>${a.hits ?? "—"}</td><td>${a.hit_rate == null ? "—" : pct(a.hit_rate)}</td><td>${yen(a.stake)}${a.refund ? `<div class="small">返還${yen(a.refund)}</div>` : ""}</td><td>${yen(a.payout)}</td><td>${a.net == null ? "—" : yen(a.net)}</td><td>${a.roi == null ? "—" : pct(a.roi, 2)}</td><td>${yen(a.max_payout)}</td>${extra}</tr>`;
}
// 単勝・複勝（同じ本命1頭）を並べて表示。複勝の値が無い場合は補完せず「未算出」と表示する
function wpRows(name, a, extra = "") {
  if (!a) return "";
  const p = a.place, ps = p ? (p.settled ?? p.races) : 0;
  const pr = ps ? rateRow(`${name}<div class="small">複勝</div>`, { ...p, races: ps }, extra)
    : `<tr><td class="l">${name}<div class="small">複勝</div></td><td colspan="8" class="small">未算出</td>${extra}</tr>`;
  return rateRow(`${name}<div class="small">単勝</div>`, a, extra) + pr;
}
const RATE_HEAD = (first, extra = "") => `<thead><tr><th class="l">${first}</th><th>対象</th><th>的中</th><th>的中率</th><th>投資</th><th>払戻</th><th>収支</th><th>回収率</th><th>最高払戻</th>${extra}</tr></thead>`;
function flagBadges(f) {
  if (!f) return "";
  return [f.settlement_kind ? `<span class="badge ${f.settlement_kind === "CONFIRMED" ? "g" : "y"}">${KIND_JA[f.settlement_kind] || esc(f.settlement_kind)}</span>` : '<span class="badge w">未精算</span>',
    f.correction_count ? `<span class="badge y">確報訂正あり（Rev.${f.revision_no ?? "?"}）</span>` : (f.corrections ? `<span class="badge y">訂正${f.corrections}</span>` : ""),
    f.correction_monitor && f.correction_monitor !== "MONITORING" ? `<span class="badge ${CORR_MON[f.correction_monitor]?.[1] || "w"}">${esc(CORR_MON[f.correction_monitor]?.[0] || f.correction_monitor)}</span>` : "", f.incident_day ? `<span class="badge r" title="${esc(f.incident_reason || "")}">障害日${f.incident_reason ? `（${esc(f.incident_reason)}）` : ""}</span>` : "",
    f.t5_missed_races ? `<span class="badge r">T-5未封印${f.t5_missed_races}R</span>` : "", f.t5_sealed_races ? `<span class="badge g">T-5確定${f.t5_sealed_races}R</span>` : ""].join("");
}
const MON_LEVEL = { OK: ["正常", "g"], WARN: ["警告", "y"], CRITICAL: ["重大", "r"] };
// Antigravity watchdog (ops-resilience-v1/state/resilience_alert.json), attached to today's feed only.
// Device-side check: the monitor time is compared with this phone's clock; the 6-minute feed-stop warning stays in force.
function monState(d) {
  const r = d.ops?.resilience;
  if (!r) return null;
  if (feedStale(d)) return { lb: STALE_LABEL, r, age: null };
  if (!r.available) return { lb: ["状態不明", "y"], r, age: null };
  const age = r.monitor_updated_at_jst ? (Date.now() - new Date(r.monitor_updated_at_jst).getTime()) / 60000 : null;
  if (age == null || age > STALE_PUBLISH_MIN) return { lb: ["監視停止の疑い", "r"], r, age };
  return { lb: MON_LEVEL[r.level] || [r.level || "—", "w"], r, age };
}
function monitorPanel(d) {
  const m = monState(d); if (!m) return "";
  const r = m.r;
  const al = (r.alerts || []).map((a) => `<li>${esc(typeof a === "string" ? a : [a.severity, a.component, a.code, a.detail].filter(Boolean).join(" ・ "))}</li>`).join("");
  return `<div class="section-title">監視基盤（Antigravity・OS常駐監視）</div>
  <div class="small">監視：<span class="badge ${m.lb[1]}">${esc(m.lb[0])}</span>　最終監視 ${hms(r.monitor_updated_at_jst)}${m.age != null ? `（${Math.floor(m.age)}分前）` : ""}　JV-Link ${esc(r.jvlink_service || "—")}　中央の状態 ${esc(r.jra_state || "—")}</div>
  ${al ? `<div class="small">異常内容：<ul>${al}</ul></div>` : '<div class="small">異常内容：なし</div>'}
  ${r.note ? `<div class="small">${esc(r.note)}</div>` : ""}
  ${(r.confirmed_corrections || []).length ? `<div class="small">直近の確報訂正：${r.confirmed_corrections.map((c) => `${esc(c.race_date)} Rev.${c.latest_revision_no}（${c.correction_count}回）`).join("、")}</div>` : ""}
  <div class="small">「監視停止の疑い」＝上流の監視基盤の記録が途絶（配信は継続中）。「不明（配信停止）」＝このアプリへの配信そのものが途絶。PCの電源断・休止中は両方止まり、配信停止（6分）の警告で知らせます。</div>`;
}
function upstreamPanel(d) {
  const u = d.ops?.upstream; if (!u) return "";
  const stale = feedStale(d);
  const [lb, c] = stale ? STALE_LABEL : (UP_STATE[u.state] || [u.state, "w"]);
  const nx = u.next_acquisition ? `${hm(u.next_acquisition.planned_at_jst)}（${esc(u.next_acquisition.slot)}）` : "予定なし";
  return `<div class="section-title">上流（Antigravity）自動運用の状態</div>
  ${stale ? `<div class="small">配信が停止しているため上流の現在の状態は確認できません。以下は最終配信（${hms(d.published_at_jst)}）時点の値で、そのとき「${esc((UP_STATE[u.state] || [u.state])[0])}」でした。</div>` : ""}
  <div class="small">上流：<span class="badge ${c}">${lb}</span>${u.silent_min != null ? ` 上流の最終稼働記録 ${hms([u.intraday_ledger_last_jst, u.heartbeat_jst].filter(Boolean).sort().pop())}（最終配信時点で${u.silent_min}分前）` : ""}${(u.incident_reports || []).length ? ' <span class="badge r">障害記録あり</span>' : ""}</div>
  <div class="cards">
    ${card("最終オッズ取得", hms(u.last_odds_acquired_at_jst))}${card("最終予想更新", hms(u.last_prediction_update_jst))}${card("最終配信", hms(d.published_at_jst))}
    ${card("次回取得予定", nx)}${card("取得枠（T60〜T5・確定）", `${u.captured_slots}/${u.due_slots}<div class="small">予定${u.planned_slots}枠中・期限到来${u.due_slots}</div>`)}
    ${card("T-5封印", `${u.t5_sealed}/${u.t5_due}R`)}${card("結果取得", `${u.results_races}/${u.total_races}R`)}
    ${card("精算", `${u.settled_races}/${u.total_races}R<div class="small">${esc(KIND_JA[u.settlement] || u.settlement || "未精算")}</div>`)}
  </div>`;
}
function card(k, v, cls = "") { return `<div class="card"><div class="k">${k}</div><div class="v ${cls}">${v}</div></div>`; }

function pnlCards(s) {
  if (!s) return "";
  const net = s.net; const cls = net == null ? "" : net >= 0 ? "pos" : "neg";
  return `<div class="cards">
    ${card("仮想購入金額", yen(s.stake))}${card("払戻金額", s.settled ? yen(s.payout) : "精算待ち")}
    ${card("返還金額", s.settled ? yen(s.refund) : "—")}${card("純収支（精算済）", net == null ? "精算待ち" : yen(net), cls)}
    ${card("回収率", s.roi == null ? "—" : pct(s.roi, 2))}${card("的中率", s.hit_rate == null ? "—" : pct(s.hit_rate))}
    ${card("購入点数", `${s.tickets}点`)}${card("的中点数", s.settled ? `${s.hits}点` : "—")}
  </div><div class="small">精算済み ${s.settled}/${s.tickets}点。回収率＝払戻÷（精算済み購入額−返還額）。全払戻込み（高配当除外なし）${s.settled ? `。最高払戻 ${yen(s.max_payout)}・1万円以上払戻の寄与率 ${pct(s.high_payout_share)}` : ""}。</div>`;
}

function viewToday() {
  const d = S.data, s = d.summary || {}, src = d.sources || {}, ops = d.ops || {};
  const stale = feedStale(d);
  // 配信停止（このアプリの配信PC側）と監視停止（Antigravityの監視基盤）は別表示。どちらかが止まっていれば総合を「正常」にしない
  const ms0 = monState(d);
  let health = stale ? STALE_LABEL : ({ OK: ["正常", "g"], WARN: ["注意", "y"], ERROR: ["異常", "r"], WAITING: ["待機", "b"] }[ops.health] || [ops.health, "w"]);
  if (!stale && ms0 && health[1] !== "r") {
    if (ms0.lb[1] === "r") health = ["異常（監視）", "r"];
    else if (ms0.lb[1] === "y" && health[1] === "g") health = ["注意（監視）", "y"];
  }
  const upB = stale ? STALE_LABEL : (UP_STATE[ops.upstream?.state] || [ops.upstream?.state || "—", "w"]);
  const next = ops.next_update_jst ? hm(ops.next_update_jst) : "—";
  const odNext = src.odds_next_planned ? `${hm(src.odds_next_planned.planned_at_jst)}（${src.odds_next_planned.slot}）` : "—";
  const pnl = s[S.pnlMode === "dedup" ? "virtual_dedup" : "virtual_by_strategy_raw"];
  return `
  <div class="section-title">本日の運用状況　${dLabel(d.date)}</div>
  <div class="small">開催：${(d.venues || []).map(esc).join("・") || "—"}　総合：<span class="badge ${health[1]}">${health[0]}</span> 上流：<span class="badge ${upB[1]}">${esc(upB[0])}</span>${(() => { const m = monState(d); return m ? ` 監視：<span class="badge ${m.lb[1]}">${esc(m.lb[0])}</span>` : ""; })()} 配信：<span class="badge ${stale ? "r" : "g"}">${hms(d.published_at_jst)}${stale ? `（${Math.floor(feedAgeMin(d))}分前で停止）` : ""}</span> ${flagBadges(d.day_flags)} ${(ops.issues || []).map((i) => `<span class="badge ${i.level === "error" ? "r" : i.level === "warn" ? "y" : "b"}">${esc(i.text)}</span>`).join("")}</div>
  <div class="cards">
    ${card("全レース数", s.total_races ?? "—")}${card("予想生成済み", s.predicted_races ?? "—")}
    ${card("買い目あり", `${s.buy_races ?? "—"}<div class="small">🟢確定${s.final_buy_races ?? 0}／🟡暫定${s.provisional_buy_races ?? 0}</div>`)}${card("見送り", s.skip_races ?? "—")}
    ${card("判定待ち", s.pending_races ?? "—")}${card("発走済み", s.started_races ?? "—")}
    ${card("精算済み", s.settled_races ?? "—")}${card("最終データ更新", hms(d.published_at_jst))}
    ${card("最終オッズ取得", hms(s.last_odds_acquired_at_jst))}${card("次回配信更新", next)}
    ${card("次回オッズ取得予定", odNext)}${card("予想封印（暫定）", `${hms(src.bundle && src.bundle.sealed_at_jst)}<div class="small">${esc(src.bundle ? src.bundle.point : "")}</div>`)}
    ${card("T-5確定済み", `${src.t5 ? src.t5.sealed_races : 0}R<div class="small">未封印発走 ${src.t5 ? src.t5.missed_races : 0}R</div>`)}${card("精算", src.settlement && src.settlement.available ? `${KIND_JA[src.settlement.report_type] || esc(src.settlement.report_type)} ${hm(src.settlement.settled_at_jst)}<div class="small">上流原本${src.settlement.legit ? "・検証✔" : "・検証✖"}</div>` : (d.day_flags?.settlement_source === "OWN_HR_CHECK" ? "自前照合のみ<div class=\"small\">上流精算待ち</div>" : "上流の精算待ち"))}
  </div>
  ${upstreamPanel(d)}${monitorPanel(d)}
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
      ${card("朝予想／T-5確定予想", `朝：${esc(S.data.sources?.bundle?.point || "—")} ${hms(S.data.sources?.bundle?.sealed_at_jst)}<div class="small">T-5：${r.t5_seal ? `${hms(r.t5_seal.sealed_at_jst)}封印${r.t5_seal.files_ok ? "" : "（SHA不一致）"}` : "未封印"}</div>`)}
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
    ${(() => { const st = (S.strategies || []).find((x) => x.key === t.strategy_key); return st && st.summary ? `購入理由・適用条件：${esc(st.summary)}<br>` : ""; })()}
    ${(() => { const nums = String(t.combo).split(/[->]/).map(Number); const h = (r.horses || []).find((x) => x.num === nums[0]); return t.bet === "WIN" && h ? `単勝確率 ${pct(h.fused_win_prob)}・複勝確率 ${pct(h.place_hit_prob)}・複勝期待回収率 ${h.place_ev == null ? NA : pct(h.place_ev, 0)}<br>` : ""; })()}
    予想段階：${t.stage === "T5_FINAL" ? "T-5確定予想" : t.stage === "T5_MISSED" ? "朝予想（T-5未封印のまま）" : "朝予想（暫定）"}<br>
    ${t.result ? `結果 ${lb}　払戻 ${yen(t.payout)}　返還 ${yen(t.refund)}（${esc(KIND_JA[t.report_type] || t.report_type || "")}）` : ""}</div></div>`;
}

function viewTickets() {
  const rs = filteredRaces().filter((r) => visibleTickets(r).length);
  const hiddenN = S.hidden.size;
  const body = rs.map((r) => `<div class="section-title">${hm(r.post_time_jst)} ${esc(r.venue)}${r.race_no}R ${esc(r.race_name || "")}</div>` + visibleTickets(r).map((t) => ticketHtml(t, r)).join("")).join("");
  return `${filterBar()}${hiddenN ? `<div class="banner warn">${hiddenN}戦略を非表示中（表示設定のみ。研究記録・集計からは除外されません）</div>` : ""}${body || '<div class="empty">買い目のあるレースはありません</div>'}`;
}

// 確報・訂正（Antigravity 確報訂正監視 127fc57 の最新マニフェスト）: revision, correction time, before/after, monitor state
function revisionPanel(d) {
  const c = d.settlement_revisions, f = d.day_flags || {}, h = d.settlement_history || [];
  let out = "";
  if (c && c.available) {
    const m = c.monitor || {}, mb = CORR_MON[m.state] || [m.state || "—", "w"];
    const last = (c.revisions || []).slice(-1)[0] || {};
    const n = (x) => (x == null ? "—" : yen(x));
    const row = (r) => { const t = r.totals || {}; const rw = t.raw || {}, dd = t.dedup || {};
      return `<tr><td class="l">Rev.${r.revision_no}${r.superseded_by_revision ? `<div class="small">→Rev.${r.superseded_by_revision}で置換</div>` : '<div class="small">有効</div>'}</td><td>${esc(REV_JA[r.kind] || r.kind || "—")}${r.matched_prior_revision ? `<div class="small">Rev.${r.matched_prior_revision}と同額</div>` : ""}</td><td>${dt(r.recorded_at_jst)}</td><td>${n(rw.payout_yen)}<div class="small">収支${n(rw.net_yen)}・${pct(rw.roi, 2)}</div></td><td>${n(dd.payout_yen)}<div class="small">収支${n(dd.net_yen)}・${pct(dd.roi, 2)}</div></td><td>${r.changed_races_count ?? 0}R</td></tr>`; };
    const prev = (c.revisions || []).find((r) => r.superseded_by_revision === last.revision_no);
    const diff = (k) => { const a = prev?.totals?.[k], b = last?.totals?.[k]; if (!a || !b) return "—"; const dp = (b.payout_yen || 0) - (a.payout_yen || 0), dn = (b.net_yen || 0) - (a.net_yen || 0); return `払戻${dp >= 0 ? "+" : ""}${yen(dp)}・収支${dn >= 0 ? "+" : ""}${yen(dn)}`; };
    const ld = d.correction_ledger_delta;
    out += `<div class="section-title">確報・訂正（上流マニフェスト）</div>
    <div class="small">区分：<span class="badge ${c.has_correction ? "y" : "g"}">${c.has_correction ? `訂正確報 Rev.${c.latest_revision_no}（訂正${c.correction_count}回）` : `確報 Rev.${c.latest_revision_no}（訂正なし）`}</span>　${c.has_correction ? `最終訂正 ${dt(last.recorded_at_jst)}　` : ""}監視：<span class="badge ${mb[1]}">${esc(mb[0])}</span></div>
    <div class="small">${m.state === "CLOSED" ? `監視終了 ${dt(m.closed_at_jst || m.monitor_until_jst)}（以後の訂正は自動反映しません）` : `監視期限 ${dt(m.monitor_until_jst)}・最終確認 ${dt(m.last_checked_at_jst)}・次回予定 ${dt(m.next_check_due_jst)}`}${m.last_fetch_error_at_jst ? `・最終取得障害 ${dt(m.last_fetch_error_at_jst)}` : ""}</div>
    <div class="tablewrap"><table><thead><tr><th class="l">版</th><th>種別</th><th>記録</th><th>戦略別原本 払戻</th><th>重複排除後 払戻</th><th>変更R</th></tr></thead><tbody>${(c.revisions || []).map(row).join("")}</tbody></table></div>
    ${prev ? `<div class="small">訂正前（Rev.${prev.revision_no}）→訂正後（Rev.${last.revision_no}）：戦略別原本 ${diff("raw")}／重複排除後 ${diff("dedup")}（上流算出値）。${ld ? `アプリ台帳の再計算：原本 払戻${sgn(ld.raw.payout_diff_yen)}・返還${sgn(ld.raw.refund_diff_yen)}（${ld.raw.tickets_changed}点）／重複排除後 払戻${sgn(ld.dedup.payout_diff_yen)}（${ld.dedup.tickets_changed}点）` : ""}</div>
      ${(last.changed_races || []).length ? `<div class="small">変更レース：${last.changed_races.map((x) => `${esc(x.race_id)}（${esc((x.change_types || []).join("・"))}）`).join("、")}</div>` : ""}` : ""}
    <div class="small">集計は常に有効な最新版だけを使い、旧版と合算しません（日次・月次・累積・方式別・モデル別・戦略別とも）。予想・速報・初回確報の原本は変更されません。</div>`;
  }
  if (h.length) {
    const cnt = {}; h.forEach((x) => { cnt[x.kind] = (cnt[x.kind] || 0) + 1; });
    const ch = h.filter((x) => x.previous && x.corrected_to && (x.previous.payout !== x.corrected_to.payout || x.previous.refund !== x.corrected_to.refund || x.previous.result !== x.corrected_to.result));
    out += `<details><summary>券ごとの変更履歴（直近${h.length}件：${Object.entries(cnt).map(([k, v]) => `${esc(HIST_JA[k] || k)} ${v}件`).join("・")}・金額変更 ${ch.length}件）</summary><div class="small">${(ch.length ? ch : h.slice(-10)).map((x) => `${esc(HIST_JA[x.kind] || x.kind)}${x.revision_no ? `（Rev.${x.revision_no}）` : ""}：${esc(x.ticket_id)} ${esc(x.previous?.result || "")} ${yen(x.previous?.payout)}→${esc(x.corrected_to?.result || "")} ${yen(x.corrected_to?.payout)}`).join("<br>")}</div></details>`;
  }
  return out;
}
function viewResults() {
  const d = S.data, src = d.sources || {}, se = src.settlement || {}, us = se.summary || {};
  const rs = (d.races || []).filter((r) => r.started || r.result);
  const rows = rs.map((r) => {
    const t = r.tickets || []; const st = t.reduce((a, x) => a + x.stake, 0); const pay = t.reduce((a, x) => a + (x.payout || 0), 0); const rf = t.reduce((a, x) => a + (x.refund || 0), 0);
    const win = r.result && r.result.payouts && r.result.payouts.WIN && r.result.payouts.WIN[0];
    const stg = r.forecast_stage === "T5_FINAL" ? "T-5" : r.forecast_stage === "T5_MISSED" ? "朝(未封印)" : "朝";
    return `<tr data-race="${r.race_id}"><td class="l">${hm(r.post_time_jst)} ${esc(r.venue)}${r.race_no}R</td><td>${win ? `${esc(win.combination)}<div class="small">${yen(win.payout_yen_100)}</div>` : "—"}</td><td>${r.result ? (KIND_JA[r.result.report_type] || esc(r.result.report_type)) : "結果待ち"}</td><td>${stg}</td><td>${t.length || "見送り"}</td><td>${t.length ? yen(st) : "—"}</td><td>${r.result && t.length ? yen(pay) : "—"}</td><td>${r.result && t.length ? yen(rf) : "—"}</td></tr>`;
  }).join("");
  const f = d.day_flags || {};
  const legit = se.available ? `<div class="small">精算原本：${esc(se.dir || "")}（${esc(se.report_type_raw || se.report_type || "")}・${hms(se.settled_at_jst)}）<br>検証：${Object.entries(se.checks || {}).map(([k, v]) => `${esc({ payout_source_sha256_ok: "払戻原本SHA", same_prediction_bundle: "同一予想封印", race_date_ok: "開催日", real_betting_false: "実購入なし", manifest_revision_ok: "確報マニフェスト版一致" }[k] || k)}${v === true ? "✔" : v === false ? "✖" : "—"}`).join("・")}　取り込み：${se.legit ? "採用" : "保留"}</div>` :
    `<div class="small">上流の精算原本はまだありません${f.settlement_source === "OWN_HR_CHECK" ? "（公式払戻HRによる自前照合のみ表示）" : ""}。</div>`;
  const recon = (d.reconcile || []).length ? `<details ${S.openRecon ? "open" : ""} id="reconBox"><summary>エンジン（上流精算）とアプリの一致検証 ${(d.reconcile || []).every((x) => x.ok !== false) ? '<span class="badge g">不一致なし</span>' : '<span class="badge r">不一致あり</span>'}</summary>
    <div class="tablewrap"><table><thead><tr><th class="l">項目</th><th>アプリ</th><th>上流原本</th><th>判定</th></tr></thead><tbody>
    ${d.reconcile.map((x) => `<tr><td class="l">${esc(x.item)}</td><td>${x.app ?? "—"}</td><td>${x.upstream ?? "—"}</td><td>${okMark(x.ok)}</td></tr>`).join("")}</tbody></table></div></details>` : "";
  const ref = us.psr_ai_only_0820_by_strategy;
  return `<div class="section-title">${dLabel(d.date)} 結果・仮想精算 ${flagBadges(f)}</div>
    <div class="small">精算対象は<b>朝予想（${esc(f.forecast_basis || src.bundle?.point || "—")}・${hms(src.bundle?.sealed_at_jst)}封印）</b>の買い目です。T-5確定予想の精算：${f.t5_sealed_races ? `${f.t5_sealed_races}R` : "対象0R（T-5未封印）"}。両者は合算しません。</div>
    ${legit}
    <div class="section-title">戦略別原本合計</div>${pnlCards(d.summary?.virtual_by_strategy_raw)}
    <div class="section-title">重複排除後</div>${pnlCards(d.summary?.virtual_dedup)}
    ${recon}
    ${ref ? `<div class="small">参考（別系統・上記に含めない）：朝AI単独判定(08:20) ${ref.tickets}点・投資${yen(ref.stake_yen)}・払戻${yen(ref.payout_yen)}・回収率${pct(ref.roi, 2)}（上流算出値）</div>` : ""}
    <div class="section-title">レース別</div>
    <div class="tablewrap"><table><thead><tr><th class="l">レース</th><th>1着/単勝</th><th>区分</th><th>予想</th><th>点数</th><th>購入</th><th>払戻</th><th>返還</th></tr></thead><tbody>${rows || '<tr><td class="l" colspan="8">発走済みレースはまだありません</td></tr>'}</tbody></table></div>
    ${revisionPanel(d)}
    ${renderCumulative()}`;
}

function renderCumulative() {
  const c = S.cum; if (!c) return "";
  const days = (c.days_dedup || []).filter((x) => x.settled);
  let cum = 0; const pts = days.map((x) => (cum += x.net || 0));
  const svg = pts.length ? sparkline(pts) : '<div class="small">精算済みの前向き成績はまだありません（バックテスト成績は「戦略」タブに分離表示）</div>';
  const info = Object.fromEntries((c.day_info || []).map((x) => [x.date, x]));
  const hp = (a) => a ? `<div class="small">最高払戻 ${yen(a.max_payout)}・1千円以上 ${a.hp1000_n}回（寄与${pct(a.hp1000_share)}）・1万円以上 ${a.hp10000_n}回（寄与${pct(a.hp10000_share)}）</div>` : "";
  const tot = (lbl, a) => a ? `<div class="cards">${card(`${lbl} 投資`, yen(a.stake))}${card("払戻", yen(a.payout))}${card("収支", yen(a.net), a.net >= 0 ? "pos" : "neg")}${card("回収率（全払戻込み）", a.roi == null ? "—" : pct(a.roi, 2))}${card("的中率", pct(a.hit_rate))}${card("点数", `${a.tickets}点`)}</div>${hp(a)}` : "";
  const dimTable = (name, obj) => { const e = Object.entries(obj || {}); if (!e.length) return ""; return `<details><summary>${name}別</summary><div class="tablewrap"><table><thead><tr><th class="l">${name}</th><th>点数</th><th>的中</th><th>的中率</th><th>投資</th><th>払戻</th><th>収支</th><th>回収率</th><th>最高払戻</th><th>1万円以上</th></tr></thead><tbody>${e.sort((x, y) => (y[1].stake - x[1].stake)).map(([k, a]) => `<tr><td class="l">${esc(k)}</td><td>${a.tickets}</td><td>${a.hits}</td><td>${pct(a.hit_rate)}</td><td>${yen(a.stake)}${a.refund ? `<div class="small">返還${yen(a.refund)}</div>` : ""}</td><td>${yen(a.payout)}</td><td>${yen(a.net)}</td><td>${a.roi == null ? "—" : pct(a.roi, 2)}</td><td>${yen(a.max_payout)}</td><td>${a.hp10000_n ?? 0}回</td></tr>`).join("")}</tbody></table></div></details>`; };
  const mt = (obj, names) => { const e = Object.entries(obj || {}); if (!e.length) return '<div class="small">精算済みの方式別成績はまだありません</div>'; return `<div class="tablewrap"><table>${RATE_HEAD("方式・モデル", "<th>日数</th>")}<tbody>${e.map(([k, a]) => wpRows(esc(names[k] || k), a, `<td>${a.days}</td>`)).join("")}</tbody></table></div>`; };
  return `<div class="section-title">累積成績（前向き仮想・精算済みのみ）</div>
    <div class="small">主指標＝全払戻込み回収率（高配当を除外しません。高配当は発生回数と払戻寄与率を併記）。速報・確報・訂正・障害日・T-5未封印は日別に区分を保持します。</div>${svg}
    ${tot("全期間（重複排除後）", c.total_dedup)}${tot("全期間（戦略別原本合計）", c.total_raw)}
    <div class="section-title">開催日別（重複排除後）</div>
    <div class="tablewrap"><table><thead><tr><th class="l">日付</th><th class="l">区分</th><th>点数</th><th>精算</th><th>投資</th><th>払戻</th><th>収支</th><th>回収率</th></tr></thead><tbody>
    ${(c.days_dedup || []).map((x) => `<tr><td class="l">${dLabel(x.date)}</td><td class="l">${flagBadges(info[x.date])}</td><td>${x.tickets ?? 0}</td><td>${x.settled ?? 0}</td><td>${yen(x.stake)}</td><td>${x.settled ? yen(x.payout) : "—"}</td><td>${x.net == null ? "—" : yen(x.net)}</td><td>${x.roi == null ? "—" : pct(x.roi, 2)}</td></tr>`).join("")}
    </tbody></table></div>
    <div class="section-title">月間</div>
    <div class="tablewrap"><table><thead><tr><th class="l">月</th><th class="l">集計</th><th>点数</th><th>的中</th><th>投資</th><th>払戻</th><th>収支</th><th>回収率</th></tr></thead><tbody>
    ${Object.keys(c.months_dedup || {}).sort().reverse().flatMap((m) => [["重複排除後", c.months_dedup[m]], ["戦略別合計", (c.months_raw || {})[m]]].filter(([, a]) => a).map(([l, a]) => `<tr><td class="l">${m.slice(0, 4)}/${m.slice(4)}</td><td class="l">${l}</td><td>${a.tickets}</td><td>${a.hits}</td><td>${yen(a.stake)}${a.refund ? `<div class="small">返還${yen(a.refund)}</div>` : ""}</td><td>${yen(a.payout)}</td><td>${yen(a.net)}</td><td>${a.roi == null ? "—" : pct(a.roi, 2)}</td></tr>`)).join("") || '<tr><td class="l" colspan="8">—</td></tr>'}
    </tbody></table></div>
    <details><summary>方式A・B・C・D別（本命の単勝・複勝 各100円・累積）</summary>${mt(c.methods, METHOD_NAMES)}</details>
    <details><summary>モデル別（本命の単勝・複勝 各100円・累積）</summary>${mt(c.models, {})}</details>
    ${dimTable("購入戦略", c.by?.strategy)}${dimTable("券種", c.by?.bet)}${dimTable("競馬場", c.by?.venue)}${dimTable("戦略使用モデル", c.by?.model)}${dimTable("波乱度", c.by?.volatility)}${dimTable("予想段階", c.by?.stage)}${dimTable("精算区分", c.by?.settlement_kind)}
    ${dimTable("券種（重複排除後）", c.by_dedup?.bet)}${dimTable("競馬場（重複排除後）", c.by_dedup?.venue)}${dimTable("波乱度（重複排除後）", c.by_dedup?.volatility)}${dimTable("予想段階（重複排除後）", c.by_dedup?.stage)}`;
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
    return `<details><summary><label class="toggle" data-stop="1"><input type="checkbox" data-strat="${esc(s.key)}" ${S.hidden.has(s.key) ? "" : "checked"}>表示</label>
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

const METHOD_NAMES = { A_market: "A 市場オッズ単独（校正）", B_ai_f6: "B AI単独（F6）", B_ai_f7a: "B AI単独（F7a）", C_m12: "C M12融合", D_genai: "D 生成AI判断" };
function viewMethods() {
  const d = S.data; const m = d.sources?.methods || {}; const me = d.methods_eval || {};
  const us = d.sources?.settlement?.summary || {};
  const rs = (d.races || []).filter((r) => r.model_status === "OK");
  let agreeBC = 0;
  const top = (hs, k) => hs.filter((h) => h[k] != null).sort((a, b) => b[k] - a[k] || a.num - b.num)[0];
  const rows = rs.map((r) => {
    const hs = (r.horses || []).filter((h) => !h.abnormal);
    const A = top(hs, "p_market"), B = top(hs, "ai_win_prob"), C = top(hs, "fused_win_prob");
    const D = r.method_d ? { num: +r.method_d.pick, name: r.method_d.horse } : null;
    if (B && C && B.num === C.num) agreeBC++;
    const w = r.result?.payouts?.WIN?.[0];
    const c = (x) => (x ? `${w && +w.combination === x.num ? "🏆" : ""}${x.num} ${esc(x.name)}` : "—");
    return `<tr data-race="${r.race_id}"><td class="l">${hm(r.post_time_jst)} ${esc(r.venue)}${r.race_no}R</td><td class="l">${c(A)}</td><td class="l">${c(B)}</td><td class="l">${c(C)}</td><td class="l">${c(D)}</td><td>${w ? `${esc(w.combination)}<div class="small">${yen(w.payout_yen_100)}</div>` : "—"}</td></tr>`;
  }).join("");
  const meth = Object.entries(me.methods || {});
  const mdl = Object.entries(me.models || {});
  const up = us.models_35_flat_races;
  const md = us.method_d_35_flat_races;
  const dc = md?.candidate_subset ? { n: md.candidate_subset.tickets, ...md.candidate_subset }
    : (() => { const x = us.methods_by_snapshot_point?.AM?.D_genai_candidate_subset; return x ? { n: x.races_settled, hits: x.hits, stake_yen: x.stake_yen, payout_yen: x.payout_yen, roi: x.roi } : null; })();
  return `<div class="section-title">AI予想方式の比較（本命＝各方式の1位・単勝／複勝 各100円）</div>
    <div class="cards">${card("A 市場オッズ単独", esc(m.A_market || "—"))}${card("B 365 AI単独", esc(m.B_ai_only || "—"))}${card("C M12市場融合", esc(m.C_m12_fusion || "—"))}${card("D 生成AI判断", esc(m.D_generative_ai || "—"))}</div>
    <div class="small">${esc(me.basis || "")}。同一レース・同一時点で比較し、未接続の方式は他方式で代用しません。全払戻込み（高配当除外なし）。</div>
    <div class="tablewrap"><table>${RATE_HEAD("方式")}<tbody>${meth.map(([k, a]) => wpRows(esc(METHOD_NAMES[k] || k), a)).join("")}</tbody></table></div>
    ${dc ? `<div class="small">方式D 生成AIが「購入候補」とした${dc.n}R：${dc.hits}的中・投資${yen(dc.stake_yen)}・払戻${yen(dc.payout_yen)}・回収率${pct(dc.roi, 2)}（上流算出値）</div>` : ""}
    <div class="cards">${card("対象レース", rs.length)}${card("B(F6)・C本命一致", `${agreeBC}R`)}</div>
    <details><summary>方式B AI単独：モデル別</summary><div class="tablewrap"><table>${RATE_HEAD("モデル")}<tbody>${mdl.map(([k, a]) => wpRows(esc(k), a)).join("") || '<tr><td class="l" colspan="9">—</td></tr>'}</tbody></table></div></details>
    ${up ? `<details><summary>確率精度（上流算出：logloss・Brier・3着内包含）</summary><div class="tablewrap"><table><thead><tr><th class="l">モデル</th><th>logloss</th><th>Brier</th><th>本命的中</th><th>1着が上位3内</th><th>回収率</th></tr></thead><tbody>
      ${Object.entries(up).map(([k, a]) => `<tr><td class="l">${esc(k)}</td><td>${num(a.logloss_win, 4)}</td><td>${num(a.brier_win, 4)}</td><td>${a.top1_win_hits}/${a.races}</td><td>${pct(a.top3_contain_rate)}</td><td>${pct(a.top1_100yen_roi, 2)}</td></tr>`).join("")}</tbody></table></div></details>` : ""}
    <div class="section-title">レース別の本命（🏆＝1着）</div>
    <div class="tablewrap"><table><thead><tr><th class="l">レース</th><th class="l">A 市場</th><th class="l">B AI(F6)</th><th class="l">C M12</th><th class="l">D 生成AI</th><th>1着</th></tr></thead><tbody>${rows}</tbody></table></div>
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
    <div class="section-title">安全設計と既知の制約</div><div class="small" style="line-height:1.7">本アプリ（公開）にはデータ・トークンを含みません。データは非公開リポジトリから端末ごとの読み取り専用トークンで取得し、Service Workerはデータをキャッシュしません。実購入・自動投票の機能はありません。<br>
    <b>制約：</b>本アプリは地方競馬版などと同じ <code>${esc(location.origin)}</code> 上で動作します。ブラウザの保存領域（localStorage・sessionStorage・キャッシュ）は同一オリジン内で共有されるため、保存キーを分けても<b>完全な分離ではありません</b>。同じオリジンの別アプリのコードからはトークンや前回データを読み取れます。対策として、トークンは「この端末に保存しない」を選べます（タブを閉じると消去）。トークンは中央競馬の非公開リポジトリ1つ・読み取り専用・短い有効期限で発行してください。<br>
    現在の保存方式：${STORE_MODE === "session" ? "このタブのみ（sessionStorage）" : "この端末（localStorage）"}</div>`;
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
  v.querySelectorAll("[data-stop]").forEach((x) => (x.onclick = (e) => e.stopPropagation()));
  const rb = $("reconBox"); if (rb) rb.ontoggle = () => { S.openRecon = rb.open; };
  const q = $("stratQ"); if (q) q.onchange = () => { S.stratQuery = q.value; render(); };
  const all = $("btnShowAll"); if (all) all.onclick = () => { S.hidden.clear(); localStorage.setItem(K.hidden, "[]"); render(); };
}

function init() {
  $("inputRepo").value = S.repo;
  $("btnAuth").onclick = () => $("authPanel").classList.toggle("hidden");
  $("btnCloseAuth").onclick = () => $("authPanel").classList.add("hidden");
  $("btnSaveAuth").onclick = () => {
    S.repo = $("inputRepo").value.trim() || DEFAULT_REPO; S.token = $("inputToken").value.trim();
    const mode = $("inputSessionOnly").checked ? "session" : "local";
    localStorage.setItem(K.repo, S.repo); localStorage.setItem(K.mode, mode);
    [localStorage, sessionStorage].forEach((st) => { st.removeItem(K.token); st.removeItem(K.last); });
    if (S.token) (mode === "session" ? sessionStorage : localStorage).setItem(K.token, S.token);
    if (mode !== STORE_MODE) { location.reload(); return; }
    $("inputToken").value = ""; $("authPanel").classList.add("hidden"); refresh(true);
  };
  $("btnClearAuth").onclick = () => { [localStorage, sessionStorage].forEach((st) => [K.token, K.last].forEach((k) => st.removeItem(k))); S.token = ""; S.data = null; render(); };
  $("inputSessionOnly").checked = STORE_MODE === "session";
  $("btnDiag").onclick = async () => { $("diagOut").innerHTML = "診断中…"; $("diagOut").innerHTML = (await diagnose()).join("<br>"); };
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
