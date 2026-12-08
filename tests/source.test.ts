// ==========================================
// 🧪 テスト: 国外地震の取り込み (取得と失敗分離)
// ==========================================
// 📌 グローバル fetch を差し替えて検証する。作法の固定:
// - 4xx は即失敗、5xx はリトライ (fetchJsonWithRetry)
// - BMKG / CWA は複数フィードの片方が失敗・形式変更でも、健全な
//   片方の分を取り込む。全滅時のみ例外 (判断記録 37 の扱いを含む)
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import {
  BMKG_LATEST_URL,
  BMKG_RECENT_URL,
  CWA_DATASET_FELT,
  CWA_DATASET_SMALL,
  HttpError,
  buildEmscUrl,
  buildHkoFeltUrl,
  fetchBmkgQuakes,
  fetchCwaQuakes,
  fetchHkoFeltQuakes,
  fetchUsgsQuakes,
} from "../src/source.js";

const realFetch = globalThis.fetch;

interface SeenRequest {
  url: string;
  headers: Record<string, string>;
}

let seen: SeenRequest[] = [];

function stubFetch(handler: (url: string) => { status: number; body?: unknown } | "network-error") {
  seen = [];
  globalThis.fetch = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
    const url = String(input);
    seen.push({ url, headers: init?.headers ?? {} });
    const r = handler(url);
    if (r === "network-error") throw new TypeError("fetch failed");
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body,
    } as Response;
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

// 🇺🇸 USGS フィードの最小形 (千島 M5.4)
const usgsFeed = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: "us-test-1",
      properties: {
        mag: 5.4,
        place: "Kuril Islands",
        time: Date.parse("2026-11-28T12:15:06.000Z"),
        updated: Date.parse("2026-11-28T12:25:06.000Z"),
        tsunami: 0,
        type: "earthquake",
      },
      geometry: { type: "Point", coordinates: [156.0, 50.5, 40] },
    },
  ],
};

// 🇮🇩 BMKG の最小エントリ (インドネシア M5.6)
const bmkgEntry = {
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
};

// 🇹🇼 CWA の最小エントリ (台湾 M4.8、震度つき)
const cwaEntry = {
  EarthquakeNo: 999001,
  IssueTime: "2026-11-26T17:27:23+08:00",
  EarthquakeInfo: {
    OriginTime: "2026-11-26T17:24:53+08:00",
    FocalDepth: 10,
    Epicenter: {
      Location: "花蓮縣政府東方海域",
      EpicenterLatitude: 24.1,
      EpicenterLongitude: 121.9,
    },
    EarthquakeMagnitude: { MagnitudeValue: 4.8 },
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
    ],
  },
};

describe("buildEmscUrl", () => {
  test("直近24時間・M4.5以上・JSON の窓で組み立てる", () => {
    const url = buildEmscUrl(new Date("2026-11-29T00:00:00.000Z"));
    assert.ok(url.startsWith("https://www.seismicportal.eu/fdsnws/event/1/query?"));
    assert.ok(url.includes("format=json"));
    assert.ok(url.includes("starttime=2026-11-28T00%3A00%3A00.000Z"));
    assert.ok(url.includes("endtime=2026-11-29T00%3A00%3A00.000Z"));
    assert.ok(url.includes("minmagnitude=4.5"));
  });
});

describe("fetchUsgsQuakes", () => {
  test("フィードを取得して変換する", async () => {
    stubFetch(() => ({ status: 200, body: usgsFeed }));
    const drafts = await fetchUsgsQuakes();
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].telegramId, "us-test-1");
    assert.equal(seen.length, 1);
  });

  test("4xx はリトライせず即失敗する", async () => {
    stubFetch(() => ({ status: 404 }));
    await assert.rejects(
      () => fetchUsgsQuakes(),
      (err: unknown) => err instanceof HttpError && err.status === 404,
    );
    assert.equal(seen.length, 1);
  });

  test("5xx はリトライして復旧すれば取り込む", async () => {
    let calls = 0;
    stubFetch(() => (++calls === 1 ? { status: 503 } : { status: 200, body: usgsFeed }));
    const drafts = await fetchUsgsQuakes();
    assert.equal(drafts.length, 1);
    assert.equal(calls, 2);
  });
});

describe("fetchHkoFeltQuakes", () => {
  test("有感報告の無い応答 (空オブジェクト) は0件で、URL は feltearthquake を指す", async () => {
    stubFetch(() => ({ status: 200, body: {} }));
    const drafts = await fetchHkoFeltQuakes();
    assert.deepEqual(drafts, []);
    assert.equal(seen.length, 1);
    assert.ok(seen[0].url.startsWith("https://data.weather.gov.hk/weatherAPI/opendata/earthquake.php?"));
    assert.ok(seen[0].url.includes("dataType=feltearthquake"));
    assert.equal(
      buildHkoFeltUrl(),
      "https://data.weather.gov.hk/weatherAPI/opendata/earthquake.php?dataType=feltearthquake&lang=en",
    );
  });

  test("取得失敗 (5xx の継続) は例外になる", async () => {
    stubFetch(() => ({ status: 503 }));
    await assert.rejects(() => fetchHkoFeltQuakes());
  });
});

describe("fetchBmkgQuakes", () => {
  test("片方のフィードが失敗しても、健全な片方を取り込む", async () => {
    stubFetch((url) =>
      url === BMKG_RECENT_URL
        ? { status: 404 }
        : { status: 200, body: { Infogempa: { gempa: bmkgEntry } } },
    );
    const drafts = await fetchBmkgQuakes();
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].magnitude, 5.6);
    assert.ok(seen.some((r) => r.url === BMKG_LATEST_URL));
  });

  test("片方のフィードが形式変更 (変換例外) でも、健全な片方を取り込む", async () => {
    stubFetch((url) =>
      url === BMKG_RECENT_URL
        ? { status: 200, body: { broken: true } }
        : { status: 200, body: { Infogempa: { gempa: [bmkgEntry] } } },
    );
    const drafts = await fetchBmkgQuakes();
    assert.equal(drafts.length, 1);
  });

  test("両方のフィードが失敗したら例外にする", async () => {
    stubFetch(() => ({ status: 404 }));
    await assert.rejects(() => fetchBmkgQuakes());
  });
});

describe("fetchCwaQuakes", () => {
  test("授權碼はヘッダーで送り、URL には含めない", async () => {
    stubFetch((url) =>
      url.includes(CWA_DATASET_FELT)
        ? { status: 200, body: { records: { Earthquake: [cwaEntry] } } }
        : { status: 200, body: { records: { Earthquake: [] } } },
    );
    const drafts = await fetchCwaQuakes("secret-key-for-test");
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].telegramId, "cwa:999001");
    for (const r of seen) {
      assert.equal(r.headers.Authorization, "secret-key-for-test");
      assert.ok(!r.url.includes("secret-key-for-test"));
    }
  });

  test("片方のデータセットが形式変更でも、健全な片方を取り込む", async () => {
    stubFetch((url) =>
      url.includes(CWA_DATASET_SMALL)
        ? { status: 200, body: { success: false } }
        : { status: 200, body: { records: { Earthquake: [cwaEntry] } } },
    );
    const drafts = await fetchCwaQuakes("k");
    assert.equal(drafts.length, 1);
  });

  test("両方のデータセットが失敗したら例外にする", async () => {
    stubFetch(() => ({ status: 404 }));
    await assert.rejects(() => fetchCwaQuakes("k"));
  });
});
