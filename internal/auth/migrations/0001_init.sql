-- 变更类型: 新建授权存储表（expand，独立数据库 auth.db）
-- 权威来源: client_grants 为客户端授权状态与策略的唯一权威来源；client_grant_events 为授权审计事件记录；meta 保存全局默认闲置策略（idle_days）
-- 查询方式:
--   token_hash UNIQUE 索引支持 Authenticate O(1) 查表（启动时载入内存哈希索引）
--   idx_client_grants_active_identity 部分唯一索引保证同一 (client_type, lower(client_id)) 至多一条 active 授权
--   idx_client_grants_status_ended 支持 Prune 清理过期已结束记录
--   idx_client_grants_first_auth 支持管理台按首次授权时间倒序列表
-- 保留期限: 已结束授权保留 30 天（ended_at < now-30d 由 Prune 清理）；审计事件最多保留最新 500 条
-- 旧数据: 首次启用由 ImportLegacy 从旧 secrets.json 一次性迁移，标记 migrated=1 并记录 migrated_at
-- 关联决策: docs/decisions/0026-客户端接入生命周期.md

CREATE TABLE IF NOT EXISTS client_grants (
    id                    TEXT PRIMARY KEY,
    client_type           TEXT NOT NULL,
    client_id             TEXT NOT NULL,
    label                 TEXT NOT NULL DEFAULT '',
    display_name          TEXT NOT NULL DEFAULT '',
    client_version        TEXT NOT NULL DEFAULT '',
    token_hash            TEXT NOT NULL UNIQUE,
    token_hint            TEXT NOT NULL DEFAULT '',
    scopes                TEXT NOT NULL DEFAULT '',
    approved_exe          TEXT NOT NULL DEFAULT '',
    approved_signer       TEXT NOT NULL DEFAULT '',
    approved_signer_valid INTEGER NULL,
    approved_parent       TEXT NOT NULL DEFAULT '',
    first_authorized_at   INTEGER NOT NULL,
    last_reauthorized_at  INTEGER NULL,
    reauthorize_count     INTEGER NOT NULL DEFAULT 0,
    last_used_at          INTEGER NULL,
    last_used_exe         TEXT NOT NULL DEFAULT '',
    expires_policy        TEXT NOT NULL,
    status                TEXT NOT NULL,
    ended_at              INTEGER NULL,
    end_reason            TEXT NOT NULL DEFAULT '',
    migrated              INTEGER NOT NULL DEFAULT 0,
    migrated_at           INTEGER NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_client_grants_active_identity
    ON client_grants(client_type, client_id)
    WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_client_grants_status_ended
    ON client_grants(status, ended_at);

CREATE INDEX IF NOT EXISTS idx_client_grants_first_auth
    ON client_grants(first_authorized_at DESC);

CREATE TABLE IF NOT EXISTS client_grant_events (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    at       INTEGER NOT NULL,
    grant_id TEXT NOT NULL,
    kind     TEXT NOT NULL,
    detail   TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
