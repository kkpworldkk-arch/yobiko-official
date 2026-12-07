import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { getDataDir } from "@/lib/db";
import { pruneImportBackups } from "@/lib/db-backups";
import { getSession } from "@/lib/session";
import { readTarGz } from "@/lib/tar-gz";

export const dynamic = "force-dynamic";

const FIGURE_PATTERN = /^oral-exam-figures\/[\w-]+\/[\w.-]+\.(?:png|jpg|jpeg|webp)$/i;
const TEMPLATE_PATTERN = /^[\w.-]+\.txt$/;
const PATCH_PATTERN = /^[\w.-]+\.patch\.json$/;
const FIGURE_MAP_PATTERN = /^(?![\w.-]*\.patch\.json$)[\w.-]+\.json$/;

// 参考書の問題データ（手入力テンプレート）または図の対応表と、図をまとめた .tar.gz を受け取り、
// 図を DATA_DIR/oral-exam-figures に置いてから、問題の入れ替え（import-manual-book.mjs）か
// 既存の問題への図の付け直し（set-oral-exam-figures.mjs）を行う。
// Render の Shell や wormhole を使わずに、講師がブラウザから本番へ反映するための入口。
export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session || session.role !== "teacher") {
    return NextResponse.json({ error: "権限がありません" }, { status: 403 });
  }

  const form = await request.formData().catch(() => null);
  const file = form?.get("file");
  const bookTitle = String(form?.get("book") ?? "").trim();
  const dryRun = form?.get("dryRun") === "true";
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "ファイルを指定してください" }, { status: 400 });
  }

  let entries;
  try {
    entries = readTarGz(Buffer.from(await file.arrayBuffer()));
  } catch {
    return NextResponse.json({ error: ".tar.gz として読み込めませんでした" }, { status: 400 });
  }
  const figures = entries.filter((entry) => FIGURE_PATTERN.test(entry.name));
  const templates = entries.filter((entry) => TEMPLATE_PATTERN.test(entry.name));
  // 問題データ（.txt）があれば問題を入れ替え、図の対応表（.json）だけなら既存の問題に図を付ける
  const figureMaps = entries.filter((entry) => FIGURE_MAP_PATTERN.test(entry.name));
  // 問題の直し（.patch.json）があれば、参考書の中の指定した問題だけを書き換える
  const patches = entries.filter((entry) => PATCH_PATTERN.test(entry.name));
  const mode =
    patches.length === 1 && templates.length === 0 && figureMaps.length === 0
      ? "patch"
      : templates.length === 1 && patches.length === 0
        ? "template"
        : figureMaps.length === 1 && templates.length === 0 && patches.length === 0
          ? "figures"
          : null;
  if (!mode) {
    return NextResponse.json({ error: "問題データ（.txt）・図の対応表（.json）・問題の直し（.patch.json）のどれか1つだけが入っている必要があります" }, { status: 400 });
  }
  if (mode === "template" && !bookTitle) {
    return NextResponse.json({ error: "参考書を指定してください" }, { status: 400 });
  }
  const source = mode === "template" ? templates[0] : mode === "patch" ? patches[0] : figureMaps[0];

  const scriptName =
    mode === "template" ? "import-manual-book.mjs" : mode === "patch" ? "apply-question-patch.mjs" : "set-oral-exam-figures.mjs";
  const scriptPath = path.join(process.cwd(), "scripts", scriptName);
  if (!existsSync(scriptPath)) {
    return NextResponse.json({ error: `取り込みスクリプトが見つかりません: ${scriptPath}` }, { status: 500 });
  }

  const dataDir = getDataDir();
  // 取り込みのたびにDBの控えが増えるので、前後で古いものを削除する
  pruneImportBackups(dataDir);
  for (const figure of figures) {
    const target = path.join(dataDir, figure.name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, figure.data);
  }
  const sourcePath = path.join(dataDir, "manual-import", source.name);
  await mkdir(path.dirname(sourcePath), { recursive: true });
  await writeFile(sourcePath, source.data);

  const args = [scriptPath, sourcePath, ...(mode === "template" ? ["--book", bookTitle] : []), ...(dryRun ? ["--dry-run"] : [])];
  const result = await new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, DATA_DIR: dataDir } });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("close", (code) => resolve({ code, output }));
    child.on("error", (error) => resolve({ code: 1, output: String(error) }));
  });
  pruneImportBackups(dataDir);
  // node:sqlite の試験機能の警告は結果に関係ないので省く
  const log = result.output
    .split("\n")
    .filter((line) => !/ExperimentalWarning|--trace-warnings/.test(line))
    .join("\n")
    .trim();

  return NextResponse.json(
    { ok: result.code === 0, figures: figures.length, log },
    { status: result.code === 0 ? 200 : 500 },
  );
}
