import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const saveMock = vi.fn().mockResolvedValue(undefined);
const makePublicMock = vi.fn().mockResolvedValue(undefined);
const existsMock = vi.fn().mockResolvedValue([true]);
const downloadMock = vi.fn().mockResolvedValue([Buffer.from([9])]);
const getMetadataMock = vi.fn().mockResolvedValue([{ contentType: "application/pdf" }]);
const deleteMock = vi.fn().mockResolvedValue(undefined);
const fileMock = vi.fn(() => ({
  save: saveMock,
  delete: deleteMock,
  makePublic: makePublicMock,
  exists: existsMock,
  download: downloadMock,
  getMetadata: getMetadataMock,
}));
const deleteFilesMock = vi.fn().mockResolvedValue(undefined);
const bucketMock = vi.fn(() => ({ name: "test-bucket", file: fileMock, deleteFiles: deleteFilesMock }));

vi.mock("firebase-admin/storage", () => ({
  getStorage: vi.fn(() => ({ bucket: bucketMock })),
}));
vi.mock("./admin", () => ({ adminApp: {} }));

import {
  applicantFilePrefixes,
  deleteApplicantFiles,
  isUnder,
  objectPathFrom,
  OUTBOUND_LINE_IMAGE_NAME,
  readStoredFile,
  uploadApplicantFile,
  saveInboundLineImage,
  deleteStoredFile,
  uploadOutboundLineImage,
  uploadRichMenuImage,
} from "./storage";

