// ==========================================
// 🧪 テスト: 国外地震の変換 (USGS / EMSC / BMKG / CWA)
// ==========================================
// 📌 ハブの tests/convert-foreign.test.ts から変換器の単体テスト
// を移したもの。ストア統合の検証 (経路間統合・CWA/USGS 統合) は
// ハブ側に残る (SPLIT-PLAN §5)。フィクスチャは実レスポンス
// (tests/fixtures/)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  FOREIGN_REGIONS,
  cwaIntensityToScale,
  foreignRegionFor,
  parseBmkgCoord,
  parseBmkgQuakes,
  parseCwaQuakes,
  parseEmscQuakes,
  parseHkoFeltQuakes,
  parseUsgsQuakes,
} from "../src/convert.js";

// 🇺🇸 USGS フィードの実形 (2026-11-28 のカムチャツカ M6.7 を再現)
function usgsFeature(overrides: Record<string, unknown> = {}, coords = [158.0792, 53.7187, 188.422]): unknown {
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        id: "us6000ue3p",
        properties: {
          mag: 6.7,
          place: "62 km NNW of Yelizovo, Russia",
          time: Date.parse("2026-11-28T12:15:06.000Z"),
          updated: Date.parse("2026-11-28T12:25:06.000Z"),
          tsunami: 0,
          magType: "mww",
          type: "earthquake",
          ...overrides,
        },
        geometry: { type: "Point", coordinates: coords },
      },
    ],
  };
}

describe("foreignRegionFor", () => {
  test("5地域の範囲内を判定し、範囲外は null", () => {
    assert.equal(foreignRegionFor(53.7, 158.1)?.name, "kuril");
    assert.equal(foreignRegionFor(23.5, 120.9)?.name, "taiwan");
    // 🇭🇰 香港周辺 (広東沿岸) は hongkong、台湾地域との重なり
    // (東端) は台湾を優先する
    assert.equal(foreignRegionFor(22.3, 114.2)?.name, "hongkong");
    assert.equal(foreignRegionFor(23.0, 118.5)?.name, "taiwan");
    assert.equal(foreignRegionFor(13.5, 122.0)?.name, "philippines");
    assert.equal(foreignRegionFor(-2.5, 118.0)?.name, "indonesia");
    // 🇨🇱 チリや日本の本土は対象外
    assert.equal(foreignRegionFor(-18.9, -70.3), null);
    assert.equal(foreignRegionFor(35.6, 139.7), null);
    assert.equal(foreignRegionFor(null, 140), null);
    assert.equal(FOREIGN_REGIONS.length, 5);
  });
});

describe("structure guards (判断記録 37)", () => {
  test("features / gempa の無い応答は形式変更として例外になる", () => {
    assert.throws(() => parseUsgsQuakes(null));
    assert.throws(() => parseUsgsQuakes({}));
    assert.throws(() => parseUsgsQuakes({ features: {} }));
    assert.throws(() => parseEmscQuakes(null));
    assert.throws(() => parseEmscQuakes({}));
    assert.throws(() => parseBmkgQuakes(null));
    assert.throws(() => parseBmkgQuakes({}));
    assert.throws(() => parseBmkgQuakes({ Infogempa: {} }));
    assert.throws(() => parseBmkgQuakes({ Infogempa: { gempa: "broken" } }));
    // 📌 構造のある空応答は正当な0件
    assert.deepEqual(parseUsgsQuakes({ features: [] }), []);
    assert.deepEqual(parseEmscQuakes({ features: [] }), []);
    assert.deepEqual(parseBmkgQuakes({ Infogempa: { gempa: [] } }), []);
  });
});

