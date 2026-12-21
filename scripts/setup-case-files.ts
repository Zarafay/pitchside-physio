import { pool } from "../apps/api/src/db.ts";
import { ensureCaseFileBucket } from "../apps/api/src/case-file-storage.ts";
try {
  await pool.query("select 1");
  await ensureCaseFileBucket();
  console.log("Private local case-evidence bucket verified.");
} finally {
  await pool.end();
}
