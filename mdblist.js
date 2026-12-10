// MDBList client: independent account pools, persisted quota/cooldown state, normalized source-preserving data.
import SETTINGS from "./settings.js";
const CFG = SETTINGS.mdblist;
const now = () => Math.floor(Date.now()/1000);
const keyNames = ["MDBL_API_KEY_1","MDBL_API_KEY_2","MDBL_API_KEY_3"];
const mem = new Map();
let stateWritesBlockedDay = null;
function stateWritesBlocked() {
  const today = new Date().toISOString().slice(0, 10);
  if (stateWritesBlockedDay && stateWritesBlockedDay !== today) stateWritesBlockedDay = null;
  return stateWritesBlockedDay === today;
}
function isDatabaseWriteUnavailable(error) {
  const message = String(error?.message || error || "");
  return /daily row write limit|exceeded D1.{0,80}free tier|free tier.{0,120}daily row write limit|SQLITE_READONLY|database is read.only|read.only database|write quota|quota exceeded|permission denied/i.test(message);
}
function blockStateWrites(error) {
  stateWritesBlockedDay = new Date().toISOString().slice(0, 10);
  console.warn("[mdblist] D1/Turso durum yazımı bu UTC günü bellekten sürdürülecek:", String(error?.message || error).slice(0, 240));
}
const num = v => { if (v == null || v === "" || v === "N/A") return null; const n=Number(String(v).replace(/[^\d.-]/g,"")); return Number.isFinite(n)?n:null; };
const clean = v => v == null || v === "" || v === "N/A" ? null : v;
const boolOrNull = v => {
  if (v === true || v === 1 || v === "1" || /^(true|yes)$/i.test(String(v ?? ""))) return true;
  if (v === false || v === 0 || v === "0" || /^(false|no)$/i.test(String(v ?? ""))) return false;
  return null;
};
const urlValue = v => {
  const raw = typeof v === "string" ? v : (v && typeof v === "object" ? (v.url || v.link || v.href) : null);
  return typeof raw === "string" && /^https?:\/\//i.test(raw) ? raw : null;
};
function qualifyMDBListReviews(input) {
  const cfg = CFG.reviewQuality || {};
  const source = Array.isArray(input) ? input : [];
  if (!cfg.enabled) return { reviews: source.slice(0, Number(cfg.maximumItems || source.length || 30)), stats: { received: source.length, accepted: Math.min(source.length, Number(cfg.maximumItems || source.length || 30)), rejected: 0 } };
  const accepted = [], seen = new Set();
  let rejected = 0;
  for (const item of source) {
    const text = typeof item === "string" ? item : (item?.text ?? item?.content ?? item?.body ?? item?.review ?? item?.comment ?? item?.review_text ?? "");
    const normalized = String(text).replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim();
    const words = normalized.toLocaleLowerCase("en").match(/[\p{L}\p{N}]+/gu) || [];
    const uniqueRatio = words.length ? new Set(words).size / words.length : 0;
    const fingerprint = normalized.toLocaleLowerCase("en").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const duplicate = cfg.deduplicate !== false && fingerprint && seen.has(fingerprint);
    if (normalized.length < Number(cfg.minimumTextChars || 0) || words.length < Number(cfg.minimumWords || 0) || uniqueRatio < Number(cfg.minimumUniqueWordRatio || 0) || duplicate) { rejected++; continue; }
    if (fingerprint) seen.add(fingerprint);
    accepted.push(typeof item === "string" ? { text: normalized } : { ...item, text: normalized });
    if (accepted.length >= Number(cfg.maximumItems || 30)) break;
  }
  return { reviews: accepted, stats: { received: source.length, accepted: accepted.length, rejected: Math.max(rejected, source.length - accepted.length - rejected) } };
}
async function readState(env, account) {
  if (env.DB) {
    try {
      const row = await env.DB.prepare("SELECT * FROM mdblist_account_state WHERE account_no=?").bind(account).first();
      if (row) return row;
    } catch {}
  }
  const local = mem.get(account);
  // Keep the in-process quota/cooldown state for the lifetime of the instance;
  // expiring this cache after five seconds could silently drop an active 429 cooldown.
  if (local) return local;
  return { account_no: account, cooldown_until: 0, daily_count: 0, daily_date: new Date().toISOString().slice(0, 10), window_count: 0, window_started_at: now() };
}
async function writeState(env, state) {
  const previous = mem.get(state.account_no) || {};
  const cached = {
    ...state,
    daily_count: previous.daily_count ?? state.daily_count,
    daily_date: previous.daily_date ?? state.daily_date,
    window_count: previous.window_count ?? state.window_count,
    window_started_at: previous.window_started_at ?? state.window_started_at,
    until: now() + 5
  };
  mem.set(state.account_no, cached);
  if (!env.DB) return;
  try {
    await env.DB.prepare(`INSERT INTO mdblist_account_state(account_no,cooldown_until,daily_count,daily_date,window_count,window_started_at,last_status,api_daily_limit,api_daily_remaining,api_daily_reset_at,api_window_limit,api_window_remaining,retry_after_until,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_no) DO UPDATE SET
      cooldown_until=excluded.cooldown_until,last_status=excluded.last_status,
      api_daily_limit=COALESCE(excluded.api_daily_limit,mdblist_account_state.api_daily_limit),
      api_daily_remaining=COALESCE(excluded.api_daily_remaining,mdblist_account_state.api_daily_remaining),
      api_daily_reset_at=COALESCE(excluded.api_daily_reset_at,mdblist_account_state.api_daily_reset_at),
      api_window_limit=COALESCE(excluded.api_window_limit,mdblist_account_state.api_window_limit),
      api_window_remaining=COALESCE(excluded.api_window_remaining,mdblist_account_state.api_window_remaining),
      retry_after_until=COALESCE(excluded.retry_after_until,mdblist_account_state.retry_after_until),updated_at=excluded.updated_at
      WHERE mdblist_account_state.cooldown_until IS NOT excluded.cooldown_until
        OR mdblist_account_state.last_status IS NOT excluded.last_status
        OR (excluded.api_daily_limit IS NOT NULL AND mdblist_account_state.api_daily_limit IS NOT excluded.api_daily_limit)
        OR (excluded.api_daily_remaining IS NOT NULL AND mdblist_account_state.api_daily_remaining IS NOT excluded.api_daily_remaining)
        OR (excluded.api_daily_reset_at IS NOT NULL AND mdblist_account_state.api_daily_reset_at IS NOT excluded.api_daily_reset_at)
        OR (excluded.api_window_limit IS NOT NULL AND mdblist_account_state.api_window_limit IS NOT excluded.api_window_limit)
        OR (excluded.api_window_remaining IS NOT NULL AND mdblist_account_state.api_window_remaining IS NOT excluded.api_window_remaining)
        OR (excluded.retry_after_until IS NOT NULL AND mdblist_account_state.retry_after_until IS NOT excluded.retry_after_until)`)
      .bind(state.account_no, state.cooldown_until || 0, state.daily_count || 0, state.daily_date || new Date().toISOString().slice(0,10), state.window_count || 0, state.window_started_at || now(), state.last_status || null, state.api_daily_limit ?? null, state.api_daily_remaining ?? null, state.api_daily_reset_at ?? null, state.api_window_limit ?? null, state.api_window_remaining ?? null, state.retry_after_until ?? null, now()).run();
  } catch (e) { console.warn("[mdblist] state write", e.message); }
}
async function reserveAccount(env, accountNo, key) {
  const ts = now();
  const date = new Date().toISOString().slice(0, 10);
  if (env.DB && !stateWritesBlocked()) {
    try {
    const result = await env.DB.prepare(`
      INSERT INTO mdblist_account_state(account_no,cooldown_until,daily_count,daily_date,window_count,window_started_at,last_status,updated_at)
      VALUES(?,0,1,?,1,?,NULL,?)
      ON CONFLICT(account_no) DO UPDATE SET
        daily_count=CASE WHEN mdblist_account_state.daily_date<>excluded.daily_date THEN 1 ELSE mdblist_account_state.daily_count+1 END,
        daily_date=excluded.daily_date,
        api_daily_remaining=CASE WHEN mdblist_account_state.api_daily_reset_at<=excluded.updated_at THEN NULL WHEN mdblist_account_state.api_daily_remaining IS NULL THEN NULL ELSE MAX(0,mdblist_account_state.api_daily_remaining-1) END,
        window_count=CASE WHEN excluded.window_started_at-mdblist_account_state.window_started_at>=? THEN 1 ELSE mdblist_account_state.window_count+1 END,
        window_started_at=CASE WHEN excluded.window_started_at-mdblist_account_state.window_started_at>=? THEN excluded.window_started_at ELSE mdblist_account_state.window_started_at END,
        updated_at=excluded.updated_at
      WHERE mdblist_account_state.cooldown_until<=excluded.updated_at
        AND (mdblist_account_state.api_daily_remaining IS NULL OR mdblist_account_state.api_daily_remaining>0 OR mdblist_account_state.api_daily_reset_at<=excluded.updated_at)
        AND (CASE WHEN mdblist_account_state.daily_date<>excluded.daily_date THEN 0 ELSE mdblist_account_state.daily_count END)<?
        AND (CASE WHEN excluded.window_started_at-mdblist_account_state.window_started_at>=? THEN 0 ELSE mdblist_account_state.window_count END)<?
    `).bind(accountNo, date, ts, ts, CFG.shortWindowSeconds, CFG.shortWindowSeconds, CFG.dailySoftLimit, CFG.shortWindowSeconds, CFG.shortWindowSoftLimit).run();
    if (Number(result?.meta?.changes || 0) < 1) return false;
    return true;
    } catch (error) {
      if (!isDatabaseWriteUnavailable(error)) throw error;
      blockStateWrites(error);
    }
  }
  const old = mem.get(accountNo) || { account_no: accountNo, cooldown_until: 0, daily_count: 0, daily_date: date, window_count: 0, window_started_at: ts };
  if (old.daily_date !== date) { old.daily_date = date; old.daily_count = 0; }
  if (ts - Number(old.window_started_at || 0) >= CFG.shortWindowSeconds) { old.window_started_at = ts; old.window_count = 0; }
  if (old.cooldown_until > ts || old.daily_count >= CFG.dailySoftLimit || old.window_count >= CFG.shortWindowSoftLimit) return false;
  old.daily_count++; old.window_count++; old.until = ts + 5; mem.set(accountNo, old);
  return true;
}
async function chooseAccount(env, preferredAccountNo = null) {
  const candidates = [];
  const start = preferredAccountNo ? Number(preferredAccountNo) : 1;
  const end = preferredAccountNo ? Number(preferredAccountNo) : CFG.accountCount;
  for (let i = start; i <= end; i++) {
    const key = String(env[keyNames[i - 1]] || "").trim();
    if (!key) continue;
    const st = await readState(env, i);
    const date = new Date().toISOString().slice(0, 10);
    if (st.cooldown_until > now()) continue;
    candidates.push({ i, key, st });
  }
  candidates.sort((a, b) => (Number(a.st.daily_count || 0) - Number(b.st.daily_count || 0)) || (Number(a.st.window_count || 0) - Number(b.st.window_count || 0)) || (a.i - b.i));
  for (const candidate of candidates) {
    if (await reserveAccount(env, candidate.i, candidate.key)) return candidate;
  }
  return null;
}
async function callAccount(env, imdbId, signal, preferredAccountNo = null) {
  const account = await chooseAccount(env, preferredAccountNo);
  if (!account) throw new Error("MDBList: hesap havuzu geçici olarak beklemede veya kota sınırında.");
  const controller=new AbortController(); const timer=setTimeout(()=>controller.abort(),CFG.requestTimeoutMs);
  const abort=()=>controller.abort(); signal?.addEventListener("abort",abort,{once:true});
  const st={...account.st};
  try {
    const url=new URL(`/imdb/movie/${encodeURIComponent(imdbId)}/`,CFG.apiBaseUrl); url.searchParams.set("apikey",account.key);
    const res=await fetch(url,{headers:{Accept:"application/json"},signal:controller.signal});
    st.last_status=res.status;
    const headerNumber = name => { const raw = res.headers.get(name); if (raw == null || String(raw).trim() === "") return null; const value = Number(raw); return Number.isFinite(value) && value >= 0 ? value : null; };
    st.api_daily_limit = headerNumber("X-RateLimit-Limit") ?? st.api_daily_limit ?? null;
    st.api_daily_remaining = headerNumber("X-RateLimit-Remaining") ?? st.api_daily_remaining ?? null;
    st.api_daily_reset_at = headerNumber("X-RateLimit-Reset") ?? st.api_daily_reset_at ?? null;
    if(res.status===429){
      const retryAfter = headerNumber("Retry-After");
      const resetAt = headerNumber("X-RateLimit-Reset");
      st.cooldown_until = Math.max(now() + (retryAfter ?? CFG.accountCooldownSeconds), resetAt ?? 0);
      st.retry_after_until = st.cooldown_until;
      if (st.api_daily_remaining === 0) st.api_daily_reset_at = resetAt ?? st.cooldown_until;
      await writeState(env,st);
      throw new Error("MDBList hesap kotası aşıldı (429).");
    }
    if(res.status===401||res.status===403){st.cooldown_until=now()+86400;st.retry_after_until=st.cooldown_until;await writeState(env,st);throw new Error(`MDBList hesap ${account.i} yetkisiz (${res.status}).`);}
    if(!res.ok) { await writeState(env,st); throw new Error(`MDBList HTTP ${res.status}`); }
    const data=await res.json(); await writeState(env,st); return {data,accountNo:account.i};
  } catch(e) { if(!st.last_status) st.last_status="network_error"; await writeState(env,st); throw e; }
  finally {clearTimeout(timer);signal?.removeEventListener("abort",abort);}
}
function normalize(data) {
  const ratings={};
  const map={imdb:"imdb",tmdb:"tmdb",tomatometer:"rotten_tomatoes_tomatometer",rottentomatoestomatometer:"rotten_tomatoes_tomatometer",popcornmeter:"rotten_tomatoes_popcornmeter",rottentomatoespopcornmeter:"rotten_tomatoes_popcornmeter",metascore:"metacritic_metascore",metacritic:"metacritic_metascore",metacriticmetascore:"metacritic_metascore",userscore:"metacritic_user_score",metacriticuserscore:"metacritic_user_score",metacriticuser:"metacritic_user_score",userscoremetacritic:"metacritic_user_score",trakt:"trakt",letterboxd:"letterboxd",rogerebert:"rogerebert",myanimelist:"myanimelist",mdblist:"mdblist",tomatoes:"rotten_tomatoes_tomatometer",rottentomatoes:"rotten_tomatoes_tomatometer"};
  for(const r of Array.isArray(data.ratings)?data.ratings:[]) {
    const id=String(r.source||r.name||r.provider||"").toLowerCase().replace(/[^a-z0-9]/g,"");
    const key=map[id]; if(!key) continue;
    ratings[key]={value:num(r.value??r.rating),score_type:r.score_type||r.type||null,votes:num(r.votes??r.vote_count),url:urlValue(r.url),classification:clean(r.classification||r.class||r.label),source:"mdblist",source_id:id,updated_at:now()};
  }
  const pg=data.parentsguide||data.parents_guide||data.parent_guide||{};
  const guide={
    imdb:clean(pg.imdb||pg.parents_guide?.imdb),
    commonsense:clean(pg.commonsense||pg.common_sense_media),
    community_votes:pg.community_votes??pg.votes??null,
    ai_estimates:pg.ai_estimates??pg.ai??null
  };
  const keywords=Array.isArray(data.keywords)?data.keywords.map(x=>typeof x==="string"?x:(x?.name||x?.keyword)).filter(Boolean):[];
  const actorCountTag = keywords.map(x => String(x).toLowerCase().replace(/_/g,"-")).find(x => ["one-actor","two-actors","three-actors"].includes(x));
  const actorCountTagCount = actorCountTag === "one-actor" ? 1 : actorCountTag === "two-actors" ? 2 : actorCountTag === "three-actors" ? 3 : null;
  const awards=data.awards && typeof data.awards === "object" ? data.awards : {};
  const rawFormats = data.formats && typeof data.formats === "object" ? data.formats : {};
  const formats = {};
  for (const [key, value] of Object.entries({
    uhd4k: data.uhd4k ?? data.fourk ?? rawFormats.uhd4k,
    dolby_vision: data.dolby_vision ?? rawFormats.dolby_vision,
    dolby_atmos: data.dolby_atmos ?? rawFormats.dolby_atmos,
    bluray: data.bluray ?? rawFormats.bluray
  })) {
    const parsed = boolOrNull(value);
    if (parsed !== null) formats[key] = parsed;
  }
  const release = data.release_dates && typeof data.release_dates === "object" ? data.release_dates : {};
  const justwatch = urlValue(data.justwatch ?? data.justwatch_url ?? data.links?.justwatch);
  const reviewResult = qualifyMDBListReviews(data.reviews);
  return {
    ratings, parents_guide:guide,
    actor_count:num(data.actors_count??data.cast_count??data.actor_count),
    actor_count_tag_count:actorCountTagCount,
    awards_won:clean(awards.won??data.awards_won), awards_nominated:clean(awards.nominated??data.awards_nominated),
    awards_text:typeof data.awards === "string" ? clean(data.awards) : null,
    reviews:reviewResult.reviews, review_quality:reviewResult.stats, keywords,
    formats,
    release_dates:{digital:clean(data.digital_release_date??release.digital),physical:clean(data.physical_release_date??release.physical)},
    justwatch, raw_data:data, source:"mdblist", fetched_at:now()
  };
}
export async function fetchMDBListMovie(env, imdbId, signal, options = {}) {
  if(!CFG.enabled || !/^tt\d+$/i.test(String(imdbId||""))) return null;
  let last;
  for(let attempt=1;attempt<=CFG.maxAttempts;attempt++) {
    try { const {data,accountNo}=await callAccount(env,String(imdbId).toLowerCase(),signal, options.accountNo ?? null); return {...normalize(data),account_no:accountNo}; }
    catch(e){last=e;if(signal?.aborted)throw e;if(options.accountNo && /429|kota|beklemede|cooldown|yetkisiz/i.test(String(e?.message||e)))throw e;if(attempt<CFG.maxAttempts) await new Promise(r=>setTimeout(r,CFG.retryBaseDelayMs*attempt));}
  }
  throw last||new Error("MDBList isteği başarısız.");
}
export async function getMDBListAccountStatus(env) {
  const out=[]; for(let i=1;i<=3;i++){const st=await readState(env,i);out.push({account:i,configured:Boolean(String(env[keyNames[i-1]]||"").trim()),cooldownUntil:st.cooldown_until||0,dailyCount:st.daily_count||0,dailyDate:st.daily_date||null,windowCount:st.window_count||0,lastStatus:st.last_status||null,apiDailyLimit:st.api_daily_limit??null,apiDailyRemaining:st.api_daily_remaining??null,apiDailyResetAt:st.api_daily_reset_at??null,retryAfterUntil:st.retry_after_until??null});} return out;
}