describe("parseUsgsQuakes", () => {
  test("カムチャツカ M6.7 が foreign な地震イベントになる", () => {
    const drafts = parseUsgsQuakes(usgsFeature());
    assert.equal(drafts.length, 1);
    const d = drafts[0];
    assert.equal(d.kind, "quake");
    assert.equal(d.foreign, true);
    assert.equal(d.issueType, "Foreign");
    assert.equal(d.telegramId, "us6000ue3p");
    assert.equal(d.magnitude, 6.7);
    assert.equal(d.depthKm, 188.422);
    assert.equal(d.hypocenter, "62 km NNW of Yelizovo, Russia");
    assert.equal(d.maxScale, -1);
    assert.deepEqual(d.points, []);
    // 🕐 発生時刻は JST 表記になり、キーは P2P Foreign と同じ規則
    assert.equal(d.time, "2026/11/28 21:15:06");
    assert.equal(d.originTime, "2026/11/28 21:15:06");
    assert.equal(d.key, "551:2026/11/28 21:15:06|@53.7,158.1");
    assert.equal(d.tsunamiKind, "None");
  });

  test("八重山の地震は P2P と同じキーになる", () => {
    // 📌 台湾範囲の北端は八重山 (与那国島周辺) を含む。発生時刻が秒まで
    // 一致し座標が小数1桁で一致すれば、P2P 551 のキー規則
    // ("551:<発生時刻>|@<緯度1桁>,<経度1桁>") と完全に一致する
    const drafts = parseUsgsQuakes(
      usgsFeature({ mag: 5.0, place: "Yaeyama Islands, Japan region" }, [123.0, 24.47, 30]),
    );
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].key, "551:2026/11/28 21:15:06|@24.5,123.0");
  });

  test("津波フラグ 1 は Warning になる", () => {
    const drafts = parseUsgsQuakes(usgsFeature({ tsunami: 1 }));
    assert.equal(drafts[0].tsunamiKind, "Warning");
  });

  test("フィリピン範囲の M5.4 は取り込み、範囲外のチリ M6 は落とす", () => {
    const ph = parseUsgsQuakes(
      usgsFeature({ mag: 5.4, place: "Mindanao, Philippines" }, [122.0, 13.5, 40]),
    );
    assert.equal(ph.length, 1);
    const chile = parseUsgsQuakes(
      usgsFeature({ mag: 6.0, place: "near the coast of northern Chile" }, [-70.3, -18.9, 80]),
    );
    assert.equal(chile.length, 0);
  });

  test("地域の下限未満は落とす (千島 M4.8 / 台湾 M4.4)", () => {
    assert.equal(parseUsgsQuakes(usgsFeature({ mag: 4.8 })).length, 0);
    const taiwanLow = parseUsgsQuakes(
      usgsFeature({ mag: 4.4, place: "Taiwan" }, [120.9, 23.5, 20]),
    );
    assert.equal(taiwanLow.length, 0);
    const taiwanOk = parseUsgsQuakes(
      usgsFeature({ mag: 4.5, place: "Taiwan" }, [120.9, 23.5, 20]),
    );
    assert.equal(taiwanOk.length, 1);
  });
});

describe("parseEmscQuakes", () => {
  test("台湾の地震が変換される", () => {
    const data = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "20261128_0000123",
          properties: {
            unid: "20261128_0000123",
            mag: 5.2,
            magtype: "ml",
            lat: 23.5,
            lon: 120.9,
            depth: 18,
            time: "2026-11-28T03:00:00.000Z",
            flynn_region: "TAIWAN",
            auth: "CWB",
          },
          geometry: { type: "Point", coordinates: [120.9, 23.5, 18] },
        },
      ],
    };
    const drafts = parseEmscQuakes(data);
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].telegramId, "20261128_0000123");
    assert.equal(drafts[0].hypocenter, "TAIWAN");
    assert.equal(drafts[0].time, "2026/11/28 12:00:00");
    assert.equal(drafts[0].key, "551:2026/11/28 12:00:00|@23.5,120.9");
    assert.equal(drafts[0].tsunamiKind, "Unknown");
  });
});

