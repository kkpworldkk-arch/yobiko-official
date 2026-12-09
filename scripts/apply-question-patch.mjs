// 問題の直しを、参考書名・種類・例題番号・小問の「名前」で探して反映する。
// ID に頼らないので、手元DBと本番DBで ID が違っていても同じファイルで反映できる。
// 使い方: node scripts/apply-question-patch.mjs <修正.patch.json> [--dry-run]
//
// 修正ファイルの形:
//   { "book": "参考書名",   （複数冊をまとめるときは、この形の配列でもよい）
//     "items": [ { "type": "数学I", "number": 22, "category": "章・例題名（任意）", "fresh": false,
//                  "rows": [ { "sub": "(1)", "prompt": "...", "answer": "...", "speech": "...", "grading": {...} } ] } ] }
// - 同じ小問（sub が同じ行）は、ID を残したまま中身を書き換える（習熟度・回答履歴が残る）。
// - 見つからない小問は新しい行として追加する。
// - "fresh": true のときは、その例題の既存の行をすべて非表示にして、新しい行を追加する（中身がまるごと違っていた例題用）。
// - 行に prompt を書かず "figures" だけ書くと、図の付け直しだけを行う。
// - 行に "figures": ["yellow-chart/ma-082-0.png"] と書くと、その小問の図を差し替える（図の画像は取り込み済みであること）。書かない項目（speech・grading・figures）は元のまま。
// - 並び順は、出題側が（種類・番号・小問）で並べ直すので、order_index は末尾でよい。
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import crypto from "node:crypto";

const args = process.argv.slice(2);
const patchPath = args.find((arg) => !arg.startsWith("--"));
const dryRun = args.includes("--dry-run");
if (!patchPath) throw new Error("修正ファイル（.patch.json）のパスを指定してください。");

const raw = JSON.parse(readFileSync(patchPath, "utf8"));
// 1冊分（オブジェクト）でも、複数冊分（配列）でも受け付ける
const patches = Array.isArray(raw) ? raw : [raw];
for (const patch of patches) {
  if (!patch.book || !Array.isArray(patch.items) || patch.items.length === 0) {
    throw new Error("修正ファイルの形が正しくありません（book と items が必要です）。");
  }
}

const dataDir = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), "data"));
const dbPath = path.join(dataDir, "app.db");
if (!existsSync(dbPath)) throw new Error(`DBがありません: ${dbPath}`);
const db = new DatabaseSync(dbPath);

const bookByTitle = db.prepare("SELECT id FROM oral_exam_books WHERE title = ?");
try { db.exec("ALTER TABLE oral_exam_questions ADD COLUMN figures_json TEXT NOT NULL DEFAULT ''"); } catch (e) { if (!String(e).includes("duplicate column")) throw e; }

const findRows = db.prepare(
  "SELECT id, sub_label, blocked, category, prompt FROM oral_exam_questions WHERE book_id = ? AND problem_type = ? AND problem_number = ? ORDER BY blocked, order_index",
);
const siblingCategory = db.prepare(
  "SELECT category FROM oral_exam_questions WHERE book_id = ? AND problem_type = ? AND problem_number = ? AND blocked = 0 LIMIT 1",
);

// 先に計画だけ作る（書き込まずに件数を確認できるように）
const plan = { update: [], insert: [], hide: [] };
for (const patch of patches) {
const book = bookByTitle.get(patch.book);
if (!book) throw new Error(`参考書が見つかりません: ${patch.book}`);
for (const item of patch.items) {
  if (typeof item.type !== "string" || !Number.isInteger(item.number) || !Array.isArray(item.rows) || item.rows.length === 0) {
    throw new Error(`items の形が正しくありません: ${JSON.stringify(item).slice(0, 120)}`);
  }
  const existing = findRows.all(book.id, item.type, item.number);
  const category = item.category ?? siblingCategory.get(book.id, item.type, item.number)?.category ?? "";
  if (!category) throw new Error(`${item.type} ${item.number}: category が分かりません。item に category を書いてください。`);
  const used = new Set();
  for (const row of item.rows) {
    // fresh のときは、前回この修正で入れた行（小問も文面も同じ）だけを再利用する。何度反映しても重複しないように。
    const target = existing.find((r) => r.sub_label === row.sub && !used.has(r.id) && (!item.fresh || r.prompt === row.prompt));
    if (target) {
      used.add(target.id);
      plan.update.push({ id: target.id, bookId: book.id, item, row, category, label: `${item.type} ${item.number}${row.sub}` });
    } else {
      if (row.prompt === undefined) throw new Error(`${item.type} ${item.number}${row.sub}: 見つからない小問に問題文がありません`);
      plan.insert.push({ bookId: book.id, item, row, category, label: `${item.type} ${item.number}${row.sub}` });
    }
  }
  if (item.fresh) {
    for (const row of existing.filter((r) => !r.blocked && !used.has(r.id))) {
      plan.hide.push({ id: row.id, label: `${item.type} ${item.number}${row.sub_label}` });
    }
  }
}
}

