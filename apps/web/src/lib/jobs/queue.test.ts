import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queueMode } from "./config";
import { enqueueJobStep } from "./queue";
import { runJobStep } from "./runner";

const clientRequest = vi.hoisted(() => vi.fn());
vi.mock("google-auth-library", () => ({
  GoogleAuth: class {
    getClient = async () => ({ request: clientRequest });
  },
}));
vi.mock("./runner", () => ({ runJobStep: vi.fn() }));

const QUEUE = "projects/p/locations/asia-northeast1/queues/exports";
const env = {
  JOBS_EXPORT_QUEUE: QUEUE,
  JOBS_WORKER_URL: "https://ats.example.com/api/jobs/worker",
  JOBS_INVOKER_SERVICE_ACCOUNT: "invoker@example.iam.gserviceaccount.com",
  JOBS_OIDC_AUDIENCE: "https://ats.example.com/jobs",
};
const task = { jobId: "11111111-1111-4111-8111-111111111111", seq: 2, attempt: 1 };

beforeEach(() => {
  vi.clearAllMocks();
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  vi.stubEnv("JOBS_QUEUE_MODE", "");
  vi.stubEnv("FIREBASE_AUTH_EMULATOR_HOST", "");
  clientRequest.mockResolvedValue({ status: 200 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("queueMode", () => {
  it.each([
    ["", "", "cloud-tasks"],
    ["", "localhost:9099", "direct"],
    ["cloud-tasks", "localhost:9099", "cloud-tasks"],
    ["direct", "localhost:9099", "direct"],
    ["typo", "", "cloud-tasks"],
  ])("MODE=%j・エミュレーター=%j なら %s", (mode, emulator, expected) => {
    vi.stubEnv("JOBS_QUEUE_MODE", mode);
    vi.stubEnv("FIREBASE_AUTH_EMULATOR_HOST", emulator);
    expect(queueMode()).toBe(expected);
  });

  it("Cloud Run（K_SERVICE あり）では、エミュレーターの変数があっても direct を選ばせない", () => {
    vi.stubEnv("FIREBASE_AUTH_EMULATOR_HOST", "localhost:9099");
    vi.stubEnv("K_SERVICE", "ats-web");
    expect(queueMode()).toBe("cloud-tasks");
    vi.stubEnv("JOBS_QUEUE_MODE", "direct");
    expect(() => queueMode()).toThrow("エミュレーター");
  });

  it("エミュレーターのない環境（本番）では direct を選べない。積む操作も失敗し、直接は動かさない", async () => {
    vi.stubEnv("JOBS_QUEUE_MODE", "direct");
    expect(() => queueMode()).toThrow("エミュレーター");
    await expect(enqueueJobStep(task)).rejects.toThrow("エミュレーター");
    expect(runJobStep).not.toHaveBeenCalled();
    expect(clientRequest).not.toHaveBeenCalled();
  });
});

describe("enqueueJobStep（Cloud Tasks）", () => {
  it("名前はジョブ・通し番号・試行。OIDC を付け、本文は ID と番号だけ", async () => {
    await enqueueJobStep(task);

    const sent = clientRequest.mock.calls[0][0];
    expect(sent.url).toBe(`https://cloudtasks.googleapis.com/v2/${QUEUE}/tasks`);
    expect(sent.method).toBe("POST");
    expect(sent.data.task.name).toBe(`${QUEUE}/tasks/job-${task.jobId}-2-1`);
    const http = sent.data.task.httpRequest;
    expect(http.url).toBe(env.JOBS_WORKER_URL);
    expect(http.httpMethod).toBe("POST");
    expect(http.oidcToken).toEqual({ serviceAccountEmail: env.JOBS_INVOKER_SERVICE_ACCOUNT, audience: env.JOBS_OIDC_AUDIENCE });
    expect(JSON.parse(Buffer.from(http.body, "base64").toString())).toEqual(task);
  });

  it("409（同じ名前がすでにある）と 2xx は成功。ほかは失敗として扱う", async () => {
    await enqueueJobStep(task);
    const { validateStatus } = clientRequest.mock.calls[0][0];
    expect([200, 204, 299, 409].map(validateStatus)).toEqual([true, true, true, true]);
    expect([199, 300, 400, 401, 403, 404, 429, 500, 503].some(validateStatus)).toBe(false);
  });

  it("409 の応答なら例外にしない", async () => {
    clientRequest.mockResolvedValue({ status: 409 });
    await expect(enqueueJobStep(task)).resolves.toBeUndefined();
  });

  it("API の失敗は例外", async () => {
    clientRequest.mockRejectedValue(new Error("403"));
    await expect(enqueueJobStep(task)).rejects.toThrow("403");
  });

  it.each(Object.keys(env))("%s がなければ例外で、API を呼ばない", async (name) => {
    vi.stubEnv(name, "");
    await expect(enqueueJobStep(task)).rejects.toThrow("キューの設定がありません");
    expect(clientRequest).not.toHaveBeenCalled();
  });
});

describe("enqueueJobStep（direct）", () => {
  beforeEach(() => {
    vi.stubEnv("FIREBASE_AUTH_EMULATOR_HOST", "localhost:9099");
    vi.useFakeTimers();
  });

  it("応答を待たずに裏で動かし、busy・retry・例外は呼び直す。done で止める", async () => {
    vi.mocked(runJobStep)
      .mockResolvedValueOnce("busy")
      .mockRejectedValueOnce(new Error("x"))
      .mockResolvedValueOnce("done");

    await enqueueJobStep(task);
    expect(runJobStep).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();

    expect(runJobStep).toHaveBeenCalledTimes(3);
    expect(runJobStep).toHaveBeenCalledWith(task.jobId, task.seq);
    expect(clientRequest).not.toHaveBeenCalled();
  });

  it("失敗し続けても 5 回でやめる", async () => {
    vi.mocked(runJobStep).mockResolvedValue("retry");
    await enqueueJobStep(task);
    await vi.runAllTimersAsync();
    expect(runJobStep).toHaveBeenCalledTimes(5);
  });
});

describe("一斉送信のキュー", () => {
  const LINE_QUEUE = "projects/p/locations/asia-northeast1/queues/line";

  it.each([
    ["line_broadcast", LINE_QUEUE],
    ["export_offers", QUEUE],
  ] as const)("%s は %s に積む", async (type, queue) => {
    vi.stubEnv("JOBS_LINE_QUEUE", LINE_QUEUE);
    await enqueueJobStep(task, type);
    expect(JSON.stringify(clientRequest.mock.calls[0][0])).toContain(queue);
  });

  it("LINE のキューの設定がなければ失敗し、書き出しのキューには積まない", async () => {
    vi.stubEnv("JOBS_LINE_QUEUE", "");
    await expect(enqueueJobStep(task, "line_broadcast")).rejects.toThrow();
    expect(clientRequest).not.toHaveBeenCalled();
  });
});
