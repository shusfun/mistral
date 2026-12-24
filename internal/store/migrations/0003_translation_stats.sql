-- 变更类型: 新事实(expand)
-- 权威来源: translation_stats_hourly(按小时桶 × 客户端 × 路由 × 模型的聚合翻译统计，内存有界合并，定时与退出时写回)
-- 查询方式: 按主键 (hour_unix, client_key, route_id, model) 读取最近48小时桶；写入时按脏小时整桶覆盖并清理过期小时桶
-- 保留期限: 仅保留最近48个整点小时桶，写入时删除更旧行
-- 旧数据: 新增独立表，不影响既有表与历史数据；无历史统计时界面显示空状态，不补0或假数据
-- 关联决策: docs/decisions/0009-翻译存储领域模型与跨网站缓存规则.md, docs/decisions/0010-多渠道大模型路由与客户端接入.md

CREATE TABLE translation_stats_hourly (
    hour_unix      INTEGER NOT NULL,
    client_key     TEXT NOT NULL,
    client_type    TEXT NOT NULL,
    client_id      TEXT NOT NULL,
    route_id       TEXT NOT NULL,
    model          TEXT NOT NULL,
    success_count  INTEGER NOT NULL DEFAULT 0,
    failure_count  INTEGER NOT NULL DEFAULT 0,
    cache_hits     INTEGER NOT NULL DEFAULT 0,
    term_kept      INTEGER NOT NULL DEFAULT 0,
    verbatim_count INTEGER NOT NULL DEFAULT 0,
    fallback_count INTEGER NOT NULL DEFAULT 0,
    chars          INTEGER NOT NULL DEFAULT 0,
    hist_json      TEXT NOT NULL DEFAULT '[]',
    errors_json    TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (hour_unix, client_key, route_id, model)
) WITHOUT ROWID;

CREATE INDEX idx_translation_stats_hour ON translation_stats_hourly (hour_unix);
