"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { searchInterviewCandidates, type InterviewCandidate } from "./actions";
import { refreshMaintenanceStatus } from "@/lib/maintenance/client-status";

type Result = { query: string; candidates: InterviewCandidate[] } | { query: string; error: string };

const LIMIT = 20;

/**
 * 面接記録の応募者を選ぶ欄。氏名・カナ・メールアドレスの一部を入れると、候補（最大 20 件）を
 * 「候補から選ぶ」の選択欄に出す。応募者が増えても画面に全員を読み込まないため、入力してから探す。
 */
export function CandidatePicker() {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<Result | null>(null);
  const [, startTransition] = useTransition();
  const latest = useRef(0);

  function search(raw: string) {
    const q = raw.trim();
    if (!q) return;
    const id = ++latest.current;
    startTransition(async () => {
      try {
        const res = await searchInterviewCandidates(q);
        if (id !== latest.current) return;
        setResult(res.ok ? { query: q, candidates: res.candidates } : { query: q, error: res.error });
      } catch {
        // メンテナンスに入っていれば、上部の帯で知らせる（検索は結果を変えないので、文はそのまま。画面の仕様 7.2）
        void refreshMaintenanceStatus();
        if (id === latest.current) setResult({ query: q, error: "探せませんでした。もう一度お試しください" });
      }
    });
  }

  useEffect(() => {
    // 入力が止まってから探す（1 文字ごとに問い合わせない）
    if (!query.trim()) return;
    const timer = setTimeout(() => search(query), 300);
    return () => clearTimeout(timer);
  }, [query]);

  const q = query.trim();
  // 今の入力に対する結果だけを使う（打ち直した直後に前の候補を出さない）
  const current = result && result.query === q ? result : null;
  const candidates = current && "candidates" in current ? current.candidates : [];

  const status = !q
    ? "氏名・カナ・メールアドレスの一部を入れてください（姓と名は空白で区切る）"
    : !current
      ? "探しています…"
      : "error" in current
        ? current.error
        : candidates.length === 0
          ? "見つかりませんでした"
          : `${candidates.length} 件見つかりました${candidates.length >= LIMIT ? "（多いときは、もう少し詳しく入れてください）" : ""}`;

  return (
    <div className="flex w-full flex-wrap items-start gap-3">
      <div className="flex w-64 flex-col gap-1.5">
        <Label htmlFor="candidate_query">応募者を探す</Label>
        <Input
          id="candidate_query"
          type="search"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            if (!e.target.value.trim()) {
              latest.current++;
              setResult(null);
            }
          }}
          onKeyDown={(e) => {
            // Enter でフォーム全体（面接の登録）を送らず、その場で探す
            if (e.key === "Enter") {
              e.preventDefault();
              search(query);
            }
          }}
          placeholder="例: 山田 太郎"
          aria-describedby="candidate_status"
          aria-controls="selection_id"
          autoComplete="off"
        />
        <p id="candidate_status" role="status" aria-live="polite" className="text-xs text-muted-foreground">
          {status}
        </p>
      </div>
      <div className="flex w-64 flex-col gap-1.5">
        <Label htmlFor="selection_id">候補から選ぶ</Label>
        <select
          id="selection_id"
          name="selection_id"
          required
          className="h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm"
        >
          <option value="">
            {candidates.length > 0 ? "選択してください" : q && current ? "候補がありません" : "先に左の欄で探してください"}
          </option>
          {candidates.map((c) => (
            <option key={c.selectionId} value={c.selectionId}>
              {c.label}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
