import { DatabaseSync } from "node:sqlite";
import type { MediaOperationStorage } from "../../src/media-operation-storage.js";

/**
 * A real node:sqlite database behind the Workers-shaped synchronous SQL
 * capability Darkroom's owners use. It lives in Darkroom so the tests run from
 * the published package as well as from the repository.
 */
export function createNativeSqliteFixture(databasePath = ":memory:") {
  const database = new DatabaseSync(databasePath);
  database.exec("PRAGMA foreign_keys = ON");
  let depth = 0;
  const storage: Pick<MediaOperationStorage, "sql" | "transactionSync"> = {
    sql: {
      exec: (statement, ...bindings) => {
        const prepared = database.prepare(statement);
        const rows = /^\s*(?:SELECT|PRAGMA|WITH)\b/iu.test(statement)
          ? prepared
              .all(
                ...bindings.map((value) =>
                  value instanceof ArrayBuffer ? new Uint8Array(value) : value,
                ),
              )
              .map((row) => ({ ...row }))
          : (prepared.run(
              ...bindings.map((value) =>
                value instanceof ArrayBuffer ? new Uint8Array(value) : value,
              ),
            ),
            []);
        return { toArray: () => rows };
      },
    },
    transactionSync: (body) => {
      // Workers nests transactionSync with savepoints. Watchdog's synchronous
      // projector joins the Media owner's transition in the same commit.
      const savepoint = `fixture_${String(depth++)}`;
      database.exec(`SAVEPOINT ${savepoint}`);
      try {
        const result = body();
        database.exec(`RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (error) {
        database.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        database.exec(`RELEASE SAVEPOINT ${savepoint}`);
        throw error;
      } finally {
        depth--;
      }
    },
  };
  return {
    storage,
    close: () => {
      database.close();
    },
  };
}
