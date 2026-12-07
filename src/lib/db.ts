import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { pruneImportBackups } from "@/lib/db-backups";
import { demoStudent, demoStudentQaHistory, students } from "@/lib/mock-data";
import { demoOralExamBookSeed, reviewSampleBookSeed } from "@/lib/oral-exam-mock";
import { isDue, questionKind, speedLabel } from "@/lib/oral-exam-mastery";
import { REFERENCE_BOOK_CATALOG } from "@/lib/reference-book-catalog";
import knownProblemNumbers from "@/lib/oral-exam-problem-numbers.json";
import type {
  Attachment,
  ExamWeaknessReport,
  NewStudentInput,
  OralExamAssignment,
  OralExamAttempt,
  OralExamBook,
  OralExamFilterOptions,
  OralExamInputMode,
  OralExamMastery,
  OralExamQuestionRecord,
  OralExamQueueItem,
  OralExamGrading,
  OralExamSession,
  OralExamSessionKind,
  MasteryResult,
  ProspectAssessment,
  ProspectAssessmentInput,
  QaHistoryEntry,
  QuestionMeta,
  StumbleTag,
  SubjectBreakdown,
  TutorResponse,
} from "@/lib/types";

// 本番では DATA_DIR を明示的に指定し、デプロイ先のディレクトリ(process.cwd())から
// 独立した永続ボリュームに置く。指定が無ければ開発時と同じ挙動(プロジェクト直下の
// data/)にフォールバックする。これにより、standalone ビルドの出力に開発用DBが
// 紛れ込んだり、再デプロイでデータディレクトリの場所が変わったりすることを防ぐ。
//
// ただし `next build` 中(NEXT_PHASE=phase-production-build)は、Renderなどの
// 永続ディスクがまだマウントされておらず、本来のDATA_DIR(例: /var/data)への
// アクセスが失敗する。さらに、ビルドのページデータ収集は複数ワーカー
// プロセスが並列にこのモジュールを読み込むため、同じ場所にフォールバック
// すると各プロセスが同じSQLiteファイルを同時に開こうとして
// "database is locked" で失敗する。そのためビルド中はプロセスごとに
// 完全に独立した使い捨てディレクトリ(OSの一時フォルダ配下)を使う。
const isProductionBuild = process.env.NEXT_PHASE === "phase-production-build";
const DATA_DIR = isProductionBuild
  ? path.join(os.tmpdir(), `takihara-build-${process.pid}`)
  : process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR)
    : path.join(process.cwd(), "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

export function getDataDir(): string {
  return DATA_DIR;
}

// ディスクが満杯だと下の初期化の書き込みも失敗するため、DBを開く前に古い控えを片付ける。
// 開発機の控えは消さないよう、本番の起動時だけ行う。
if (process.env.NODE_ENV === "production" && !isProductionBuild) {
  try {
    const removed = pruneImportBackups(DATA_DIR);
    const disk = fs.statfsSync(DATA_DIR);
    const freeMb = Math.round((disk.bavail * disk.bsize) / 1024 / 1024);
    console.log(`保存先の空き容量: ${freeMb}MB（古い控えを${removed.length}件削除）`);
  } catch (error) {
    console.error("古い控えの整理に失敗しました", error);
  }
}

// node:sqlite is built into Node — no native addon / node-gyp build step,
// unlike better-sqlite3. Fine for this app's single-writer local usage.
const db = new DatabaseSync(path.join(DATA_DIR, "app.db"));

db.exec(`
  CREATE TABLE IF NOT EXISTS qa_history (
    id TEXT PRIMARY KEY,
    student_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    unit TEXT NOT NULL,
    question TEXT NOT NULL,
    summary TEXT NOT NULL,
    steps_json TEXT NOT NULL,
    weakness_tag TEXT NOT NULL,
    review_suggestion TEXT NOT NULL,
    university TEXT NOT NULL DEFAULT '',
    year TEXT NOT NULL DEFAULT '',
    difficulty TEXT NOT NULL DEFAULT '標準',
    format TEXT NOT NULL DEFAULT '普段の問題',
    input_type TEXT NOT NULL DEFAULT 'テキスト',
    student_attempt TEXT NOT NULL DEFAULT '',
    answer_status TEXT NOT NULL DEFAULT '未着手',
    confidence TEXT NOT NULL DEFAULT '中',
    weakness_hint TEXT NOT NULL DEFAULT '',
    teacher_check_needed INTEGER NOT NULL DEFAULT 0,
    teacher_check_resolved INTEGER NOT NULL DEFAULT 0,
    attachments_json TEXT NOT NULL DEFAULT '[]',
    asked_at TEXT NOT NULL
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS students (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    initials TEXT NOT NULL,
    grade TEXT NOT NULL,
    target_university TEXT NOT NULL,
    created_at TEXT NOT NULL
  )
`);

// student.user_id は後発の列。既存のapp.dbには無い場合があるため安全に追加する。
const SQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
function ensureColumn(table: string, column: string, ddl: string) {
  if (!SQL_IDENTIFIER_RE.test(table) || !SQL_IDENTIFIER_RE.test(column)) {
    throw new Error(`ensureColumn: invalid identifier "${table}"."${column}"`);
  }
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as {
    name: string;
  }[];
  if (!columns.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}
ensureColumn("students", "user_id", "user_id TEXT");

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  )
`);

// AI採点・AIチューターで回答を外部AI（Anthropic）に送ることへの同意日時。App Storeの審査基準
// （第三者AIへの個人データ送信は事前の明示的な同意が必要）に合わせて、生徒ごとに記録する。
ensureColumn("users", "ai_consent_at", "ai_consent_at TEXT");

db.exec(`
  CREATE TABLE IF NOT EXISTS webauthn_credentials (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    credential_id TEXT NOT NULL UNIQUE,
    public_key TEXT NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS prospect_assessments (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    grade TEXT NOT NULL,
    target_university TEXT NOT NULL,
    exam_name TEXT NOT NULL,
    exam_date TEXT NOT NULL,
    subjects_json TEXT NOT NULL,
    units_json TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    report_json TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL
  )
`);

function ensureStudentAccounts(): void {
  // 以前はここで初期パスワードを data/student-initial-credentials.json に平文保存していたが、
  // ディスク上に恒久的な平文パスワードを残すのはセキュリティ上望ましくないため廃止した。
  // 新規発行時のみ、その場でコンソールに一度だけ表示する（Djangoのcreatesuperuser等と同様の方式）。
  const legacyCredentialsPath = path.join(DATA_DIR, "student-initial-credentials.json");
  if (fs.existsSync(legacyCredentialsPath)) {
    fs.rmSync(legacyCredentialsPath);
    console.warn(
      `[起動時セキュリティクリーンアップ] ${legacyCredentialsPath} を削除しました（平文パスワードの恒久保存を廃止したため）。`,
    );
  }

  const newlyCreated: { email: string; name: string; password: string }[] = [];

  for (const student of demoStudentsWithAccounts()) {
    if (!student.email) continue;
    const existingStudent = db
      .prepare("SELECT id FROM students WHERE id = ?")
      .get(student.id) as { id: string } | undefined;
    if (!existingStudent) {
      db.prepare(
        "INSERT INTO students (id, name, initials, grade, target_university, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(
        student.id,
        student.name,
        student.initials,
        student.grade,
        student.targetUniversity,
        new Date().toISOString(),
      );
    }

    const user = db.prepare("SELECT id FROM users WHERE email = ?").get(student.email) as
      | { id: string }
      | undefined;
    let userId = user?.id;
    if (!userId) {
      const password = createInitialPassword(student.email);
      const salt = randomBytes(16).toString("hex");
      const hash = scryptSync(password, salt, 64).toString("hex");
      userId = randomUUID();
      db.prepare(
        "INSERT INTO users (id, email, password_hash, role, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(userId, student.email, `${salt}:${hash}`, "family", student.name, new Date().toISOString());
      newlyCreated.push({ email: student.email, name: student.name, password });
    }
    db.prepare("UPDATE students SET user_id = ? WHERE id = ?").run(userId, student.id);
  }

  if (newlyCreated.length > 0) {
    console.log(
      "\n[初回セットアップ] デモ生徒アカウントを作成しました。パスワードは今この場でのみ表示されます。必要な場合は今すぐ控えてください:",
    );
    for (const { email, name, password } of newlyCreated) {
      console.log(`  ${name} <${email}> : ${password}`);
    }
    console.log(
      "次回以降のログでは再表示されません。忘れた場合は `node scripts/create-user.mjs` で作り直してください。\n",
    );
  }
}

function createInitialPassword(email: string): string {
  const suffix = randomBytes(9).toString("base64url").slice(0, 12);
  const prefix = createHash("sha256").update(email).digest("hex").slice(0, 4);
  return `${prefix}${suffix}A1!`;
}

function demoStudentsWithAccounts() {
  return students;
}

if (process.env.NEXT_PHASE !== "phase-production-build") {
  ensureStudentAccounts();
}

db.exec(`
  CREATE TABLE IF NOT EXISTS oral_exam_books (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS oral_exam_questions (
    id TEXT PRIMARY KEY,
    book_id TEXT NOT NULL,
    order_index INTEGER NOT NULL DEFAULT 0,
    category TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL,
    model_answer TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )
`);
// 生徒に出題する直前にAIで内容を点検し、直せるものは直し、直せないものは出題対象から
// 外す(blocked)ための列。reviewed_at が null のままなら未点検＝出題前に点検が必要。
ensureColumn("oral_exam_questions", "reviewed_at", "reviewed_at TEXT");
ensureColumn("oral_exam_questions", "blocked", "blocked INTEGER NOT NULL DEFAULT 0");
ensureColumn("oral_exam_questions", "source_page", "source_page INTEGER");
ensureColumn("oral_exam_questions", "problem_number", "problem_number INTEGER");
ensureColumn("oral_exam_questions", "sub_label", "sub_label TEXT NOT NULL DEFAULT ''");
ensureColumn("oral_exam_questions", "question_kind", "question_kind TEXT NOT NULL DEFAULT ''");
ensureColumn("oral_exam_questions", "speech_text", "speech_text TEXT NOT NULL DEFAULT ''");
ensureColumn("oral_exam_questions", "grading_json", "grading_json TEXT NOT NULL DEFAULT ''");
ensureColumn("oral_exam_questions", "problem_type", "problem_type TEXT NOT NULL DEFAULT ''");
// 問題の図（参考書から切り出した画像）。DATA_DIR/oral-exam-figures からの相対パスの JSON 配列。
// 画像は著作物なので git に入れず、本番の永続ディスクへ別に送る。
ensureColumn("oral_exam_questions", "figures_json", "figures_json TEXT NOT NULL DEFAULT ''");

// 本の問題番号を保存していなかった頃に取り込んだ参考書（黄チャート・システム英単語）へ、
// 照合済みの対応表（scripts/generate-problem-numbers.py で生成）から番号と科目を入れる。
// 空の欄だけを埋めるので、講師が後から付けた番号や、番号付きで取り込んだ問題は上書きしない。
// 黄チャートは1冊に2科目（数学I と数学A など）が入り、例題番号が科目ごとに1から始まるため、
// 科目名を problem_type に入れて「科目 → 番号」で選べるようにしている。
function backfillKnownProblemNumbers() {
  const update = db.prepare(
    `UPDATE oral_exam_questions
     SET problem_number = COALESCE(problem_number, ?),
         sub_label = CASE WHEN problem_number IS NULL AND sub_label = '' THEN ? ELSE sub_label END,
         problem_type = CASE WHEN problem_type = '' THEN ? ELSE problem_type END
     WHERE id = ? AND (problem_number IS NULL OR (problem_type = '' AND ? <> ''))`,
  );
  db.exec("BEGIN");
  try {
    for (const [id, [problemNumber, subLabel, part = ""]] of Object.entries(
      knownProblemNumbers as unknown as Record<string, [number, string, string?]>,
    )) {
      update.run(problemNumber, subLabel, part, id, part);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
backfillKnownProblemNumbers();

db.exec(`
  CREATE TABLE IF NOT EXISTS oral_exam_assignments (
    id TEXT PRIMARY KEY,
    student_id TEXT NOT NULL,
    book_id TEXT NOT NULL,
    assigned_at TEXT NOT NULL,
    UNIQUE(student_id, book_id)
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS oral_exam_sessions (
    id TEXT PRIMARY KEY,
    student_id TEXT NOT NULL,
    book_id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    question_count INTEGER NOT NULL DEFAULT 0,
    correct_count INTEGER NOT NULL DEFAULT 0
  )
`);
ensureColumn("oral_exam_sessions", "kind", "kind TEXT NOT NULL DEFAULT 'regular'");

db.exec(`
  CREATE TABLE IF NOT EXISTS oral_exam_attempts (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    student_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    book_id TEXT NOT NULL,
    book_title TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT '',
    question_prompt TEXT NOT NULL DEFAULT '',
    input_mode TEXT NOT NULL DEFAULT 'keyboard',
    answer_text TEXT NOT NULL DEFAULT '',
    answer_image_data_url TEXT NOT NULL DEFAULT '',
    response_time_ms INTEGER NOT NULL DEFAULT 0,
    is_correct INTEGER NOT NULL DEFAULT 0,
    evaluation TEXT NOT NULL DEFAULT '',
    strengths_json TEXT NOT NULL DEFAULT '[]',
    improvements_json TEXT NOT NULL DEFAULT '[]',
    mastery_level INTEGER NOT NULL DEFAULT 0,
    feedback_source TEXT NOT NULL DEFAULT 'demo',
    teacher_comment TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )
`);
ensureColumn("oral_exam_attempts", "problem_number", "problem_number INTEGER");
ensureColumn("oral_exam_attempts", "sub_label", "sub_label TEXT NOT NULL DEFAULT ''");
ensureColumn("oral_exam_attempts", "ai_transcription", "ai_transcription TEXT NOT NULL DEFAULT ''");
ensureColumn("oral_exam_attempts", "transcription_corrected", "transcription_corrected INTEGER NOT NULL DEFAULT 0");
// 回答前の習熟度(JSON)。手書きの読み取りが直されて採点が変わったとき、習熟度を計算し直すために使う。
ensureColumn("oral_exam_attempts", "prev_mastery_json", "prev_mastery_json TEXT");

db.exec(`
  CREATE TABLE IF NOT EXISTS oral_exam_mastery (
    student_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    level INTEGER NOT NULL DEFAULT 0,
    correct_streak INTEGER NOT NULL DEFAULT 0,
    total_attempts INTEGER NOT NULL DEFAULT 0,
    last_result TEXT,
    last_response_time_ms INTEGER,
    last_attempt_at TEXT,
    next_review_at TEXT,
    PRIMARY KEY (student_id, question_id)
  )
`);

// 参考書ごとの問題一覧・問題数（7,000問超）や生徒ごとの履歴を、全件走査せずに引くための索引。
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_oral_exam_questions_book ON oral_exam_questions(book_id, order_index);
  CREATE INDEX IF NOT EXISTS idx_oral_exam_assignments_book ON oral_exam_assignments(book_id);
  CREATE INDEX IF NOT EXISTS idx_oral_exam_attempts_student ON oral_exam_attempts(student_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_oral_exam_sessions_student ON oral_exam_sessions(student_id);
  CREATE INDEX IF NOT EXISTS idx_qa_history_student ON qa_history(student_id);
`);

interface QaRow {
  id: string;
  student_id: string;
  subject: string;
  unit: string;
  question: string;
  summary: string;
  steps_json: string;
  weakness_tag: string;
  review_suggestion: string;
  university: string;
  year: string;
  difficulty: string;
  format: string;
  input_type: string;
  student_attempt: string;
  answer_status: string;
  confidence: string;
  weakness_hint: string;
  teacher_check_needed: number;
  teacher_check_resolved: number;
  attachments_json: string;
  asked_at: string;
}

function rowToEntry(row: QaRow): QaHistoryEntry {
  return {
    id: row.id,
    studentId: row.student_id,
    subject: row.subject,
    unit: row.unit,
    question: row.question,
    summary: row.summary,
    steps: JSON.parse(row.steps_json),
    weaknessTag: row.weakness_tag,
    reviewSuggestion: row.review_suggestion,
    university: row.university,
    year: row.year,
    difficulty: row.difficulty as QuestionMeta["difficulty"],
    format: row.format as QuestionMeta["format"],
    inputType: row.input_type as QuestionMeta["inputType"],
    studentAttempt: row.student_attempt,
    answerStatus: row.answer_status as QuestionMeta["answerStatus"],
    confidence: row.confidence as QuestionMeta["confidence"],
    weaknessHint: row.weakness_hint,
    teacherCheckNeeded: row.teacher_check_needed === 1,
    teacherCheckResolved: row.teacher_check_resolved === 1,
    attachments: JSON.parse(row.attachments_json),
    askedAt: row.asked_at,
  };
}

export function ensureSeeded(studentId: string) {
  for (const entry of demoStudentQaHistory) {
    const alreadySeeded = db
      .prepare("SELECT 1 FROM qa_history WHERE student_id = ? AND id = ?")
      .get(studentId, entry.id);
    if (alreadySeeded) continue;

    const conflictingId = db
      .prepare("SELECT 1 FROM qa_history WHERE id = ?")
      .get(entry.id);
    const seedId = conflictingId ? randomUUID() : entry.id;
    insertQaHistory(
      studentId,
      { subject: entry.subject, unit: entry.unit, question: entry.question },
      entry,
      {
        university: entry.university,
        year: entry.year,
        difficulty: entry.difficulty,
        format: entry.format,
        inputType: entry.inputType,
        studentAttempt: entry.studentAttempt,
        answerStatus: entry.answerStatus,
        confidence: entry.confidence,
        weaknessHint: entry.weaknessHint,
        teacherCheckNeeded: entry.teacherCheckNeeded,
      },
      entry.attachments,
      seedId,
      entry.askedAt,
    );
  }
}

export function getQaHistory(studentId: string): QaHistoryEntry[] {
  if (studentId === demoStudent.id) {
    ensureSeeded(studentId);
  }
  const rows = db
    .prepare(
      "SELECT * FROM qa_history WHERE student_id = ? ORDER BY asked_at DESC",
    )
    .all(studentId) as unknown as QaRow[];
  return rows.map(rowToEntry);
}

// 講師画面上部の検索欄から、全生徒の質問履歴を教科・単元・質問文・弱点タグで探す
export function searchQaHistory(query: string, limit = 30): QaHistoryEntry[] {
  ensureSeeded(demoStudent.id);
  const pattern = `%${query.replace(/[!%_]/g, (c) => `!${c}`)}%`;
  const rows = db
    .prepare(
      `SELECT * FROM qa_history
       WHERE subject LIKE ?1 ESCAPE '!' OR unit LIKE ?1 ESCAPE '!'
          OR question LIKE ?1 ESCAPE '!' OR weakness_tag LIKE ?1 ESCAPE '!'
       ORDER BY asked_at DESC
       LIMIT ?2`,
    )
    .all(pattern, limit) as unknown as QaRow[];
  return rows.map(rowToEntry);
}

export function insertQaHistory(
  studentId: string,
  question: { subject: string; unit: string; question: string },
  response: TutorResponse,
  meta: QuestionMeta,
  attachments: Attachment[] = [],
  id: string = randomUUID(),
  askedAt: string = new Date().toISOString(),
): QaHistoryEntry {
  const entry: QaHistoryEntry = {
    id,
    studentId,
    subject: question.subject,
    unit: question.unit,
    question: question.question,
    askedAt,
    teacherCheckResolved: false,
    attachments,
    ...meta,
    ...response,
  };

  db.prepare(`
    INSERT OR IGNORE INTO qa_history
      (id, student_id, subject, unit, question, summary, steps_json, weakness_tag, review_suggestion,
       university, year, difficulty, format, input_type, student_attempt, answer_status, confidence,
       weakness_hint, teacher_check_needed, teacher_check_resolved, attachments_json, asked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    entry.id,
    entry.studentId,
    entry.subject,
    entry.unit,
    entry.question,
    entry.summary,
    JSON.stringify(entry.steps),
    entry.weaknessTag,
    entry.reviewSuggestion,
    entry.university,
    entry.year,
    entry.difficulty,
    entry.format,
    entry.inputType,
    entry.studentAttempt,
    entry.answerStatus,
    entry.confidence,
    entry.weaknessHint,
    entry.teacherCheckNeeded ? 1 : 0,
    entry.teacherCheckResolved ? 1 : 0,
    JSON.stringify(entry.attachments),
    entry.askedAt,
  );

  return entry;
}

export function resolveTeacherCheck(id: string, studentId: string): void {
  db.prepare(
    "UPDATE qa_history SET teacher_check_resolved = 1 WHERE id = ? AND student_id = ?",
  ).run(id, studentId);
}

export function getUnresolvedTeacherCheckCount(studentId: string): number {
  const { count } = db
    .prepare(
      "SELECT COUNT(*) as count FROM qa_history WHERE student_id = ? AND teacher_check_needed = 1 AND teacher_check_resolved = 0",
    )
    .get(studentId) as { count: number };
  return count;
}

export function getQaHistoryTotalCount(studentId: string): number {
  const { count } = db
    .prepare("SELECT COUNT(*) as count FROM qa_history WHERE student_id = ?")
    .get(studentId) as { count: number };
  return count;
}

export function getQaHistoryCountSince(
  studentId: string,
  sinceIso: string,
): number {
  const { count } = db
    .prepare(
      "SELECT COUNT(*) as count FROM qa_history WHERE student_id = ? AND asked_at >= ?",
    )
    .get(studentId, sinceIso) as { count: number };
  return count;
}

export function getLatestActivityIso(studentId: string): string | null {
  const row = db
    .prepare(
      "SELECT asked_at FROM qa_history WHERE student_id = ? ORDER BY asked_at DESC LIMIT 1",
    )
    .get(studentId) as { asked_at: string } | undefined;
  return row?.asked_at ?? null;
}

export function getSubjectBreakdown(studentId: string): SubjectBreakdown[] {
  const rows = db
    .prepare(
      "SELECT subject, COUNT(*) as count FROM qa_history WHERE student_id = ? GROUP BY subject ORDER BY count DESC",
    )
    .all(studentId) as unknown as { subject: string; count: number }[];
  return rows;
}

export function getTopStumbles(studentId: string): StumbleTag[] {
  const rows = db
    .prepare(
      "SELECT weakness_tag as label, COUNT(*) as count FROM qa_history WHERE student_id = ? GROUP BY weakness_tag ORDER BY count DESC LIMIT 5",
    )
    .all(studentId) as unknown as { label: string; count: number }[];
  return rows;
}

interface StudentRow {
  id: string;
  name: string;
  initials: string;
  grade: string;
  target_university: string;
  created_at: string;
}

export interface AddedStudentRecord {
  id: string;
  name: string;
  initials: string;
  grade: string;
  targetUniversity: string;
  createdAt: string;
}

function studentRowToRecord(row: StudentRow): AddedStudentRecord {
  return {
    id: row.id,
    name: row.name,
    initials: row.initials,
    grade: row.grade,
    targetUniversity: row.target_university,
    createdAt: row.created_at,
  };
}

export function getAddedStudents(): AddedStudentRecord[] {
  const rows = db
    .prepare("SELECT * FROM students ORDER BY created_at DESC")
    .all() as unknown as StudentRow[];
  return rows.map(studentRowToRecord);
}

export function getStudentById(studentId: string): AddedStudentRecord | null {
  const row = db
    .prepare("SELECT * FROM students WHERE id = ?")
    .get(studentId) as StudentRow | undefined;
  return row ? studentRowToRecord(row) : null;
}

// 生徒・保護者ログインアカウント(users)と生徒台帳(students)を紐付ける。
// 講師が生徒を追加した後、その生徒本人のログインアカウントを発行する運用を想定。
export function linkStudentToUser(studentId: string, userId: string): void {
  db.prepare("UPDATE students SET user_id = ? WHERE id = ?").run(
    userId,
    studentId,
  );
}

// 生徒の追加と同時に、ログインアカウントも作る（メールアドレスを指定したときだけ）。
// パスワードは自動で決めて、ここで一度だけ返す。保存されるのはハッシュだけ。
export function addStudentWithLogin(
  input: NewStudentInput,
  login?: { email: string; passwordHash: string },
): AddedStudentRecord {
  if (login && getUserByEmail(login.email)) {
    throw new Error("EMAIL_TAKEN");
  }
  db.exec("BEGIN");
  try {
    const record = addStudent(input);
    if (login) {
      const user = createUser({ email: login.email, passwordHash: login.passwordHash, role: "family", name: input.name });
      linkStudentToUser(record.id, user.id);
    }
    db.exec("COMMIT");
    return record;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// 講師が追加した生徒を、ログインアカウント・割り当て・学習記録ごと削除する。
export function deleteStudentCompletely(studentId: string): void {
  const row = db.prepare("SELECT user_id FROM students WHERE id = ?").get(studentId) as
    | { user_id: string | null }
    | undefined;
  db.exec("BEGIN");
  try {
    for (const table of [
      "oral_exam_attempts",
      "oral_exam_sessions",
      "oral_exam_mastery",
      "oral_exam_insights",
      "oral_exam_analyses",
      "oral_exam_assignments",
      "qa_history",
    ]) {
      db.prepare(`DELETE FROM ${table} WHERE student_id = ?`).run(studentId);
    }
    if (row?.user_id) {
      db.prepare("DELETE FROM student_feedback WHERE user_id = ?").run(row.user_id);
      db.prepare("DELETE FROM webauthn_credentials WHERE user_id = ?").run(row.user_id);
      db.prepare("DELETE FROM announcement_reads WHERE user_id = ?").run(row.user_id);
      db.prepare("DELETE FROM users WHERE id = ? AND role = 'family'").run(row.user_id);
    }
    db.prepare("DELETE FROM students WHERE id = ?").run(studentId);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function getStudentIdForUser(userId: string): string | null {
  const row = db
    .prepare("SELECT id FROM students WHERE user_id = ?")
    .get(userId) as { id: string } | undefined;
  return row?.id ?? null;
}

export function addStudent(input: NewStudentInput): AddedStudentRecord {
  const record: AddedStudentRecord = {
    id: randomUUID(),
    name: input.name,
    initials: input.name.replace(/\s+/g, "").slice(0, 2),
    grade: input.grade,
    targetUniversity: input.targetUniversity,
    createdAt: new Date().toISOString(),
  };

  db.prepare(`
    INSERT INTO students (id, name, initials, grade, target_university, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    record.id,
    record.name,
    record.initials,
    record.grade,
    record.targetUniversity,
    record.createdAt,
  );

  return record;
}

interface ProspectRow {
  id: string;
  name: string;
  grade: string;
  target_university: string;
  exam_name: string;
  exam_date: string;
  subjects_json: string;
  units_json: string;
  notes: string;
  report_json: string;
  source: string;
  created_at: string;
}

function prospectRowToRecord(row: ProspectRow): ProspectAssessment {
  return {
    id: row.id,
    name: row.name,
    grade: row.grade,
    targetUniversity: row.target_university,
    examName: row.exam_name,
    examDate: row.exam_date,
    subjects: JSON.parse(row.subjects_json),
    units: JSON.parse(row.units_json),
    notes: row.notes,
    report: JSON.parse(row.report_json),
    source: row.source as ProspectAssessment["source"],
    createdAt: row.created_at,
  };
}

export function getProspectAssessments(): ProspectAssessment[] {
  const rows = db
    .prepare("SELECT * FROM prospect_assessments ORDER BY created_at DESC")
    .all() as unknown as ProspectRow[];
  return rows.map(prospectRowToRecord);
}

export function getProspectAssessment(id: string): ProspectAssessment | null {
  const row = db
    .prepare("SELECT * FROM prospect_assessments WHERE id = ?")
    .get(id) as ProspectRow | undefined;
  return row ? prospectRowToRecord(row) : null;
}

export function insertProspectAssessment(
  input: ProspectAssessmentInput,
  report: ExamWeaknessReport,
  source: ProspectAssessment["source"],
): ProspectAssessment {
  const record: ProspectAssessment = {
    id: randomUUID(),
    ...input,
    report,
    source,
    createdAt: new Date().toISOString(),
  };

  db.prepare(`
    INSERT INTO prospect_assessments
      (id, name, grade, target_university, exam_name, exam_date, subjects_json, units_json, notes, report_json, source, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.id,
    record.name,
    record.grade,
    record.targetUniversity,
    record.examName,
    record.examDate,
    JSON.stringify(record.subjects),
    JSON.stringify(record.units),
    record.notes,
    JSON.stringify(record.report),
    record.source,
    record.createdAt,
  );

  return record;
}

export type UserRole = "teacher" | "family" | "admin";

export interface UserRecord {
  id: string;
  email: string;
  passwordHash: string;
  role: UserRole;
  name: string;
  createdAt: string;
}

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  role: string;
  name: string;
  created_at: string;
}

function userRowToRecord(row: UserRow): UserRecord {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.password_hash,
    role: row.role as UserRole,
    name: row.name,
    createdAt: row.created_at,
  };
}

export function getUserByEmail(email: string): UserRecord | null {
  const row = db
    .prepare("SELECT * FROM users WHERE email = ?")
    .get(email) as UserRow | undefined;
  return row ? userRowToRecord(row) : null;
}

export function getUserById(id: string): UserRecord | null {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as
    | UserRow
    | undefined;
  return row ? userRowToRecord(row) : null;
}

export function updateUserPassword(id: string, passwordHash: string): void {
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(passwordHash, id);
}

export function hasUserAiConsent(id: string): boolean {
  const row = db.prepare("SELECT ai_consent_at FROM users WHERE id = ?").get(id) as
    | { ai_consent_at: string | null }
    | undefined;
  return Boolean(row?.ai_consent_at);
}

export function setUserAiConsent(id: string, consented: boolean): void {
  db.prepare("UPDATE users SET ai_consent_at = ? WHERE id = ?").run(
    consented ? new Date().toISOString() : null,
    id,
  );
}

// 生徒・保護者による自分のアカウント削除。ログイン情報と、紐付いた生徒の学習記録をまとめて消す。
// 生徒台帳（students）の行は講師が管理する名簿なので残し、紐付けだけ外す（講師が別途削除できる）。
export function deleteFamilyAccount(userId: string): void {
  const studentId = getStudentIdForUser(userId);
  db.exec("BEGIN");
  try {
    if (studentId) {
      for (const table of [
        "oral_exam_attempts",
        "oral_exam_sessions",
        "oral_exam_mastery",
        "oral_exam_insights",
        "oral_exam_analyses",
        "qa_history",
      ]) {
        db.prepare(`DELETE FROM ${table} WHERE student_id = ?`).run(studentId);
      }
      db.prepare("UPDATE students SET user_id = NULL WHERE id = ?").run(studentId);
    }
    db.prepare("DELETE FROM student_feedback WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM webauthn_credentials WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM users WHERE id = ? AND role = 'family'").run(userId);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function createUser(input: {
  email: string;
  passwordHash: string;
  role: UserRole;
  name: string;
}): UserRecord {
  const record: UserRecord = {
    id: randomUUID(),
    email: input.email,
    passwordHash: input.passwordHash,
    role: input.role,
    name: input.name,
    createdAt: new Date().toISOString(),
  };

  db.prepare(`
    INSERT INTO users (id, email, password_hash, role, name, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    record.id,
    record.email,
    record.passwordHash,
    record.role,
    record.name,
    record.createdAt,
  );

  return record;
}

export interface WebAuthnCredentialRecord {
  id: string;
  userId: string;
  credentialId: string;
  publicKey: string;
  counter: number;
  transports: string[];
  createdAt: string;
}

interface WebAuthnCredentialRow {
  id: string;
  user_id: string;
  credential_id: string;
  public_key: string;
  counter: number;
  transports_json: string;
  created_at: string;
}

function webAuthnCredentialRowToRecord(row: WebAuthnCredentialRow): WebAuthnCredentialRecord {
  return {
    id: row.id,
    userId: row.user_id,
    credentialId: row.credential_id,
    publicKey: row.public_key,
    counter: row.counter,
    transports: JSON.parse(row.transports_json) as string[],
    createdAt: row.created_at,
  };
}

export function getWebAuthnCredentialsForUser(userId: string): WebAuthnCredentialRecord[] {
  const rows = db
    .prepare("SELECT * FROM webauthn_credentials WHERE user_id = ? ORDER BY created_at ASC")
    .all(userId) as unknown as WebAuthnCredentialRow[];
  return rows.map(webAuthnCredentialRowToRecord);
}

export function getWebAuthnCredentialByCredentialId(
  credentialId: string,
): WebAuthnCredentialRecord | null {
  const row = db
    .prepare("SELECT * FROM webauthn_credentials WHERE credential_id = ?")
    .get(credentialId) as WebAuthnCredentialRow | undefined;
  return row ? webAuthnCredentialRowToRecord(row) : null;
}

export function saveWebAuthnCredential(input: {
  userId: string;
  credentialId: string;
  publicKey: string;
  counter: number;
  transports: string[];
}): WebAuthnCredentialRecord {
  const record = {
    id: randomUUID(),
    userId: input.userId,
    credentialId: input.credentialId,
    publicKey: input.publicKey,
    counter: input.counter,
    transports: input.transports,
    createdAt: new Date().toISOString(),
  };
  db.prepare(
    `INSERT INTO webauthn_credentials
      (id, user_id, credential_id, public_key, counter, transports_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    record.id,
    record.userId,
    record.credentialId,
    record.publicKey,
    record.counter,
    JSON.stringify(record.transports),
    record.createdAt,
  );
  return record;
}

export function updateWebAuthnCredentialCounter(credentialId: string, counter: number): void {
  db.prepare("UPDATE webauthn_credentials SET counter = ? WHERE credential_id = ?").run(
    counter,
    credentialId,
  );
}

// --- 口頭試問（参考書を極めるドリル）---------------------------------------

interface OralExamBookRow {
  id: string;
  title: string;
  subject: string;
  description: string;
  created_at: string;
}

function countRow(sql: string, ...args: (string | number)[]): number {
  const { count } = db.prepare(sql).get(...args) as { count: number };
  return count;
}

function oralExamBookRowToRecord(row: OralExamBookRow): OralExamBook {
  const questionCount = countRow(
    "SELECT COUNT(*) as count FROM oral_exam_questions WHERE book_id = ?",
    row.id,
  );
  const assignedStudentCount = countRow(
    "SELECT COUNT(*) as count FROM oral_exam_assignments WHERE book_id = ?",
    row.id,
  );
  return {
    id: row.id,
    title: row.title,
    subject: row.subject,
    description: row.description,
    createdAt: row.created_at,
    questionCount,
    assignedStudentCount,
  };
}

export function createOralExamBook(input: {
  title: string;
  subject: string;
  description: string;
}): OralExamBook {
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  db.prepare(
    "INSERT INTO oral_exam_books (id, title, subject, description, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(id, input.title, input.subject, input.description, createdAt);
  return { id, title: input.title, subject: input.subject, description: input.description, createdAt, questionCount: 0, assignedStudentCount: 0 };
}

export function getOralExamBooks(): OralExamBook[] {
  const rows = db
    .prepare("SELECT * FROM oral_exam_books ORDER BY created_at DESC")
    .all() as unknown as OralExamBookRow[];
  return rows.map(oralExamBookRowToRecord);
}

export function getOralExamBook(id: string): OralExamBook | null {
  const row = db.prepare("SELECT * FROM oral_exam_books WHERE id = ?").get(id) as
    | OralExamBookRow
    | undefined;
  return row ? oralExamBookRowToRecord(row) : null;
}

export function updateOralExamBook(
  id: string,
  input: { title: string; subject: string; description: string },
): void {
  db.prepare(
    "UPDATE oral_exam_books SET title = ?, subject = ?, description = ? WHERE id = ?",
  ).run(input.title, input.subject, input.description, id);
}

export function deleteOralExamBook(id: string): void {
  const questionIds = (
    db
      .prepare("SELECT id FROM oral_exam_questions WHERE book_id = ?")
      .all(id) as unknown as { id: string }[]
  ).map((r) => r.id);
  for (const questionId of questionIds) {
    db.prepare("DELETE FROM oral_exam_mastery WHERE question_id = ?").run(questionId);
  }
  db.prepare("DELETE FROM oral_exam_questions WHERE book_id = ?").run(id);
  db.prepare("DELETE FROM oral_exam_assignments WHERE book_id = ?").run(id);
  db.prepare("DELETE FROM oral_exam_books WHERE id = ?").run(id);
}

interface OralExamQuestionRow {
  id: string;
  book_id: string;
  order_index: number;
  problem_number: number | null;
  sub_label: string;
  problem_type: string;
  question_kind: string;
  speech_text: string;
  grading_json: string;
  figures_json: string;
  source_page: number | null;
  category: string;
  prompt: string;
  model_answer: string;
  created_at: string;
  reviewed_at: string | null;
  blocked: number;
}

function emptyOralExamGrading(): OralExamGrading {
  return { requiredKeywords: [], acceptedVariants: [], misconceptions: [], numericAnswer: "", significantFigures: null };
}

function parseOralExamGrading(value: string | null | undefined): OralExamGrading {
  if (!value) return emptyOralExamGrading();
  try {
    const parsed = JSON.parse(value) as Partial<OralExamGrading>;
    return {
      requiredKeywords: Array.isArray(parsed.requiredKeywords) ? parsed.requiredKeywords.filter((v): v is string => typeof v === "string") : [],
      acceptedVariants: Array.isArray(parsed.acceptedVariants) ? parsed.acceptedVariants.filter((v): v is string => typeof v === "string") : [],
      misconceptions: Array.isArray(parsed.misconceptions) ? parsed.misconceptions.filter((v): v is string => typeof v === "string") : [],
      numericAnswer: typeof parsed.numericAnswer === "string" ? parsed.numericAnswer : "",
      significantFigures: typeof parsed.significantFigures === "number" ? parsed.significantFigures : null,
    };
  } catch { return emptyOralExamGrading(); }
}

function parseOralExamFigures(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch { return []; }
}

const ORAL_EXAM_FIGURE_DIR = path.join(DATA_DIR, "oral-exam-figures");

// 図の相対パス（例 chem230/045-1.png）を実ファイルのパスにする。フォルダの外を指すものは null。
export function resolveOralExamFigurePath(relative: string): string | null {
  if (!/^[\w-]+(?:\/[\w.-]+)*\.(?:png|jpg|jpeg|webp)$/i.test(relative) || relative.includes("..")) return null;
  const resolved = path.resolve(ORAL_EXAM_FIGURE_DIR, relative);
  return resolved.startsWith(ORAL_EXAM_FIGURE_DIR + path.sep) ? resolved : null;
}

function questionRowToRecord(row: OralExamQuestionRow): OralExamQuestionRecord {
  return {
    id: row.id,
    bookId: row.book_id,
    orderIndex: row.order_index,
    problemNumber: row.problem_number ?? null,
    subLabel: row.sub_label ?? "",
    problemType: row.problem_type ?? "",
    questionKind: row.question_kind === "recall" || row.question_kind === "solve" ? row.question_kind : null,
    speechText: row.speech_text ?? "",
    grading: parseOralExamGrading(row.grading_json),
    figures: parseOralExamFigures(row.figures_json),
    sourcePage: row.source_page,
    category: row.category,
    prompt: row.prompt,
    modelAnswer: row.model_answer,
    createdAt: row.created_at,
    reviewedAt: row.reviewed_at,
    blocked: Boolean(row.blocked),
  };
}

export function getOralExamQuestions(bookId: string): OralExamQuestionRecord[] {
  const rows = db
    .prepare(
      "SELECT * FROM oral_exam_questions WHERE book_id = ? ORDER BY order_index ASC, created_at ASC",
    )
    .all(bookId) as unknown as OralExamQuestionRow[];
  return rows.map(questionRowToRecord);
}

// 件数や習熟度の集計だけに使う。本文・採点基準まで読む getOralExamQuestions は、生徒一覧や
// 参考書一覧のように全参考書をまとめて数える画面では重すぎるため、問題IDだけを返す。
export function getOralExamQuestionIds(bookId: string): string[] {
  const rows = db
    .prepare("SELECT id FROM oral_exam_questions WHERE book_id = ?")
    .all(bookId) as unknown as { id: string }[];
  return rows.map((row) => row.id);
}

export function getOralExamFilterOptions(bookId: string): OralExamFilterOptions {
  // 絞り込みの選択肢に必要な列だけを、掲載順に読む（本文・採点基準は読まない）
  const questions = (
    db
      .prepare(
        "SELECT category, problem_type, problem_number, source_page FROM oral_exam_questions WHERE book_id = ? ORDER BY order_index ASC, created_at ASC",
      )
      .all(bookId) as unknown as Pick<OralExamQuestionRow, "category" | "problem_type" | "problem_number" | "source_page">[]
  ).map((row) => ({
    category: row.category,
    problemType: row.problem_type ?? "",
    problemNumber: row.problem_number ?? null,
    sourcePage: row.source_page,
  }));
  const pages = new Set<number>();
  // 章は五十音順ではなく参考書の掲載順（最初に出てくる問題の順）で並べる。範囲指定の「〜」が本の順序と一致するように。
  const chapters = new Set<string>();
  const types = new Set<string>();
  const problemNumbers = new Set<number>();
  const chapterTypes: Record<string, Record<string, number[]>> = {};
  const typeNumbers: Record<string, number[]> = {};
  // 同じ種類・同じ番号が複数の章にあるか。生物（章ごとに番号が1から）は true、黄チャート（科目ごとに通し番号）は false。
  const typeNumberChapter = new Map<string, string>();
  let typesNeedChapter = false;
  for (const question of questions) {
    if (question.problemNumber !== null) problemNumbers.add(question.problemNumber);
    if (question.sourcePage) pages.add(question.sourcePage);
    const pageMatch = /(?:p\.?|ページ)\s*(\d+)/i.exec(question.category);
    if (pageMatch) pages.add(Number(pageMatch[1]));
    if (question.category.trim()) chapters.add(question.category.trim());
    const chapter = question.category.trim();
    const type = question.problemType.trim();
    if (type) types.add(type);
    if (chapter && type && question.problemNumber !== null) {
      chapterTypes[chapter] ??= {};
      chapterTypes[chapter][type] ??= [];
      if (!chapterTypes[chapter][type].includes(question.problemNumber)) chapterTypes[chapter][type].push(question.problemNumber);
    }
    if (type && question.problemNumber !== null) {
      typeNumbers[type] ??= [];
      if (!typeNumbers[type].includes(question.problemNumber)) typeNumbers[type].push(question.problemNumber);
      const key = `${type}|${question.problemNumber}`;
      const firstChapter = typeNumberChapter.get(key);
      if (firstChapter === undefined) typeNumberChapter.set(key, chapter);
      else if (firstChapter !== chapter) typesNeedChapter = true;
    }
  }
  return {
    pages: [...pages].sort((a, b) => a - b),
    chapters: [...chapters],
    types: [...types],
    chapterTypes: Object.fromEntries(Object.entries(chapterTypes).map(([chapter, types]) => [chapter, Object.fromEntries(Object.entries(types).map(([type, numbers]) => [type, numbers.sort((a, b) => a - b)]))])),
    typeNumbers: Object.fromEntries(Object.entries(typeNumbers).map(([type, numbers]) => [type, numbers.sort((a, b) => a - b)])),
    typesNeedChapter,
    questionCount: questions.length,
    problemNumbers: [...problemNumbers].sort((a, b) => a - b),
  };
}

export function getOralExamQuestion(id: string): OralExamQuestionRecord | null {
  const row = db.prepare("SELECT * FROM oral_exam_questions WHERE id = ?").get(id) as
    | OralExamQuestionRow
    | undefined;
  return row ? questionRowToRecord(row) : null;
}

function nextOralExamOrderIndex(bookId: string): number {
  const { maxIndex } = db
    .prepare(
      "SELECT COALESCE(MAX(order_index), -1) as maxIndex FROM oral_exam_questions WHERE book_id = ?",
    )
    .get(bookId) as { maxIndex: number };
  return maxIndex + 1;
}

export function addOralExamQuestion(
  bookId: string,
  input: { category: string; prompt: string; modelAnswer: string; sourcePage?: number | null; problemNumber?: number | null; subLabel?: string; problemType?: string; questionKind?: string; speechText?: string; grading?: OralExamGrading },
): OralExamQuestionRecord {
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const orderIndex = nextOralExamOrderIndex(bookId);
  db.prepare(
     `INSERT INTO oral_exam_questions (id, book_id, order_index, problem_number, sub_label, problem_type, question_kind, speech_text, grading_json, category, prompt, model_answer, created_at, source_page)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, bookId, orderIndex, input.problemNumber ?? null, input.subLabel ?? "", input.problemType ?? "", input.questionKind ?? "", input.speechText ?? "", JSON.stringify(input.grading ?? emptyOralExamGrading()), input.category, input.prompt, input.modelAnswer, createdAt, input.sourcePage ?? null);
  return {
    id,
    bookId,
    orderIndex,
    problemNumber: input.problemNumber ?? null,
    subLabel: input.subLabel ?? "",
    problemType: input.problemType ?? "",
    questionKind: input.questionKind === "recall" || input.questionKind === "solve" ? input.questionKind : null,
    speechText: input.speechText ?? "",
    grading: input.grading ?? emptyOralExamGrading(),
    figures: [],
    sourcePage: input.sourcePage ?? null,
    category: input.category,
    prompt: input.prompt,
    modelAnswer: input.modelAnswer,
    createdAt,
    reviewedAt: null,
    blocked: false,
  };
}

export function bulkAddOralExamQuestions(
  bookId: string,
  items: { category: string; prompt: string; modelAnswer: string }[],
): OralExamQuestionRecord[] {
  return items.map((item) => addOralExamQuestion(bookId, item));
}

export function updateOralExamQuestion(
  id: string,
  input: { category: string; prompt: string; modelAnswer: string },
): void {
  db.prepare(
    "UPDATE oral_exam_questions SET category = ?, prompt = ?, model_answer = ? WHERE id = ?",
  ).run(input.category, input.prompt, input.modelAnswer, id);
}

export function deleteOralExamQuestion(id: string): void {
  db.prepare("DELETE FROM oral_exam_mastery WHERE question_id = ?").run(id);
  db.prepare("DELETE FROM oral_exam_questions WHERE id = ?").run(id);
}

export function assignOralExamBook(studentId: string, bookId: string): OralExamAssignment {
  const existing = db
    .prepare("SELECT * FROM oral_exam_assignments WHERE student_id = ? AND book_id = ?")
    .get(studentId, bookId) as
    | { id: string; student_id: string; book_id: string; assigned_at: string }
    | undefined;
  if (existing) {
    return {
      id: existing.id,
      studentId: existing.student_id,
      bookId: existing.book_id,
      assignedAt: existing.assigned_at,
    };
  }
  const id = randomUUID();
  const assignedAt = new Date().toISOString();
  db.prepare(
    "INSERT INTO oral_exam_assignments (id, student_id, book_id, assigned_at) VALUES (?, ?, ?, ?)",
  ).run(id, studentId, bookId, assignedAt);
  return { id, studentId, bookId, assignedAt };
}

// 問題の入っているすべての参考書を、この生徒に割り当てる（割り当て済みはそのまま）。
export function assignAllOralExamBooks(studentId: string): { added: number; total: number } {
  const books = db
    .prepare(
      `SELECT id FROM oral_exam_books b
       WHERE EXISTS (SELECT 1 FROM oral_exam_questions q WHERE q.book_id = b.id)`,
    )
    .all() as { id: string }[];
  let added = 0;
  for (const book of books) {
    if (!isBookAssignedToStudent(studentId, book.id)) {
      assignOralExamBook(studentId, book.id);
      added += 1;
    }
  }
  return { added, total: books.length };
}

export function unassignOralExamBook(studentId: string, bookId: string): void {
  db.prepare(
    "DELETE FROM oral_exam_assignments WHERE student_id = ? AND book_id = ?",
  ).run(studentId, bookId);
}

export function isBookAssignedToStudent(studentId: string, bookId: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM oral_exam_assignments WHERE student_id = ? AND book_id = ?")
    .get(studentId, bookId);
  return Boolean(row);
}

export function getAssignedStudentIds(bookId: string): string[] {
  const rows = db
    .prepare("SELECT student_id FROM oral_exam_assignments WHERE book_id = ?")
    .all(bookId) as unknown as { student_id: string }[];
  return rows.map((r) => r.student_id);
}

export function getAssignedBooksForStudent(studentId: string): OralExamBook[] {
  const rows = db
    .prepare(
      `SELECT b.* FROM oral_exam_books b
       INNER JOIN oral_exam_assignments a ON a.book_id = b.id
       WHERE a.student_id = ?
       ORDER BY a.assigned_at DESC`,
    )
    .all(studentId) as unknown as OralExamBookRow[];
  return rows.map(oralExamBookRowToRecord);
}

interface OralExamMasteryRow {
  student_id: string;
  question_id: string;
  level: number;
  correct_streak: number;
  total_attempts: number;
  last_result: string | null;
  last_response_time_ms: number | null;
  last_attempt_at: string | null;
  next_review_at: string | null;
}

function masteryRowToRecord(row: OralExamMasteryRow): OralExamMastery {
  return {
    studentId: row.student_id,
    questionId: row.question_id,
    level: row.level,
    correctStreak: row.correct_streak,
    totalAttempts: row.total_attempts,
    lastResult: row.last_result as MasteryResult | null,
    lastResponseTimeMs: row.last_response_time_ms,
    lastAttemptAt: row.last_attempt_at,
    nextReviewAt: row.next_review_at,
  };
}

export function getMastery(studentId: string, questionId: string): OralExamMastery | null {
  const row = db
    .prepare("SELECT * FROM oral_exam_mastery WHERE student_id = ? AND question_id = ?")
    .get(studentId, questionId) as OralExamMasteryRow | undefined;
  return row ? masteryRowToRecord(row) : null;
}

export function getMasteryForBook(studentId: string, bookId: string): OralExamMastery[] {
  const rows = db
    .prepare(
      `SELECT m.* FROM oral_exam_mastery m
       INNER JOIN oral_exam_questions q ON q.id = m.question_id
       WHERE m.student_id = ? AND q.book_id = ?`,
    )
    .all(studentId, bookId) as unknown as OralExamMasteryRow[];
  return rows.map(masteryRowToRecord);
}

export function upsertMastery(mastery: OralExamMastery): void {
  db.prepare(
    `INSERT INTO oral_exam_mastery
       (student_id, question_id, level, correct_streak, total_attempts, last_result, last_response_time_ms, last_attempt_at, next_review_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(student_id, question_id) DO UPDATE SET
       level = excluded.level,
       correct_streak = excluded.correct_streak,
       total_attempts = excluded.total_attempts,
       last_result = excluded.last_result,
       last_response_time_ms = excluded.last_response_time_ms,
       last_attempt_at = excluded.last_attempt_at,
       next_review_at = excluded.next_review_at`,
  ).run(
    mastery.studentId,
    mastery.questionId,
    mastery.level,
    mastery.correctStreak,
    mastery.totalAttempts,
    mastery.lastResult,
    mastery.lastResponseTimeMs,
    mastery.lastAttemptAt,
    mastery.nextReviewAt,
  );
}

// 「順番通り」の並び。基本は登録順（order_index）だが、あとから追加した小問や例題は登録の末尾に
// 付くため、そのままだと「38(2)が46の後に出る」ように本の順序とずれる。
// 種類（数学I・数学A など）の登場順 → 問題番号 → 小問、の順に並べ直す。
// 章ごとに番号が1から振り直される本（同じ種類・番号・小問が複数ある）は番号で並べられないので登録順のままにする。
const SUB_LABEL_COLLATOR = new Intl.Collator("ja", { numeric: true });

function sortSequentially(items: OralExamQueueItem[]): OralExamQueueItem[] {
  const byRegistration = (a: OralExamQueueItem, b: OralExamQueueItem) => a.question.orderIndex - b.question.orderIndex;
  const seen = new Set<string>();
  let canSortByNumber = true;
  for (const { question } of items) {
    if (question.problemNumber === null) {
      canSortByNumber = false;
      break;
    }
    const key = `${question.problemType}|${question.problemNumber}|${question.subLabel}`;
    if (seen.has(key)) {
      canSortByNumber = false;
      break;
    }
    seen.add(key);
  }
  if (!canSortByNumber) return items.sort(byRegistration);

  const typeRank = new Map<string, number>();
  for (const item of [...items].sort(byRegistration)) {
    if (!typeRank.has(item.question.problemType)) typeRank.set(item.question.problemType, typeRank.size);
  }
  return items.sort(
    (a, b) =>
      (typeRank.get(a.question.problemType) ?? 0) - (typeRank.get(b.question.problemType) ?? 0) ||
      (a.question.problemNumber ?? 0) - (b.question.problemNumber ?? 0) ||
      SUB_LABEL_COLLATOR.compare(a.question.subLabel, b.question.subLabel) ||
      byRegistration(a, b),
  );
}

function shuffledQueueItems(
  studentId: string,
  bookId: string,
  order: OralExamQuestionOrder = "random",
): OralExamQueueItem[] {
  const questions = getOralExamQuestions(bookId).filter((q) => !q.blocked);
  const masteryRows = getMasteryForBook(studentId, bookId);
  const masteryByQuestion = new Map(masteryRows.map((m) => [m.questionId, m]));

  const items: OralExamQueueItem[] = questions.map((question) => ({
    question,
    mastery: masteryByQuestion.get(question.id) ?? null,
  }));

  // 生徒が教材を自由に選ぶ運用では、毎回同じ問題を固定順で出さず、
  // 習熟度情報を添えた全問題からランダムに選ぶ。順番通り指定のときは登録順のまま返す。
  if (order === "sequential") {
    return sortSequentially(items);
  }
  for (let index = items.length - 1; index > 0; index -= 1) {
    const randomIndex = Math.floor(Math.random() * (index + 1));
    [items[index], items[randomIndex]] = [items[randomIndex], items[index]];
  }
  return items;
}

export function getOralExamQueue(
  studentId: string,
  bookId: string,
  limit: number = 10,
): OralExamQueueItem[] {
  return shuffledQueueItems(studentId, bookId).slice(0, limit);
}

// 出題前点検(未点検の問題をAIでチェック・修正する)のために、最終的な出題数より
// 多めの候補プールを返す。点検の結果ブロックされた問題が出ても、プール内の
// 残りから補充できるようにするため。
export function getOralExamReviewPool(
  studentId: string,
  bookId: string,
  poolSize: number,
  filters: OralExamQuestionFilters = {},
  order: OralExamQuestionOrder = "random",
): OralExamQueueItem[] {
  const items = shuffledQueueItems(studentId, bookId, order).filter((item) => matchesOralExamFilters(item, filters));
  return items.slice(0, poolSize);
}

export type OralExamQuestionOrder = "random" | "sequential";

export interface OralExamQuestionFilters {
  pageStart?: number;
  pageEnd?: number;
  questionStart?: number;
  questionEnd?: number;
  // 出題対象の章・カテゴリ名（完全一致）。範囲指定は画面側で章リストを切り出して渡す。
  chapters?: string[];
  problemType?: string;
  // 出題対象の種類（科目）名（完全一致）。範囲指定は画面側で種類リストを切り出して渡す。
  problemTypes?: string[];
}

function pageFromQuestion(item: OralExamQueueItem): number | null {
  if (item.question.sourcePage) return item.question.sourcePage;
  const match = /(?:p\.?|ページ)\s*(\d+)/i.exec(item.question.category);
  return match ? Number(match[1]) : null;
}

function matchesOralExamFilters(item: OralExamQueueItem, filters: OralExamQuestionFilters): boolean {
  const questionNumber = item.question.problemNumber ?? item.question.orderIndex + 1;
  if (filters.questionStart && questionNumber < filters.questionStart) return false;
  if (filters.questionEnd && questionNumber > filters.questionEnd) return false;
  if (filters.chapters && filters.chapters.length > 0 && !filters.chapters.includes(item.question.category.trim())) {
    return false;
  }
  if (filters.problemType && filters.problemType !== item.question.problemType) return false;
  if (filters.problemTypes && filters.problemTypes.length > 0 && !filters.problemTypes.includes(item.question.problemType)) return false;
  if (filters.pageStart || filters.pageEnd) {
    const page = pageFromQuestion(item);
    if (page === null) return false;
    if (filters.pageStart && page < filters.pageStart) return false;
    if (filters.pageEnd && page > filters.pageEnd) return false;
  }
  return true;
}

// 出題対象から外す（生徒の「問題がおかしい」報告用）。
export function markQuestionReviewed(id: string, input: { blocked: true }): void {
  db.prepare("UPDATE oral_exam_questions SET reviewed_at = ?, blocked = 1 WHERE id = ?").run(
    new Date().toISOString(),
    id,
  );
}

interface OralExamSessionRow {
  id: string;
  student_id: string;
  book_id: string;
  kind: string;
  started_at: string;
  ended_at: string | null;
  question_count: number;
  correct_count: number;
}

function sessionRowToRecord(row: OralExamSessionRow): OralExamSession {
  return {
    id: row.id,
    studentId: row.student_id,
    bookId: row.book_id,
    kind: row.kind === "daily" ? "daily" : "regular",
    startedAt: row.started_at,
    endedAt: row.ended_at,
    questionCount: row.question_count,
    correctCount: row.correct_count,
  };
}

// デイリーテストは複数の参考書の問題をまたぐため、book_id には固定の印を入れる。
export const DAILY_TEST_BOOK_ID = "daily-test";

export function createOralExamSession(
  studentId: string,
  bookId: string,
  kind: OralExamSessionKind = "regular",
): OralExamSession {
  const id = randomUUID();
  const startedAt = new Date().toISOString();
  db.prepare(
    "INSERT INTO oral_exam_sessions (id, student_id, book_id, kind, started_at) VALUES (?, ?, ?, ?, ?)",
  ).run(id, studentId, bookId, kind, startedAt);
  return { id, studentId, bookId, kind, startedAt, endedAt: null, questionCount: 0, correctCount: 0 };
}

export function touchOralExamSession(id: string, isCorrect: boolean): void {
  db.prepare(
    `UPDATE oral_exam_sessions
     SET ended_at = ?, question_count = question_count + 1, correct_count = correct_count + ?
     WHERE id = ?`,
  ).run(new Date().toISOString(), isCorrect ? 1 : 0, id);
}

export function getOralExamSession(id: string): OralExamSession | null {
  const row = db.prepare("SELECT * FROM oral_exam_sessions WHERE id = ?").get(id) as
    | OralExamSessionRow
    | undefined;
  return row ? sessionRowToRecord(row) : null;
}

export function getOralExamSessionsForStudent(studentId: string): OralExamSession[] {
  const rows = db
    .prepare("SELECT * FROM oral_exam_sessions WHERE student_id = ? ORDER BY started_at DESC")
    .all(studentId) as unknown as OralExamSessionRow[];
  return rows.map(sessionRowToRecord);
}

interface OralExamAttemptRow {
  id: string;
  session_id: string;
  student_id: string;
  question_id: string;
  book_id: string;
  book_title: string;
  category: string;
  question_prompt: string;
  problem_number: number | null;
  sub_label: string;
  input_mode: string;
  answer_text: string;
  ai_transcription: string;
  transcription_corrected: number;
  prev_mastery_json: string | null;
  answer_image_data_url: string;
  response_time_ms: number;
  is_correct: number;
  evaluation: string;
  strengths_json: string;
  improvements_json: string;
  mastery_level: number;
  feedback_source: string;
  teacher_comment: string;
  created_at: string;
}

function attemptRowToRecord(row: OralExamAttemptRow): OralExamAttempt {
  return {
    id: row.id,
    sessionId: row.session_id,
    studentId: row.student_id,
    questionId: row.question_id,
    bookId: row.book_id,
    bookTitle: row.book_title,
    category: row.category,
    questionPrompt: row.question_prompt,
    problemNumber: row.problem_number ?? null,
    subLabel: row.sub_label ?? "",
    inputMode: row.input_mode as OralExamInputMode,
    answerText: row.answer_text,
    aiTranscription: row.ai_transcription ?? "",
    transcriptionCorrected: row.transcription_corrected === 1,
    answerImageDataUrl: row.answer_image_data_url,
    responseTimeMs: row.response_time_ms,
    isCorrect: row.is_correct === 1,
    evaluation: row.evaluation,
    strengths: JSON.parse(row.strengths_json),
    improvements: JSON.parse(row.improvements_json),
    masteryLevel: row.mastery_level,
    feedbackSource: row.feedback_source as "claude" | "demo",
    teacherComment: row.teacher_comment,
    createdAt: row.created_at,
  };
}

export function insertOralExamAttempt(
  input: Omit<OralExamAttempt, "id" | "createdAt" | "teacherComment">,
  previousMastery: OralExamMastery | null = null,
): OralExamAttempt {
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO oral_exam_attempts
       (id, session_id, student_id, question_id, book_id, book_title, category, question_prompt, problem_number, sub_label,
        input_mode, answer_text, answer_image_data_url, response_time_ms, is_correct, evaluation,
        strengths_json, improvements_json, mastery_level, feedback_source, teacher_comment, created_at,
        ai_transcription, prev_mastery_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.sessionId,
    input.studentId,
    input.questionId,
    input.bookId,
    input.bookTitle,
    input.category,
    input.questionPrompt,
    input.problemNumber,
    input.subLabel,
    input.inputMode,
    input.answerText,
    input.answerImageDataUrl,
    input.responseTimeMs,
    input.isCorrect ? 1 : 0,
    input.evaluation,
    JSON.stringify(input.strengths),
    JSON.stringify(input.improvements),
    input.masteryLevel,
    input.feedbackSource,
    "",
    createdAt,
    input.aiTranscription,
    JSON.stringify(previousMastery),
  );
  return { ...input, id, teacherComment: "", createdAt };
}

export function getOralExamAttempts(
  studentId: string,
  options: { bookId?: string; limit?: number } = {},
): OralExamAttempt[] {
  const clauses = ["student_id = ?"];
  const args: (string | number)[] = [studentId];
  if (options.bookId) {
    clauses.push("book_id = ?");
    args.push(options.bookId);
  }
  const hasLimit = Boolean(options.limit && Number.isFinite(options.limit));
  if (hasLimit) {
    args.push(Math.max(1, Math.floor(options.limit!)));
  }
  const rows = db
    .prepare(
      `SELECT * FROM oral_exam_attempts WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC${hasLimit ? " LIMIT ?" : ""}`,
    )
    .all(...args) as unknown as OralExamAttemptRow[];
  return rows.map(attemptRowToRecord);
}

export function updateOralExamAttemptComment(id: string, comment: string): void {
  db.prepare("UPDATE oral_exam_attempts SET teacher_comment = ? WHERE id = ?").run(
    comment,
    id,
  );
}

export interface OralExamStudentSummary {
  totalQuestions: number;
  masteredCount: number;
  dueCount: number;
  avgResponseTimeMs: number | null;
  totalAttempts: number;
  lastAttemptAt: string | null;
}

export function getOralExamStudentSummary(studentId: string): OralExamStudentSummary {
  const books = getAssignedBooksForStudent(studentId);
  let totalQuestions = 0;
  let masteredCount = 0;
  let dueCount = 0;

  for (const book of books) {
    const questionIds = getOralExamQuestionIds(book.id);
    const masteryRows = getMasteryForBook(studentId, book.id);
    const masteryByQuestion = new Map(masteryRows.map((m) => [m.questionId, m]));
    totalQuestions += questionIds.length;
    for (const questionId of questionIds) {
      const mastery = masteryByQuestion.get(questionId) ?? null;
      if (mastery && mastery.level >= 4) masteredCount += 1;
      if (isDue(mastery)) dueCount += 1;
    }
  }

  const { avg, count, lastAt } = db
    .prepare(
      `SELECT AVG(response_time_ms) as avg, COUNT(*) as count, MAX(created_at) as lastAt
       FROM oral_exam_attempts WHERE student_id = ?`,
    )
    .get(studentId) as { avg: number | null; count: number; lastAt: string | null };

  return {
    totalQuestions,
    masteredCount,
    dueCount,
    avgResponseTimeMs: avg,
    totalAttempts: count,
    lastAttemptAt: lastAt,
  };
}

db.exec(`
  CREATE TABLE IF NOT EXISTS oral_exam_insights (
    student_id TEXT PRIMARY KEY,
    summary TEXT NOT NULL,
    generated_at TEXT NOT NULL,
    attempt_count INTEGER NOT NULL
  )
`);

export interface OralExamInsight {
  summary: string;
  generatedAt: string;
  attemptCount: number;
}

// 新しい回答が増えていない限りAIを再度呼ばず、キャッシュした要約をそのまま返す
// (講師がページを開くたびに課金が発生しないようにするため)。
export function getOralExamInsight(studentId: string): OralExamInsight | null {
  const row = db
    .prepare("SELECT summary, generated_at, attempt_count FROM oral_exam_insights WHERE student_id = ?")
    .get(studentId) as { summary: string; generated_at: string; attempt_count: number } | undefined;
  if (!row) return null;
  return { summary: row.summary, generatedAt: row.generated_at, attemptCount: row.attempt_count };
}

export function saveOralExamInsight(studentId: string, summary: string, attemptCount: number): void {
  const generatedAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO oral_exam_insights (student_id, summary, generated_at, attempt_count)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(student_id) DO UPDATE SET summary = excluded.summary,
       generated_at = excluded.generated_at, attempt_count = excluded.attempt_count`,
  ).run(studentId, summary, generatedAt, attemptCount);
}

db.exec(`
  CREATE TABLE IF NOT EXISTS student_feedback (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    student_name TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL,
    resolved INTEGER NOT NULL DEFAULT 0
  )
`);
ensureColumn("student_feedback", "question_id", "question_id TEXT");
ensureColumn("student_feedback", "question_label", "question_label TEXT");
// 講師が「対応済み」にしたとき、生徒に一度だけ「対応しました」と知らせるための印
ensureColumn("student_feedback", "notice_pending", "notice_pending INTEGER NOT NULL DEFAULT 0");

export interface StudentFeedback {
  id: string;
  userId: string;
  studentName: string;
  message: string;
  createdAt: string;
  resolved: boolean;
  questionId: string | null;
  questionLabel: string | null;
}

interface StudentFeedbackRow {
  id: string;
  user_id: string;
  student_name: string;
  message: string;
  created_at: string;
  resolved: number;
  question_id: string | null;
  question_label: string | null;
}

function feedbackRowToRecord(row: StudentFeedbackRow): StudentFeedback {
  return {
    id: row.id,
    userId: row.user_id,
    studentName: row.student_name,
    message: row.message,
    createdAt: row.created_at,
    resolved: Boolean(row.resolved),
    questionId: row.question_id,
    questionLabel: row.question_label,
  };
}

export function insertStudentFeedback(input: {
  userId: string;
  studentName: string;
  message: string;
  questionId?: string;
  questionLabel?: string;
}): StudentFeedback {
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO student_feedback
     (id, user_id, student_name, message, created_at, resolved, question_id, question_label)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.studentName,
    input.message,
    createdAt,
    input.questionId ?? null,
    input.questionLabel ?? null,
  );
  return {
    id,
    userId: input.userId,
    studentName: input.studentName,
    message: input.message,
    createdAt,
    resolved: false,
    questionId: input.questionId ?? null,
    questionLabel: input.questionLabel ?? null,
  };
}

export function getAllStudentFeedback(): StudentFeedback[] {
  const rows = db
    .prepare("SELECT * FROM student_feedback ORDER BY resolved ASC, created_at DESC")
    .all() as unknown as StudentFeedbackRow[];
  return rows.map(feedbackRowToRecord);
}

export function getStudentFeedbackForUser(userId: string): StudentFeedback[] {
  const rows = db
    .prepare("SELECT * FROM student_feedback WHERE user_id = ? ORDER BY created_at DESC")
    .all(userId) as unknown as StudentFeedbackRow[];
  return rows.map(feedbackRowToRecord);
}

export function getStudentFeedbackForStudent(studentId: string): StudentFeedback[] {
  const rows = db
    .prepare(
      `SELECT f.*
       FROM student_feedback f
       INNER JOIN students s ON s.user_id = f.user_id
       WHERE s.id = ?
       ORDER BY f.created_at DESC`,
    )
    .all(studentId) as unknown as StudentFeedbackRow[];
  return rows.map(feedbackRowToRecord);
}

export function setStudentFeedbackResolved(id: string, resolved: boolean): void {
  const flag = resolved ? 1 : 0;
  // 未対応→対応済みに変わったときだけ生徒への通知を立てる。未対応に戻したら取り下げる。
  db.prepare(
    `UPDATE student_feedback
     SET notice_pending = CASE WHEN ? = 1 AND resolved = 0 THEN 1 WHEN ? = 0 THEN 0 ELSE notice_pending END,
         resolved = ?
     WHERE id = ?`,
  ).run(flag, flag, flag, id);
}

export function getFeedbackResolvedNoticesForUser(userId: string): Array<{ id: string; message: string }> {
  const rows = db
    .prepare(
      "SELECT id, message FROM student_feedback WHERE user_id = ? AND resolved = 1 AND notice_pending = 1 ORDER BY created_at ASC",
    )
    .all(userId) as unknown as Array<{ id: string; message: string }>;
  // node:sqlite の行は prototype が null のため、そのままではクライアントコンポーネントに渡せない
  return rows.map((row) => ({ id: row.id, message: row.message }));
}

export function acknowledgeFeedbackNotice(id: string, userId: string): void {
  db.prepare("UPDATE student_feedback SET notice_pending = 0 WHERE id = ? AND user_id = ?").run(id, userId);
}

function ensureReferenceBookCataloged(): void {
  const findBook = db.prepare("SELECT id FROM oral_exam_books WHERE title = ?");
  for (const entry of REFERENCE_BOOK_CATALOG) {
    const existing = findBook.get(entry.title) as { id: string } | undefined;
    if (existing) continue;
    createOralExamBook({
      title: entry.title,
      subject: entry.subject,
      description: entry.description,
    });
  }
}

// sankosho の資料台帳は既存DBにも追登録する。問題本文は抽出結果を確認してから
// 登録するため、誤読した設問を自動生成せず、各参考書を問題数0の状態で表示する。
export function ensureOralExamSeeded(): void {
  ensureReferenceBookCataloged();
  ensureReviewSampleBook();
  const bookCount = countRow("SELECT COUNT(*) as count FROM oral_exam_books");
  if (bookCount > 0) {
    assignChemistryBookToAllStudents();
    return;
  }

  const book = createOralExamBook(demoOralExamBookSeed.book);
  bulkAddOralExamQuestions(book.id, demoOralExamBookSeed.questions);
  assignOralExamBook(demoStudent.id, book.id);
}

function assignChemistryBookToAllStudents(): void {
  const book = db
    .prepare("SELECT id FROM oral_exam_books WHERE title = ?")
    .get("化学頻出スタンダード問題230選") as { id: string } | undefined;
  if (!book) return;

  const questionCount = countRow(
    "SELECT COUNT(*) as count FROM oral_exam_questions WHERE book_id = ?",
    book.id,
  );
  if (questionCount === 0) return;

  const students = db.prepare("SELECT id FROM students").all() as { id: string }[];
  for (const student of students) {
    if (student.id === REVIEW_STUDENT_ID) continue;
    assignOralExamBook(student.id, book.id);
  }
}

// App Store 審査用のゲスト生徒（test.family@example.com に紐付く生徒台帳）。審査の担当者に市販の参考書の
// 問題が見えないよう、塾オリジナルの体験用問題集だけを割り当てた状態を常に保つ。
export const REVIEW_STUDENT_ID = "s-test-family";

function ensureReviewSampleBook(): void {
  const reviewStudent = db.prepare("SELECT id FROM students WHERE id = ?").get(REVIEW_STUDENT_ID);
  if (!reviewStudent) return;

  const existing = db
    .prepare("SELECT id FROM oral_exam_books WHERE title = ?")
    .get(reviewSampleBookSeed.book.title) as { id: string } | undefined;
  const bookId = existing?.id ?? createOralExamBook(reviewSampleBookSeed.book).id;
  const questionCount = countRow(
    "SELECT COUNT(*) as count FROM oral_exam_questions WHERE book_id = ?",
    bookId,
  );
  if (questionCount === 0) {
    bulkAddOralExamQuestions(bookId, reviewSampleBookSeed.questions);
  }

  db.prepare("DELETE FROM oral_exam_assignments WHERE student_id = ? AND book_id != ?").run(
    REVIEW_STUDENT_ID,
    bookId,
  );
  assignOralExamBook(REVIEW_STUDENT_ID, bookId);
}


// ---------------------------------------------------------------------------
// デイリーテスト（前日にやった口頭試問の復習）
// ---------------------------------------------------------------------------

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAILY_TEST_LOOKBACK_DAYS = 30;

// サーバー（Render）は日本時間ではないため、「日」は常に日本時間で区切る
export function jstDay(iso: string | Date): string {
  const time = typeof iso === "string" ? new Date(iso).getTime() : iso.getTime();
  return new Date(time + JST_OFFSET_MS).toISOString().slice(0, 10);
}

export type DailyTestReason = "incorrect" | "slow" | "correct";

export interface DailyTestCandidate {
  item: OralExamQueueItem;
  bookTitle: string;
  reason: DailyTestReason;
}

export interface DailyTestSource {
  // 出題元の日（日本時間 YYYY-MM-DD）。前日に記録が無いときは、直近で取り組んだ日になる。
  day: string;
  isYesterday: boolean;
  candidates: DailyTestCandidate[];
}

const REASON_RANK: Record<DailyTestReason, number> = { incorrect: 0, slow: 1, correct: 2 };

// 前日（無ければ直近）の口頭試問で解いた問題を、間違い→時間がかかった→正解の順に並べて返す。
// デイリーテスト自体の解答は元データに含めない（復習の復習が連鎖しないように）。
export function getDailyTestSource(studentId: string, now: Date = new Date()): DailyTestSource | null {
  const since = new Date(now.getTime() - DAILY_TEST_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const rows = db
    .prepare(
      `SELECT question_id, is_correct, response_time_ms, created_at FROM oral_exam_attempts
       WHERE student_id = ? AND created_at >= ?
         AND session_id NOT IN (SELECT id FROM oral_exam_sessions WHERE kind = 'daily')
       ORDER BY created_at ASC`,
    )
    .all(studentId, since) as { question_id: string; is_correct: number; response_time_ms: number; created_at: string }[];

  const today = jstDay(now);
  const days = [...new Set(rows.map((row) => jstDay(row.created_at)).filter((day) => day < today))].sort();
  const day = days[days.length - 1];
  if (!day) return null;

  const byQuestion = new Map<string, typeof rows>();
  for (const row of rows) {
    if (jstDay(row.created_at) !== day) continue;
    byQuestion.set(row.question_id, [...(byQuestion.get(row.question_id) ?? []), row]);
  }

  const bookCache = new Map<string, OralExamBook | null>();
  const candidates: DailyTestCandidate[] = [];
  for (const [questionId, attempts] of byQuestion) {
    const question = getOralExamQuestion(questionId);
    if (!question || question.blocked) continue;
    if (!bookCache.has(question.bookId)) bookCache.set(question.bookId, getOralExamBook(question.bookId));
    const book = bookCache.get(question.bookId) ?? null;

    const last = attempts[attempts.length - 1];
    const kind = questionKind(question, book?.subject);
    const reason: DailyTestReason = attempts.some((a) => a.is_correct === 0)
      ? "incorrect"
      : speedLabel(last.response_time_ms, kind) === "じっくり"
        ? "slow"
        : "correct";
    candidates.push({
      item: { question, mastery: getMastery(studentId, questionId) },
      bookTitle: book?.title ?? "",
      reason,
    });
  }
  candidates.sort((a, b) => REASON_RANK[a.reason] - REASON_RANK[b.reason]);

  return { day, isYesterday: day === jstDay(new Date(now.getTime() - 24 * 60 * 60 * 1000)), candidates };
}

export function getDailyTestSessionsForStudent(studentId: string, limit = 30): OralExamSession[] {
  const rows = db
    .prepare(
      `SELECT * FROM oral_exam_sessions
       WHERE student_id = ? AND kind = 'daily' AND question_count > 0
       ORDER BY started_at DESC LIMIT ?`,
    )
    .all(studentId, limit) as unknown as OralExamSessionRow[];
  return rows.map(sessionRowToRecord);
}

// 事務所からのお知らせ。book_id を指定すると、その参考書が割り当てられた生徒にだけ出す。
// 生徒が「確認しました」を押すと announcement_reads に記録し、その生徒には二度と出さない。
db.exec(`
  CREATE TABLE IF NOT EXISTS announcements (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    book_id TEXT,
    created_at TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS announcement_reads (
    announcement_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    read_at TEXT NOT NULL,
    PRIMARY KEY (announcement_id, user_id)
  )
`);

// お知らせの宛先。student=生徒・保護者、teacher=講師、all=全員。管理者が出すものは teacher / all も選べる。
export type AnnouncementAudience = "student" | "teacher" | "all";

ensureColumn("announcements", "audience", "audience TEXT NOT NULL DEFAULT 'student'");

export interface Announcement {
  id: string;
  audience: AnnouncementAudience;
  title: string;
  body: string;
  bookId: string | null;
  bookTitle: string | null;
  createdAt: string;
  active: boolean;
  readCount: number;
}

interface AnnouncementRow {
  id: string;
  audience: string;
  title: string;
  body: string;
  book_id: string | null;
  book_title: string | null;
  created_at: string;
  active: number;
  read_count: number;
}

function announcementRowToRecord(row: AnnouncementRow): Announcement {
  return {
    id: row.id,
    audience: (row.audience as AnnouncementAudience) ?? "student",
    title: row.title,
    body: row.body,
    bookId: row.book_id,
    bookTitle: row.book_title,
    createdAt: row.created_at,
    active: Boolean(row.active),
    readCount: row.read_count,
  };
}

export function insertAnnouncement(input: {
  title: string;
  body: string;
  bookId: string | null;
  audience?: AnnouncementAudience;
}): void {
  db.prepare(
    "INSERT INTO announcements (id, title, body, book_id, created_at, active, audience) VALUES (?, ?, ?, ?, ?, 1, ?)",
  ).run(randomUUID(), input.title, input.body, input.bookId, new Date().toISOString(), input.audience ?? "student");
}

export function setAnnouncementActive(id: string, active: boolean): void {
  db.prepare("UPDATE announcements SET active = ? WHERE id = ?").run(active ? 1 : 0, id);
}

// audiences を渡すと、その宛先のお知らせだけを返す（講師画面は生徒向け、管理者画面は全部）。
export function getAllAnnouncements(audiences?: AnnouncementAudience[]): Announcement[] {
  const filter = audiences && audiences.length > 0 ? `WHERE a.audience IN (${audiences.map(() => "?").join(",")})` : "";
  const rows = db
    .prepare(
      `SELECT a.*, b.title AS book_title,
              (SELECT COUNT(*) FROM announcement_reads r WHERE r.announcement_id = a.id) AS read_count
       FROM announcements a LEFT JOIN oral_exam_books b ON b.id = a.book_id
       ${filter}
       ORDER BY a.created_at DESC`,
    )
    .all(...(audiences ?? [])) as unknown as AnnouncementRow[];
  return rows.map(announcementRowToRecord);
}

// そのアカウントがまだ確認していない、公開中のお知らせ（古い順）。
export function getUnreadAnnouncementsForUser(userId: string, role: UserRole = "family"): Announcement[] {
  if (role === "admin") return [];
  const studentId = getStudentIdForUser(userId);
  const audience = role === "teacher" ? "teacher" : "student";
  const rows = db
    .prepare(
      `SELECT a.*, NULL AS book_title, 0 AS read_count
       FROM announcements a
       WHERE a.active = 1
         AND a.audience IN (?, 'all')
         AND NOT EXISTS (
           SELECT 1 FROM announcement_reads r WHERE r.announcement_id = a.id AND r.user_id = ?
         )
         AND (
           a.book_id IS NULL
           OR EXISTS (
             SELECT 1 FROM oral_exam_assignments s WHERE s.book_id = a.book_id AND s.student_id = ?
           )
         )
       ORDER BY a.created_at ASC`,
    )
    .all(audience, userId, studentId ?? "") as unknown as AnnouncementRow[];
  return rows.map(announcementRowToRecord);
}

export function markAnnouncementRead(announcementId: string, userId: string): void {
  db.prepare(
    "INSERT OR IGNORE INTO announcement_reads (announcement_id, user_id, read_at) VALUES (?, ?, ?)",
  ).run(announcementId, userId, new Date().toISOString());
}


// ---------------------------------------------------------------------------
// 手書きの読み取りの訂正（AIが読み間違えた文字を、生徒・講師が直す）
// ---------------------------------------------------------------------------

// hasPreviousState: 回答前の習熟度を記録してある回答か（この機能より前の回答は false）
export function getOralExamAttempt(id: string): { attempt: OralExamAttempt; previousMastery: OralExamMastery | null; hasPreviousState: boolean } | null {
  const row = db.prepare("SELECT * FROM oral_exam_attempts WHERE id = ?").get(id) as
    | OralExamAttemptRow
    | undefined;
  if (!row) return null;
  return {
    attempt: attemptRowToRecord(row),
    previousMastery: row.prev_mastery_json ? (JSON.parse(row.prev_mastery_json) as OralExamMastery | null) : null,
    hasPreviousState: row.prev_mastery_json !== null,
  };
}

// 訂正した文字で採点し直した結果を保存する。AIの最初の読み取り(ai_transcription)は残す。
export function applyAttemptCorrection(
  id: string,
  correction: Pick<OralExamAttempt, "answerText" | "isCorrect" | "evaluation" | "strengths" | "improvements" | "masteryLevel" | "feedbackSource">,
): void {
  db.prepare(
    `UPDATE oral_exam_attempts
     SET answer_text = ?, transcription_corrected = 1, is_correct = ?, evaluation = ?,
         strengths_json = ?, improvements_json = ?, mastery_level = ?, feedback_source = ?
     WHERE id = ?`,
  ).run(
    correction.answerText,
    correction.isCorrect ? 1 : 0,
    correction.evaluation,
    JSON.stringify(correction.strengths),
    JSON.stringify(correction.improvements),
    correction.masteryLevel,
    correction.feedbackSource,
    id,
  );
}

// 採点が変わったぶん、セッションの正解数を直す
export function adjustSessionCorrectCount(sessionId: string, delta: number): void {
  if (delta === 0) return;
  db.prepare("UPDATE oral_exam_sessions SET correct_count = MAX(0, correct_count + ?) WHERE id = ?").run(delta, sessionId);
}

// この生徒の手書きについて、直近で直された読み間違い（AIの読み → 本人の訂正）。
// 次回以降、同じ生徒の字を読むときの手がかりとしてAIに渡す。
export function getRecentTranscriptionCorrections(
  studentId: string,
  limit = 8,
): { aiRead: string; corrected: string }[] {
  const rows = db
    .prepare(
      `SELECT ai_transcription, answer_text FROM oral_exam_attempts
       WHERE student_id = ? AND transcription_corrected = 1 AND ai_transcription != '' AND ai_transcription != answer_text
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(studentId, limit) as { ai_transcription: string; answer_text: string }[];
  return rows.map((row) => ({ aiRead: row.ai_transcription.slice(0, 120), corrected: row.answer_text.slice(0, 120) }));
}

export interface HandwritingReadingStats {
  total: number;
  corrected: number;
}

// 手書き回答のうち、AIの読み取りが直された割合。読み取り精度の目安になる。
export function getHandwritingReadingStats(studentId?: string): HandwritingReadingStats {
  const row = (studentId
    ? db
        .prepare(
          "SELECT COUNT(*) AS total, COALESCE(SUM(transcription_corrected), 0) AS corrected FROM oral_exam_attempts WHERE input_mode = 'handwriting' AND student_id = ?",
        )
        .get(studentId)
    : db
        .prepare(
          "SELECT COUNT(*) AS total, COALESCE(SUM(transcription_corrected), 0) AS corrected FROM oral_exam_attempts WHERE input_mode = 'handwriting'",
        )
        .get()) as { total: number; corrected: number };
  return { total: row.total, corrected: row.corrected };
}

// 講師用「今日の口頭試問」（今日＝日本時間の今日に答えられた回答の集計）

export interface TodayStudentResult {
  studentId: string;
  total: number;
  correct: number;
  avgResponseTimeMs: number;
  lastAt: string;
  dailyTestCount: number;
  handwritingCorrected: number;
  bookTitles: string[];
  // 間違えた問題（新しい順）
  missed: { id: string; bookTitle: string; prompt: string; answerText: string }[];
}

interface TodayRow {
  id: string;
  student_id: string;
  book_title: string;
  question_prompt: string;
  answer_text: string;
  is_correct: number;
  response_time_ms: number;
  created_at: string;
  transcription_corrected: number;
  is_daily: number;
}

export function getTodayOralExamResults(now: Date = new Date()): TodayStudentResult[] {
  const startUtc = new Date(`${jstDay(now)}T00:00:00+09:00`).toISOString();
  const rows = db
    .prepare(
      `SELECT a.id, a.student_id, a.book_title, a.question_prompt, a.answer_text, a.is_correct,
              a.response_time_ms, a.created_at, a.transcription_corrected,
              CASE WHEN s.kind = 'daily' THEN 1 ELSE 0 END AS is_daily
       FROM oral_exam_attempts a
       LEFT JOIN oral_exam_sessions s ON s.id = a.session_id
       WHERE a.created_at >= ?
       ORDER BY a.created_at DESC`,
    )
    .all(startUtc) as unknown as TodayRow[];

  const byStudent = new Map<string, TodayStudentResult & { timeSum: number }>();
  for (const row of rows) {
    let entry = byStudent.get(row.student_id);
    if (!entry) {
      entry = {
        studentId: row.student_id,
        total: 0,
        correct: 0,
        avgResponseTimeMs: 0,
        timeSum: 0,
        lastAt: row.created_at,
        dailyTestCount: 0,
        handwritingCorrected: 0,
        bookTitles: [],
        missed: [],
      };
      byStudent.set(row.student_id, entry);
    }
    entry.total += 1;
    entry.timeSum += row.response_time_ms;
    if (row.is_correct === 1) {
      entry.correct += 1;
    } else {
      entry.missed.push({
        id: row.id,
        bookTitle: row.book_title,
        prompt: row.question_prompt,
        answerText: row.answer_text,
      });
    }
    if (row.is_daily === 1) entry.dailyTestCount += 1;
    entry.handwritingCorrected += row.transcription_corrected;
    if (row.book_title && !entry.bookTitles.includes(row.book_title)) entry.bookTitles.push(row.book_title);
  }

  return [...byStudent.values()]
    .map(({ timeSum, ...entry }) => ({ ...entry, avgResponseTimeMs: timeSum / entry.total }))
    .sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}


// ---- データ分析（口頭試問20回ごとの自動分析） ----

// 後から分析できるよう、回答時点の文脈（教科・問題の種類・出題元・模範解答・回答前の習熟度）も毎回残す。
ensureColumn("oral_exam_attempts", "subject", "subject TEXT NOT NULL DEFAULT ''");
ensureColumn("oral_exam_attempts", "question_kind", "question_kind TEXT NOT NULL DEFAULT ''");
ensureColumn("oral_exam_attempts", "session_kind", "session_kind TEXT NOT NULL DEFAULT ''");
ensureColumn("oral_exam_attempts", "model_answer", "model_answer TEXT NOT NULL DEFAULT ''");
ensureColumn("oral_exam_attempts", "previous_level", "previous_level INTEGER");

export function saveAttemptContext(
  attemptId: string,
  context: {
    subject: string;
    questionKind: string;
    sessionKind: string;
    modelAnswer: string;
    previousLevel: number | null;
  },
): void {
  db.prepare(
    "UPDATE oral_exam_attempts SET subject = ?, question_kind = ?, session_kind = ?, model_answer = ?, previous_level = ? WHERE id = ?",
  ).run(context.subject, context.questionKind, context.sessionKind, context.modelAnswer, context.previousLevel, attemptId);
}

// 分析に使う1回答ぶんの記録。手書き画像のような重い列は含めない。
export interface AnalysisAttempt {
  id: string;
  questionId: string;
  createdAt: string;
  isCorrect: boolean;
  responseTimeMs: number;
  inputMode: OralExamInputMode;
  bookTitle: string;
  subject: string;
  category: string;
  questionKind: string;
  sessionKind: string;
  questionPrompt: string;
  answerText: string;
  improvements: string[];
  transcriptionCorrected: boolean;
  masteryLevel: number;
  previousLevel: number | null;
}

export function getAnalysisAttempts(studentId: string): AnalysisAttempt[] {
  const rows = db
    .prepare(
      `SELECT id, question_id, created_at, is_correct, response_time_ms, input_mode, book_title, subject, category,
              question_kind, session_kind, question_prompt, answer_text, improvements_json, transcription_corrected,
              mastery_level, previous_level
       FROM oral_exam_attempts WHERE student_id = ? ORDER BY created_at ASC`,
    )
    .all(studentId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: row.id as string,
    questionId: row.question_id as string,
    createdAt: row.created_at as string,
    isCorrect: row.is_correct === 1,
    responseTimeMs: row.response_time_ms as number,
    inputMode: row.input_mode as OralExamInputMode,
    bookTitle: row.book_title as string,
    subject: row.subject as string,
    category: row.category as string,
    questionKind: row.question_kind as string,
    sessionKind: row.session_kind as string,
    questionPrompt: row.question_prompt as string,
    answerText: row.answer_text as string,
    improvements: JSON.parse((row.improvements_json as string) || "[]") as string[],
    transcriptionCorrected: row.transcription_corrected === 1,
    masteryLevel: row.mastery_level as number,
    previousLevel: (row.previous_level as number | null) ?? null,
  }));
}

db.exec(`
  CREATE TABLE IF NOT EXISTS oral_exam_analyses (
    id TEXT PRIMARY KEY,
    student_id TEXT NOT NULL,
    attempt_count INTEGER NOT NULL,
    period_from TEXT NOT NULL,
    period_to TEXT NOT NULL,
    stats_json TEXT NOT NULL,
    features_json TEXT NOT NULL,
    analysis_json TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL
  )
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_oral_exam_analyses_student ON oral_exam_analyses(student_id, attempt_count)");

export interface StoredOralExamAnalysis {
  id: string;
  studentId: string;
  attemptCount: number;
  periodFrom: string;
  periodTo: string;
  statsJson: string;
  featuresJson: string;
  analysisJson: string;
  source: "claude" | "rule";
  createdAt: string;
}

function toStoredAnalysis(row: Record<string, unknown>): StoredOralExamAnalysis {
  return {
    id: row.id as string,
    studentId: row.student_id as string,
    attemptCount: row.attempt_count as number,
    periodFrom: row.period_from as string,
    periodTo: row.period_to as string,
    statsJson: row.stats_json as string,
    featuresJson: row.features_json as string,
    analysisJson: row.analysis_json as string,
    source: row.source as "claude" | "rule",
    createdAt: row.created_at as string,
  };
}

export function getOralExamAnalyses(studentId: string): StoredOralExamAnalysis[] {
  const rows = db
    .prepare("SELECT * FROM oral_exam_analyses WHERE student_id = ? ORDER BY attempt_count DESC")
    .all(studentId) as Array<Record<string, unknown>>;
  return rows.map(toStoredAnalysis);
}

export function getLatestOralExamAnalysisMap(): Map<string, StoredOralExamAnalysis> {
  const rows = db
    .prepare(
      `SELECT a.* FROM oral_exam_analyses a
       WHERE a.attempt_count = (SELECT MAX(attempt_count) FROM oral_exam_analyses WHERE student_id = a.student_id)`,
    )
    .all() as Array<Record<string, unknown>>;
  return new Map(rows.map((row) => [row.student_id as string, toStoredAnalysis(row)]));
}

export function insertOralExamAnalysis(input: Omit<StoredOralExamAnalysis, "id" | "createdAt">): void {
  db.prepare(
    `INSERT INTO oral_exam_analyses
       (id, student_id, attempt_count, period_from, period_to, stats_json, features_json, analysis_json, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    input.studentId,
    input.attemptCount,
    input.periodFrom,
    input.periodTo,
    input.statsJson,
    input.featuresJson,
    input.analysisJson,
    input.source,
    new Date().toISOString(),
  );
}

export function getAttemptTotals(): Map<string, number> {
  const rows = db
    .prepare("SELECT student_id, COUNT(*) AS n FROM oral_exam_attempts GROUP BY student_id")
    .all() as Array<{ student_id: string; n: number }>;
  return new Map(rows.map((row) => [row.student_id, row.n]));
}

export function getOralExamAttemptCountSince(studentId: string, sinceIso: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM oral_exam_attempts WHERE student_id = ? AND created_at >= ?")
    .get(studentId, sinceIso) as { n: number };
  return row.n;
}

// 1日1回、DBの一貫したコピーを DATA_DIR/backups に残し、新しい7日分だけ保つ。
// VACUUM INTO は動いているDBを止めずに読み取りだけで書き出すので、小さなDBでは軽い。
// 同じディスク内のコピーなので、誤操作やデータ破損への備え（ディスク自体の故障には効かない）。
const BACKUP_KEEP = 7;
const BACKUP_MIN_INTERVAL_MS = 20 * 60 * 60 * 1000;

export function backupDatabaseIfDue(): string | null {
  const dir = path.join(DATA_DIR, "backups");
  fs.mkdirSync(dir, { recursive: true });
  const files = fs
    .readdirSync(dir)
    .filter((name) => /^app-\d{8}-\d{6}\.db$/.test(name))
    .sort();
  const latest = files[files.length - 1];
  if (latest && Date.now() - fs.statSync(path.join(dir, latest)).mtimeMs < BACKUP_MIN_INTERVAL_MS) {
    return null;
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const target = path.join(dir, `app-${stamp}.db`);
  // 容量を先に空けてから書き出す（今回の1件を足して BACKUP_KEEP 件になる）。
  for (const old of files.slice(0, -(BACKUP_KEEP - 1))) {
    fs.rmSync(path.join(dir, old), { force: true });
  }
  try {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  } catch (error) {
    // 途中で失敗した壊れた控えは、容量を使うだけなので残さない。
    fs.rmSync(target, { force: true });
    throw error;
  }
  return target;
}