beforeEach(() => {
  vi.stubEnv("FIREBASE_STORAGE_BUCKET", "test-bucket");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("uploadApplicantFile", () => {
  it("applicants/配下に非公開で保存し、パスを返す（公開 URL を作らない）", async () => {
    const file = new File([new Uint8Array(4)], "es.pdf", { type: "application/pdf" });

    const path = await uploadApplicantFile("applicant-1", "resume", file);

    expect(path).toMatch(/^applicants\/applicant-1\/resume-\d+\.pdf$/);
    expect(fileMock).toHaveBeenCalledWith(path);
    expect(saveMock).toHaveBeenCalledWith(expect.any(Buffer), { contentType: "application/pdf" });
    expect(makePublicMock).not.toHaveBeenCalled();
  });
});

describe("saveInboundLineImage", () => {
  it("応募者から届いた画像は、イベント ID から決めた場所に非公開で保存し、パスを返す", async () => {
    const buffer = Buffer.from([1, 2, 3]);

    const path = await saveInboundLineImage("applicant-1", "01HZY8Q6X3K4M5N6P7R8S9T0VW", buffer, "image/jpeg");

    expect(path).toBe("line-messages/applicant-1/in-01HZY8Q6X3K4M5N6P7R8S9T0VW.jpg");
    expect(saveMock).toHaveBeenCalledWith(buffer, { contentType: "image/jpeg" });
    expect(makePublicMock).not.toHaveBeenCalled();
  });

  it("content-typeがpngならpng拡張子にする", async () => {
    const path = await saveInboundLineImage("applicant-1", "01HZY8Q6X3K4M5N6P7R8S9T0VW", Buffer.from([1]), "image/png");
    expect(path).toMatch(/\.png$/);
  });

  it("同じイベントはやり直しても同じ場所（増えない）", async () => {
    const first = await saveInboundLineImage("a", "01HZY8Q6X3K4M5N6P7R8S9T0VW", Buffer.from([1]), "image/jpeg");
    const second = await saveInboundLineImage("a", "01HZY8Q6X3K4M5N6P7R8S9T0VW", Buffer.from([1]), "image/jpeg");
    expect(first).toBe(second);
  });
});

describe("deleteStoredFile", () => {
  it("無くてもよい形で消す", async () => {
    await deleteStoredFile("line-messages/a/in-x.jpg");
    expect(fileMock).toHaveBeenCalledWith("line-messages/a/in-x.jpg");
    expect(deleteMock).toHaveBeenCalledWith({ ignoreNotFound: true });
  });
});

describe("uploadOutboundLineImage", () => {
  it("送る画像は推測できないファイル名で非公開に保存し、ファイル名を返す", async () => {
    const buffer = Buffer.from([1]);
    const name = await uploadOutboundLineImage(buffer, "image/jpeg");

    expect(name).toMatch(OUTBOUND_LINE_IMAGE_NAME);
    expect(name).toMatch(/\.jpg$/);
    expect(fileMock).toHaveBeenCalledWith(`line-outbound/${name}`);
    expect(saveMock).toHaveBeenCalledWith(buffer, { contentType: "image/jpeg" });
    expect(makePublicMock).not.toHaveBeenCalled();
  });
});

describe("uploadRichMenuImage", () => {
  it("非公開で保存し、rich-menus/<id>/ 下のパスを返す", async () => {
    const path = await uploadRichMenuImage("menu-1", Buffer.from([1]), "image/png");

    expect(path).toMatch(/^rich-menus\/menu-1\/\d+\.png$/);
    expect(makePublicMock).not.toHaveBeenCalled();
  });
});

describe("isUnder", () => {
  it.each([
    ["applicants/a/x.pdf", true],
    ["applicants/a/", false],
    ["applicants/ab/x.pdf", false],
    ["line-messages/a/x.jpg", false],
    ["", false],
  ])("%j は applicants/a/ の下: %s", (path, expected) => {
    expect(isUnder(path, "applicants/a/")).toBe(expected);
  });
});

describe("objectPathFrom", () => {
  it("パスはそのまま返す", () => {
    expect(objectPathFrom("applicants/a/resume-1.pdf")).toBe("applicants/a/resume-1.pdf");
  });
  it("このバケットの公開 URL からパスを取り出す（以前のデータ）", () => {
    expect(objectPathFrom("https://storage.googleapis.com/test-bucket/applicants/a/x.pdf")).toBe(
      "applicants/a/x.pdf"
    );
  });
  it("ほかの場所の URL・親ディレクトリへの移動・空は null", () => {
    expect(objectPathFrom("https://example.com/test-bucket/a.pdf")).toBeNull();
    expect(objectPathFrom("https://storage.googleapis.com/other-bucket/a.pdf")).toBeNull();
    expect(objectPathFrom("applicants/../secret")).toBeNull();
    expect(objectPathFrom("")).toBeNull();
  });
});

describe("readStoredFile", () => {
  it("中身と Content-Type を返す", async () => {
    const file = await readStoredFile("applicants/a/x.pdf");
    expect(file).toEqual({ buffer: Buffer.from([9]), contentType: "application/pdf" });
  });
  it("無ければ null", async () => {
    existsMock.mockResolvedValueOnce([false]);
    expect(await readStoredFile("applicants/a/none.pdf")).toBeNull();
  });
});

describe("保存先の境目", () => {
  it.each(["es.html", "es", "x/../../evil.exe"])(
    "書類の拡張子は、ファイル名 %s ではなく種類から決める",
    async (name) => {
      const file = new File([new Uint8Array(1)], name, { type: "application/pdf" });
      expect(await uploadApplicantFile("a", "resume", file)).toMatch(/^applicants\/a\/resume-\d+\.pdf$/);
      expect(await uploadApplicantFile("a", "photo", file)).toMatch(/^applicants\/a\/photo-\d+\.jpg$/);
    }
  );

  it("送る画像の名前は毎回変わり、png は png 拡張子にする", async () => {
    const first = await uploadOutboundLineImage(Buffer.from([1]), "image/png");
    const second = await uploadOutboundLineImage(Buffer.from([1]), "image/png");
    expect(first).toMatch(/\.png$/);
    expect(first).not.toBe(second);
  });

  it("保存に失敗したら例外にする", async () => {
    saveMock.mockRejectedValueOnce(new Error("save failed"));
    await expect(
      uploadApplicantFile("a", "photo", new File([new Uint8Array(1)], "p.jpg", { type: "image/jpeg" }))
    ).rejects.toThrow("save failed");
  });

  it("このバケットの URL でも、中身が空や親ディレクトリへの移動なら null", () => {
    expect(objectPathFrom("https://storage.googleapis.com/test-bucket/")).toBeNull();
    expect(objectPathFrom("https://storage.googleapis.com/test-bucket/applicants/../x")).toBeNull();
    expect(objectPathFrom("https://storage.googleapis.com/test-bucket-other/a.pdf")).toBeNull();
  });

  it("Content-Type の記録が無いファイルは octet-stream にする", async () => {
    getMetadataMock.mockResolvedValueOnce([{}]);
    expect((await readStoredFile("applicants/a/x"))?.contentType).toBe("application/octet-stream");
  });
});

describe("applicantFilePrefixes", () => {
  const prefixes = applicantFilePrefixes("abc");
  const hit = (path: string) => prefixes.some((prefix) => path.startsWith(prefix));

  it("書類・写真と、届いた LINE の画像の場所だけ", () => {
    expect(prefixes).toEqual(["applicants/abc/", "line-messages/abc/"]);
  });

  it.each(["applicants/abc/resume-1.pdf", "applicants/abc/photo-1.jpg", "line-messages/abc/in-1.png"])(
    "本人のファイル %s は消す",
    (path) => expect(hit(path)).toBe(true)
  );

  it.each([
    "applicants/abcd/resume-1.pdf",
    "applicants/ab/resume-1.pdf",
    "line-messages/abcd/in-1.png",
    "line-outbound/abc.jpg",
    "rich-menus/abc/1.png",
  ])("ほかの場所 %s は消さない", (path) => expect(hit(path)).toBe(false));

  it("保存するときのパスは、どれも消す対象に入る", async () => {
    const file = new File([new Uint8Array(1)], "a", { type: "application/pdf" });
    expect(hit(await uploadApplicantFile("abc", "resume", file))).toBe(true);
    expect(hit(await uploadApplicantFile("abc", "photo", file))).toBe(true);
    expect(hit(await saveInboundLineImage("abc", "01HZY8Q6X3K4M5N6P7R8S9T0VW", Buffer.from([1]), "image/png"))).toBe(true);
    const outbound = await uploadOutboundLineImage(Buffer.from([1]), "image/png");
    expect(hit(`line-outbound/${outbound}`)).toBe(false);
  });
});

describe("deleteApplicantFiles", () => {
  it("2 つの場所を prefix で消し、1 件の失敗で残りを止めない（force）", async () => {
    await deleteApplicantFiles("abc");

    expect(deleteFilesMock.mock.calls).toEqual([
      [{ prefix: "applicants/abc/", force: true }],
      [{ prefix: "line-messages/abc/", force: true }],
    ]);
  });

  it.each([0, 1])("%i 番目の場所の削除が失敗したら例外にする（呼び出し側がログに残す）", async (index) => {
    if (index === 1) deleteFilesMock.mockResolvedValueOnce(undefined);
    deleteFilesMock.mockRejectedValueOnce(new Error("delete failed"));

    await expect(deleteApplicantFiles("abc")).rejects.toThrow("delete failed");
    expect(deleteFilesMock).toHaveBeenCalledTimes(2);
  });
});
