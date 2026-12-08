// ==========================================
// 🔀 国外地震の変換 (USGS / EMSC / BMKG / CWA / HKO)
// ==========================================
// 📌 日本に影響しうる地域 (千島列島・カムチャツカ・サハリン沖、台湾、
// フィリピン、インドネシア) の地震を、各機関の公開データから共通
// フォーマットの地震イベント (kind="quake", foreign=true) へ変換する。
// 気象庁の国外地震電文 (P2P 551 の Foreign) は発表が遅く対象も大きい
// ものに限られるため、直接取り込みで速さと件数を補う (判断記録 7)。
// ⚠️ これは緊急地震速報ではなく、発生数分後の震源速報である。
// フィリピンは公式の公開 API が無い (PHIVOLCS は HTML のみ) ため、
// 地域フィルタとして USGS / EMSC のデータでカバーする (スクレイピング
// はしない)。
// 📌 本ファイルは Aegis ハブ (aegis-alert-system) の
// src/convert/foreign.ts から分離したもの。挙動はハブ版と同一で、
// 数値・座標の共通処理は aegis-lib-core、津波の語彙と地震の型は
// 本パッケージの types が正になる (SPLIT-PLAN §2)
import { depthOrNull, numOrNull, roundedCoordKey } from "aegis-lib-core";
import { normalizeTsunamiKind } from "./types.js";
import type { QuakeDraft } from "./types.js";

// 🕐 Date を P2P 表記 (JST、"2026/11/19 06:41:00") へ整形する。
// 地震系の全経路 (P2P / DMDSS / 国外) が同一視キーと時刻表記で
// 共有する家族共通の規則。aegis-lib-core には入れず地震系
// パッケージが持つ (SPLIT-PLAN §6.3。当初は aegis-lib-p2p 行きと
// されたが、本パッケージが先行して分離するためここに置き、
// p2p 分離時に共有化を再検討する)
export function formatP2pTime(d: Date): string {
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}/${get("month")}/${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
}

// ------------------------------------------
// 🗺️ 対象地域 (範囲と保存の下限マグニチュード)
// ------------------------------------------
// 📌 範囲は「日本に揺れ・津波が届きうるか」で引く。台湾の上限 (北緯
// 26.5度) は八重山諸島を含むが、日本国内の大部分は含まない。八重山の
// 地震は気象庁も国内扱いするため、P2P との同一視はキー規則とストアの
// 統合に任せる (下記「同一視キー」参照)。
// ⏱️ 下限は「保存」基準であり、通知の閾値はクライアント側の領分
// (A.A.S は取り込み・正規化・重複排除のみ) という従来原則どおり。
export interface ForeignRegion {
  // 🗺️ 地域名 (コード・ログ・文書で使う識別子)
  name: "kuril" | "taiwan" | "hongkong" | "philippines" | "indonesia";
  // 📍 緯度の範囲 (南端・北端)
  latMin: number;
  latMax: number;
  // 📍 経度の範囲 (西端・東端)
  lonMin: number;
  lonMax: number;
  // 📳 保存する最小マグニチュード
  minMagnitude: number;
}

// 🗺️ 対象地域の一覧。重なる範囲 (フィリピン南部とインドネシア北部) は
// 先に一致した地域を採用するため、より日本に近い地域から並べる
export const FOREIGN_REGIONS: readonly ForeignRegion[] = [
  // 🌍 千島列島・カムチャツカ・サハリン沖 (ロシア系)。北海道東部への
  // 揺れと津波がありうる
  { name: "kuril", latMin: 41, latMax: 61, lonMin: 142, lonMax: 163, minMagnitude: 5.0 },
  // 🌍 台湾周辺。与那国島など八重山に近いため下限は低め
  { name: "taiwan", latMin: 20, latMax: 26.5, lonMin: 118, lonMax: 123.5, minMagnitude: 4.5 },
  // 🌍 香港周辺 (広東沿岸・南シナ海北部)。既存地域の西側の空白を
  // 埋める (判断記録 2)。台湾地域と重なる東端は台湾を優先する
  { name: "hongkong", latMin: 20, latMax: 25, lonMin: 112, lonMax: 118, minMagnitude: 4.5 },
  // 🌍 フィリピン。公式 API が無いため USGS / EMSC の地域フィルタで担う
  { name: "philippines", latMin: 4, latMax: 19.5, lonMin: 116, lonMax: 127.5, minMagnitude: 5.0 },
  // 🌍 インドネシア。日本への影響は主に巨大地震の津波のため下限は高め
  { name: "indonesia", latMin: -11, latMax: 6, lonMin: 94, lonMax: 141, minMagnitude: 5.5 },
];

