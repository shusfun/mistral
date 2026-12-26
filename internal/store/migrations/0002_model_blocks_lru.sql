-- 变更类型: 字段与索引新增(expand)
-- 权威来源: model_blocks.used_seq(近似LRU访问序号，与seq同源单调递增，随pending刷盘批量写回)
-- 查询方式: 按 model_blocks(used_seq ASC) 依最近访问顺序淘汰超配额模型缓存块(idx_model_blocks_used_seq)
-- 保留期限: 随 model_blocks 行生命周期管理，受可配置字节配额(默认512MiB)约束按近似LRU淘汰
-- 旧数据: 现有 model_blocks 行初始化 used_seq = seq，保持原有淘汰相对顺序
-- 关联决策: docs/decisions/0009-翻译存储领域模型与跨网站缓存规则.md, docs/decisions/0010-多渠道大模型路由与客户端接入.md

ALTER TABLE model_blocks ADD COLUMN used_seq INTEGER NOT NULL DEFAULT 0;
UPDATE model_blocks SET used_seq = seq;
CREATE INDEX idx_model_blocks_used_seq ON model_blocks (used_seq ASC);