console.log(`参考書: ${patches.map((patch) => patch.book).join(" / ")}`);
console.log(`書き換え ${plan.update.length}小問 / 追加 ${plan.insert.length}小問 / 非表示 ${plan.hide.length}小問`);
for (const p of plan.update) console.log(`  書き換え: ${p.label}`);
for (const p of plan.insert) console.log(`  追加: ${p.label}`);
for (const p of plan.hide) console.log(`  非表示: ${p.label}`);
if (dryRun) {
  console.log("（--dry-run のため書き込みません）");
  process.exit(0);
}

const stamp = new Date().toISOString().replaceAll(/[-:TZ.]/g, "").slice(0, 14);
copyFileSync(dbPath, path.join(dataDir, `app.db.bak-${stamp}`));
console.log(`バックアップ: app.db.bak-${stamp}`);

const now = new Date().toISOString();
const EMPTY_GRADING = { requiredKeywords: [], acceptedVariants: [], misconceptions: [], numericAnswer: "", significantFigures: null };
// 書き換えのときは、修正に書かれていない項目（読み上げ・採点・図）は元のまま残す
const gradingOrNull = (row) => (row.grading ? JSON.stringify(row.grading) : null);
const figuresOrNull = (row) => (Array.isArray(row.figures) ? JSON.stringify(row.figures) : null);
const update = db.prepare(
  `UPDATE oral_exam_questions
   SET prompt = ?, model_answer = ?, speech_text = COALESCE(?, speech_text), grading_json = COALESCE(?, grading_json), figures_json = COALESCE(?, figures_json),
       category = ?, blocked = 0, question_kind = 'solve', reviewed_at = ?
   WHERE id = ?`,
);
const figuresOnly = db.prepare("UPDATE oral_exam_questions SET figures_json = COALESCE(?, figures_json) WHERE id = ?");
const hide = db.prepare("UPDATE oral_exam_questions SET blocked = 1, reviewed_at = ? WHERE id = ?");
const nextIndex = db.prepare("SELECT COALESCE(MAX(order_index), -1) + 1 AS n FROM oral_exam_questions WHERE book_id = ?");
const insert = db.prepare(
  `INSERT INTO oral_exam_questions
     (id, book_id, order_index, problem_number, sub_label, problem_type, category, prompt, model_answer, created_at, reviewed_at, blocked,
      speech_text, grading_json, question_kind, figures_json)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'solve', ?)`,
);

db.exec("BEGIN IMMEDIATE");
try {
  for (const p of plan.hide) hide.run(now, p.id);
  for (const p of plan.update) {
    // prompt を書かない行は「図の付け直しだけ」。問題文・答え・種類などには触れない。
    if (p.row.prompt === undefined) {
      figuresOnly.run(figuresOrNull(p.row), p.id);
      continue;
    }
    update.run(p.row.prompt, p.row.answer, p.row.speech ?? null, gradingOrNull(p.row), figuresOrNull(p.row), p.category, now, p.id);
  }
  for (const p of plan.insert) {
    insert.run(
      crypto.randomUUID(), p.bookId, nextIndex.get(p.bookId).n, p.item.number, p.row.sub, p.item.type, p.category,
      p.row.prompt, p.row.answer, now, now, p.row.speech ?? "", JSON.stringify(p.row.grading ?? EMPTY_GRADING), figuresOrNull(p.row) ?? "",
    );
  }
  db.exec("COMMIT");
  console.log("反映しました。");
} catch (error) {
  db.exec("ROLLBACK");
  throw error;
}
