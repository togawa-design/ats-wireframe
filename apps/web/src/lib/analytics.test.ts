import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import {
  getFunnelData,
  getMediaBreakdown,
  getQrCodeBreakdown,
  getSchoolBreakdown,
  getOfferAndAcceptanceSelections,
  countOfferAndAcceptanceSelections,
  iterateApplicantsForExport,
  iterateOfferAndAcceptanceSelections,
  parseFromDate,
  parseToDate,
} from "./analytics";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;

beforeEach(() => {
  mockReset(prismaMock);
});

/** groupBy は型が複雑なので、素の Mock として扱う。 */
const selectionGroupBy = () => prismaMock.selection.groupBy as unknown as Mock;
const sourceGroupBy = () => prismaMock.applicantSource.groupBy as unknown as Mock;

/** 現在のステージ(order)ごとの人数を、DB が返す形(ステージの id ごとの件数 + ステージの order)でモックする。 */
function mockStageCounts(countByOrder: Record<number, number>) {
  const orders = Object.keys(countByOrder).map(Number);
  selectionGroupBy().mockResolvedValue(
    orders.map((order) => ({ current_stage_id: `stage-${order}`, _count: { _all: countByOrder[order] } }))
  );
  prismaMock.selectionStage.findMany.mockResolvedValue(
    orders.map((order) => ({ id: `stage-${order}`, order })) as never
  );
}

/** 流入元ごとの [全体の件数, 承諾の件数]。承諾の件数の問い合わせは where の AND で見分ける。 */
function mockSourceCounts(key: "media_id" | "qr_code_id", counts: Record<string, [number, number]>) {
  sourceGroupBy().mockImplementation(async (args: { where: { applicant: { AND?: unknown } } }) => {
    const accepted = Boolean(args.where.applicant.AND);
    return Object.entries(counts)
      .map(([id, [all, ok]]) => ({ [key]: id, _count: { _all: accepted ? ok : all } }))
      .filter((row) => row._count._all > 0);
  });
}

describe("getFunnelData", () => {
  it("デフォルトフローが無ければ空配列を返す", async () => {
    prismaMock.selectionFlow.findFirst.mockResolvedValue(null);
    expect(await getFunnelData()).toEqual([]);
  });

  it("各ステージについて到達済み人数(バイパスカウント)と前段階からの転換率を計算する", async () => {
    prismaMock.selectionFlow.findFirst.mockResolvedValue({
      stages: [
        { id: "s1", name: "エントリー", order: 1 },
        { id: "s2", name: "書類選考", order: 2 },
        { id: "s3", name: "1次面接", order: 3 },
      ],
    } as never);
    mockStageCounts({ 1: 2, 2: 1, 3: 1 });

    const result = await getFunnelData();

    expect(result).toEqual([
      { stageId: "s1", stageName: "エントリー", count: 4, conversionFromPrev: null },
      { stageId: "s2", stageName: "書類選考", count: 2, conversionFromPrev: 50 },
      { stageId: "s3", stageName: "1次面接", count: 1, conversionFromPrev: 50 },
    ]);
  });

  it("前段階の人数が0なら転換率はnull", async () => {
    prismaMock.selectionFlow.findFirst.mockResolvedValue({
      stages: [
        { id: "s1", name: "エントリー", order: 1 },
        { id: "s2", name: "書類選考", order: 2 },
      ],
    } as never);
    mockStageCounts({});

    const result = await getFunnelData();
    expect(result.map((r) => r.count)).toEqual([0, 0]);
    expect(result[1].conversionFromPrev).toBeNull();
  });

  it("フローにないステージ(別のフロー)の人も、order がそれ以上なら通過として数え、転換率は小数1桁に丸める", async () => {
    prismaMock.selectionFlow.findFirst.mockResolvedValue({
      stages: [
        { id: "s1", name: "エントリー", order: 1 },
        { id: "s3", name: "1次面接", order: 3 },
      ],
    } as never);
    // order 5 はこのフローに無い。order 2 は 1次面接には届いていない
    mockStageCounts({ 1: 1, 2: 1, 5: 1 });

    const result = await getFunnelData();

    expect(result).toEqual([
      { stageId: "s1", stageName: "エントリー", count: 3, conversionFromPrev: null },
      { stageId: "s3", stageName: "1次面接", count: 1, conversionFromPrev: 33.3 },
    ]);
  });

  it("選考を全件読まず、現在のステージごとの件数を DB で数える", async () => {
    prismaMock.selectionFlow.findFirst.mockResolvedValue({ stages: [] } as never);
    mockStageCounts({ 1: 1 });

    await getFunnelData();

    expect(selectionGroupBy()).toHaveBeenCalledWith(
      expect.objectContaining({ by: ["current_stage_id"], _count: { _all: true } })
    );
    expect(prismaMock.selection.findMany).not.toHaveBeenCalled();
  });
});