describe("parseBmkgQuakes", () => {
  const baseEntry = {
    Tanggal: "28 Nov 2026",
    Jam: "15:30:40 WIB",
    DateTime: "2026-11-28T08:30:40+00:00",
    Coordinates: "-2.50,118.00",
    Lintang: "2.50 LS",
    Bujur: "118.00 BT",
    Magnitude: "5.6",
    Kedalaman: "10 km",
    Wilayah: "Pusat gempa berada di laut, Sulawesi",
    Potensi: "Tidak berpotensi tsunami",
    Dirasakan: "-",
    Shakemap: "20261128153040.mmi.jpg",
  };

  test("gempaterkini (配列) の M5.6 が変換され、座標の LS は南緯になる", () => {
    const drafts = parseBmkgQuakes({ Infogempa: { gempa: [baseEntry] } });
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].lat, -2.5);
    assert.equal(drafts[0].lon, 118.0);
    assert.equal(drafts[0].magnitude, 5.6);
    assert.equal(drafts[0].depthKm, 10);
    assert.equal(drafts[0].tsunamiKind, "None");
    assert.ok(drafts[0].telegramId.startsWith("bmkg:"));
    // 📌 Potensi は tsunamiText へ、Dirasakan の "-" (報告なしの
    // プレースホルダ) は feltText に残さない
    assert.equal(drafts[0].tsunamiText, baseEntry.Potensi);
    assert.equal(drafts[0].feltText, null);
  });

  test("autogempa (単一オブジェクト) も変換でき、津波可能性ありが Warning になる", () => {
    const entry = { ...baseEntry, Potensi: "Berpotensi TSUNAMI untuk diteruskan" };
    const drafts = parseBmkgQuakes({ Infogempa: { gempa: entry } });
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].tsunamiKind, "Warning");
    assert.equal(drafts[0].tsunamiText, entry.Potensi);
  });

  test("Potensi と Dirasakan が両方あれば、tsunamiText と feltText へ分かれる", () => {
    const entry = {
      ...baseEntry,
      Potensi: "Berpotensi TSUNAMI untuk diteruskan",
      Dirasakan: "II-III di Sulawesi Tengah",
    };
    const drafts = parseBmkgQuakes({ Infogempa: { gempa: [entry] } });
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].tsunamiText, entry.Potensi);
    assert.equal(drafts[0].feltText, entry.Dirasakan);
  });

  test("Dirasakan だけのエントリは tsunamiText が null で feltText に有感文が入る", () => {
    // 📌 2026-12-03 の本番事象の再現: Potensi を持たない有感側の
    // エントリで、有感文が tsunamiText へ流用され「津波」の見出しで
    // 表示された。原文は本番で実際に表示された文そのもの
    const entry = {
      ...baseEntry,
      Potensi: "",
      Dirasakan: "Gempa ini dirasakan untuk diteruskan pada masyarakat",
    };
    const drafts = parseBmkgQuakes({ Infogempa: { gempa: [entry] } });
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].tsunamiText, null);
    assert.equal(drafts[0].feltText, entry.Dirasakan);
    assert.equal(drafts[0].tsunamiKind, "Unknown");
  });

  test("Potensi だけのエントリは feltText が null になる", () => {
    const entry = { ...baseEntry };
    delete (entry as Record<string, unknown>).Dirasakan;
    const drafts = parseBmkgQuakes({ Infogempa: { gempa: [entry] } });
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].tsunamiText, baseEntry.Potensi);
    assert.equal(drafts[0].feltText, null);
  });

  test("インドネシアの下限 (M5.5) 未満の M4.6 は落とす", () => {
    const aceh = {
      ...baseEntry,
      Coordinates: "5.03,94.50",
      Lintang: "5.03 LU",
      Bujur: "94.50 BT",
      Magnitude: "4.6",
      Wilayah: "Pusat gempa berada di laut 125 km barat Jantho-Aceh Besar",
    };
    assert.equal(parseBmkgQuakes({ Infogempa: { gempa: [aceh] } }).length, 0);
  });

  test("parseBmkgCoord は接尾辞で符号を決める", () => {
    assert.equal(parseBmkgCoord("5.03 LU"), 5.03);
    assert.equal(parseBmkgCoord("1.20 LS"), -1.2);
    assert.equal(parseBmkgCoord("94.50 BT"), 94.5);
    assert.equal(parseBmkgCoord("100.10 BB"), -100.1);
    assert.equal(parseBmkgCoord("abc"), null);
  });
});