// 🗺️ 座標が属する対象地域を返す (範囲外は null)
export function foreignRegionFor(lat: number | null, lon: number | null): ForeignRegion | null {
  if (lat === null || lon === null) return null;
  for (const r of FOREIGN_REGIONS) {
    if (lat >= r.latMin && lat <= r.latMax && lon >= r.lonMin && lon <= r.lonMax) return r;
  }
  return null;
}

// ------------------------------------------
// 🌍 共通の下書き生成
// ------------------------------------------
// 📌 同一視キーは P2P 551 の国外地震と同じ規則
// ("551:<発生時刻>|@<緯度1桁>,<経度1桁>") にそろえる。これにより、
// 同一の発生時刻 (秒まで一致) と小数1桁まで一致する座標を持つ地震は、
// 気象庁経由でも海外機関経由でも同じキーになり、ストアで自然に統合
// される。発生時刻が機関ごとに数秒〜数十秒ずれる場合はキーが一致
// しないため、ストア側に国外地震専用の統合許容 (120秒・0.5度) を
// 別途持つ (store.ts 参照)。
interface ForeignQuakeInput {
  // 📌 上流のイベント ID (USGS のイベント ID、EMSC の unid、BMKG は
  // DateTime 由来の ID)。telegramId にそのまま入れる
  telegramId: string;
  // 🕐 発生時刻
  origin: Date;
  // 🕐 発表・更新時刻。取れない経路では発生時刻と同じにする
  announced: Date;
  // 🌍 震源地名 (各機関の原文)
  hypocenter: string;
  magnitude: number | null;
  depthKm: number | null;
  lat: number | null;
  lon: number | null;
  // 🌊 津波の見通し (P2P の domesticTsunami と同じ語彙に寄せる)
  tsunamiKind: string;
  // 🌊 津波に関する原文コメント。無ければ null
  tsunamiText: string | null;
  // 📳 有感報告の原文 (BMKG の Dirasakan)。津波とは別物なので
  // tsunamiText へは混ぜない (DESIGN 判断記録 1)
  feltText: string | null;
}

// 🌍 対象地域と下限マグニチュードでふるいにかけ、残れば下書きを作る。
// BMKG はインドネシア専業の機関であり自国の地震については権威的
// なため、範囲外でも M5 以上ならインドネシア地域として扱う
// (bmkgLoose が true の場合。判断記録 7)
function buildForeignDraft(input: ForeignQuakeInput, bmkgLoose = false): QuakeDraft | null {
  let region = foreignRegionFor(input.lat, input.lon);
  if (!region && bmkgLoose && input.magnitude !== null && input.magnitude >= 5) {
    region = FOREIGN_REGIONS.find((r) => r.name === "indonesia") ?? null;
  }
  if (!region) return null;
  if (input.magnitude === null || input.magnitude < region.minMagnitude) return null;
  const time = formatP2pTime(input.origin);
  const coordKey = roundedCoordKey(input.lat, input.lon);
  return {
    kind: "quake",
    key: `551:${time}|${coordKey ? coordKey : input.hypocenter}`,
    telegramId: input.telegramId,
    time,
    announcedTime: formatP2pTime(input.announced),
    originTime: time,
    hypocenter: input.hypocenter || "不明",
    magnitude: input.magnitude,
    depthKm: input.depthKm,
    // 📳 国外地震は震度観測が無いため不明センチネル -1 (P2P Foreign と同じ)
    maxScale: -1,
    // 🌊 全経路の合流点で閉じた語彙へ正規化する (判断記録 24)
    tsunamiKind: normalizeTsunamiKind(input.tsunamiKind),
    tsunamiText: input.tsunamiText,
    feltText: input.feltText,
    foreign: true,
    issueType: "Foreign",
    issueCorrect: "",
    lat: input.lat,
    lon: input.lon,
    topPoint: null,
    topPointIsArea: false,
    prefScales: [],
    points: [],
  };
}

