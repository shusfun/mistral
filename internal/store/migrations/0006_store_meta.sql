-- 变更类型: 新事实(expand)
-- 权威来源: store_meta(一次性数据修复与存储级元数据键值表，例如云端坏缓存清理版本标记)
-- 查询方式: 按主键 key 单行读写
-- 保留期限: 永久保存少量元数据标记（预期 < 16 行）
-- 旧数据: 新增独立表，不影响既有表与历史数据
-- 关联决策: docs/decisions/0009-翻译存储领域模型与跨网站缓存规则.md

CREATE TABLE store_meta (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;
