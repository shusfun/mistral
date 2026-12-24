-- 变更类型: 统计列扩展(expand)
-- 权威来源: translation_stats_hourly.request_count(按小时桶 × 客户端 × 路由 × 模型的上游实际调用次数，与段数分离)
-- 查询方式: 随 LoadHourlyStats 一并按最近48小时桶读取；空闲期零写入
-- 保留期限: 随小时桶保留 48 小时
-- 旧数据: 既有统计行 request_count 默认 0（不回填历史推断值）
-- 关联决策: docs/decisions/0017-云端批量调用合并与逐段校验.md

ALTER TABLE translation_stats_hourly ADD COLUMN request_count INTEGER NOT NULL DEFAULT 0;
