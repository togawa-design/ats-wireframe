/**
 * メンテナンスの切り替え（ADR-0004 の 1 節）。apps/web で実行する。
 *
 *   npx tsx scripts/maintenance.ts status
 *   npx tsx scripts/maintenance.ts schedule --start 2027-01-05T22:00+09:00 --end 2027-01-05T23:00+09:00
 *   npx tsx scripts/maintenance.ts cancel
 *   npx tsx scripts/maintenance.ts on [--until 2027-01-05T23:30+09:00]
 *   npx tsx scripts/maintenance.ts extend --until 2027-01-06T00:30+09:00
 *   npx tsx scripts/maintenance.ts off
 *   npx tsx scripts/maintenance.ts info [--service-name 値] [--contact-staff 値] [--contact-applicant 値]（空の文字で消す）
 *   npx tsx scripts/maintenance.ts init     （状態のファイルを「切」で初めて作る。すでにあれば失敗）
 *   npx tsx scripts/maintenance.ts reset    （中身が壊れたときに「切」で作り直す）
 *   npx tsx scripts/maintenance.ts bypass issue           （確認用の通しを発行。発行 ID と値を 1 回だけ出す。4 時間有効）
 *   npx tsx scripts/maintenance.ts bypass revoke <発行 ID>  （その通しを無効にする）
 *
 * - 通しの値はチャットに書かない。渡し方は手順書に従う。発行 ID と氏名の対応は手元の手順書の側にだけ控える
 *   （引数にも状態の JSON にも氏名を入れない）
 *
 * - 状態のファイルがないバケットへの操作は失敗する（バケット名の打ち間違いで「入にしたつもり」にならないように）
 * - 入・切の後は、公開の /api/maintenance で反映を確かめる（手順書）
 *
 * - バケット名は --bucket か環境変数 MAINTENANCE_STATE_BUCKET で渡す。リポジトリに書かない
 * - 認証は自分の Google アカウント（gcloud auth application-default login。Cloud Shell でもよい）。
 *   サービスアカウントの鍵は作らない
 * - 書き込みは読んだ世代を条件にする（2 人の操作が上書きし合わない）
 * - 「誰がいつ」は Cloud Storage の監査ログ、中身の履歴はバケットのバージョニングに残る
 */
import { applicationDefault, initializeApp } from "firebase-admin/app";
import { getStorage } from "firebase-admin/storage";
import { generateBypass } from "../src/lib/maintenance/bypass";
import {
  applyBypassIssue,
  applyBypassRevoke,
  applyCancel,
  applyExtend,
  applyInfo,
  applyOff,
  applyOn,
  applySchedule,
  describeState,
  MaintenanceCommandError,
  parseCommandDate,
} from "../src/lib/maintenance/commands";
import {
  emptyMaintenanceState,
  MAINTENANCE_STATE_OBJECT,
  MaintenanceStateInvalid,
  parseMaintenanceState,
  type MaintenanceState,
} from "../src/lib/maintenance/state-schema";

/** 操作ごとに使える引数。知らない引数は打ち間違いとして止める */
const ALLOWED_FLAGS: Record<string, readonly string[]> = {
  status: [],
  init: [],
  reset: [],
  schedule: ["start", "end"],
  cancel: [],
  on: ["until"],
  extend: ["until"],
  off: [],
  "bypass issue": [],
  "bypass revoke": [],
  info: ["service-name", "contact-staff", "contact-applicant"],
};

function parseArgs(argv: string[]): {
  command: string;
  flags: Map<string, string>;
  target?: string;
} {
  const [first = "", ...rest] = argv;
  let command = first;
  let target: string | undefined;
  // bypass は「bypass issue」「bypass revoke <発行 ID>」の形
  if (command === "bypass") {
    const sub = rest.shift() ?? "";
    command = `bypass ${sub}`;
    if (sub === "revoke") {
      target = rest.shift();
      if (!target || target.startsWith("--"))
        throw new MaintenanceCommandError(
          "bypass revoke には発行 ID を指定してください",
        );
    }
  }
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i];
    if (!key.startsWith("--"))
      throw new MaintenanceCommandError(`引数を読めません: ${key}`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--"))
      throw new MaintenanceCommandError(`${key} の値がありません`);
    flags.set(key.slice(2), value);
    i++;
  }
  return { command, flags, target };
}

