// ==========================================
// 🌍 地震情報のイベント型 (国外経路が使う地震の共通形)
// ==========================================
// 📌 ハブの types.ts から分離。封筒 (A2sEventBase) は
// aegis-lib-core が正で、本ファイルは地震種別固有の形と津波の
// 語彙だけを持つ。地震は foreign / p2p / dmdss の3経路が同じ
// イベント形を出すため、最初に分離する本パッケージが型の正を
// 持ち、後続の経路パッケージはこれを参照する (SPLIT-PLAN §2)
import type { A2sEventBase } from "aegis-lib-core";

// ------------------------------------------
// 🌊 津波の語彙（閉じた値集合）
// ------------------------------------------
// 📝 地震の tsunamiKind と津波情報の grade は、Aegis 系共通仕様
// （判断記録 24）で閉じた語彙として固定する。変換器・統合・保存
// 読み込みの各段でこの語彙へ正規化し、語彙外の値は未知を表す値
// （"Unknown"）へ倒す。生の文字列を表示側へ素通ししないための
// 土台であり、表示側のラベル表はこの値集合ちょうどを引く。
// 📌 tsunamiKind の語彙は P2P の domesticTsunami の分類値が正。
// DMDSS 経路は本文判定でこの部分集合 {None, Checking, Forecast,
// Advisory, Warning, Unknown} を出し、国外経路（USGS / EMSC /
// BMKG / CWA）は {None, Warning, Unknown} を出す。"Watch" と
// "MajorWarning" は津波情報の grade 専用であり、tsunamiKind には
// 現れない（混同して寄せてはいけない: tsunamiKind の "Warning" は
// 津波警報級の見通し、grade の "Watch" は津波注意報に当たる）
export const TSUNAMI_KINDS: readonly string[] = [
  "None",
  "Checking",
  "NonEffective",
  "Forecast",
  "Advisory",
  "Warning",
  "Unknown",
];

// 🌊 tsunamiKind の正規化。語彙外（未知の分類・空・非文字列）は
// "Unknown" へ倒す
export function normalizeTsunamiKind(value: unknown): string {
  return typeof value === "string" && TSUNAMI_KINDS.includes(value) ? value : "Unknown";
}