// 🕐 時刻らしい値を Date に変換する (epoch ミリ秒・ISO 8601 文字列)
function dateOrNull(v: unknown): Date | null {
  if (typeof v === "number" && Number.isFinite(v)) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof v === "string" && v.trim() !== "") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

// 🌍 座標の妥当性確認 (範囲外は震源未確定として null に倒す。P2P 変換と同じ)
function coordOrNull(lat: number | null, lon: number | null): { lat: number | null; lon: number | null } {
  const latOk = lat !== null && lat >= -90 && lat <= 90;
  const lonOk = lon !== null && lon >= -180 && lon <= 180;
  return latOk && lonOk ? { lat, lon } : { lat: null, lon: null };
}

// ------------------------------------------
// 🇺🇸 USGS (GeoJSON フィード)
// ------------------------------------------
// 📌 properties: mag / place / time (epoch ms) / updated (epoch ms) /
// tsunami (0|1) / url。geometry.coordinates は [経度, 緯度, 深さkm]。
// データは米国政府のパブリックドメイン
export function parseUsgsQuakes(data: unknown): QuakeDraft[] {
  const features = (data as any)?.features;
  // 🛡️ 構造の番人 (判断記録 37): features が配列でない応答は形式変更
  // として例外にする (「正常・0件」に化けさせない)
  if (!Array.isArray(features)) {
    throw new Error("USGS の応答に features 配列がありません (形式変更の疑い)");
  }
  const out: QuakeDraft[] = [];
  for (const f of features) {
    const props = f?.properties ?? {};
    if (props.type !== undefined && props.type !== "earthquake") continue;
    const coords = Array.isArray(f?.geometry?.coordinates) ? f.geometry.coordinates : [];
    const { lat, lon } = coordOrNull(numOrNull(coords[1]), numOrNull(coords[0]));
    const origin = dateOrNull(props.time);
    if (!origin) continue;
    const magRaw = numOrNull(props.mag);
    // 🌊 USGS の tsunami フラグは「津波警報の対象として評価された」印。
    // 語彙は P2P に寄せ、1 なら Warning、0 なら None、不明は Unknown
    const tsunamiFlag = numOrNull(props.tsunami);
    const draft = buildForeignDraft({
      telegramId: String(f?.id ?? ""),
      origin,
      announced: dateOrNull(props.updated) ?? origin,
      hypocenter: String(props.place ?? "").trim(),
      magnitude: magRaw !== null && magRaw >= 0 ? magRaw : null,
      depthKm: depthOrNull(coords[2]),
      lat,
      lon,
      tsunamiKind: tsunamiFlag === 1 ? "Warning" : tsunamiFlag === 0 ? "None" : "Unknown",
      tsunamiText: null,
      feltText: null,
    });
    if (draft) out.push(draft);
  }
  return out.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
}

// ------------------------------------------
// 🇪🇺 EMSC / SeismicPortal (FDSN JSON)
// ------------------------------------------
// 📌 GeoJSON 形式で、properties に lat / lon / depth / mag / time
// (ISO 8601) / flynn_region / unid (または source_id) が入る。
// geometry.coordinates [経度, 緯度, 深さ] も併記されるため、
// properties が欠ける場合はそちらで補う。
// データは CC BY 4.0 (EMSC-CSEM への出典明示が条件。判断記録 7)
export function parseEmscQuakes(data: unknown): QuakeDraft[] {
  const features = (data as any)?.features;
  // 🛡️ 構造の番人 (判断記録 37): features が配列でない応答は形式変更として例外にする
  if (!Array.isArray(features)) {
    throw new Error("EMSC の応答に features 配列がありません (形式変更の疑い)");
  }
  const out: QuakeDraft[] = [];
  for (const f of features) {
    const props = f?.properties ?? {};
    const coords = Array.isArray(f?.geometry?.coordinates) ? f.geometry.coordinates : [];
    const { lat, lon } = coordOrNull(
      numOrNull(props.lat) ?? numOrNull(coords[1]),
      numOrNull(props.lon) ?? numOrNull(coords[0]),
    );
    const origin = dateOrNull(props.time ?? props.datetime);
    if (!origin) continue;
    const magRaw = numOrNull(props.mag);
    const unid = props.unid ?? props.source_id ?? f?.id;
    const draft = buildForeignDraft({
      telegramId: unid !== undefined && unid !== null ? String(unid) : "",
      origin,
      announced: dateOrNull(props.lastupdate ?? props.updated) ?? origin,
      hypocenter: String(props.flynn_region ?? "").trim(),
      magnitude: magRaw !== null && magRaw >= 0 ? magRaw : null,
      depthKm: depthOrNull(props.depth) ?? depthOrNull(coords[2]),
      lat,
      lon,
      // 🌊 EMSC のカタログには津波の見通しが無いため Unknown とする
      tsunamiKind: "Unknown",
      tsunamiText: null,
      feltText: null,
    });
    if (draft) out.push(draft);
  }
  return out.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
}

