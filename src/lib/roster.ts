import { demoStudent, students as mockStudents } from "@/lib/mock-data";
import { randomBytes } from "node:crypto";
import {
  addStudentWithLogin,
  deleteStudentCompletely,
  getStudentById,
  type AddedStudentRecord,
  ensureSeeded,
  getAddedStudents,
  getLatestActivityIso,
  getOralExamAttemptCountSince,
  getOralExamStudentSummary,
  getQaHistoryCountSince,
  getQaHistoryTotalCount,
  getSubjectBreakdown,
  getTopStumbles,
  getUnresolvedTeacherCheckCount,
} from "@/lib/db";
import { formatRelativeTimeJa } from "@/lib/format";
import { hashPassword } from "@/lib/password";
import type { NewStudentInput, Student } from "@/lib/types";

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// 名簿に出す数字(質問数・講師確認待ち・最終活動)は、すべてDBの実績から数える。
// 質問も口頭試問の回答もまだない生徒は、0件・「記録なし」と表示する。
// 健康状態(health)と「どう伸ばすか」(priorityAction)だけは、講師が決めた固定の値のまま。
function withLiveStats(student: Student): Student {
  const since = new Date(Date.now() - FOURTEEN_DAYS_MS).toISOString();
  const lastQuestionIso = getLatestActivityIso(student.id);
  const lastOralIso = getOralExamStudentSummary(student.id).lastAttemptAt;
  const lastActivityIso = [lastQuestionIso, lastOralIso].filter(Boolean).sort().pop() ?? null;

  return {
    ...student,
    pendingTeacherChecks: getUnresolvedTeacherCheckCount(student.id),
    questionsLast14Days: getQaHistoryCountSince(student.id, since),
    oralExamAnswersLast14Days: getOralExamAttemptCountSince(student.id, since),
    totalQuestions: getQaHistoryTotalCount(student.id),
    lastActivity: lastActivityIso ? formatRelativeTimeJa(lastActivityIso) : "記録なし",
    subjectBreakdown: getSubjectBreakdown(student.id),
    topStumbles: getTopStumbles(student.id),
  };
}

function addedRecordToStudent(record: AddedStudentRecord): Student {
  return {
    id: record.id,
    name: record.name,
    initials: record.initials,
    grade: record.grade,
    targetUniversity: record.targetUniversity,
    health: "good",
    pendingTeacherChecks: 0,
    questionsLast14Days: 0,
    totalQuestions: 0,
    lastActivity: formatRelativeTimeJa(record.createdAt),
    subjectBreakdown: [],
    topStumbles: [],
    priorityAction: {
      headline: "まだ質問がありません",
      detail: "生徒が最初の質問を送ると、ここに優先アクションが表示されます。",
    },
  };
}

// キュレーション済みのモック生徒（デモ生徒本人を含む）は、俯瞰ダッシュボードの
// 見え方をそのまま保つため、実データで上書きしない。実データが反映されるのは
// /student 本人のページと、新しく追加された生徒（最初から実データしか持たない）のみ。
export function getRoster(): Student[] {
  ensureSeeded(demoStudent.id);
  const mockIds = new Set(mockStudents.map((student) => student.id));
  const added = getAddedStudents()
    .filter((student) => !mockIds.has(student.id))
    .map(addedRecordToStudent);
  return [...mockStudents, ...added].map(withLiveStats);
}

// 迷いやすい文字（0/O、1/l/I）を除いた、読み上げや手入力のしやすいパスワード
const PASSWORD_CHARS = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generatePassword(length = 12): string {
  const bytes = randomBytes(length);
  return Array.from(bytes, (b) => PASSWORD_CHARS[b % PASSWORD_CHARS.length]).join("");
}

export type AddStudentResult =
  | { ok: true; student: Student; login?: { email: string; password: string } }
  | { ok: false; error: string };