// ------------------------------------------
// 🌍 地震情報 (P2P 551)
// ------------------------------------------
// 📌 同一視キーは groupKey: "551:<発生時刻>|@<緯度1桁>,<経度1桁>"
// (座標が無い場合のみ震源名を使う)。複数報 (震度速報→詳細情報) は
// 取り込み側で1イベントに統合済み
export interface QuakeEvent extends A2sEventBase {
  kind: "quake";
  // 📌 最初に取り込んだ電文の ID (詳細表示や外部リンク用)。bosai の
  // 地震詳細 URL のように外部リンクのキーになるため、イベントが
  // 最初に得た値を粘着保持し、続報の電文 ID へは付け替えない
  // (store.ts の mergeQuakeDraft、判断記録 16)。値は経路ごとの語彙
  // (P2P の電文 ID / DMDSS の気象庁イベント ID / 国外機関の ID) の
  // いずれかで、最初に届いた経路のものが残る
  telegramId: string;
  // 🕐 代表時刻 (P2P 表記)。互換のために残す従来フィールドで、意味は
  // 経路で揺れる (判断記録 25): 国内と国外機関経由では発生時刻だが、
  // 気象庁電文経由の国外地震 (P2P Foreign / DMDSS) では発表側の時刻
  // (P2P は eq.time の原値で、電文に発生時刻が無い場合は発表時刻へ
  // フォールバックする。DMDSS は最新報の発表時刻) が入る。発生・発表
  // の区別が要る消費側はこのフィールドではなく originTime /
  // announcedTime の明示ペアを使うこと
  time: string;
  // 🕐 主電文の発表時刻 (P2P 表記)。全経路・国内外を問わず常に持つ
  announcedTime: string;
  // 🕐 発生時刻 (P2P 表記)。全経路・国内外を問わず常に持つ (判断記録
  // 25 で必須化。それ以前は国外電文だけが持ち国内は null だった)。
  // キー ("551:<発生時刻>|…") に埋め込まれる時刻と一致する
  originTime: string;
  hypocenter: string;
  magnitude: number | null;
  // 📌 深さ (km)。null は不明、0 は「ごく浅い」
  depthKm: number | null;
  // 📳 最大震度コード (10=1, 45=5-, 55=6-, 70=7)。-1 は不明 (国外地震)
  maxScale: number;
  // 🌊 津波の見通し。値は TSUNAMI_KINDS の閉じた語彙のいずれか
  // （取り込み時に normalizeTsunamiKind で正規化済み）
  tsunamiKind: string;
  // 🌊 電文コメントの原文 (comments.freeFormComment を優先し、無ければ
  // comments.text)。国外地震の津波コメント表示に使う。空・欠落は null
  tsunamiText: string | null;
  // 📳 有感報告の原文 (BMKG の Dirasakan)。揺れが感じられた地域・
  // 体感の報告であり、津波の見通しではないため tsunamiText とは
  // 分けて持つ (本ライブラリ DESIGN 判断記録 1)。BMKG 経路だけが
  // 持ち、他経路の下書きでは欠落 (undefined = 未知) する。BMKG の
  // "-" (報告なしのプレースホルダ) は null へ倒す
  feltText?: string | null;
  // 🌍 国外地震情報 (issue.type === "Foreign") かどうか
  foreign: boolean;
  // 🚨 issue の種別 (DetailScale / ScalePrompt / Foreign 等) と訂正区分
  issueType: string;
  issueCorrect: string;
  lat: number | null;
  lon: number | null;
  // 📳 最大震度を観測した地点名 (あれば)。地域震度 (isArea) の場合は topPointIsArea=true
  topPoint: string | null;
  topPointIsArea: boolean;
  // 📳 都道府県別の最大震度 (降順)
  prefScales: { pref: string; scale: number }[];
  // 📳 観測点・地域の全点 (統合済み)。isArea=true は地域代表値
  // 🌍 lat / lon は観測点 (isArea=false) の座標。CWA の観測点だけが
  // 上流 (EqStation) から座標を持ち、地図表示のためにそのまま運ぶ。
  // 地域代表点は単一の座標を持たないため付けない (判断記録 14)
  points: { pref: string; name: string; scale: number; isArea: boolean; lat?: number; lon?: number }[];
  // 📳 長周期地震動の観測情報 (VXSE62 由来)。DMDSS 経路だけが持ち、
  // 他経路の下書きでは欠落 (undefined = 未知。ストアの load では
  // null へ治癒する) する。ストア統合では粘着保持する (一度得た
  // 観測情報を、長周期情報を持たない続報で消さない)
  lg?: QuakeLgInfo | null;
}

// 📳 長周期地震動の観測情報 (VXSE62 長周期地震動に関する観測情報)
// 📌 階級は震度階級とは別の長周期地震動階級 (1〜4 の素の整数)
export interface QuakeLgInfo {
  // 📳 イベント全体の最大長周期地震動階級 (MaxLgInt)
  maxLgInt: number;
  // 📌 長周期地震動のカテゴリ (LgCategory)。読めなければ null
  category: number | null;
  // 📳 都道府県・区域ごとの最大長周期地震動階級
  areas: { pref: string; name: string; maxLgInt: number }[];
  // 📳 観測点ごとの長周期地震動階級。VXSE62 の観測点は震度観測点の
  // 部分集合であり、points へは混ぜない (変換器のコメント参照)
  stations: { name: string; lgInt: number }[];
}

// 📥 取り込み側が生成する地震の下書き (封筒フィールドはストアが付ける)
export type QuakeDraft = Omit<QuakeEvent, "id" | "source" | "sources" | "receivedAt" | "updatedAt">;
