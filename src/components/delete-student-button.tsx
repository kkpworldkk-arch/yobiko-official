"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";

// 講師が追加した生徒を削除する。ログインアカウントと学習記録もすべて消え、元に戻せない。
export function DeleteStudentButton({ studentId, studentName }: { studentId: string; studentName: string }) {
  const router = useRouter();
  const [isDeleting, setIsDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleDelete() {
    if (
      !window.confirm(
        `「${studentName}」を削除しますか？\nログインアカウントと、この生徒の学習記録もすべて消えます。元に戻せません。`,
      )
    ) {
      return;
    }
    setIsDeleting(true);
    setError(null);
    try {
      const res = await fetch(`/api/students/${encodeURIComponent(studentId)}`, { method: "DELETE" });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? "削除できませんでした。");
      }
      router.push("/dashboard/students");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "削除できませんでした。");
      setIsDeleting(false);
    }
  }

  return (
    <div className="flex flex-col items-start gap-2">
      <Button type="button" variant="destructive" onClick={handleDelete} disabled={isDeleting} className="h-9 gap-1.5 px-3">
        <Trash2 className="size-4" strokeWidth={1.75} />
        {isDeleting ? "削除しています…" : "この生徒を削除"}
      </Button>
      {error && <p className="text-caption text-crimson-500">{error}</p>}
    </div>
  );
}
