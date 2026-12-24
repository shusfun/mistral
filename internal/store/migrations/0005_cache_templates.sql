-- 变更类型: 派生索引表新增(expand)
-- 权威来源: model_cache_norm(规范化原文派生索引，关联 model_cache 的 (base_k, scope) 与 block_id)、cache_templates(可信来源模板索引，当前支持 cloud 与 pack，预留 curated，关联 block_id；本地模型译文永不写入)
-- 查询方式:
--   model_cache_norm: 按主键 (norm_k, scope) 命中指定路由；按 idx_model_cache_norm_key_time (norm_k, created_at DESC) 跨 scope 兜底取最新；按 idx_model_cache_norm_block 随 model_blocks 同步淘汰；按 idx_model_cache_norm_scope 按路由清理
--   cache_templates: 按主键 (tpl_k, scope) 命中指定路由或启用词库包；按 idx_cache_templates_key_time (tpl_k, created_at DESC) 跨 scope 兜底取最新；按 idx_cache_templates_block 随 model_blocks 同步淘汰；按 idx_cache_templates_scope 按路由/词库包清理
-- 保留期限: 模型规范化与模板索引与对应 model_cache / model_blocks 同生命周期，受现有模型缓存字节配额约束并随原块在同一事务内淘汰；词库包模板随词库包激活、回滚与删除同步维护；空闲零写入
-- 旧数据: 既有 model_cache 行不强制启动回填（随新写入增量建立，避免升级时写盘风暴）；既有本地模型缓存永不进入 cache_templates
-- 关联决策: docs/decisions/0009-翻译存储领域模型与跨网站缓存规则.md, docs/decisions/0010-多渠道大模型路由与客户端接入.md, docs/decisions/0016-云端优先缓存质量档兜底与安全模板匹配.md

CREATE TABLE model_cache_norm (
    norm_k     BLOB NOT NULL,
    scope      TEXT NOT NULL,
    base_k     BLOB NOT NULL,
    channel    TEXT NOT NULL,
    block_id   TEXT NOT NULL,
    slot       INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (norm_k, scope)
) WITHOUT ROWID;

CREATE INDEX idx_model_cache_norm_key_time ON model_cache_norm (norm_k, created_at DESC);
CREATE INDEX idx_model_cache_norm_block ON model_cache_norm (block_id);
CREATE INDEX idx_model_cache_norm_scope ON model_cache_norm (scope);

CREATE TABLE cache_templates (
    tpl_k      BLOB NOT NULL,
    scope      TEXT NOT NULL,
    source_k   BLOB NOT NULL,
    channel    TEXT NOT NULL,
    trust      TEXT NOT NULL,
    block_id   TEXT NOT NULL,
    slot       INTEGER NOT NULL,
    trans_tpl  TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (tpl_k, scope)
) WITHOUT ROWID;

CREATE INDEX idx_cache_templates_key_time ON cache_templates (tpl_k, created_at DESC);
CREATE INDEX idx_cache_templates_block ON cache_templates (block_id);
CREATE INDEX idx_cache_templates_scope ON cache_templates (scope);
