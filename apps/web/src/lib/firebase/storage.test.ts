import { afterEach, describe, expect, it, vi } from "vitest";

const saveMock = vi.fn().mockResolvedValue(undefined);
const makePublicMock = vi.fn().mockResolvedValue(undefined);
const existsMock = vi.fn().mockResolvedValue([true]);
const downloadMock = vi.fn().mockResolvedValue([Buffer.from([9])]);
const getMetadataMock = vi.fn().mockResolvedValue([{ contentType: "application/pdf" }]);
const fileMock = vi.fn(() => ({
  save: saveMock,
  makePublic: makePublicMock,
  exists: existsMock,
  download: downloadMock,
  getMetadata: getMetadataMock,
}));
const bucketMock = vi.fn(() => ({ name: "test-bucket", file: fileMock }));

vi.mock("firebase-admin/storage", () => ({
  getStorage: vi.fn(() => ({ bucket: bucketMock })),
}));
vi.mock("./admin", () => ({ adminApp: {} }));

import {
  objectPathFrom,
  readStoredFile,
  uploadApplicantFile,
  uploadInboundLineImage,
  uploadOutboundLineImage,
} from "./storage";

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

describe("uploadInboundLineImage", () => {
  it("応募者から届いた画像は非公開で保存し、パスを返す", async () => {
    const buffer = Buffer.from([1, 2, 3]);

    const path = await uploadInboundLineImage("applicant-1", buffer, "image/jpeg");

    expect(path).toMatch(/^line-messages\/applicant-1\/in-\d+-[0-9a-f-]{36}\.jpg$/);
    expect(saveMock).toHaveBeenCalledWith(buffer, { contentType: "image/jpeg" });
    expect(makePublicMock).not.toHaveBeenCalled();
  });

  it("content-typeがpngならpng拡張子にする", async () => {
    const path = await uploadInboundLineImage("applicant-1", Buffer.from([1]), "image/png");
    expect(path).toMatch(/\.png$/);
  });
});

describe("uploadOutboundLineImage", () => {
  it("送る画像は推測できないパスで公開し、URL を返す（LINE が取りに来るため）", async () => {
    const url = await uploadOutboundLineImage(Buffer.from([1]), "image/jpeg");

    expect(url).toMatch(/^https:\/\/storage\.googleapis\.com\/test-bucket\/line-outbound\/[0-9a-f-]{36}\.jpg$/);
    expect(makePublicMock).toHaveBeenCalled();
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