// ------------------------------------------
// 🇮🇩 BMKG (インドネシア気象気候地球物理庁)
// ------------------------------------------
// 📌 gempaterkini.json は Infogempa.gempa が配列 (M5+ の最新15件)、
// autogempa.json は単一オブジェクト (最新1件)。どちらも同じ変換を
// 通す。出典明示 (Sumber: BMKG) が利用条件 (判断記録 7)
//
// 📍 座標の表記: Lintang は "5.03 LU" (北緯) / "1.20 LS" (南緯)、
// Bujur は "94.50 BT" (東経) / "100.10 BB" (西経)。符号は接尾辞で決まる。
// Coordinates ("lat,lon" の符号つき文字列) があればそちらを優先する

// 📍 BMKG の接尾辞つき座標文字列を符号つき数値へ変換する。
// LU = 北緯 (+) / LS = 南緯 (-) / BT = 東経 (+) / BB = 西経 (-)
export function parseBmkgCoord(raw: unknown): number | null {
  if (typeof raw !== "string") return numOrNull(raw);
  const m = /(-?\d+(?:\.\d+)?)\s*(LU|LS|BT|BB)?/i.exec(raw.trim());
  if (!m) return null;
  let n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const suffix = (m[2] ?? "").toUpperCase();
  if (suffix === "LS" || suffix === "BB") n = -Math.abs(n);
  return n;
}

// 🌊 BMKG の Potensi (津波の可能性の原文) を P2P の語彙へ寄せる。
// ⚠️ 否定文 ("Tidak berpotensi tsunami" = 津波の可能性なし) が肯定の
// 部分文字列を含むため、否定を先に判定する
function bmkgTsunamiKind(potensi: string): string {
  if (/tidak\s+berpotensi/i.test(potensi)) return "None";
  if (/berpotensi\s+(tsunami|TSUNAMI)/i.test(potensi)) return "Warning";
  return "Unknown";
}