describe("getMediaBreakdown", () => {
  it("媒体ごとの流入数・承諾率を集計する(流入0件の媒体も含み、ドリルダウン用にidも返す)", async () => {
    prismaMock.media.findMany.mockResolvedValue([
      { id: "m1", name: "マイナビ" },
      { id: "m2", name: "OfferBox" },
    ] as never);
    mockSourceCounts("media_id", { m1: [5, 1] });

    const result = await getMediaBreakdown();

    expect(result).toEqual([
      { id: "m1", name: "マイナビ", count: 5, acceptanceRate: 20 },
      { id: "m2", name: "OfferBox", count: 0, acceptanceRate: null },
    ]);
  });

  it("承諾が1件も無い媒体の承諾率は 0(null ではない)", async () => {
    prismaMock.media.findMany.mockResolvedValue([{ id: "m1", name: "マイナビ" }] as never);
    mockSourceCounts("media_id", { m1: [3, 0] });

    expect(await getMediaBreakdown()).toEqual([{ id: "m1", name: "マイナビ", count: 3, acceptanceRate: 0 }]);
  });

  it("承諾の件数は、同じ絞り込みに「現在のステージが承諾」を足して数える", async () => {
    prismaMock.media.findMany.mockResolvedValue([] as never);
    mockSourceCounts("media_id", {});
    const from = new Date("2026-01-01T00:00:00Z");

    await getMediaBreakdown({ positionType: "gino", from });

    const applicant = {
      OR: [{ position_type: "gino" }, { position_type: null }],
      created_at: { gte: from },
    };
    expect(sourceGroupBy()).toHaveBeenCalledWith(
      expect.objectContaining({ where: { media_id: { not: null }, applicant } })
    );
    expect(sourceGroupBy()).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          media_id: { not: null },
          applicant: { AND: [applicant, { selection: { current_stage: { stage_type: "acceptance" } } }] },
        },
      })
    );
    expect(prismaMock.applicantSource.findMany).not.toHaveBeenCalled();
  });
});

describe("getQrCodeBreakdown", () => {
  it("流入が1件も無いQRコードは除外する", async () => {
    prismaMock.qRCode.findMany.mockResolvedValue([
      { id: "qr1", label: "説明会チラシ", scan_count: 10 },
    ] as never);
    mockSourceCounts("qr_code_id", {});

    expect(await getQrCodeBreakdown()).toEqual([]);
  });

  it("QRコードごとの流入数・承諾率を流入数の多い順に並べる", async () => {
    prismaMock.qRCode.findMany.mockResolvedValue([
      { id: "qr1", label: "説明会チラシ", scan_count: 10 },
      { id: "qr2", label: "求人サイト掲載", scan_count: 20 },
    ] as never);
    mockSourceCounts("qr_code_id", { qr1: [1, 1], qr2: [3, 1] });

    const result = await getQrCodeBreakdown();

    expect(result).toEqual([
      { id: "qr2", label: "求人サイト掲載", scanCount: 20, entryCount: 3, acceptanceRate: 33.3 },
      { id: "qr1", label: "説明会チラシ", scanCount: 10, entryCount: 1, acceptanceRate: 100 },
    ]);
  });
});

