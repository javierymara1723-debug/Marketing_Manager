import type { Pool, RowDataPacket } from "mysql2/promise";

/** One intake mutation per database, including overlapping workers during a deploy.
 * Dedicated connection owns the advisory lock; ordinary repository queries use the pool.
 * Closing a failed connection releases its lock, so a lost response cannot strand it in the pool.
 */
export async function withClipPrepLock<T>(pool: Pick<Pool, "getConnection">, work: () => Promise<T>): Promise<T> {
  const connection = await pool.getConnection();
  let held = false, reusable = false;
  const name = "CONCAT('clip-prep:', LEFT(SHA2(DATABASE(), 256), 40))";
  try {
    const [rows] = await connection.query<RowDataPacket[]>(`SELECT GET_LOCK(${name}, 10) AS acquired`);
    if (Number(rows[0]?.acquired) !== 1) {
      reusable = true;
      throw Object.assign(new Error("Clip Prep is completing another operation. Try again shortly."), { statusCode: 409 });
    }
    held = true;
    return await work();
  } finally {
    if (held) {
      try {
        const [rows] = await connection.query<RowDataPacket[]>(`SELECT RELEASE_LOCK(${name}) AS released`);
        reusable = Number(rows[0]?.released) === 1;
      } catch { reusable = false; }
    }
    if (reusable) connection.release(); else connection.destroy();
  }
}