// 🌍 BMKG の gempa 1件を下書きへ変換する
function parseBmkgEntry(entry: any): QuakeDraft | null {
  if (!entry || typeof entry !== "object") return null;
  // 🕐 DateTime は UTC の ISO 8601。無い場合は Tanggal + Jam (WIB =
  // UTC+7) から組み立てる
  let origin = dateOrNull(entry.DateTime);
  if (!origin && typeof entry.Tanggal === "string" && typeof entry.Jam === "string") {
    origin = dateOrNull(`${entry.Tanggal} ${entry.Jam.replace(/\s*WIB\s*/i, "")}`);
  }
  if (!origin) return null;
  // 📍 Coordinates ("lat,lon") を優先し、無ければ Lintang / Bujur
  let lat: number | null = null;
  let lon: number | null = null;
  if (typeof entry.Coordinates === "string" && entry.Coordinates.includes(",")) {
    const [la, lo] = entry.Coordinates.split(",");
    lat = numOrNull(la);
    lon = numOrNull(lo);
  }
  if (lat === null || lon === null) {
    lat = parseBmkgCoord(entry.Lintang);
    lon = parseBmkgCoord(entry.Bujur);
  }
  const checked = coordOrNull(lat, lon);
  const magRaw = numOrNull(entry.Magnitude);
  const potensi = typeof entry.Potensi === "string" ? entry.Potensi : "";
  // 📳 有感情報 (Dirasakan) は揺れの体感報告であり津波の見通しでは
  // ないため、専用の feltText へ分ける (DESIGN 判断記録 1)。以前は
  // Potensi が無い場合に tsunamiText へ流用しており、表示側で
  // 「津波 (Tsunami)」の見出しに有感文が載る不具合があった
  // (2026-12-03 の本番事象: インドネシア M5.5 の有感文が A.G.A.S
  // の Tsunami 欄に表示された)。"-" は BMKG の「報告なし」
  // プレースホルダのため null へ倒す
  const feltRaw = typeof entry.Dirasakan === "string" ? entry.Dirasakan.trim() : "";
  const felt = feltRaw !== "" && feltRaw !== "-" ? entry.Dirasakan : null;
  return buildForeignDraft(
    {
      telegramId: `bmkg:${String(entry.DateTime ?? origin.toISOString())}`,
      origin,
      announced: origin,
      hypocenter: String(entry.Wilayah ?? "").trim(),
      magnitude: magRaw !== null && magRaw >= 0 ? magRaw : null,
      // 📌 Kedalaman は "10 km" のような文字列
      depthKm: depthOrNull(typeof entry.Kedalaman === "string" ? entry.Kedalaman.replace(/km/i, "") : entry.Kedalaman),
      lat: checked.lat,
      lon: checked.lon,
      tsunamiKind: bmkgTsunamiKind(potensi),
      // 🌊 tsunamiText は Potensi (津波の可能性の原文) だけを入れる
      tsunamiText: potensi.trim() !== "" ? potensi : null,
      feltText: felt,
    },
    true,
  );
}

// 🌍 BMKG のフィード (gempaterkini / autogempa のどちらでも) を変換する
export function parseBmkgQuakes(data: unknown): QuakeDraft[] {
  const gempa = (data as any)?.Infogempa?.gempa;
  // 🛡️ 構造の番人 (判断記録 37): Infogempa.gempa が無い・想定外の型の
  // 応答は形式変更として例外にする
  if (gempa === undefined || gempa === null || (typeof gempa !== "object")) {
    throw new Error("BMKG の応答に Infogempa.gempa がありません (形式変更の疑い)");
  }
  const entries = Array.isArray(gempa) ? gempa : [gempa];
  const out: QuakeDraft[] = [];
  for (const entry of entries) {
    const draft = parseBmkgEntry(entry);
    if (draft) out.push(draft);
  }
  return out.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
}

// ------------------------------------------
// 🇹🇼 台湾中央気象署 CWA (Open Data API)
// ------------------------------------------
// 📌 E-A0015-001 (有感地震報告) と E-A0016-001 (小区域有感地震報告)。
// どちらも records.Earthquake[] に EarthquakeInfo (震源) と Intensity
// (県市・観測点ごとの震度) を持つ同じ形式で、発生時刻 OriginTime と
// 発表時刻 IssueTime は UTC+8 の ISO 8601 で来る (2026-11-28 に実
// レスポンスで確認済み)。国外ソースで唯一、震度観測を持つため、
// points / prefScales / maxScale まで埋めた下書きを作る (判断記録 9)。
// 🔑 授權碼 (API キー) が必要なため、取得は sources 側でヘッダー認証
// し、キー未設定なら経路自体を無効化する (DMDSS と同じ作法)。
// 🌊 津波情報 (E-A0014-001) は形式を確認したが、警報時の
// TsunamiWave (到達予想・波高) の実サンプルが未確認のため今回は
// 取り込まない (判断記録 9)

// 📳 CWA 震度階級 → 気象庁震度コード (10=1 … 45=5弱, 50=5強, 55=6弱,
// 60=6強, 70=7)。CWA の階級は気象庁震度階級と同じ区分のため直接
// 対応づけられる。実表記は "4級" のように「級」がつく (5弱・5強・
// 6弱・6強にはつかない) ため、末尾の「級」を外してから引く
const CWA_INTENSITY_SCALE: Record<string, number> = {
  "1": 10,
  "2": 20,
  "3": 30,
  "4": 40,
  "5弱": 45,
  "5強": 50,
  "6弱": 55,
  "6強": 60,
  "7": 70,
};

