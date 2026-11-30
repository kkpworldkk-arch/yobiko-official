// データ保存先（本番は容量1GBの永続ディスク）が、DBの控えで満杯にならないようにする。
import fs from "node:fs";
import path from "node:path";

// 問題データの取り込みのたびに作られる app.db.bak-<日時> は、直近のこの数だけ残す。
const IMPORT_BACKUP_KEEP = 2;
const IMPORT_BACKUP_PATTERN = /^app\.db\.bak-\d{14}$/;

/** 古い取り込み前の控えを削除し、削除したファイル名を返す。手で名前を付けた控えには触れない。 */
export function pruneImportBackups(dataDir: string, keep = IMPORT_BACKUP_KEEP): string[] {
  const old = fs
    .readdirSync(dataDir)
    .filter((name) => IMPORT_BACKUP_PATTERN.test(name))
    .sort()
    .slice(0, -keep);
  for (const name of old) fs.rmSync(path.join(dataDir, name), { force: true });
  return old;
}
