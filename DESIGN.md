# 設計メモ (aegis-lib-foreign)

国外地震 (USGS / EMSC / BMKG / CWA) の取り込みライブラリの設計
判断。家族共通の判断記録 (ハブ aegis-alert-system の DESIGN の
通し番号) とは別に、本ライブラリ固有の判断をここへ記録する。

## 判断記録

### 1. BMKG の有感情報 (Dirasakan) は feltText として分離する (v0.1.2)

- 事象: 2026-12-03 20:32 のインドネシア M5.5 (BMKG) で、Bot
  (A.G.A.S) の投稿の "Tsunami" 欄に有感文 "Gempa ini dirasakan
  untuk diteruskan pada masyarakat" が表示された。これは津波の
  見通しではなく、BMKG の有感情報 (Dirasakan: 揺れが感じられた
  ことの報告) である
- 原因: 変換器が、Potensi (津波の可能性の原文) を持たない
  エントリ (有感側フィード由来) で Dirasakan を tsunamiText へ
  流用していた。tsunamiKind の判定は Potensi 由来で正しく、
  誤りはテキストフィールドの混同だけだった
- 対応: QuakeDraft に任意フィールド feltText を追加し
  (BMKG だけが持つ。長周期地震動 lg と同じ「経路固有の情報は
  任意フィールド」の作法)、Dirasakan は feltText へ、tsunamiText
  は Potensi の原文だけを入れる。Dirasakan の "-" は BMKG の
  「報告なし」プレースホルダのため feltText を null とする
- 他経路の確認: USGS / EMSC / CWA は有感文に相当する原文を
  tsunamiText へ入れておらず (いずれも null)、同じ混同は BMKG
  だけだった
- 表示側との契約: tsunamiText は津波の原文としてのみ表示し、
  feltText は有感報告の見出し (A.G.A.S は "Felt report"、
  A.E.G.I.S は「有感情報」) で別に表示する (Bot 側で対応)