// 📳 CWA の震度表記を気象庁震度コードへ変換する (不明は null)
export function cwaIntensityToScale(raw: unknown): number | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const s = String(raw).trim().replace(/級$/, "");
  return CWA_INTENSITY_SCALE[s] ?? null;
}

// 🌍 CWA の地震報告1件を下書きへ変換する
function parseCwaEntry(entry: any): QuakeDraft | null {
  if (!entry || typeof entry !== "object") return null;
  const info = entry.EarthquakeInfo ?? {};
  // 🕐 OriginTime / IssueTime は UTC+8 の ISO 8601 (オフセットつき)
  const origin = dateOrNull(info.OriginTime);
  if (!origin) return null;
  const announced = dateOrNull(entry.IssueTime) ?? origin;
  const epi = info.Epicenter ?? {};
  const { lat, lon } = coordOrNull(numOrNull(epi.EpicenterLatitude), numOrNull(epi.EpicenterLongitude));
  if (lat === null || lon === null) return null;
  // 🗺️ 台湾地域の範囲内だけを対象にする (CWA の報告は台湾周辺に
  // 限られるが、範囲の定義は地域表に一本化する)
  const region = foreignRegionFor(lat, lon);
  if (!region || region.name !== "taiwan") return null;
  const magRaw = numOrNull(info.EarthquakeMagnitude?.MagnitudeValue);
  const magnitude = magRaw !== null && magRaw >= 0 ? magRaw : null;
  if (magnitude === null) return null;
  // 📌 保存の下限マグニチュードは設けない: 両データセットとも
  // CWA 自身が「有感 (震度観測あり)」と判定した報告だけが載る
  // 既製のリストであり、件数も少ない (各10〜30件/月程度)。
  // 震度データがあるため、通知の要否はクライアント側で震度でも
  // 絞れる (判断記録 9)

  // 📳 震度観測: 県市 (地域代表) と観測点の両方を points に積む。
  // 統合時はストア側が地点キーの和集合と最大震度でまとめる。
  // 🌍 観測点は EqStation の座標 (StationLatitude / StationLongitude)
  // も運ぶ (Bot 側の地図表示用)。地域代表点は単一の座標を持たない
  // ため付けない。座標が読めない・範囲外の観測点は座標なしに倒す
  // (判断記録 14)
  const points: QuakeDraft["points"] = [];
  const shaking = entry.Intensity?.ShakingArea;
  if (Array.isArray(shaking)) {
    // 🏝️ E-A0016-001 は同報内に「花蓮縣、宜蘭縣」のように複数県市を
    // 「、」で連結したまとめ行 (観測点なし) を混ぜてくる。連結名を
    // 1つの県市として扱うと、実在しない疑似県市が prefScales に残り
    // 実県市と二重に表示される (2026-11-30 の実イベントで発生)。
    // 名前が挙がった県市がすべて同報内に単独行としても現れる場合、
    // まとめ行は新しい情報を持たないため丸ごと落とす。単独行が無い
    // 県市が混ざる場合だけ、まとめ行の震度で県市ごとの地域代表点に
    // 展開する。どちらの場合も連結名が pref に残ることはない
    // (判断記録 14)
    const ownCounties = new Set<string>();
    for (const area of shaking) {
      const name = String(area?.CountyName ?? "").trim();
      if (name !== "" && !name.includes("、")) ownCounties.add(name);
    }
    for (const area of shaking) {
      const county = String(area?.CountyName ?? "").trim();
      if (!county) continue;
      const areaScale = cwaIntensityToScale(area?.AreaIntensity);
      if (county.includes("、")) {
        const names = county
          .split("、")
          .map((s) => s.trim())
          .filter((s) => s !== "");
        if (names.length === 0 || names.every((n) => ownCounties.has(n))) continue;
        if (areaScale !== null) {
          for (const name of names) {
            points.push({ pref: name, name, scale: areaScale, isArea: true });
          }
        }
        // 📌 まとめ行の観測点は県市への帰属が決められないため積まない
        // (実形式ではまとめ行に観測点は付かない)
        continue;
      }
      if (areaScale !== null) {
        points.push({ pref: county, name: county, scale: areaScale, isArea: true });
      }
      const stations = area?.EqStation;
      if (!Array.isArray(stations)) continue;
      for (const st of stations) {
        const scale = cwaIntensityToScale(st?.SeismicIntensity);
        const name = String(st?.StationName ?? "").trim();
        if (scale !== null && name !== "") {
          const { lat: stLat, lon: stLon } = coordOrNull(
            numOrNull(st?.StationLatitude),
            numOrNull(st?.StationLongitude),
          );
          points.push(
            stLat !== null && stLon !== null
              ? { pref: county, name, scale, isArea: false, lat: stLat, lon: stLon }
              : { pref: county, name, scale, isArea: false },
          );
        }
      }
    }
  }
  const maxScale = points.length > 0 ? Math.max(...points.map((p) => p.scale)) : -1;
  // 📳 都道府県 (県市) 別の最大震度と最大震度地点 (ストアの統合規則
  // と同じ: 地域代表より観測点を優先)
  const prefMax = new Map<string, number>();
  for (const pt of points) {
    prefMax.set(pt.pref, Math.max(prefMax.get(pt.pref) ?? 0, pt.scale));
  }
  const prefScales = [...prefMax.entries()]
    .map(([pref, scale]) => ({ pref, scale }))
    .sort((a, b) => b.scale - a.scale);
  const atMax = points.filter((p) => p.scale === maxScale);
  const top = atMax.find((p) => !p.isArea) ?? atMax[0];

  const time = formatP2pTime(origin);
  const coordKey = roundedCoordKey(lat, lon);
  const no = entry.EarthquakeNo;
  return {
    kind: "quake",
    key: `551:${time}|${coordKey ? coordKey : String(epi.Location ?? "")}`,
    telegramId:
      no !== undefined && no !== null && String(no).trim() !== ""
        ? `cwa:${String(no)}`
        : `cwa:${origin.toISOString()}`,
    time,
    announcedTime: formatP2pTime(announced),
    originTime: time,
    hypocenter: String(epi.Location ?? "").trim() || "不明",
    magnitude,
    depthKm: depthOrNull(info.FocalDepth),
    maxScale,
    // 🌊 地震報告データセットに津波の見通しは含まれないため Unknown
    tsunamiKind: "Unknown",
    tsunamiText: null,
    feltText: null,
    foreign: true,
    issueType: "Foreign",
    issueCorrect: "",
    lat,
    lon,
    topPoint: top ? top.name || top.pref || null : null,
    topPointIsArea: top ? top.isArea : false,
    prefScales,
    points,
  };
}

