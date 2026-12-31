import "server-only";
import { prisma } from "@/lib/prisma";
import type { Prisma, PositionType } from "@/generated/prisma/client";
import { cursorArgs } from "@/lib/pagination";

/** FR095(職種区分)・FR103(集計期間)の絞り込み条件。 */
export type AnalyticsFilters = {
  positionType?: PositionType | null;
  from?: Date | null;
  to?: Date | null;
};

/** FR103: `YYYY-MM-DD`形式の開始日文字列をその日の開始時刻のDateに変換する。 */
export function parseFromDate(value?: string): Date | undefined {
  if (!value) return undefined;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** FR103: `YYYY-MM-DD`形式の終了日文字列をその日の終了時刻のDateに変換する(当日分を含めるため)。 */
export function parseToDate(value?: string): Date | undefined {
  if (!value) return undefined;
  const date = new Date(`${value}T23:59:59.999Z`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** FR103: 集計対象期間(応募者の登録日時基準)をPrismaのDateTimeFilterに変換する。 */
function dateRangeFilter(filters: AnalyticsFilters): Prisma.DateTimeFilter | undefined {
  if (!filters.from && !filters.to) return undefined;
  return {
    ...(filters.from ? { gte: filters.from } : {}),
    ...(filters.to ? { lte: filters.to } : {}),
  };
}

/**
 * FR095(職種区分)・FR103(集計期間)の絞り込み条件をApplicant向けwhereに変換する。
 * 職種区分が未設定の応募者は、どの職種区分に制限されたスタッフからも閲覧可能とする。
 */
function applicantWhere(filters: AnalyticsFilters): Prisma.ApplicantWhereInput {
  const positionType = filters.positionType ?? null;
  return {
    ...(positionType ? { OR: [{ position_type: positionType }, { position_type: null }] } : {}),
    created_at: dateRangeFilter(filters),
  };
}

/**
 * FR050: 統合ファネル遷移率。
 * 「フローにないステージでも、それより先に進んでいれば通過扱い」のバイパスカウント
 * ロジック(stage_type の order で判定)。MVPでは単一フローのみ対応。
 */
export async function getFunnelData(filters: AnalyticsFilters = {}) {
  const flow = await prisma.selectionFlow.findFirst({
    where: { is_default: true },
    include: { stages: { orderBy: { order: "asc" } } },
  });
  if (!flow) return [];

  // 件数は DB で現在のステージごとに数える（選考を全件読んでメモリで数えない）
  const grouped = await prisma.selection.groupBy({
    by: ["current_stage_id"],
    where: { applicant: applicantWhere(filters) },
    _count: { _all: true },
  });
  const stageOrders = await prisma.selectionStage.findMany({
    where: { id: { in: grouped.map((g) => g.current_stage_id) } },
    select: { id: true, order: true },
  });
  const orderById = new Map(stageOrders.map((s) => [s.id, s.order]));
  const countByOrder = grouped.map((g) => ({ order: orderById.get(g.current_stage_id) ?? -1, count: g._count._all }));
  const reached = (order: number) =>
    countByOrder.filter((c) => c.order >= order).reduce((sum, c) => sum + c.count, 0);

  return flow.stages.map((stage, index) => {
    const count = reached(stage.order);
    const prevCount = index === 0 ? null : reached(flow.stages[index - 1].order);
    const conversionFromPrev =
      prevCount === null || prevCount === 0 ? null : Math.round((count / prevCount) * 1000) / 10;
    return { stageId: stage.id, stageName: stage.name, count, conversionFromPrev };
  });
}

/** 流入数と承諾数から、流入数・承諾率(FR042)を作るヘルパー。 */
function summarizeAcceptance(count: number, accepted: number): { count: number; acceptanceRate: number | null } {
  if (count === 0) return { count: 0, acceptanceRate: null };
  return { count, acceptanceRate: Math.round((accepted / count) * 1000) / 10 };
}

/** 現在のステージが承諾の応募者 */
const ACCEPTED: Prisma.ApplicantWhereInput = { selection: { current_stage: { stage_type: "acceptance" } } };

/** 流入元(媒体・QRコード)ごとに、流入数と承諾数を DB で数える。 */
async function countSourcesBy(key: "media_id" | "qr_code_id", filters: AnalyticsFilters) {
  const where = { [key]: { not: null }, applicant: applicantWhere(filters) } as Prisma.ApplicantSourceWhereInput;
  const acceptedWhere = {
    [key]: { not: null },
    applicant: { AND: [applicantWhere(filters), ACCEPTED] },
  } as Prisma.ApplicantSourceWhereInput;
  const [all, accepted] = await Promise.all([
    prisma.applicantSource.groupBy({ by: [key], where, _count: { _all: true } }),
    prisma.applicantSource.groupBy({ by: [key], where: acceptedWhere, _count: { _all: true } }),
  ]);
  const toMap = (rows: typeof all) =>
    new Map(rows.map((r) => [(r as Record<string, unknown>)[key] as string, r._count._all]));
  return { all: toMap(all), accepted: toMap(accepted) };
}

/** FR051/FR102/FR042: 媒体別の流入数・承諾率(ドリルダウン用にmedia_idも返す)。 */
export async function getMediaBreakdown(filters: AnalyticsFilters = {}) {
  const [mediaList, counts] = await Promise.all([
    prisma.media.findMany({ orderBy: { name: "asc" } }),
    countSourcesBy("media_id", filters),
  ]);

  return mediaList.map((media) => {
    const { count, acceptanceRate } = summarizeAcceptance(
      counts.all.get(media.id) ?? 0,
      counts.accepted.get(media.id) ?? 0
    );
    return { id: media.id, name: media.name, count, acceptanceRate };
  });
}

/** FR042: QRコード別の流入数・承諾率(データがある分のみ、流入数が多い順)。 */
export async function getQrCodeBreakdown(filters: AnalyticsFilters = {}) {
  const [qrCodes, counts] = await Promise.all([
    prisma.qRCode.findMany(),
    countSourcesBy("qr_code_id", filters),
  ]);

  return qrCodes
    .map((qrCode) => {
      const { count, acceptanceRate } = summarizeAcceptance(
        counts.all.get(qrCode.id) ?? 0,
        counts.accepted.get(qrCode.id) ?? 0
      );
      return {
        id: qrCode.id,
        label: qrCode.label,
        scanCount: qrCode.scan_count,
        entryCount: count,
        acceptanceRate,
      };
    })
    .filter((qrCode) => qrCode.entryCount > 0)
    .sort((a, b) => b.entryCount - a.entryCount);
}

/** FR051/FR102: 学校別の流入数(データがある学校のみ、多い順。ドリルダウン用にschool_idも返す)。 */
export async function getSchoolBreakdown(filters: AnalyticsFilters = {}) {
  const grouped = await prisma.applicant.groupBy({
    by: ["school_id"],
    where: { school_id: { not: null }, ...applicantWhere(filters) },
    _count: { _all: true },
  });
  if (grouped.length === 0) return [];

  const schools = await prisma.school.findMany({
    where: { id: { in: grouped.map((g) => g.school_id as string) } },
  });
  const nameById = new Map(schools.map((s) => [s.id, s.name]));

  return grouped
    .map((g) => ({
      id: g.school_id as string,
      name: nameById.get(g.school_id as string) ?? "不明",
      count: g._count._all,
    }))
    .sort((a, b) => b.count - a.count);
}

function offerWhere(filters: AnalyticsFilters): Prisma.SelectionWhereInput {
  return {
    current_stage: { stage_type: { in: ["offer", "acceptance"] } },
    applicant: applicantWhere(filters),
  };
}

/**
 * FR052: 内定者・承諾者一覧(現在のステージがoffer/acceptanceの応募者)。
 * page を渡すと 50 件ずつのページ送りにする（画面用。cursor は今の条件で見られる行のものだけを使う）。
 * CSV の書き出しは iterateOfferAndAcceptanceSelections（塊ごとに読む）。
 */
export async function getOfferAndAcceptanceSelections(
  filters: AnalyticsFilters = {},
  page?: { cursor?: string }
) {
  const where = offerWhere(filters);
  let cursor = page?.cursor;
  if (cursor && !(await prisma.selection.count({ where: { AND: [where, { id: cursor }] } }))) cursor = undefined;
  return prisma.selection.findMany({
    where,
    include: { applicant: { include: { school: true } }, current_stage: true, assignee: true },
    orderBy: [{ applicant: { created_at: "desc" } }, { id: "desc" }],
    ...(page ? cursorArgs(cursor) : {}),
  });
}

const OFFER_EXPORT_INCLUDE = {
  applicant: { include: { school: true } },
  current_stage: true,
  assignee: true,
} as const;

/**
 * FR052: 内定者・承諾者の CSV 用に、batchSize 件ずつ選考の作成日時・id の新しい順で返す。
 * 選考の作成日時は応募者の登録と同時（既存の行は応募者の登録日時で埋めた）なので、画面の一覧とほぼ同じ順になる。
 * 応募者の登録日時で並べると、塊ごとに応募者の表をまたいで並べ直すことになり、件数とともに 1 塊の時間が延びるため、
 * 索引（selection_created_idx）のある選考の作成日時で並べる。
 * 続きは行の値で指定する（cursor の行が書き出し中に消えても、続きが欠けないように）。
 */
export async function* iterateOfferAndAcceptanceSelections(filters: AnalyticsFilters = {}, batchSize = 1000) {
  const where = offerWhere(filters);
  let last: { created_at: Date; id: string } | undefined;
  for (;;) {
    const batch = await prisma.selection.findMany({
      where: {
        AND: [
          where,
          ...(last
            ? [
                {
                  OR: [
                    { created_at: { lt: last.created_at } },
                    { created_at: last.created_at, id: { lt: last.id } },
                  ],
                },
              ]
            : []),
        ],
      },
      include: OFFER_EXPORT_INCLUDE,
      orderBy: [{ created_at: "desc" }, { id: "desc" }],
      take: batchSize,
    });
    if (batch.length > 0) yield batch;
    if (batch.length < batchSize) return;
    const tail = batch[batch.length - 1];
    last = { created_at: tail.created_at, id: tail.id };
  }
}

/** FR052: 内定者・承諾者の人数。take を渡すと、その件数で数えるのをやめる（しきいを超えたかだけを見るとき）。 */
export async function countOfferAndAcceptanceSelections(filters: AnalyticsFilters = {}, take?: number) {
  return prisma.selection.count({ where: offerWhere(filters), ...(take ? { take } : {}) });
}

/** FR053: 書き出しの対象の応募者の人数。take を渡すと、その件数で数えるのをやめる。 */
export async function countApplicantsForExport(positionType: PositionType | null = null, take?: number) {
  return prisma.applicant.count({ where: applicantWhere({ positionType }), ...(take ? { take } : {}) });
}

/**
 * FR053: 全データエクスポート用の応募者を、batchSize 件ずつ新しい順に返す
 * (FR103の集計期間は適用しない。全件が対象のエクスポートのため)。
 * 全件を一度にメモリへ読まないよう、直前の塊の最後の行より古い行を続けて読む。
 * 続きは行の値（登録日時と id）で指定する。cursor の行が書き出し中に消されても、続きが欠けないように。
 */
export async function* iterateApplicantsForExport(positionType: PositionType | null = null, batchSize = 1000) {
  let last: { created_at: Date; id: string } | undefined;
  for (;;) {
    const batch = await prisma.applicant.findMany({
      where: {
        AND: [
          applicantWhere({ positionType }),
          ...(last
            ? [
                {
                  OR: [
                    { created_at: { lt: last.created_at } },
                    { created_at: last.created_at, id: { lt: last.id } },
                  ],
                },
              ]
            : []),
        ],
      },
      include: { school: true, selection: { include: { current_stage: true } } },
      orderBy: [{ created_at: "desc" }, { id: "desc" }],
      take: batchSize,
    });
    if (batch.length > 0) yield batch;
    if (batch.length < batchSize) return;
    const tail = batch[batch.length - 1];
    last = { created_at: tail.created_at, id: tail.id };
  }
}