describe("getSchoolBreakdown", () => {
  it("学校が1つも登録されていなければ空配列を返す", async () => {
    (prismaMock.applicant.groupBy as unknown as Mock).mockResolvedValue([]);
    expect(await getSchoolBreakdown()).toEqual([]);
    expect(prismaMock.school.findMany).not.toHaveBeenCalled();
  });

  it("学校別の人数を多い順に並べる(ドリルダウン用にidも返す)", async () => {
    (prismaMock.applicant.groupBy as unknown as Mock).mockResolvedValue([
      { school_id: "sc1", _count: { _all: 2 } },
      { school_id: "sc2", _count: { _all: 5 } },
    ]);
    prismaMock.school.findMany.mockResolvedValue([
      { id: "sc1", name: "A大学" },
      { id: "sc2", name: "B大学" },
    ] as never);

    const result = await getSchoolBreakdown();

    expect(result).toEqual([
      { id: "sc2", name: "B大学", count: 5 },
      { id: "sc1", name: "A大学", count: 2 },
    ]);
  });
});

describe("getOfferAndAcceptanceSelections", () => {
  it("現在のステージがoffer/acceptanceのSelectionのみ取得する", async () => {
    prismaMock.selection.findMany.mockResolvedValue([{ id: "sel-1" }] as never);

    await getOfferAndAcceptanceSelections();

    expect(prismaMock.selection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          current_stage: { stage_type: { in: ["offer", "acceptance"] } },
          applicant: {},
        },
      })
    );
  });

  it("職種区分が指定されていれば応募者をその区分(と未設定)に絞り込む(FR095)", async () => {
    prismaMock.selection.findMany.mockResolvedValue([] as never);

    await getOfferAndAcceptanceSelections({ positionType: "sogo" });

    expect(prismaMock.selection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          applicant: { OR: [{ position_type: "sogo" }, { position_type: null }] },
        }),
      })
    );
  });
});

describe("内定者・承諾者一覧のページ送り", () => {
  const argsOf = () => prismaMock.selection.findMany.mock.calls[0][0]!;
  const CURSOR = "55555555-5555-4555-8555-555555555555";

  it("page を渡せば 51 件を、登録の新しい順(同じ時刻は id の降順)で取る", async () => {
    prismaMock.selection.findMany.mockResolvedValue([] as never);

    await getOfferAndAcceptanceSelections({}, {});

    expect(argsOf().take).toBe(51);
    expect(argsOf()).not.toHaveProperty("cursor");
    expect(argsOf().orderBy).toEqual([{ applicant: { created_at: "desc" } }, { id: "desc" }]);
  });

  it("cursor が今の条件で見られる行なら、その次から取る", async () => {
    prismaMock.selection.findMany.mockResolvedValue([] as never);
    prismaMock.selection.count.mockResolvedValue(1);

    await getOfferAndAcceptanceSelections({ positionType: "gino" }, { cursor: CURSOR });

    expect(prismaMock.selection.count).toHaveBeenCalledWith({
      where: { AND: [argsOf().where, { id: CURSOR }] },
    });
    expect(argsOf()).toMatchObject({ cursor: { id: CURSOR }, skip: 1, take: 51 });
  });

  it("cursor が条件の範囲外なら、最初のページを取る", async () => {
    prismaMock.selection.findMany.mockResolvedValue([] as never);
    prismaMock.selection.count.mockResolvedValue(0);

    await getOfferAndAcceptanceSelections({}, { cursor: CURSOR });

    expect(argsOf()).not.toHaveProperty("cursor");
    expect(argsOf().take).toBe(51);
  });

  it("page を渡さなければ(CSV の書き出し)上限を付けない", async () => {
    prismaMock.selection.findMany.mockResolvedValue([] as never);

    await getOfferAndAcceptanceSelections({});

    expect(argsOf()).not.toHaveProperty("take");
    expect(prismaMock.selection.count).not.toHaveBeenCalled();
  });

  it("人数は一覧と同じ条件(ステージ・職種区分・期間)で数える", async () => {
    prismaMock.selection.findMany.mockResolvedValue([] as never);
    prismaMock.selection.count.mockResolvedValue(120);
    const filters = { positionType: "sogo" as const, to: new Date("2026-03-31T23:59:59Z") };

    expect(await countOfferAndAcceptanceSelections(filters)).toBe(120);
    await getOfferAndAcceptanceSelections(filters, {});

    expect(prismaMock.selection.count).toHaveBeenCalledWith({ where: argsOf().where });
  });
});

