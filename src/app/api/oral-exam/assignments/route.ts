import { NextRequest, NextResponse } from "next/server";
import { assignAllOralExamBooks, assignOralExamBook, REVIEW_STUDENT_ID, unassignOralExamBook } from "@/lib/db";
import { getRoster } from "@/lib/roster";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";

interface AssignmentBody {
  studentId?: string;
  bookId?: string;
  all?: boolean;
}

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session || session.role !== "teacher") {
    return NextResponse.json({ error: "権限がありません" }, { status: 403 });
  }

  const body = (await request.json().catch(() => null)) as AssignmentBody | null;

  // 全参考書をまとめて割り当てる
  if (body?.studentId && body.all === true) {
    if (body.studentId === REVIEW_STUDENT_ID) {
      return NextResponse.json(
        { error: "App Store審査用のゲスト生徒には、サンプル問題集だけを割り当てる決まりのため、まとめて割り当てできません。" },
        { status: 400 },
      );
    }
    if (!getRoster().some((student) => student.id === body.studentId)) {
      return NextResponse.json({ error: "生徒が見つかりません" }, { status: 404 });
    }
    return NextResponse.json(assignAllOralExamBooks(body.studentId));
  }

  if (!body?.studentId || !body?.bookId) {
    return NextResponse.json(
      { error: "studentId, bookId は必須です" },
      { status: 400 },
    );
  }

  const assignment = assignOralExamBook(body.studentId, body.bookId);
  return NextResponse.json({ assignment });
}

export async function DELETE(request: NextRequest) {
  const session = await getSession();
  if (!session || session.role !== "teacher") {
    return NextResponse.json({ error: "権限がありません" }, { status: 403 });
  }

  const body = (await request.json().catch(() => null)) as AssignmentBody | null;
  if (!body?.studentId || !body?.bookId) {
    return NextResponse.json(
      { error: "studentId, bookId は必須です" },
      { status: 400 },
    );
  }

  unassignOralExamBook(body.studentId, body.bookId);
  return NextResponse.json({ ok: true });
}
