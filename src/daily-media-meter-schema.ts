/** SQL owned here; execution order and conditions stay with the caller. */
export const dailyMediaMeterSchema = {
  createDailyMediaHold:
    "CREATE TABLE IF NOT EXISTS daily_media_hold (operation_id TEXT PRIMARY KEY, day INTEGER NOT NULL, milliunits INTEGER NOT NULL CHECK(milliunits>=0)) STRICT",
};