function stateFile(bucketName: string) {
  // エミュレーター（FIREBASE_STORAGE_EMULATOR_HOST）なら認証情報は要らない
  const app = initializeApp(
    process.env.FIREBASE_STORAGE_EMULATOR_HOST
      ? {
          projectId:
            process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? "demo-maintenance",
        }
      : { credential: applicationDefault() },
    "maintenance-cli",
  );
  return getStorage(app).bucket(bucketName).file(MAINTENANCE_STATE_OBJECT);
}

type Loaded =
  | { kind: "missing" }
  | { kind: "invalid"; generation: number; reason: string }
  | { kind: "ok"; state: MaintenanceState; generation: number };

async function load(file: ReturnType<typeof stateFile>): Promise<Loaded> {
  const [exists] = await file.exists();
  if (!exists) return { kind: "missing" };
  const [metadata] = await file.getMetadata();
  const generation = Number(metadata.generation);
  // 読んだ世代を指定して読む（メタデータと中身の間に書き換わっても食い違わない）
  const [buf] = await file.bucket.file(file.name, { generation }).download();
  try {
    return {
      kind: "ok",
      state: parseMaintenanceState(buf.toString("utf8")),
      generation,
    };
  } catch (e) {
    if (e instanceof MaintenanceStateInvalid)
      return { kind: "invalid", generation, reason: e.message };
    throw e;
  }
}

async function save(
  file: ReturnType<typeof stateFile>,
  state: MaintenanceState,
  generation: number,
) {
  await file.save(JSON.stringify(state, null, 2), {
    resumable: false,
    contentType: "application/json",
    metadata: { cacheControl: "no-store" },
    // 0 は「まだ無いときだけ作る」
    preconditionOpts: { ifGenerationMatch: generation },
  });
}

