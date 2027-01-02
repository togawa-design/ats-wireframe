import { toJstIso } from "@/lib/jst";
import "server-only";
import type { PositionType } from "@/generated/prisma/client";
import type { CsvHeaders } from "@/lib/csv";
import {
  countApplicantsForExport,
  countOfferAndAcceptanceSelections,
  iterateApplicantsForExport,
  iterateOfferAndAcceptanceSelections,
  parseFromDate,
  parseToDate,
} from "@/lib/analytics";

/**
 * CSV の書き出しの定義。その場で返す書き出し（/api/export/*）と、裏で作る書き出し（ADR-0003）の両方で使う。
 * 列・行の作り方・対象の数え方をここにまとめ、2 つの経路で中身が食い違わないようにする。
 */

/** 作成時の見てよい範囲。ジョブでは保存しておき、実行のたびに作成者の今の範囲と比べる */
export type ExportScope = { positionType: PositionType | null };
/** 条件。内定者は集計期間（YYYY-MM-DD）。個人情報を入れない */
export type ExportParams = { from?: string; to?: string };

export type ExportKind = "applicants" | "offers";

type Row = Record<string, string>;

export type ExportDefinition = {
  kind: ExportKind;
  jobType: "export_applicants" | "export_offers";
  /** 監査ログ・構造化ログの target_type */
  targetType: ExportKind;
  /** 画面に出す名前 */
  label: string;
  filenamePrefix: string;
  failureMessage: string;
  headers: CsvHeaders<Row>;
  count: (scope: ExportScope, params: ExportParams, take?: number) => Promise<number>;
  /** 1,000 件ずつ、行に変えて返す */
  rows: (scope: ExportScope, params: ExportParams) => AsyncGenerator<Row[], void, unknown>;
};

const APPLICANT_TYPE_LABELS: Record<string, string> = {
  new_grad: "新卒",
  existing_grad: "既卒",
  second_grad: "第二新卒",
};
const HIRE_TYPE_LABELS: Record<string, string> = { new_grad: "新卒", mid_career: "中途" };

/** 書き出しに使う項目だけ（取得の形が増えても、この関数は変えなくて済むように） */
type ExportApplicant = {
  last_name: string;
  first_name: string;
  email: string;
  applicant_type: string;
  hire_type: string;
  created_at: Date;
  school: { name: string } | null;
  selection: { current_stage: { name: string } } | null;
};

export function toApplicantRow(applicant: ExportApplicant): Row {
  return {
    last_name: applicant.last_name,
    first_name: applicant.first_name,
    email: applicant.email,
    school: applicant.school?.name ?? "",
    applicant_type: APPLICANT_TYPE_LABELS[applicant.applicant_type] ?? applicant.applicant_type,
    hire_type: HIRE_TYPE_LABELS[applicant.hire_type] ?? applicant.hire_type,
    current_stage: applicant.selection?.current_stage.name ?? "",
    created_at: toJstIso(applicant.created_at),
  };
}

/** 書き出しに使う項目だけ */
type OfferSelection = {
  applicant: { last_name: string; first_name: string; email: string; school: { name: string } | null };
  current_stage: { name: string };
  assignee: { name: string } | null;
};

export function toOfferRow(selection: OfferSelection): Row {
  return {
    last_name: selection.applicant.last_name,
    first_name: selection.applicant.first_name,
    email: selection.applicant.email,
    school: selection.applicant.school?.name ?? "",
    stage: selection.current_stage.name,
    assignee: selection.assignee?.name ?? "",
  };
}

async function* mapBatches<T>(batches: AsyncGenerator<T[], void, unknown>, toRow: (item: T) => Row) {
  try {
    for await (const batch of batches) yield batch.map(toRow);
  } finally {
    await batches.return(undefined);
  }
}

function offerFilters(scope: ExportScope, params: ExportParams) {
  return { positionType: scope.positionType, from: parseFromDate(params.from), to: parseToDate(params.to) };
}

export const EXPORT_DEFINITIONS: Record<ExportKind, ExportDefinition> = {
  applicants: {
    kind: "applicants",
    jobType: "export_applicants",
    targetType: "applicants",
    label: "全応募者の CSV",
    filenamePrefix: "applicants",
    failureMessage: "応募者の CSV の書き出しが途中で失敗しました",
    headers: [
      { key: "last_name", label: "姓" },
      { key: "first_name", label: "名" },
      { key: "email", label: "メールアドレス" },
      { key: "school", label: "学校" },
      { key: "applicant_type", label: "応募者区分" },
      { key: "hire_type", label: "新卒/中途" },
      { key: "current_stage", label: "現在のステージ" },
      { key: "created_at", label: "登録日時" },
    ],
    // FR103 の集計期間は適用しない（全件が対象の書き出し）
    count: (scope, _params, take) => countApplicantsForExport(scope.positionType, take),
    rows: (scope) => mapBatches(iterateApplicantsForExport(scope.positionType), toApplicantRow),
  },
  offers: {
    kind: "offers",
    jobType: "export_offers",
    targetType: "offers",
    label: "内定者・承諾者の CSV",
    filenamePrefix: "offers",
    failureMessage: "内定者・承諾者の CSV の書き出しが途中で失敗しました",
    headers: [
      { key: "last_name", label: "姓" },
      { key: "first_name", label: "名" },
      { key: "email", label: "メールアドレス" },
      { key: "school", label: "学校" },
      { key: "stage", label: "ステージ" },
      { key: "assignee", label: "担当者" },
    ],
    count: (scope, params, take) => countOfferAndAcceptanceSelections(offerFilters(scope, params), take),
    rows: (scope, params) => mapBatches(iterateOfferAndAcceptanceSelections(offerFilters(scope, params)), toOfferRow),
  },
};

export function exportDefinitionForJobType(jobType: string): ExportDefinition | null {
  return Object.values(EXPORT_DEFINITIONS).find((d) => d.jobType === jobType) ?? null;
}

/** YYYY-MM-DD だけを受け付ける（ほかの値は捨てる）。ジョブの params に保存する値を決まった形にするため */
export function exportParamsFrom(values: { from?: string | null; to?: string | null }): ExportParams {
  const ok = (v?: string | null) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) && parseFromDate(v) ? v : undefined);
  const params: ExportParams = {};
  const from = ok(values.from);
  const to = ok(values.to);
  if (from) params.from = from;
  if (to) params.to = to;
  return params;
}

/** 裏で作る書き出しに回す件数のしきい（ADR-0003、2026-12-30 小川さん決定: 5 万件）。設定で変えられる */
export function exportJobThreshold(): number {
  const value = Number(process.env.EXPORT_JOB_THRESHOLD);
  return Number.isInteger(value) && value > 0 ? value : 50_000;
}
