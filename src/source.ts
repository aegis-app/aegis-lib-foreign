// ==========================================
// 🌍 国外地震の取り込み (USGS / EMSC / BMKG / CWA / HKO)
// ==========================================
// 📌 日本に影響しうる地域の地震を扱う各機関の公開フィードをポーリング
// し、変換器 (convert.ts) で共通フォーマットの下書きへ変換
// する。本ファイルは取得だけを担い、地域フィルタと変換規則は変換器
// 側に一本化する。
// 📌 本ファイルは Aegis ハブ (aegis-alert-system) の
// src/sources/foreign.ts から分離したもの。挙動はハブ版と同一
// (SPLIT-PLAN §2)
import { USER_AGENT, sleepMs } from "aegis-lib-core";
import { parseBmkgQuakes, parseCwaQuakes, parseEmscQuakes, parseHkoFeltQuakes, parseUsgsQuakes } from "./convert.js";
import type { QuakeDraft } from "./types.js";

// ------------------------------------------
// 🔄 取得 (リトライつき)
// ------------------------------------------
// 📌 ハブでは sources/p2p.ts が持ち P2P / Wolfx HTTP と共用する
// リトライつき JSON 取得。aegis-lib-p2p の分離までは本パッケージ
// に同梱する (規則はハブ版と同一: ネットワークエラーと HTTP 5xx
// のみ最大3回、待機 1秒→3秒、4xx は即失敗、15秒/回)
export interface ForeignFetchOptions {
  // ⏳ リトライ間隔 (ms)。要素数が試行回数-1 になる
  delaysMs?: number[];
  // ⏱️ 1回あたりのタイムアウト (ms)
  timeoutMs?: number;
}

// 🔍 HTTP ステータス由来の失敗。4xx か 5xx かでリトライ可否を判定するために使う
export class HttpError extends Error {
  constructor(
    // 🔢 HTTP ステータスコード
    readonly status: number,
    // 🌐 失敗した URL
    readonly url: string,
  ) {
    super(`HTTP ${status} (${url})`);
  }
}

// 🔄 リトライつきで JSON を取得する
export async function fetchJsonWithRetry(url: string, options: ForeignFetchOptions = {}): Promise<unknown> {
  const delays = options.delaysMs ?? [1000, 3000];
  const timeoutMs = options.timeoutMs ?? 15000;
  let lastError: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return res.json();
      throw new HttpError(res.status, url);
    } catch (err) {
      // ⏳ 4xx は即失敗。それ以外 (ネットワークエラー・5xx) はリトライする
      if (err instanceof HttpError && err.status < 500) throw err;
      lastError = err;
    }
    if (attempt < delays.length) await sleepMs(delays[attempt]);
  }
  throw lastError;
}

// 🌐 USGS GeoJSON サマリフィード (M4.5+、過去1日分。1分更新、
// キー不要)。地域と下限のふるいは変換側で行う
export const USGS_FEED_URL = "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_day.geojson";

// 🌐 EMSC (SeismicPortal) FDSN イベントサービスのベース URL。
// 📌 Phase 1 では WebSocket ではなく HTTPS ポーリングにする
// (判断記録 7: 既存のポーリング経路と同じ作法で健康管理でき、
// 新しい WS クライアントのリスクを持ち込まないため)
export const EMSC_FDSN_URL = "https://www.seismicportal.eu/fdsnws/event/1/query";

// 🌐 BMKG (インドネシア) の地震フィード。キー不要、出典明示が条件
export const BMKG_LATEST_URL = "https://data.bmkg.go.id/DataMKG/TEWS/autogempa.json";
export const BMKG_RECENT_URL = "https://data.bmkg.go.id/DataMKG/TEWS/gempaterkini.json";

// 🔄 EMSC の取得 URL を組み立てる (直近24時間、M4.5 以上)。
// 地域フィルタは変換側の領分のため、ここでは窓と下限だけを指定する
export function buildEmscUrl(now: Date = new Date()): string {
  const start = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const params = new URLSearchParams({
    format: "json",
    starttime: start.toISOString(),
    endtime: now.toISOString(),
    minmagnitude: "4.5",
    orderby: "time",
    limit: "500",
  });
  return `${EMSC_FDSN_URL}?${params.toString()}`;
}

// 🔄 USGS フィードを取得して変換する
export async function fetchUsgsQuakes(): Promise<QuakeDraft[]> {
  return parseUsgsQuakes(await fetchJsonWithRetry(USGS_FEED_URL, { timeoutMs: 15000 }));
}

// 🔄 EMSC FDSN を取得して変換する
export async function fetchEmscQuakes(now: Date = new Date()): Promise<QuakeDraft[]> {
  return parseEmscQuakes(await fetchJsonWithRetry(buildEmscUrl(now), { timeoutMs: 15000 }));
}