async function main() {
  const { command, flags, target } = parseArgs(process.argv.slice(2));
  const bucket =
    flags.get("bucket") ?? process.env.MAINTENANCE_STATE_BUCKET?.trim();
  if (!bucket)
    throw new MaintenanceCommandError(
      "--bucket か MAINTENANCE_STATE_BUCKET でバケット名を渡してください",
    );
  const allowed = ALLOWED_FLAGS[command];
  if (!allowed) {
    throw new MaintenanceCommandError(
      "操作を指定してください: status / init / reset / schedule / cancel / on / extend / off / info / bypass issue / bypass revoke <発行 ID>",
    );
  }
  for (const key of flags.keys()) {
    if (key !== "bucket" && !allowed.includes(key))
      throw new MaintenanceCommandError(
        `${command} では --${key} は使えません`,
      );
  }
  // 書き込み先を必ず出す（エミュレーターの設定が残ったシェルで、本番に書いたつもりにならないように）
  const emulator = process.env.FIREBASE_STORAGE_EMULATOR_HOST;
  console.error(
    `書き込み先: ${emulator ? `エミュレーター（${emulator}）` : "Cloud Storage"} のバケット ${bucket}`,
  );

  const file = stateFile(bucket);
  const loaded = await load(file);
  const now = new Date();

  if (command === "init") {
    if (loaded.kind !== "missing")
      throw new MaintenanceCommandError(
        "状態のファイルはすでにあります（status で確かめてください）",
      );
    await save(
      file,
      {
        ...emptyMaintenanceState(),
        updatedAt: now.toISOString(),
        updatedBy: "cli",
      },
      0,
    );
    console.log("状態のファイルを「切」で作りました。");
    return;
  }
  if (loaded.kind === "missing") {
    throw new MaintenanceCommandError(
      "このバケットに状態のファイルがありません。バケット名を確かめてください（初めてなら init で作ります）",
    );
  }
  if (command === "reset") {
    if (loaded.kind !== "invalid")
      throw new MaintenanceCommandError(
        "中身は壊れていません。reset は使わず、off などで操作してください",
      );
    await save(
      file,
      {
        ...emptyMaintenanceState(),
        updatedAt: now.toISOString(),
        updatedBy: "cli",
      },
      loaded.generation,
    );
    console.log(
      "状態のファイルを「切」で作り直しました（前の中身はバケットの古い版に残っています）。",
    );
    return;
  }
  if (loaded.kind === "invalid") {
    throw new MaintenanceCommandError(
      `${loaded.reason}。中身を確かめてから、reset で「切」に作り直せます`,
    );
  }
  const { state, generation } = loaded;

  let next: MaintenanceState;
  switch (command) {
    case "status":
      console.log(JSON.stringify(describeState(state), null, 2));
      return;
    case "schedule":
      next = applySchedule(
        state,
        parseCommandDate(flags.get("start"), "--start"),
        parseCommandDate(flags.get("end"), "--end"),
        now,
      );
      break;
    case "cancel":
      next = applyCancel(state, now);
      break;
    case "on":
      next = applyOn(
        state,
        flags.has("until")
          ? parseCommandDate(flags.get("until"), "--until")
          : undefined,
        now,
      );
      break;
    case "extend":
      next = applyExtend(
        state,
        parseCommandDate(flags.get("until"), "--until"),
        now,
      );
      break;
    case "off":
      next = applyOff(state, now);
      break;
    case "bypass issue": {
      // 値がチャット・CI・ファイルの記録に残らないよう、端末で実行したときだけ発行する（エミュレーターは除く）
      if (
        !process.stdout.isTTY &&
        !process.env.FIREBASE_STORAGE_EMULATOR_HOST
      ) {
        throw new MaintenanceCommandError(
          "通しの値が記録に残らないよう、bypass issue は自分の端末で直接実行してください（出力をパイプやファイルに渡さない）",
        );
      }
      const issued = generateBypass(now);
      next = applyBypassIssue(state, issued, now);
      try {
        await save(file, next, generation);
      } catch (e) {
        if ((e as { code?: unknown }).code === 412) {
          throw new MaintenanceCommandError(
            "ほかの操作と重なりました。status で今の状態を確かめてから、やり直してください",
          );
        }
        throw e;
      }
      // 値はここで 1 回だけ出す（保存しない。もう一度は出せない）
      console.log(`発行 ID: ${issued.entry.id}`);
      console.log(`期限: ${issued.entry.expiresAt}`);
      console.log(
        `値（この 1 回だけ表示。チャットに書かず、手順書の方法で本人に渡す）: ${issued.value}`,
      );
      console.log(
        "本人は /maintenance/bypass を開いて値を貼り付けます（URL に付けない）。",
      );
      return;
    }
    case "bypass revoke":
      next = applyBypassRevoke(state, target ?? "", now);
      break;
    case "info":
      next = applyInfo(
        state,
        {
          serviceName: flags.get("service-name"),
          contactStaff: flags.get("contact-staff"),
          contactApplicant: flags.get("contact-applicant"),
        },
        now,
      );
      break;
    default:
      throw new MaintenanceCommandError(`${command} はここでは扱えません`);
  }

  try {
    await save(file, next, generation);
  } catch (e) {
    if ((e as { code?: unknown }).code === 412) {
      throw new MaintenanceCommandError(
        "ほかの操作と重なりました。status で今の状態を確かめてから、やり直してください",
      );
    }
    throw e;
  }
  console.log(JSON.stringify(describeState(next), null, 2));
  console.log(
    "反映は最大 15 秒ほどかかります（開いている画面の確認を含めて 1 分以内）。",
  );
}

main().catch((e) => {
  if (e instanceof MaintenanceCommandError) {
    console.error(e.message);
  } else {
    // 認証情報などを出さないよう、種類とコードだけ
    console.error(
      "失敗しました:",
      (e as Error)?.name ?? "Error",
      (e as { code?: unknown })?.code ?? "",
    );
  }
  process.exit(1);
});
