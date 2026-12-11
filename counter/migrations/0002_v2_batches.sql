-- v2: 批次明细 + 日预算。加法迁移，保留 wishes / total 原表与真实累计值。
CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  amount INTEGER NOT NULL CHECK(amount BETWEEN 1 AND 100),
  hour INTEGER NOT NULL,
  created INTEGER NOT NULL,
  day TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_batches_created ON batches(created);
CREATE INDEX IF NOT EXISTS idx_batches_day ON batches(day);

CREATE TABLE IF NOT EXISTS daily_budget (
  day TEXT PRIMARY KEY,
  wishes INTEGER NOT NULL DEFAULT 0,
  batches INTEGER NOT NULL DEFAULT 0
);

-- 单条 INSERT 触发：累计值增长与日预算记账同时发生，属于同一事务。
CREATE TRIGGER IF NOT EXISTS batches_bump AFTER INSERT ON batches
BEGIN
  UPDATE total SET count = count + NEW.amount WHERE id = 1;
  INSERT INTO daily_budget (day, wishes, batches) VALUES (NEW.day, NEW.amount, 1)
    ON CONFLICT(day) DO UPDATE SET wishes = wishes + NEW.amount, batches = batches + 1;
END;