describe("FR095: 職種区分によるアクセス制限", () => {
  it("getFunnelDataは指定した職種区分でSelectionを絞り込む", async () => {
    prismaMock.selectionFlow.findFirst.mockResolvedValue({ stages: [] } as never);
    mockStageCounts({});

    await getFunnelData({ positionType: "gino" });

    expect(selectionGroupBy()).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { applicant: { OR: [{ position_type: "gino" }, { position_type: null }] } },
      })
    );
  });

  it("getMediaBreakdownは指定した職種区分でApplicantSourceを絞り込む", async () => {
    prismaMock.media.findMany.mockResolvedValue([] as never);
    mockSourceCounts("media_id", {});

    await getMediaBreakdown({ positionType: "sogo" });

    expect(sourceGroupBy()).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          media_id: { not: null },
          applicant: { OR: [{ position_type: "sogo" }, { position_type: null }] },
        },
      })
    );
  });

  it("getSchoolBreakdownは指定した職種区分でApplicantを絞り込む", async () => {
    (prismaMock.applicant.groupBy as unknown as Mock).mockResolvedValue([]);

    await getSchoolBreakdown({ positionType: "gino" });

    expect(prismaMock.applicant.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          school_id: { not: null },
          OR: [{ position_type: "gino" }, { position_type: null }],
        },
      })
    );
  });

  it("iterateApplicantsForExportは指定した職種区分でApplicantを絞り込む", async () => {
    prismaMock.applicant.findMany.mockResolvedValue([] as never);

    await iterateApplicantsForExport("sogo").next();

    expect(prismaMock.applicant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { AND: [{ OR: [{ position_type: "sogo" }, { position_type: null }] }] },
      })
    );
  });

  it("職種区分未指定(null)ならどの関数も絞り込み無し({})になる", async () => {
    prismaMock.applicant.findMany.mockResolvedValue([] as never);
    await iterateApplicantsForExport().next();
    expect(prismaMock.applicant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { AND: [{}] } })
    );
  });
});

describe("FR103: 集計期間による絞り込み", () => {
  it("getFunnelDataはfrom/toを応募者のcreated_atの範囲条件に変換する", async () => {
    prismaMock.selectionFlow.findFirst.mockResolvedValue({ stages: [] } as never);
    mockStageCounts({});
    const from = new Date("2026-01-01T00:00:00Z");
    const to = new Date("2026-03-31T23:59:59Z");

    await getFunnelData({ from, to });

    expect(selectionGroupBy()).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { applicant: { created_at: { gte: from, lte: to } } },
      })
    );
  });

  it("fromのみ指定すればgteのみになる", async () => {
    prismaMock.selectionFlow.findFirst.mockResolvedValue({ stages: [] } as never);
    mockStageCounts({});
    const from = new Date("2026-01-01T00:00:00Z");

    await getFunnelData({ from });

    expect(selectionGroupBy()).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { applicant: { created_at: { gte: from } } },
      })
    );
  });

  it("職種区分と集計期間を両方指定すれば両方の条件が付く", async () => {
    (prismaMock.applicant.groupBy as unknown as Mock).mockResolvedValue([]);
    const to = new Date("2026-03-31T23:59:59Z");

    await getSchoolBreakdown({ positionType: "sogo", to });

    expect(prismaMock.applicant.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          school_id: { not: null },
          OR: [{ position_type: "sogo" }, { position_type: null }],
          created_at: { lte: to },
        },
      })
    );
  });

  it("iterateApplicantsForExportは集計期間を考慮しない(全件対象のエクスポートのため)", async () => {
    prismaMock.applicant.findMany.mockResolvedValue([] as never);
    await iterateApplicantsForExport("gino").next();
    expect(prismaMock.applicant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { AND: [{ OR: [{ position_type: "gino" }, { position_type: null }] }] },
      })
    );
  });
});

