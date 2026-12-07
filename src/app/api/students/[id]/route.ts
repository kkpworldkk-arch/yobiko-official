import { NextRequest, NextResponse } from "next/server";
import { deleteAddedStudent } from "@/lib/roster";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";

// 講師が追加した生徒を、ログインアカウントと学習記録ごと削除する。
export async function DELETE(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!session || session.role !== "teacher") {
    return NextResponse.json({ error: "権限がありません" }, { status: 403 });
  }
  const { id } = await params;
  const result = deleteAddedStudent(id);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  return NextResponse.json({ ok: true });
}
