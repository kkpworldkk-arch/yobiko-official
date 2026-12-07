"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Library } from "lucide-react";
import { Button } from "@/components/ui/button";

// この生徒に、問題の入っているすべての参考書を割り当てる（割り当て済みはそのまま）。
export function AssignAllBooksButton({ studentId }: { studentId: string }) {
  const router = useRouter();
  const [isRunning, setIsRunning] = useState(false);
  const [message, setMessage] = useState<{ text: string; isError: boolean } | null>(null);

  async function handleClick() {
    if (!window.confirm("問題の入っているすべての参考書を、この生徒に割り当てますか？")) return;
    setIsRunning(true);
    setMessage(null);
    try {
      const res = await fetch("/api/oral-exam/assignments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ studentId, all: true }),
      });
      const data = (await res.json().catch(() => null)) as { added?: number; total?: number; error?: string } | null;
      if (!res.ok) throw new Error(data?.error ?? "割り当てできませんでした。");
      setMessage({
        text:
          data?.added === 0
            ? `すでにすべて割り当て済みです（${data.total}冊）。`
            : `${data?.added}冊を追加で割り当てました（合計${data?.total}冊）。`,
        isError: false,
      });
      router.refresh();
    } catch (e) {
      setMessage({ text: e instanceof Error ? e.message : "割り当てできませんでした。", isError: true });
    } finally {
      setIsRunning(false);
    }
  }

  return (
    <div className="flex flex-col items-start gap-2">
      <Button type="button" variant="secondary" onClick={handleClick} disabled={isRunning} className="h-9 gap-1.5 px-3">
        <Library className="size-4" strokeWidth={1.75} />
        {isRunning ? "割り当てています…" : "全参考書を割り当てる"}
      </Button>
      {message && (
        <p className={message.isError ? "text-caption text-crimson-500" : "text-caption text-sage-500"}>{message.text}</p>
      )}
    </div>
  );
}