// ------------------------------------------
// 🇹🇼 CWA (台湾中央気象署)
// ------------------------------------------
// 📌 フィクスチャは 2026-11-28 に実 API (E-A0015-001 / E-A0016-001)
// から取得した実レスポンスそのもの
function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../tests/fixtures/${name}`, import.meta.url), "utf-8"));
}

describe("cwaIntensityToScale", () => {
  test("CWA 震度階級が気象庁震度コードに対応する", () => {
    assert.equal(cwaIntensityToScale("1級"), 10);
    assert.equal(cwaIntensityToScale("2級"), 20);
    assert.equal(cwaIntensityToScale("3級"), 30);
    assert.equal(cwaIntensityToScale("4級"), 40);
    assert.equal(cwaIntensityToScale("5弱"), 45);
    assert.equal(cwaIntensityToScale("5強"), 50);
    assert.equal(cwaIntensityToScale("6弱"), 55);
    assert.equal(cwaIntensityToScale("6強"), 60);
    assert.equal(cwaIntensityToScale("7級"), 70);
    assert.equal(cwaIntensityToScale("不明"), null);
    assert.equal(cwaIntensityToScale(null), null);
    assert.equal(cwaIntensityToScale(undefined), null);
  });
});

describe("parseCwaQuakes", () => {
  test("有感地震報告 (実フィクスチャ): M5.5 が震度つきで変換され、時刻は JST 表記になる", () => {
    const drafts = parseCwaQuakes(loadFixture("cwa-felt.json"));
    assert.ok(drafts.length >= 9);
    const first = drafts[0];
    // 🕐 2026-11-25T16:47:17+08:00 (台湾時間) = 17:47:17 JST
    assert.equal(first.time, "2026/11/25 17:47:17");
    assert.equal(first.originTime, "2026/11/25 17:47:17");
    // 🕐 IssueTime 2026-11-25T16:52:14+08:00 = 17:52:14 JST
    assert.equal(first.announcedTime, "2026/11/25 17:52:14");
    assert.equal(first.key, "551:2026/11/25 17:47:17|@21.9,121.5");
    assert.equal(first.telegramId, "cwa:115081");
    assert.equal(first.magnitude, 5.5);
    assert.equal(first.depthKm, 16.7);
    assert.equal(first.foreign, true);
    // 📳 最大震度は臺東縣蘭嶼の4級 = 40
    assert.equal(first.maxScale, 40);
    assert.equal(first.topPoint, "蘭嶼");
    assert.equal(first.topPointIsArea, false);
    assert.ok(first.points.length > 0);
    assert.ok(first.prefScales.some((p) => p.pref === "臺東縣" && p.scale === 40));
  });

  test("小区域有感地震報告 (実フィクスチャ): M3.1 でも下限なしで取り込まれる", () => {
    const drafts = parseCwaQuakes(loadFixture("cwa-small.json"));
    const small = drafts.find((d) => d.magnitude === 3.1);
    assert.ok(small);
    // 🕐 2026-11-26T17:24:53+08:00 = 18:24:53 JST
    assert.equal(small.time, "2026/11/26 18:24:53");
    // 📳 最大震度2級 = 20 (花蓮縣和平・宜蘭縣南澳)
    assert.equal(small.maxScale, 20);
    assert.ok(small.prefScales.some((p) => p.pref === "花蓮縣"));
  });

  test("台湾地域の範囲外は落とし、形式違いは例外にする (判断記録 37)", () => {
    // 🛡️ 地震リストが無い応答 (エラー応答など) は形式変更として例外
    assert.throws(() => parseCwaQuakes(null));
    assert.throws(() => parseCwaQuakes({}));
    // 📌 records.Earthquake が空配列なら構造が保証する正当な0件
    assert.deepEqual(parseCwaQuakes({ records: { Earthquake: [] } }), []);
    // 🌍 バヌアツ (台湾地域の範囲外) の報告は取り込まない
    const outside = {
      records: {
        Earthquake: [
          {
            EarthquakeNo: 1,
            IssueTime: "2026-11-25T16:52:14+08:00",
            EarthquakeInfo: {
              OriginTime: "2026-11-25T16:47:17+08:00",
              FocalDepth: 10,
              Epicenter: { Location: "大洋洲 萬那杜群島", EpicenterLatitude: -13.8, EpicenterLongitude: 165.7 },
              EarthquakeMagnitude: { MagnitudeValue: 6.9 },
            },
            Intensity: { ShakingArea: [] },
          },
        ],
      },
    };
    assert.deepEqual(parseCwaQuakes(outside), []);
  });

  test("観測点は EqStation の座標を運び、地域代表点には座標が付かない (判断記録 14)", () => {
    const drafts = parseCwaQuakes(loadFixture("cwa-felt.json"));
    const first = drafts[0];
    // 📍 臺東縣蘭嶼の実座標 (フィクスチャの StationLatitude / StationLongitude)
    const station = first.points.find((p) => p.name === "蘭嶼");
    assert.ok(station);
    assert.equal(station.lat, 22.037);
    assert.equal(station.lon, 121.558);
    // 📌 地域代表点は単一の座標を持たないため付けない。全観測点には付く
    for (const d of drafts) {
      for (const p of d.points) {
        if (p.isArea) {
          assert.equal(p.lat, undefined);
          assert.equal(p.lon, undefined);
        } else {
          assert.equal(typeof p.lat, "number");
          assert.equal(typeof p.lon, "number");
        }
      }
    }
  });

  test("連結した CountyName (まとめ行) は疑似県市にならない (判断記録 14)", () => {
    // 📌 両フィクスチャとも、連結名が points / prefScales の pref に
    // 一切残らないこと
    for (const name of ["cwa-felt.json", "cwa-small.json"]) {
      const drafts = parseCwaQuakes(loadFixture(name));
      assert.ok(drafts.length > 0);
      for (const d of drafts) {
        for (const p of [...d.points, ...d.prefScales]) {
          assert.ok(!p.pref.includes("、"), `${name}: ${p.pref}`);
        }
      }
    }
    // 📌 小区域の M3.1: まとめ行 (花蓮縣、宜蘭縣) は単独行があるため
    // 落ち、実県市だけが残る
    const small = parseCwaQuakes(loadFixture("cwa-small.json")).find((d) => d.magnitude === 3.1);
    assert.ok(small);
    assert.deepEqual(
      small.prefScales.map((p) => p.pref).sort(),
      ["宜蘭縣", "花蓮縣"],
    );
  });

  test("単独行の無い県市が混ざるまとめ行は、県市ごとの地域代表点に展開される", () => {
    const data = {
      records: {
        Earthquake: [
          {
            EarthquakeNo: 999,
            IssueTime: "2026-11-26T17:27:23+08:00",
            EarthquakeInfo: {
              OriginTime: "2026-11-26T17:24:53+08:00",
              FocalDepth: 10,
              Epicenter: { Location: "花蓮縣政府東方海域", EpicenterLatitude: 24.1, EpicenterLongitude: 121.9 },
              EarthquakeMagnitude: { MagnitudeValue: 4.0 },
            },
            Intensity: {
              ShakingArea: [
                {
                  CountyName: "花蓮縣",
                  AreaIntensity: "2級",
                  EqStation: [
                    { StationName: "和平", SeismicIntensity: "2級", StationLatitude: 24.309, StationLongitude: 121.749 },
                  ],
                },
                // 📌 臺東縣は単独行が無いため、まとめ行の震度で展開される
                { CountyName: "花蓮縣、臺東縣", AreaIntensity: "3級", EqStation: [] },
              ],
            },
          },
        ],
      },
    };
    const drafts = parseCwaQuakes(data);
    assert.equal(drafts.length, 1);
    const d = drafts[0];
    assert.deepEqual(d.points.find((p) => p.pref === "臺東縣"), {
      pref: "臺東縣",
      name: "臺東縣",
      scale: 30,
      isArea: true,
    });
    assert.ok(d.prefScales.some((p) => p.pref === "臺東縣" && p.scale === 30));
    assert.ok(d.points.every((p) => !p.pref.includes("、")));
  });

  test("座標が読めない・範囲外の観測点は座標なしで取り込まれる", () => {
    const data = {
      records: {
        Earthquake: [
          {
            EarthquakeNo: 998,
            IssueTime: "2026-11-26T17:27:23+08:00",
            EarthquakeInfo: {
              OriginTime: "2026-11-26T17:24:53+08:00",
              FocalDepth: 10,
              Epicenter: { Location: "花蓮縣政府東方海域", EpicenterLatitude: 24.1, EpicenterLongitude: 121.9 },
              EarthquakeMagnitude: { MagnitudeValue: 4.0 },
            },
            Intensity: {
              ShakingArea: [
                {
                  CountyName: "花蓮縣",
                  AreaIntensity: "2級",
                  EqStation: [
                    { StationName: "正常", SeismicIntensity: "2級", StationLatitude: 24.309, StationLongitude: 121.749 },
                    { StationName: "範囲外", SeismicIntensity: "1級", StationLatitude: 999, StationLongitude: 121.0 },
                    { StationName: "欠落", SeismicIntensity: "1級" },
                  ],
                },
              ],
            },
          },
        ],
      },
    };
    const drafts = parseCwaQuakes(data);
    assert.equal(drafts.length, 1);
    const stations = new Map(
      drafts[0].points.filter((p) => !p.isArea).map((p) => [p.name, p]),
    );
    assert.equal(stations.get("正常")?.lat, 24.309);
    assert.equal(stations.get("正常")?.lon, 121.749);
    assert.equal(stations.get("範囲外")?.lat, undefined);
    assert.equal(stations.get("範囲外")?.lon, undefined);
    assert.equal(stations.get("欠落")?.lat, undefined);
  });

});

describe("parseHkoFeltQuakes (HKO 有感地震報告)", () => {
  // 🇭🇰 実フィクスチャ: 有感報告が無い期間の実応答 (空オブ
  // ジェクト。2026-12-09 取得)
  const emptyFixture = JSON.parse(
    readFileSync(new URL("../../tests/fixtures/hko-felt-empty.json", import.meta.url), "utf-8"),
  ) as unknown;

  test("有感報告なし (空オブジェクトの実応答) は0件になる", () => {
    assert.deepEqual(parseHkoFeltQuakes(emptyFixture), []);
  });

  test("オブジェクトでない応答と ptime 欠落は形式変更として例外になる", () => {
    assert.throws(() => parseHkoFeltQuakes([]));
    assert.throws(() => parseHkoFeltQuakes("nope"));
    assert.throws(() => parseHkoFeltQuakes({ mag: 4.0, lat: 22.3, lon: 114.2 }));
  });

  // ⚠️ 以下の入力は実フィクスチャではない: 2026-12-09 の
  // 取得時点で有感報告が無く (空応答)、公式 Open Data API
  // ドキュメントのフィールド構成 (updateTime / mag / region /
  // intensity / lat / lon / details / ptime) から組み立てた
  // 検証用の入力である。有感報告が実際に出たら、その実応答を
  // フィクスチャとして差し替えること (判断記録 2)
  const feltReport = {
    updateTime: "2026-12-01T03:41:00+08:00",
    mag: 4.1,
    region: "near Shanwei, Guangdong",
    intensity: "3",
    lat: 23.2,
    lon: 115.6,
    details: "test details sentence",
    ptime: "2026-12-01T03:24:00+08:00",
  };

  test("有感報告が下書きになり、震度は feltText へ分離される", () => {
    const drafts = parseHkoFeltQuakes(feltReport);
    assert.equal(drafts.length, 1);
    const d = drafts[0];
    assert.equal(d.kind, "quake");
    assert.equal(d.foreign, true);
    // 🕐 ptime は UTC+8 表記。JST 表記 (UTC+9) へ直すと +1時間
    assert.equal(d.originTime, "2026/12/01 04:24:00");
    assert.equal(d.announcedTime, "2026/12/01 04:41:00");
    assert.equal(d.key, "551:2026/12/01 04:24:00|@23.2,115.6");
    assert.equal(d.telegramId, "hko:2026-11-30T19:24:00.000Z");
    assert.equal(d.hypocenter, "near Shanwei, Guangdong");
    assert.equal(d.magnitude, 4.1);
    // 📳 香港の震度は気象庁震度コードへ変換せず、報告文と
    // ともに feltText へ。maxScale は不明センチネル
    assert.equal(d.feltText, "test details sentence (Intensity: 3)");
    assert.equal(d.maxScale, -1);
    assert.equal(d.tsunamiText, null);
    assert.equal(d.tsunamiKind, "Unknown");
  });

  test("地域の下限 (M4.5) 未満でも有感報告は取り込む", () => {
    const drafts = parseHkoFeltQuakes({ ...feltReport, mag: 3.2 });
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].magnitude, 3.2);
  });

  test("対象地域の範囲外の震源は落とす", () => {
    // 🌍 チリ沖 (範囲外) の地震が香港で感じられることは
    // 想定しないが、範囲の定義は地域表に一本化する
    assert.deepEqual(parseHkoFeltQuakes({ ...feltReport, lat: -30.0, lon: -71.0 }), []);
  });
});