// 🌍 CWA のフィード (E-A0015-001 / E-A0016-001 のどちらでも) を変換
// する。包みは records.Earthquake[] が実形式だが、datastore の汎用
// 形式 (result.records) でも読めるよう両対応にする
export function parseCwaQuakes(data: unknown): QuakeDraft[] {
  const records = (data as any)?.records ?? (data as any)?.result?.records;
  const list = Array.isArray(records) ? records : records?.Earthquake;
  // 🛡️ 構造の番人 (判断記録 37): 地震リストが配列でない応答 (エラー
  // 応答など) は形式変更として例外にする。records.Earthquake が空配列
  // の場合は構造が保証する正当な0件として扱う
  if (!Array.isArray(list)) {
    throw new Error("CWA の応答に地震リストがありません (形式変更の疑い)");
  }
  const out: QuakeDraft[] = [];
  for (const entry of list) {
    const draft = parseCwaEntry(entry);
    if (draft) out.push(draft);
  }
  return out.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
}

// ------------------------------------------
// 🇭🇰 香港天文台 HKO (Open Data API) — 有感地震報告
// ------------------------------------------
// 📌 earthquake.php?dataType=feltearthquake (Locally Felt Earth
// Tremor Report)。香港で揺れが感じられた地震について、震源と
// 香港での震度 (intensity) を報告する単一レポート形式で、
// レポートが無い期間は空オブジェクト {} が返る (2026-12-09 に
// 実レスポンスで確認済み)。応答フィールドは公式の Open Data
// API ドキュメント (updateTime / mag / region / intensity /
// lat / lon / details / ptime) が正。
// 📌 取り込み範囲の判断 (本ライブラリ DESIGN 判断記録 2):
// - qem (Quick Earthquake Messages、世界の M6+ 最新1件) は
//   取り込まない。USGS の M4.5+ フィードが対象地域を網羅して
//   おり、最新1件だけの qem は重複しか生まない (実測:
//   2026-12-05 の東太平洋海膨 M6.1 が最新で、対象地域外)
// - 有感報告は「香港で感じられた」こと自体が HKO 側の
//   ふるいであり、USGS / EMSC には無い香港の震度という固有
//   情報を運ぶため取り込む。震源が対象地域 (香港周辺を含む)
//   の範囲外の報告は落とす
// - 地域の下限マグニチュードは適用しない: 有感報告は件数が
//   年数件規模で、HKO の「有感」判定が保存基準を兼ねる
//   (CWA の有感報告で下限を設けない判断記録 9 と同じ)
// 📳 intensity は香港の震度 (修正メルカリ震度階級) であり、
// 気象庁震度コードとは別体系のため maxScale へは変換しない
// (maxScale は不明センチネル -1)。有感報告の原文として、
// details (報告文) と intensity を feltText へ分離して運ぶ
// (BMKG の Dirasakan と同じ作法、判断記録 1)。統合先の地震
// (USGS 等) があっても、ストアの統合で feltText は引き継が
// れる
export function parseHkoFeltQuakes(data: unknown): QuakeDraft[] {
  // 🛡️ 構造の番人 (判断記録 37): オブジェクトでない応答は形式
  // 変更として例外にする。空オブジェクトは「現在の有感報告
  // なし」という正当な応答 (実測) のため0件として扱う
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("HKO の応答がオブジェクトではありません (形式変更の疑い)");
  }
  const rec = data as Record<string, unknown>;
  if (Object.keys(rec).length === 0) return [];
  // 🕐 ptime (発生時刻) が読めない報告は同一視キーを作れない
  // ため、欠落は形式変更として例外にする (「正常・0件」に
  // 化けさせない)
  const origin = dateOrNull(rec.ptime);
  if (!origin) {
    throw new Error("HKO 有感報告に ptime がありません (形式変更の疑い)");
  }
  const announced = dateOrNull(rec.updateTime) ?? origin;
  const { lat, lon } = coordOrNull(numOrNull(rec.lat), numOrNull(rec.lon));
  if (lat === null || lon === null) {
    throw new Error("HKO 有感報告に座標がありません (形式変更の疑い)");
  }
  // 🗺️ 対象地域の範囲内だけを対象にする (地域の定義は地域表
  // に一本化する)。範囲外は HKO の守備範囲 (香港周辺) から
  // 外れた報告として落とす
  if (!foreignRegionFor(lat, lon)) return [];
  const magRaw = numOrNull(rec.mag);
  const magnitude = magRaw !== null && magRaw >= 0 ? magRaw : null;
  const hypocenter = String(rec.region ?? "").trim();
  // 📳 有感報告の原文: details (報告文) を主に、intensity
  // (香港の震度) をラベルつきで併記する。どちらも無ければ
  // null (報告なしのプレースホルダは無い形式)
  const details = typeof rec.details === "string" ? rec.details.trim() : "";
  const intensity = typeof rec.intensity === "string" ? rec.intensity.trim() : "";
  const feltText =
    details !== "" && intensity !== ""
      ? `${details} (Intensity: ${intensity})`
      : details !== ""
        ? details
        : intensity !== ""
          ? `Intensity: ${intensity}`
          : null;
  const time = formatP2pTime(origin);
  const coordKey = roundedCoordKey(lat, lon);
  return [
    {
      kind: "quake",
      key: `551:${time}|${coordKey ? coordKey : hypocenter}`,
      telegramId: `hko:${origin.toISOString()}`,
      time,
      announcedTime: formatP2pTime(announced),
      originTime: time,
      hypocenter: hypocenter || "不明",
      magnitude,
      // 📌 有感報告に深さは含まれない
      depthKm: null,
      maxScale: -1,
      // 🌊 有感報告に津波の見通しは含まれないため Unknown
      tsunamiKind: "Unknown",
      tsunamiText: null,
      feltText,
      foreign: true,
      issueType: "Foreign",
      issueCorrect: "",
      lat,
      lon,
      topPoint: null,
      topPointIsArea: false,
      prefScales: [],
      points: [],
    },
  ];
}