describe("iterateApplicantsForExport の分割読み", () => {
  // 新しい順（i が大きいほど古い）
  const createdAt = (i: number) => new Date(Date.UTC(2026, 0, 1) - i * 1000);
  const applicants = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({ id: `a${from + i}`, created_at: createdAt(from + i) }));
  /** 直前の塊の最後の行より古い行、の条件 */
  const olderThan = (i: number) => ({
    AND: [{}, { OR: [{ created_at: { lt: createdAt(i) } }, { created_at: createdAt(i), id: { lt: `a${i}` } }] }],
  });

  /** 返す塊を順にモックして、全部読み切る */
  async function collect(batches: { id: string }[][], batchSize: number) {
    for (const batch of batches) prismaMock.applicant.findMany.mockResolvedValueOnce(batch as never);
    const yielded: string[][] = [];
    for await (const batch of iterateApplicantsForExport(null, batchSize)) yielded.push(batch.map((a) => a.id));
    return yielded;
  }

  const argsOf = (call: number) => prismaMock.applicant.findMany.mock.calls[call][0]!;

  it("0件なら1回だけ読み、何も返さない", async () => {
    expect(await collect([[]], 3)).toEqual([]);
    expect(prismaMock.applicant.findMany).toHaveBeenCalledTimes(1);
  });

  it("batchSize 未満なら1回で終わる", async () => {
    expect(await collect([applicants(0, 2)], 3)).toEqual([["a0", "a1"]]);
    expect(prismaMock.applicant.findMany).toHaveBeenCalledTimes(1);
  });

  it("端数があれば、前の塊の最後の行より古い行を続けて読み、短い塊で終わる", async () => {
    expect(await collect([applicants(0, 3), applicants(3, 3), applicants(6, 1)], 3)).toEqual([
      ["a0", "a1", "a2"],
      ["a3", "a4", "a5"],
      ["a6"],
    ]);
    expect(prismaMock.applicant.findMany).toHaveBeenCalledTimes(3);
    expect(argsOf(0)).toMatchObject({ take: 3, orderBy: [{ created_at: "desc" }, { id: "desc" }] });
    expect(argsOf(0)).not.toHaveProperty("cursor");
    expect(argsOf(0).where).toEqual({ AND: [{}] });
    // cursor の行に頼らない（書き出し中にその行が消されても続きが欠けないように）
    expect(argsOf(1)).not.toHaveProperty("cursor");
    expect(argsOf(1)).toMatchObject({ take: 3, where: olderThan(2) });
    expect(argsOf(2)).toMatchObject({ take: 3, where: olderThan(5) });
  });

  it("ちょうど batchSize の倍数なら、空の読み取りで終わり、空の塊は返さない", async () => {
    expect(await collect([applicants(0, 3), applicants(3, 3), []], 3)).toEqual([
      ["a0", "a1", "a2"],
      ["a3", "a4", "a5"],
    ]);
    expect(prismaMock.applicant.findMany).toHaveBeenCalledTimes(3);
  });

  it("指定しなければ1,000件ずつ読む", async () => {
    prismaMock.applicant.findMany.mockResolvedValue([] as never);
    await iterateApplicantsForExport().next();
    expect(argsOf(0)).toMatchObject({ take: 1000 });
  });

  it("途中の読み取りの失敗は、呼び出し側に例外で伝わる", async () => {
    prismaMock.applicant.findMany
      .mockResolvedValueOnce(applicants(0, 2) as never)
      .mockRejectedValueOnce(new Error("db down"));
    const batches = iterateApplicantsForExport(null, 2);
    await batches.next();
    await expect(batches.next()).rejects.toThrow("db down");
  });
});

