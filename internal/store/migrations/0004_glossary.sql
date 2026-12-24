-- 变更类型: 新事实(expand) + 统计列扩展(expand)
-- 权威来源: glossary_entries(按目标语言维护的术语译名表), glossary_batches/glossary_changes(每次整理批次及逐条前后快照，支持整批撤销), glossary_curate_state(增量整理游标与当日调用计数), translation_stats_hourly.term_missed(云端术语未采用计数)
-- 查询方式:
--   glossary_entries: 按 (en_norm, target_lang) 唯一查询与去重；按 (target_lang, status) 加载启用词条进内存匹配；按 (source, status) 筛选列表
--   glossary_batches: 按 created_at DESC 列最近100批整理历史
--   glossary_changes: 按 batch_id 读取整批变更明细供撤销
--   glossary_curate_state: 单行主键 id=1 读写游标与日调用数
-- 保留期限: glossary_entries 非驳回词条上限 2000 条（超限拒绝新增），rejected 行按最旧自动裁剪；glossary_batches 仅保留最近 100 批（同步裁剪关联 glossary_changes）；glossary_curate_state 永久单行；term_missed 随小时桶保留 48 小时
-- 旧数据: 预置主人指定的 4 条 manual 词条（contract/lane/envelope/runner → zh-CN）；既有统计行 term_missed 默认 0
-- 关联决策: docs/decisions/0009-翻译存储领域模型与跨网站缓存规则.md, docs/decisions/0014-术语表与云端标识符提示策略.md

CREATE TABLE glossary_entries (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    en                TEXT NOT NULL,
    en_norm           TEXT NOT NULL,
    target_lang       TEXT NOT NULL,
    translation       TEXT NOT NULL DEFAULT '',
    keep_original     INTEGER NOT NULL DEFAULT 0,
    source            TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'active',
    confidence        REAL NOT NULL DEFAULT 1.0,
    examples_json     TEXT NOT NULL DEFAULT '[]',
    inconsistent_json TEXT NOT NULL DEFAULT '[]',
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    UNIQUE (en_norm, target_lang)
);

CREATE INDEX idx_glossary_lang_status ON glossary_entries (target_lang, status);
CREATE INDEX idx_glossary_source ON glossary_entries (source, status);

CREATE TABLE glossary_batches (
    id             TEXT PRIMARY KEY,
    operation_id   TEXT NOT NULL DEFAULT '',
    target_lang    TEXT NOT NULL,
    added_count    INTEGER NOT NULL DEFAULT 0,
    updated_count  INTEGER NOT NULL DEFAULT 0,
    pending_count  INTEGER NOT NULL DEFAULT 0,
    rejected_count INTEGER NOT NULL DEFAULT 0,
    calls_used     INTEGER NOT NULL DEFAULT 0,
    status         TEXT NOT NULL DEFAULT 'done',
    reason         TEXT NOT NULL DEFAULT '',
    created_at     INTEGER NOT NULL,
    undone_at      INTEGER
);

CREATE INDEX idx_glossary_batches_time ON glossary_batches (created_at DESC);

CREATE TABLE glossary_changes (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id    TEXT NOT NULL,
    entry_id    INTEGER NOT NULL,
    en_norm     TEXT NOT NULL,
    target_lang TEXT NOT NULL,
    action      TEXT NOT NULL,
    before_json TEXT,
    after_json  TEXT,
    created_at  INTEGER NOT NULL
);

CREATE INDEX idx_glossary_changes_batch ON glossary_changes (batch_id);

CREATE TABLE glossary_curate_state (
    id                    INTEGER PRIMARY KEY CHECK (id = 1),
    last_cache_created_at INTEGER NOT NULL DEFAULT 0,
    last_run_at           INTEGER NOT NULL DEFAULT 0,
    daily_day             TEXT NOT NULL DEFAULT '',
    daily_calls           INTEGER NOT NULL DEFAULT 0,
    total_runs            INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO glossary_curate_state(id, last_cache_created_at, last_run_at, daily_day, daily_calls, total_runs)
VALUES (1, 0, 0, '', 0, 0);

INSERT OR IGNORE INTO glossary_entries(en, en_norm, target_lang, translation, keep_original, source, status, confidence, examples_json, inconsistent_json, created_at, updated_at)
VALUES
    ('contract', 'contract', 'zh-CN', '契约', 0, 'manual', 'active', 1.0, '[]', '[]', strftime('%s','now') * 1000, strftime('%s','now') * 1000),
    ('lane', 'lane', 'zh-CN', '泳道', 0, 'manual', 'active', 1.0, '[]', '[]', strftime('%s','now') * 1000, strftime('%s','now') * 1000),
    ('envelope', 'envelope', 'zh-CN', '包络', 0, 'manual', 'active', 1.0, '[]', '[]', strftime('%s','now') * 1000, strftime('%s','now') * 1000),
    ('runner', 'runner', 'zh-CN', '运行器', 0, 'manual', 'active', 1.0, '[]', '[]', strftime('%s','now') * 1000, strftime('%s','now') * 1000);

ALTER TABLE translation_stats_hourly ADD COLUMN term_missed INTEGER NOT NULL DEFAULT 0;
