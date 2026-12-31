// LINE で送るジョブの種類（ADR-0003）。画面（クライアント）からも使うので、サーバーだけの処理を入れない

/** LINE で送るジョブ（一斉送信・アンケートの送信・リマインド）。同じキュー・同じ進み具合の画面を使う */
export const LINE_JOB_TYPES = ["line_broadcast", "survey_send", "survey_remind"] as const;
export type LineJobType = (typeof LINE_JOB_TYPES)[number];

/** アンケートのジョブ（target_id はアンケート） */
export const SURVEY_JOB_TYPES = ["survey_send", "survey_remind"] as const;
export type SurveyJobType = (typeof SURVEY_JOB_TYPES)[number];

export function isLineJobType(type: string): type is LineJobType {
  return (LINE_JOB_TYPES as readonly string[]).includes(type);
}

export function isSurveyJobType(type: string): type is SurveyJobType {
  return (SURVEY_JOB_TYPES as readonly string[]).includes(type);
}
