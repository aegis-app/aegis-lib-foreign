# 変更履歴

## 0.2.0 (2026-12-09)

- 香港天文台 (HKO) の有感地震報告 (feltearthquake) の
  取り込みを追加した (DESIGN 判断記録 2)。香港で感じら
  れた地震の震源と香港の震度を、feltText (報告文 +
  intensity) つきの地震の下書きとして変換する
  (`parseHkoFeltQuakes` / `fetchHkoFeltQuakes`)。
  qem (世界の M6+ 最新1件) は USGS と重複するため
  取り込まない
- 対象地域に香港周辺 (hongkong: 北緯20〜25度・東経
  112〜118度、下限 M4.5) を追加した。USGS / EMSC の
  取り込み範囲も南シナ海北部へ広がる

## 0.1.2 (2026-12-03)

- BMKG の有感情報 (Dirasakan) を津波コメント (tsunamiText) から
  分離し、専用の任意フィールド feltText へ移した (DESIGN 判断
  記録 1)。Potensi を持たないエントリで有感文が tsunamiText に
  入り、表示側で「津波」の見出しに有感文が載る不具合の修正。
  tsunamiText は Potensi の原文だけになり、Dirasakan の "-"
  (報告なし) は feltText を null とする。tsunamiKind の判定は
  従来どおり Potensi 由来で変更なし

## 0.1.1 (2026-12-03)

- MIT LICENSE を追加
- prepare スクリプトの追加と、aegis-lib-core 依存の git 形式化

## 0.1.0 (2026-12-03)

- ハブ (aegis-alert-system) から国外地震の取り込み (USGS /
  EMSC / BMKG / CWA) を分離して初版公開