describe("iterateOfferAndAcceptanceSelections", () => {
  const row = (id: string, day: number) => ({ id, created_at: new Date(Date.UTC(2026, 0, day)) });
  const run = async (batchSize?: number) => {
    const batches: string[][] = [];
    for await (const batch of iterateOfferAndAcceptanceSelections({}, batchSize)) batches.push(batch.map((s) => s.id));
    return batches;
  };
  const args = (n: number) => prismaMock.selection.findMany.mock.calls[n][0]!;

  it("0 件なら何も返さない", async () => {
    prismaMock.selection.findMany.mockResolvedValue([]);

    expect(await run(2)).toEqual([]);
    expect(prismaMock.selection.findMany).toHaveBeenCalledTimes(1);
  });

  it("続きは、直前の塊の最後の行の値（選考の作成日時と id）で指定する。cursor は使わない", async () => {
    prismaMock.selection.findMany
      .mockResolvedValueOnce([row("s4", 2), row("s3", 1)] as never)
      .mockResolvedValueOnce([row("s2", 1)] as never);

    expect(await run(2)).toEqual([["s4", "s3"], ["s2"]]);
    const last = new Date(Date.UTC(2026, 0, 1));
    expect((args(0).where as { AND: unknown[] }).AND).toHaveLength(1);
    expect((args(1).where as { AND: unknown[] }).AND[1]).toEqual({
      OR: [{ created_at: { lt: last } }, { created_at: last, id: { lt: "s3" } }],
    });
    expect(args(1).cursor).toBeUndefined();
    expect(args(1).take).toBe(2);
    // 索引（selection_created_idx）のある選考の作成日時で並べる
    expect(args(1).orderBy).toEqual([{ created_at: "desc" }, { id: "desc" }]);
  });

  it("件数が塊の大きさの倍数なら、もう 1 回読んで終わる（空の塊は返さない）", async () => {
    prismaMock.selection.findMany.mockResolvedValueOnce([row("s2", 1), row("s1", 1)] as never).mockResolvedValueOnce([]);

    expect(await run(2)).toEqual([["s2", "s1"]]);
    expect(prismaMock.selection.findMany).toHaveBeenCalledTimes(2);
  });

  it("既定は 1,000 件ずつ", async () => {
    prismaMock.selection.findMany.mockResolvedValue([]);

    await run();

    expect(args(0).take).toBe(1000);
  });
});

describe("FR103: 画面で選んだ期間は日本時間の日付（サーバーの時間帯が UTC）", () => {
  // 本番（Cloud Run）と同じ UTC にして確かめる。手元の時間帯（日本）だと、時差なしの読み方でも通ってしまう
  beforeEach(() => {
    vi.stubEnv("TZ", "UTC");
    expect(new Date(2027, 0, 1).getTimezoneOffset()).toBe(0);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** 画面の開始日・終了日から、実際に問い合わせに付く登録日時の条件を取り出す */
  async function createdAtCondition(from?: string, to?: string) {
    (prismaMock.applicant.groupBy as unknown as Mock).mockResolvedValue([]);
    await getSchoolBreakdown({ from: parseFromDate(from), to: parseToDate(to) });
    return (prismaMock.applicant.groupBy as unknown as Mock).mock.calls.at(-1)![0].where.created_at as { gte?: Date; lte?: Date } | undefined;
  }

  it.each([
    ["開始日の前日 23:59:59.999", "2027-01-14T23:59:59.999+09:00", false],
    ["開始日の 0:00", "2027-01-15T00:00:00.000+09:00", true],
    ["開始日の 8:59（UTC では前の日）", "2027-01-15T08:59:00.000+09:00", true],
    ["終了日の 23:00", "2027-01-31T23:00:00.000+09:00", true],
    ["終了日の 23:59:59.999", "2027-01-31T23:59:59.999+09:00", true],
    ["終了日の翌日の 0:00", "2027-02-01T00:00:00.000+09:00", false],
    ["終了日の翌日の 8:00（UTC ではまだ終了日）", "2027-02-01T08:00:00.000+09:00", false],
  ])("%s の応募", async (_label, appliedAt, included) => {
    const cond = await createdAtCondition("2027-01-15", "2027-01-31");
    const t = new Date(appliedAt).getTime();

    expect(t >= cond!.gte!.getTime() && t <= cond!.lte!.getTime()).toBe(included);
  });

  it("開始日と終了日が同じなら、その日の 24 時間", async () => {
    expect(await createdAtCondition("2027-01-01", "2027-01-01")).toEqual({
      gte: new Date("2026-12-31T15:00:00.000Z"),
      lte: new Date("2027-01-01T14:59:59.999Z"),
    });
  });

  it.each([undefined, "", "abc", "2027-02-30", "2027-13-01", "2027-1-5"])(
    "不正な日付（%s）は、期間の条件を付けない",
    async (value) => {
      expect(parseFromDate(value)).toBeUndefined();
      expect(parseToDate(value)).toBeUndefined();
      expect(await createdAtCondition(value, value)).toBeUndefined();
    }
  );
});
