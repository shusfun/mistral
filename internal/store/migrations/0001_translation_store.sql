-- 变更类型: 新事实
-- 权威来源: blocks(文本分块内容), revisions(用户人工修订及最近20版历史), packs/snapshots/pack_rows(qingyi-pack-v1词库包及版本拉链), model_cache/model_blocks(跨网站本地与云端模型译文缓存), daily_usage(自然日维度本地与云端调用及token计量)
-- 查询方式:
--   revisions: 按主键 (k, revision DESC) 查最新修订或版本历史；按 created_at DESC 列最近修订(idx_revisions_time)；按 block_id 校验块引用(idx_revisions_block)
--   packs / snapshots / pack_rows: 按 packs(enabled, priority DESC) 选启用词库；按 pack_rows 主键 (pack, k, vfrom) 做有效版本区间拉链查询；按 (pack, vto) 回收过期行(idx_pack_rows_expired)；按 block_id 校验块引用(idx_pack_rows_block)
--   model_cache / model_blocks: 按主键 (base_k, scope) 跨网站查指定渠道分区译文；按 model_blocks(seq ASC) 依写入顺序淘汰超配额模型缓存；按 block_id 级联删除与引用检查(idx_model_cache_block)
--   daily_usage: 按主键 (day, bucket_key) 累加并聚合当日及60天用量
-- 保留期限: revisions 每键保留最近20版；packs/snapshots 保留当前与上一就绪快照，暂存中断项通过中止清理；model_cache/model_blocks 受可配置字节配额(默认512MiB)约束按FIFO淘汰；daily_usage 保留最近60个自然日；无引用孤立 blocks 在淘汰与维护时清理
-- 旧数据: 全新管理器数据库基线，不做旧版自动迁移(旧残留缓存由设置页显式清理)
-- 关联决策: docs/decisions/0006-翻译缓存与调度由管理器负责.md, docs/decisions/0009-翻译存储领域模型与跨网站缓存规则.md

CREATE TABLE blocks (
    id        TEXT PRIMARY KEY,
    codec     INTEGER NOT NULL,
    raw_bytes INTEGER NOT NULL,
    data      BLOB NOT NULL
) WITHOUT ROWID;

CREATE TABLE revisions (
    k           BLOB NOT NULL,
    revision    INTEGER NOT NULL,
    source_lang TEXT NOT NULL,
    target_lang TEXT NOT NULL,
    domain      TEXT NOT NULL,
    block_id    TEXT NOT NULL,
    slot        INTEGER NOT NULL,
    created_at  INTEGER NOT NULL,
    trace_id    TEXT NOT NULL,
    PRIMARY KEY (k, revision)
) WITHOUT ROWID;

CREATE INDEX idx_revisions_block ON revisions (block_id);
CREATE INDEX idx_revisions_time ON revisions (created_at DESC);

CREATE TABLE packs (
    id          TEXT PRIMARY KEY,
    active      INTEGER NOT NULL DEFAULT 0,
    previous    INTEGER,
    root        INTEGER NOT NULL DEFAULT 0,
    staging     INTEGER,
    source_lang TEXT NOT NULL,
    target_lang TEXT NOT NULL,
    domain      TEXT NOT NULL,
    enabled     INTEGER NOT NULL DEFAULT 1,
    priority    INTEGER NOT NULL DEFAULT 0,
    source_url  TEXT NOT NULL DEFAULT ''
) WITHOUT ROWID;

CREATE TABLE snapshots (
    pack       TEXT NOT NULL,
    version    INTEGER NOT NULL,
    root       INTEGER NOT NULL,
    parent     INTEGER,
    status     TEXT NOT NULL,
    manifest   TEXT NOT NULL,
    received   INTEGER NOT NULL DEFAULT 0,
    entries    INTEGER NOT NULL DEFAULT 0,
    raw_bytes  INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    trace_id   TEXT NOT NULL,
    PRIMARY KEY (pack, version)
) WITHOUT ROWID;

CREATE INDEX idx_snapshots_status ON snapshots (status, created_at);

CREATE TABLE pack_rows (
    pack     TEXT NOT NULL,
    k        BLOB NOT NULL,
    vfrom    INTEGER NOT NULL,
    vto      INTEGER,
    block_id TEXT,
    slot     INTEGER,
    deleted  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (pack, k, vfrom)
) WITHOUT ROWID;

CREATE INDEX idx_pack_rows_block ON pack_rows (block_id);
CREATE INDEX idx_pack_rows_expired ON pack_rows (pack, vto);

CREATE TABLE model_cache (
    base_k     BLOB NOT NULL,
    scope      TEXT NOT NULL,
    channel    TEXT NOT NULL,
    block_id   TEXT NOT NULL,
    slot       INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (base_k, scope)
) WITHOUT ROWID;

CREATE INDEX idx_model_cache_block ON model_cache (block_id);

CREATE TABLE model_blocks (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    block_id   TEXT UNIQUE NOT NULL,
    channel    TEXT NOT NULL,
    bytes      INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE daily_usage (
    day                TEXT NOT NULL,
    bucket_key         TEXT NOT NULL,
    channel            TEXT NOT NULL,
    requests           INTEGER NOT NULL DEFAULT 0,
    retry_requests     INTEGER NOT NULL DEFAULT 0,
    prompt_tokens      INTEGER NOT NULL DEFAULT 0,
    completion_tokens  INTEGER NOT NULL DEFAULT 0,
    chars              INTEGER NOT NULL DEFAULT 0,
    estimated_requests INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, bucket_key)
) WITHOUT ROWID;