// 🔄 BMKG の2フィード (最新1件 + M5以上の最新15件) を取得して変換
// する。片方だけ成功すればその分を取り込み、両方失敗した場合のみ
// 例外にする (片方の障害でインドネシア全体を取りこぼさないため)。
// 同じ地震が両フィードに載る場合はキーと telegramId が一致するため、
// ストア側で自然に重複排除される
export async function fetchBmkgQuakes(): Promise<QuakeDraft[]> {
  const results = await Promise.allSettled([
    fetchJsonWithRetry(BMKG_RECENT_URL, { timeoutMs: 15000 }),
    fetchJsonWithRetry(BMKG_LATEST_URL, { timeoutMs: 15000 }),
  ]);
  const out: QuakeDraft[] = [];
  let failures = 0;
  let firstError: unknown;
  for (const r of results) {
    if (r.status === "fulfilled") {
      try {
        out.push(...parseBmkgQuakes(r.value));
      } catch (err) {
        // 🛡️ 形式変更で変換が失敗したフィードも「失敗」として数える
        // (判断記録 37)。片方だけ健全ならその分は取り込む
        failures += 1;
        firstError ??= err;
      }
    } else {
      failures += 1;
      firstError ??= r.reason;
    }
  }
  if (failures === results.length) throw firstError;
  return out;
}

// ------------------------------------------
// 🇹🇼 台湾中央気象署 CWA (Open Data API)
// ------------------------------------------
// 🌐 CWA の datastore API ベース URL。授權碼 (API キー) が必要で、
// 会員登録で無料発行される (判断記録 9)
export const CWA_DATASTORE_URL = "https://opendata.cwa.gov.tw/api/v1/rest/datastore";
// 📦 有感地震報告 (規模の大きい有感地震) と小区域有感地震報告
// (局地的な小規模有感地震)。形式は共通で変換器も共用する
export const CWA_DATASET_FELT = "E-A0015-001";
export const CWA_DATASET_SMALL = "E-A0016-001";

// 🔄 CWA 専用の取得 (ヘッダー認証)。fetchJsonWithRetry は URL に
// キーを付ける形になるため使わない: HttpError が URL をメッセージに
// 含み、キー入りの URL がハブの健康状態 (lastError) やログへ漏れる
// のを避ける。認証は公式が認める HTTP ヘッダー方式
// (Authorization: <授權碼>) を使い、エラーにもキーを含めない。
// リトライ規則は fetchJsonWithRetry と同じ (5xx とネットワーク
// エラーのみ最大3回、待機 1秒→3秒、4xx は即失敗)
async function fetchCwaJson(dataset: string, apiKey: string): Promise<unknown> {
  const url = `${CWA_DATASTORE_URL}/${dataset}?limit=50`;
  const delays = [1000, 3000];
  let lastError: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, Authorization: apiKey, Accept: "application/json" },
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) return res.json();
      throw new HttpError(res.status, `${CWA_DATASTORE_URL}/${dataset}`);
    } catch (err) {
      lastError = err;
      const retryable = !(err instanceof HttpError) || err.status >= 500;
      if (!retryable || attempt === delays.length) throw err;
      await sleepMs(delays[attempt]);
    }
  }
  throw lastError;
}

// 🔄 CWA の2データセットを取得して変換する。片方だけ成功すれば
// その分を取り込み、両方失敗した場合のみ例外にする (BMKG と同じ作法)
export async function fetchCwaQuakes(apiKey: string): Promise<QuakeDraft[]> {
  const results = await Promise.allSettled([
    fetchCwaJson(CWA_DATASET_FELT, apiKey),
    fetchCwaJson(CWA_DATASET_SMALL, apiKey),
  ]);
  const out: QuakeDraft[] = [];
  let failures = 0;
  let firstError: unknown;
  for (const r of results) {
    if (r.status === "fulfilled") {
      try {
        out.push(...parseCwaQuakes(r.value));
      } catch (err) {
        // 🛡️ 形式変更で変換が失敗したデータセットも「失敗」として
        // 数える (判断記録 37)。片方だけ健全ならその分は取り込む
        failures += 1;
        firstError ??= err;
      }
    } else {
      failures += 1;
      firstError ??= r.reason;
    }
  }
  if (failures === results.length) throw firstError;
  return out;
}

// ------------------------------------------
// 🇭🇰 香港天文台 HKO (Open Data API)
// ------------------------------------------
// 🌐 地震情報 API のベース URL。認証不要 (DATA.GOV.HK の
// オープンデータ)。有感地震報告 (feltearthquake) だけを
// 取り込む (qem は USGS と重複するため取り込まない。
// 本ライブラリ DESIGN 判断記録 2)
export const HKO_EARTHQUAKE_API_URL = "https://data.weather.gov.hk/weatherAPI/opendata/earthquake.php";

// 🔄 HKO 有感地震報告の取得 URL を組み立てる (表示言語は
// 英語: 震源地名と報告文の原文言語を他の国外経路にそろえる)
export function buildHkoFeltUrl(): string {
  return `${HKO_EARTHQUAKE_API_URL}?dataType=feltearthquake&lang=en`;
}

// 🔄 HKO 有感地震報告を取得して変換する。レポートが無い
// 期間は空配列が返る (変換器の空オブジェクト扱い)
export async function fetchHkoFeltQuakes(): Promise<QuakeDraft[]> {
  return parseHkoFeltQuakes(await fetchJsonWithRetry(buildHkoFeltUrl(), { timeoutMs: 15000 }));
}
