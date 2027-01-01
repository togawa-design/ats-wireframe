import { afterEach, describe, expect, it, vi } from "vitest";
import { documentsBucketName } from "./bucket-name";

afterEach(() => vi.unstubAllEnvs());

describe("documentsBucketName", () => {
  it("FIREBASE_STORAGE_BUCKET があればそれを使う", () => {
    vi.stubEnv("FIREBASE_STORAGE_BUCKET", " docs ");
    expect(documentsBucketName()).toBe("docs");
  });
  it("なければプロジェクト ID から既定の名前を作る", () => {
    vi.stubEnv("FIREBASE_STORAGE_BUCKET", "");
    vi.stubEnv("NEXT_PUBLIC_FIREBASE_PROJECT_ID", "p");
    expect(documentsBucketName()).toBe("p.firebasestorage.app");
  });
  it("どちらもなければ null（undefined.firebasestorage.app にしない）", () => {
    vi.stubEnv("FIREBASE_STORAGE_BUCKET", "");
    vi.stubEnv("NEXT_PUBLIC_FIREBASE_PROJECT_ID", "");
    expect(documentsBucketName()).toBeNull();
  });
});