// メールアドレスを渡すと、その生徒でログインできるアカウントも作る。パスワードは一度だけ返す。
export function addStudentToRoster(input: NewStudentInput, email?: string): AddStudentResult {
  const normalizedEmail = email?.trim().toLowerCase();
  if (!normalizedEmail) {
    return { ok: true, student: addedRecordToStudent(addStudentWithLogin(input)) };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    return { ok: false, error: "メールアドレスの形式が正しくありません。" };
  }
  const password = generatePassword();
  try {
    const record = addStudentWithLogin(input, { email: normalizedEmail, passwordHash: hashPassword(password) });
    return { ok: true, student: addedRecordToStudent(record), login: { email: normalizedEmail, password } };
  } catch (error) {
    if (error instanceof Error && error.message === "EMAIL_TAKEN") {
      return { ok: false, error: "このメールアドレスは既に使われています。" };
    }
    throw error;
  }
}

// 名簿に最初から入っている生徒（デモ・審査用を含む）は消せない。講師が追加した生徒だけ削除できる。
export function deleteAddedStudent(studentId: string): { ok: true } | { ok: false; error: string; status: number } {
  if (mockStudents.some((student) => student.id === studentId)) {
    return { ok: false, error: "この生徒は削除できません。", status: 400 };
  }
  if (!getStudentById(studentId)) {
    return { ok: false, error: "生徒が見つかりません。", status: 404 };
  }
  deleteStudentCompletely(studentId);
  return { ok: true };
}

// ダッシュボードの合計は、名簿の各生徒の実数をそのまま合算する(カード表示と必ず一致する)。
export function getLiveTotalPendingChecks(): number {
  return getRoster().reduce((sum, s) => sum + s.pendingTeacherChecks, 0);
}

export function getLiveTotalQuestionsLast14Days(): number {
  return getRoster().reduce((sum, s) => sum + s.questionsLast14Days, 0);
}

// 教科別・つまずき傾向の集計は、以前は固定の集計値定数を独自に持っていたため
// 生徒カードごとの内訳（subjectBreakdown/topStumbles）と合計が一致しない不整合があった。
// ここでは名簿の各生徒が持つ内訳をそのまま合算するため、カード表示と集計が常に一致し、
// 新しく追加された生徒（実データ）の内訳も自動的に反映される。
export function getLiveSubjectTotals(): { subject: string; count: number }[] {
  const totals = new Map<string, number>();
  for (const student of getRoster()) {
    for (const item of student.subjectBreakdown) {
      totals.set(item.subject, (totals.get(item.subject) ?? 0) + item.count);
    }
  }
  return [...totals.entries()]
    .map(([subject, count]) => ({ subject, count }))
    .sort((a, b) => b.count - a.count);
}

export function getLiveStumbleTotals(): { label: string; count: number }[] {
  const totals = new Map<string, number>();
  for (const student of getRoster()) {
    for (const item of student.topStumbles) {
      totals.set(item.label, (totals.get(item.label) ?? 0) + item.count);
    }
  }
  return [...totals.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);
}

// 「本日の新着質問」も同様に、以前は固定値(8件など)を常に表示していた。
// 名簿全生徒のqa_historyから直近24時間・その前の24時間を実際に数え、前日比を出す。
export function getLiveTodaysNewQuestions(): {
  count: number;
  deltaLabel: string;
} {
  const studentIds = getRoster().map((s) => s.id);
  const now = Date.now();
  const todayStart = new Date(now - DAY_MS).toISOString();
  const yesterdayStart = new Date(now - 2 * DAY_MS).toISOString();

  let today = 0;
  let yesterday = 0;
  for (const id of studentIds) {
    const sinceYesterday = getQaHistoryCountSince(id, yesterdayStart);
    const sinceToday = getQaHistoryCountSince(id, todayStart);
    today += sinceToday;
    yesterday += sinceYesterday - sinceToday;
  }

  const delta = today - yesterday;
  return { count: today, deltaLabel: delta >= 0 ? `+${delta}` : `${delta}` };
}

// 講師画面の通知に出す「講師確認待ちがある生徒」。件数は合計（getLiveTotalPendingChecks）と同じく、
// デモ生徒だけ実データの件数に差し替える。
export function getPendingCheckStudents(): { id: string; name: string; count: number }[] {
  return getRoster()
    .map((student) => ({
      id: student.id,
      name: student.name,
      count:
        student.id === demoStudent.id
          ? getUnresolvedTeacherCheckCount(demoStudent.id)
          : student.pendingTeacherChecks,
    }))
    .filter((student) => student.count > 0)
    .sort((a, b) => b.count - a.count);
}
