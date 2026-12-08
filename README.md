# aegis-lib-foreign

国外地震 (USGS / EMSC / BMKG / CWA / HKO) の取り込みライブラリ。
Aegis ハブ (aegis-alert-system) の `src/sources/foreign.ts` /
`src/convert/foreign.ts` から分離した経路ライブラリ
(判断記録 7・9 の経路)。

日本に影響しうる地域 (千島列島・カムチャツカ・サハリン沖、台湾、
香港周辺、フィリピン、インドネシア) の地震を、各機関の公開データから共通
フォーマットの地震イベント (kind="quake", foreign=true) へ変換
する。国内地震との統合 (ストアの同一視) はハブ側の領分で、
本パッケージは国外経路の取得と変換だけを担う。

- 変換 (`convert`): USGS (GeoJSON) / EMSC (FDSN JSON) / BMKG
  (gempaterkini・autogempa) / CWA (有感地震報告 E-A0015-001・
  小区域 E-A0016-001) / HKO (有感地震報告 feltearthquake) の
  解釈と、対象地域・下限マグニチュードの
  ふるい。CWA は国外ソースで唯一の震度観測つきで、観測点
  (EqStation の座標つき) まで下書きに積む。HKO は香港で
  感じられた地震の報告で、香港の震度を feltText として運ぶ
  (qem は USGS と重複するため取り込まない。DESIGN 判断
  記録 2)。形式変更で構造が
  崩れた応答は「正常・0件」に化けさせず例外にする (判断記録
  37)。ただし CWA の `records.Earthquake: []` は構造が保証する
  正当な0件として扱う
- 取得 (`source`): `fetchUsgsQuakes` / `fetchEmscQuakes` /
  `fetchBmkgQuakes` / `fetchCwaQuakes` / `fetchHkoFeltQuakes`。BMKG と CWA は複数
  フィードの片方が失敗・形式変更でも健全な片方を取り込み、
  全滅時のみ例外にする。CWA は授權碼 (API キー) が必要で、
  ヘッダー認証しキー未設定なら経路自体を使わない (ハブ側の
  判断)。リトライつき取得 (`fetchJsonWithRetry` / `HttpError`)
  はハブで P2P / Wolfx と共用のものを同梱している
- 型 (`types`): `QuakeEvent` / `QuakeDraft` と津波の語彙
  (`TSUNAMI_KINDS` / `normalizeTsunamiKind`)。地震は3経路
  (foreign / p2p / dmdss) が同じイベント形を出すため、本
  パッケージが型の正を持ち、封筒 `A2sEventBase` は
  aegis-lib-core が正

依存: `aegis-lib-core` (数値・座標の共通処理、User-Agent・待機)

Python 版: 兄弟リポジトリ `aegis-lib-foreign-py` (同じ
フィクスチャを契約として、出力の一致を契約テストで固定して
いる。二言語方針は `https://github.com/aegis-app/aegis-lib-core/blob/main/SPLIT-PLAN.md` 参照)

## 使い方

```ts
import { parseUsgsQuakes, fetchCwaQuakes } from "aegis-lib-foreign";

// 変換だけを使う場合 (取得は自前で行う組み込み)
const drafts = parseUsgsQuakes(await (await fetch(usgsFeedUrl)).json());

// 取得ごと使う場合 (CWA は授權碼が必要)
const cwaDrafts = await fetchCwaQuakes(process.env.CWA_API_KEY!);
```

```python
# Python 版 (aegis-lib-foreign-py)
from aegis_lib_foreign import parse_usgs_quakes, fetch_cwa_quakes

drafts = parse_usgs_quakes(feed_json)
cwa_drafts = fetch_cwa_quakes(api_key)
```

## テスト

```sh
npm test   # tsc ビルド + node --test (変換23件 + 取得10件、実フィクスチャ使用)
```
