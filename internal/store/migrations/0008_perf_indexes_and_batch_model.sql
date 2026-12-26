-- 变更类型: 索引与字段新增(expand)
-- 权威来源: model_cache(新增 base_k+created_at DESC 复合索引用于跨 scope 兜底查询); glossary_batches(新增 channel_id/channel_label/model 记录整理/复核/清洗批次当时使用的渠道与模型快照)
-- 查询方式:
--   model_cache: 按 idx_model_cache_key_time (base_k, created_at DESC) 跨 scope 兜底取最新命中
--   glossary_batches: 随 created_at DESC 列表查询一并返回模型快照列
--   注: idx_model_cache_norm_key_time (norm_k, created_at DESC) 与 idx_cache_templates_key_time (tpl_k, created_at DESC) 已由 0005_cache_templates.sql 建立，此处不重复创建
-- 保留期限: 与 model_cache / glossary_batches 同生命周期（glossary_batches 仅保留最近 100 批）
-- 旧数据: 既有 glossary_batches 行新增列默认空字符串 ''（表示历史记录未采集模型快照）
-- 关联决策: docs/decisions/0009-翻译存储领域模型与跨网站缓存规则.md, docs/decisions/0015-术语表与云端标识符提示策略.md, docs/decisions/0016-云端优先缓存质量档兜底与安全模板匹配.md

CREATE INDEX IF NOT EXISTS idx_model_cache_key_time ON model_cache(base_k, created_at DESC);

ALTER TABLE glossary_batches ADD COLUMN channel_id TEXT NOT NULL DEFAULT '';
ALTER TABLE glossary_batches ADD COLUMN channel_label TEXT NOT NULL DEFAULT '';
ALTER TABLE glossary_batches ADD COLUMN model TEXT NOT NULL DEFAULT '';
