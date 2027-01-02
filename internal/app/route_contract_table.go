package app

import "net/http"

func coreRouteDefinitions() []coreRouteDef {
	return []coreRouteDef{
		// Public health check and UI ticket exchange.
		{httpMethod: http.MethodGet, muxPath: "/healthz", public: true, handler: func(a *App) http.HandlerFunc { return a.health }},
		{httpMethod: http.MethodGet, muxPath: uiAuthExchangePath, public: true, handler: func(a *App) http.HandlerFunc { return a.exchangeUITicket }},
		{httpMethod: http.MethodGet, muxPath: "/favicon.ico", public: true, handler: func(a *App) http.HandlerFunc {
			return func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/ui-events", handler: func(a *App) http.HandlerFunc { return a.uiEvents }},

		// Read endpoints (sidecar local_read)
		{httpMethod: http.MethodGet, muxPath: "/api/v1/status", handler: func(a *App) http.HandlerFunc { return a.status }, sidecar: &sidecarMeta{
			method: "mistral.status", specialStatus: true,
			title: "读取服务与管理状态", consequence: "查询本机推理服务健康度、配置快照与扩展目录，不修改数据。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/overview/live", handler: func(a *App) http.HandlerFunc { return a.overviewLiveHandler }, sidecar: &sidecarMeta{
			method: "mistral.live",
			title: "读取实时翻译指标", consequence: "查询最近翻译段、路由健康与缓存命中快照，不修改数据。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/stats", handler: func(a *App) http.HandlerFunc { return a.statsHandler }, sidecar: &sidecarMeta{
			method: "mistral.stats", queryKeys: []string{"window"},
			title: "读取使用统计", consequence: "按时间窗口读取本机翻译吞吐与渠道统计，不外发数据。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/capabilities", handler: func(a *App) http.HandlerFunc { return a.capabilities }, sidecar: &sidecarMeta{
			method: "mistral.capabilities", queryKeys: []string{"backend"},
			title: "读取引擎能力", consequence: "查询当前推理后端支持的调优参数清单。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/capabilities", handler: func(a *App) http.HandlerFunc { return a.capabilities }},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/devices", handler: func(a *App) http.HandlerFunc { return a.devices }, sidecar: &sidecarMeta{
			method: "mistral.devices",
			title: "读取硬件设备信息", consequence: "读取本机 CPU、内存与 GPU 设备检测结果。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/channels", handler: func(a *App) http.HandlerFunc { return a.channelsListHandler }, sidecar: &sidecarMeta{
			method: "mistral.channels.list",
			title: "读取渠道列表", consequence: "读取已配置的翻译渠道脱敏信息与路由顺序（不含明文密钥）。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/models", handler: func(a *App) http.HandlerFunc {
			return func(w http.ResponseWriter, _ *http.Request) {
				writeJSON(w, 200, map[string]any{"models": a.installedSnapshot(), "deployments": a.deploymentViews()})
			}
		}, sidecar: &sidecarMeta{
			method: "mistral.models.list",
			title: "读取模型与部署列表", consequence: "查询本机已安装模型与实例部署配置。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/assets", handler: func(a *App) http.HandlerFunc { return a.assetList }, sidecar: &sidecarMeta{
			method: "mistral.assets.list", queryKeys: []string{"backend", "repository", "refresh"}, timeout: ProbeSidecarTimeout,
			title: "查询可用资产列表", consequence: "读取可用引擎与模型资产清单。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/catalog", handler: func(a *App) http.HandlerFunc { return a.catalogList }, sidecar: &sidecarMeta{
			method: "mistral.catalog.get",
			title: "读取内置目录", consequence: "读取预置本地模型与组件目录。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/recommend", handler: func(a *App) http.HandlerFunc { return a.recommend }, sidecar: &sidecarMeta{
			method: "mistral.recommend.get", queryKeys: []string{"model", "version"},
			title: "获取硬件推荐配置", consequence: "根据本机硬件计算模型推理推荐参数。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/deployments/logs", handler: func(a *App) http.HandlerFunc { return a.deploymentLogs }, sidecar: &sidecarMeta{
			method: "mistral.deployments.logs", queryKeys: []string{"id"},
			title: "读取部署日志", consequence: "读取指定本地模型实例的运行输出日志。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/glossary", handler: func(a *App) http.HandlerFunc { return a.glossaryListHandler }, sidecar: &sidecarMeta{
			method: "mistral.glossary.list", queryKeys: []string{"target_lang"},
			title: "读取术语表", consequence: "按目标语言读取本机术语词条、保护词与整理配置。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/packs", handler: func(a *App) http.HandlerFunc { return a.packsListHandler }, sidecar: &sidecarMeta{
			method: "mistral.packs.list",
			title: "读取词库包列表", consequence: "查询本机已导入的术语词库包及启用状态。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/revisions", handler: func(a *App) http.HandlerFunc { return a.revisionsHandler }, sidecar: &sidecarMeta{
			method: "mistral.revisions.list", queryKeys: []string{"limit"},
			title: "读取译文修订记录", consequence: "读取本机保存的人工译文修订条目。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/clients", handler: func(a *App) http.HandlerFunc { return a.adminClientHandler(a.clientAdminList) }, sidecar: &sidecarMeta{
			method: "mistral.clients.list", queryKeys: []string{"status"},
			title: "读取客户端授权列表", consequence: "查询已配对浏览器扩展与其他接入客户端。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/clients/{id}", handler: func(a *App) http.HandlerFunc { return a.adminClientHandler(a.clientAdminGet) }, sidecar: &sidecarMeta{
			method: "mistral.clients.get", pathIDKey: "id",
			title: "读取客户端详情", consequence: "查询单个客户端授权的元信息与最近活动。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/clients/events", handler: func(a *App) http.HandlerFunc { return a.adminClientHandler(a.clientAdminEvents) }, sidecar: &sidecarMeta{
			method: "mistral.clients.events", queryKeys: []string{"limit"},
			title: "读取客户端审计事件", consequence: "读取客户端授权、续期与吊销历史记录。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/clients/policy", handler: func(a *App) http.HandlerFunc { return a.adminClientHandler(a.clientAdminGetPolicy) }, sidecar: &sidecarMeta{
			method: "mistral.clients.policy.get",
			title: "读取客户端过期策略", consequence: "读取默认闲置客户端过期天数策略。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/token", handler: func(a *App) http.HandlerFunc {
			return func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, 200, map[string]string{"token": a.token()}) }
		}, sidecar: &sidecarMeta{
			method: "mistral.token.get",
			title: "读取本机管理员访问令牌", consequence: "读取本机回环接口使用的管理员访问令牌供用户复制；持有该令牌可调用全部管理接口，须每次确认。",
			risk: RiskLocalAction, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/cache/stats", handler: func(a *App) http.HandlerFunc { return a.cacheStatsHandler }, sidecar: &sidecarMeta{
			method: "mistral.cache.stats",
			title: "读取翻译缓存统计", consequence: "读取本机翻译缓存体积、预算与按作用域分布。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/logs", handler: func(a *App) http.HandlerFunc { return a.managerLogs }, sidecar: &sidecarMeta{
			method: "mistral.logs.get",
			title: "读取服务日志", consequence: "读取本机翻译管理服务近期日志。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/diagnostics", handler: func(a *App) http.HandlerFunc {
			return func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Disposition", `attachment; filename="mistral-diagnostics.json"`)
				writeJSON(w, 200, a.exportDiagnostics())
			}
		}, sidecar: &sidecarMeta{
			method: "mistral.diagnostics.get", timeout: ProbeSidecarTimeout,
			title: "导出诊断快照", consequence: "收集脱敏诊断信息用于排查故障，不外发数据。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/storage/temp", handler: func(a *App) http.HandlerFunc { return a.storageTemp }, sidecar: &sidecarMeta{
			method: "mistral.storage.temp",
			title: "读取临时存储占用", consequence: "统计下载缓存与暂存目录占用的磁盘空间。",
			risk: RiskLocalRead, confirmPolicy: PolicyAuto,
		}},

		// Action & egress endpoints
		{httpMethod: http.MethodPost, muxPath: "/api/v1/translate", handler: func(a *App) http.HandlerFunc { return a.translateDesktop }, sidecar: &sidecarMeta{
			method: "mistral.translate", sendBody: true, timeout: LongSidecarTimeout,
			title: "执行文本与图片翻译", consequence: "经本机模型或用户配置的外部翻译渠道翻译所输入文本或图片。",
			risk: RiskEgressRead, confirmPolicy: PolicyOncePerPlugin,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/translate/stream", handler: func(a *App) http.HandlerFunc { return a.translateStream }, sidecar: &sidecarMeta{
			method: "mistral.translate.stream", sendBody: true, stream: true, timeout: LongSidecarTimeout,
			title: "流式翻译文本", consequence: "逐段流式经本机模型或用户配置的外部翻译渠道翻译所输入文本。",
			risk: RiskEgressRead, confirmPolicy: PolicyOncePerPlugin,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/channels/models", handler: func(a *App) http.HandlerFunc { return a.channelsModelsHandler }, sidecar: &sidecarMeta{
			method: "mistral.channels.models", sendBody: true, timeout: ProbeSidecarTimeout,
			title: "拉取渠道模型列表", consequence: "向用户配置的外部渠道地址发起模型列表探测请求。",
			risk: RiskEgressRead, confirmPolicy: PolicyOncePerPlugin,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/channels/test", handler: func(a *App) http.HandlerFunc { return a.channelsTestHandler }, sidecar: &sidecarMeta{
			method: "mistral.channels.test", sendBody: true, timeout: ProbeSidecarTimeout,
			title: "测试渠道连通性", consequence: "向用户配置的外部渠道发起最小翻译连通性探测。",
			risk: RiskEgressRead, confirmPolicy: PolicyOncePerPlugin,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/tasks/cancel", handler: func(a *App) http.HandlerFunc { return a.tasksCancel }, sidecar: &sidecarMeta{
			method: "mistral.tasks.cancel", sendBody: true,
			title: "取消后台任务", consequence: "中止当前正在进行的下载、部署或整理任务。",
			risk: RiskLocalAction, confirmPolicy: PolicyOncePerPlugin,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/berth/prepare-migrate", handler: func(a *App) http.HandlerFunc { return a.prepareMigrateHandler }, sidecar: &sidecarMeta{
			method: "berth.prepare_migrate", sendBody: true, timeout: RuntimeSidecarTimeout,
			title: "准备存储热迁移", consequence: "中止进行中的下载或安装任务，并对 SQLite 数据库执行 WAL checkpoint (TRUNCATE) 以配合宿主增量同步。",
			risk: RiskLocalAction, confirmPolicy: PolicyOncePerPlugin,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/glossary/curate/run", handler: func(a *App) http.HandlerFunc { return a.glossaryCurateRunHandler }, sidecar: &sidecarMeta{
			method: "mistral.glossary.curate.run", sendBody: true, timeout: LongSidecarTimeout,
			title: "立即整理术语", consequence: "调用已配置的大模型渠道分析缓存译文并生成候选术语。",
			risk: RiskEgressRead, confirmPolicy: PolicyOncePerPlugin,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/deployments/prepare", handler: func(a *App) http.HandlerFunc { return a.prepareDeployment }, sidecar: &sidecarMeta{
			method: "mistral.deployments.prepare", sendBody: true, timeout: ProbeSidecarTimeout,
			title: "准备并下载部署资产", consequence: "按配置下载或校验本地模型与引擎资产并准备实例。",
			risk: RiskLocalAction, confirmPolicy: PolicyOncePerPlugin,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/deployments/ui-ticket", handler: func(a *App) http.HandlerFunc { return a.issueUITicket }, sidecar: &sidecarMeta{
			method: "mistral.deployments.ui_ticket", sendBody: true,
			title: "签发引擎 /ui 一次性访问票据", consequence: "为运行中的本地模型实例生成短时一次性票据，供系统浏览器安全打开引擎 /ui。",
			risk: RiskLocalAction, confirmPolicy: PolicyOncePerPlugin,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/assets/install", handler: func(a *App) http.HandlerFunc { return a.installAsset }, sidecar: &sidecarMeta{
			method: "mistral.assets.install", sendBody: true, timeout: ProbeSidecarTimeout,
			title: "安装模型或引擎资产", consequence: "下载并安装指定的本地模型权重或推理引擎版本。",
			risk: RiskLocalAction, confirmPolicy: PolicyOncePerPlugin,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/ocr/install", handler: func(a *App) http.HandlerFunc { return a.ocrInstall }, sidecar: &sidecarMeta{
			method: "mistral.ocr.install", sendBody: true, timeout: ProbeSidecarTimeout,
			title: "安装本地 OCR 组件", consequence: "下载并安装本地图片文字识别组件。",
			risk: RiskLocalAction, confirmPolicy: PolicyOncePerPlugin,
		}},

		// Mutation endpoints
		{httpMethod: http.MethodPost, muxPath: "/api/v1/channels/save", handler: func(a *App) http.HandlerFunc { return a.channelsSaveHandler }, sidecar: &sidecarMeta{
			method: "mistral.channels.save", sendBody: true,
			title: "保存渠道配置", consequence: "新增或更新外部翻译渠道配置与密钥存储。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/channels/delete", handler: func(a *App) http.HandlerFunc { return a.channelsDeleteHandler }, sidecar: &sidecarMeta{
			method: "mistral.channels.delete", sendBody: true,
			title: "删除渠道", consequence: "永久删除指定的翻译渠道配置及其密钥。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/channels/order", handler: func(a *App) http.HandlerFunc { return a.channelsOrderHandler }, sidecar: &sidecarMeta{
			method: "mistral.channels.order", sendBody: true,
			title: "更新渠道路由顺序", consequence: "修改翻译渠道优先级顺序与冷启动快车道策略。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/deployments", handler: func(a *App) http.HandlerFunc { return a.putDeployment }, sidecar: &sidecarMeta{
			method: "mistral.deployments.save", sendBody: true,
			title: "保存实例部署配置", consequence: "创建或修改本地模型部署实例与调优参数。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/deployments/delete", handler: func(a *App) http.HandlerFunc { return a.deleteDeployment }, sidecar: &sidecarMeta{
			method: "mistral.deployments.delete", sendBody: true,
			title: "删除实例部署", consequence: "停止并删除指定的本地模型部署配置。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/deployments/rollback", handler: func(a *App) http.HandlerFunc { return a.rollbackDeployment }, sidecar: &sidecarMeta{
			method: "mistral.deployments.rollback", sendBody: true,
			title: "回滚实例部署", consequence: "将本地模型实例恢复至上一个版本配置。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/models/import", handler: func(a *App) http.HandlerFunc { return a.modelsImportHandler }, sidecar: &sidecarMeta{
			method: "mistral.models.import", sendBody: true, timeout: ProbeSidecarTimeout,
			title: "导入本地模型", consequence: "校验并复制用户选择的本地 GGUF 文件或 safetensors 目录至模型库。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/models/delete", handler: func(a *App) http.HandlerFunc { return a.modelsDelete }, sidecar: &sidecarMeta{
			method: "mistral.models.delete", sendBody: true,
			title: "删除本地模型文件", consequence: "从本机磁盘移除已下载的本地模型权重文件。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/models/rollback", handler: func(a *App) http.HandlerFunc { return a.modelsRollback }, sidecar: &sidecarMeta{
			method: "mistral.models.rollback", sendBody: true,
			title: "回滚默认模型", consequence: "将默认本地模型切换回上一版本。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/glossary/save", handler: func(a *App) http.HandlerFunc { return a.glossarySaveHandler }, sidecar: &sidecarMeta{
			method: "mistral.glossary.save", sendBody: true,
			title: "保存术语词条", consequence: "新增或修改一条术语翻译或保留原文规则。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/glossary/delete", handler: func(a *App) http.HandlerFunc { return a.glossaryDeleteHandler }, sidecar: &sidecarMeta{
			method: "mistral.glossary.delete", sendBody: true,
			title: "删除术语词条", consequence: "永久删除指定的术语表词条。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/glossary/adopt", handler: func(a *App) http.HandlerFunc { return a.glossaryAdoptHandler }, sidecar: &sidecarMeta{
			method: "mistral.glossary.adopt", sendBody: true,
			title: "采纳候选术语", consequence: "将待确认术语标记为生效状态并参与后续翻译。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/glossary/reject", handler: func(a *App) http.HandlerFunc { return a.glossaryRejectHandler }, sidecar: &sidecarMeta{
			method: "mistral.glossary.reject", sendBody: true,
			title: "驳回候选术语", consequence: "驳回待确认术语，避免参与翻译。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/glossary/batch", handler: func(a *App) http.HandlerFunc { return a.glossaryBatchHandler }, sidecar: &sidecarMeta{
			method: "mistral.glossary.batch", sendBody: true,
			title: "批量操作术语", consequence: "对选中的多条术语执行批量采纳、驳回或删除。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/glossary/import", handler: func(a *App) http.HandlerFunc { return a.glossaryImportHandler }, sidecar: &sidecarMeta{
			method: "mistral.glossary.import", sendBody: true,
			title: "导入术语词条", consequence: "将解析后的术语条目批量写入本机术语库。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/glossary/batches/undo", handler: func(a *App) http.HandlerFunc { return a.glossaryBatchUndoHandler }, sidecar: &sidecarMeta{
			method: "mistral.glossary.batches.undo", sendBody: true,
			title: "撤销术语整理批次", consequence: "回滚指定自动整理批次产生的术语变更。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/glossary/curate/config", handler: func(a *App) http.HandlerFunc { return a.glossaryCurateConfigHandler }, sidecar: &sidecarMeta{
			method: "mistral.glossary.curate.config", sendBody: true,
			title: "保存术语整理策略", consequence: "更新自动术语整理的调度周期、渠道与阈值配置。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/packs/import", handler: func(a *App) http.HandlerFunc { return a.packsImportHandler }, sidecar: &sidecarMeta{
			method: "mistral.packs.import", sendBody: true, timeout: LongSidecarTimeout,
			title: "导入词库包", consequence: "从受控暂存路径导入离线术语词库包并写入本机词库。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/packs/configure", handler: func(a *App) http.HandlerFunc { return a.packsConfigureHandler }, sidecar: &sidecarMeta{
			method: "mistral.packs.configure", sendBody: true,
			title: "配置词库包", consequence: "修改指定词库包的启用状态或优先级。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/packs/rollback", handler: func(a *App) http.HandlerFunc { return a.packsActionHandler("rollback") }, sidecar: &sidecarMeta{
			method: "mistral.packs.rollback", sendBody: true,
			title: "回滚词库包版本", consequence: "将词库包恢复至上一个激活版本。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/packs/abort", handler: func(a *App) http.HandlerFunc { return a.packsActionHandler("abort") }, sidecar: &sidecarMeta{
			method: "mistral.packs.abort", sendBody: true,
			title: "中止词库包导入", consequence: "取消正在暂存中的词库包变更。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/packs/delete", handler: func(a *App) http.HandlerFunc { return a.packsActionHandler("delete") }, sidecar: &sidecarMeta{
			method: "mistral.packs.delete", sendBody: true,
			title: "删除词库包", consequence: "从本机移除指定词库包及其数据。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/revisions", handler: func(a *App) http.HandlerFunc { return a.revisionsHandler }, sidecar: &sidecarMeta{
			method: "mistral.revisions.save", sendBody: true,
			title: "保存译文修订", consequence: "写入或覆盖一条高优先级人工译文修订。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/revisions/delete", handler: func(a *App) http.HandlerFunc { return a.revisionsDeleteHandler }, sidecar: &sidecarMeta{
			method: "mistral.revisions.delete", sendBody: true,
			title: "删除译文修订", consequence: "删除单条或清空全部人工译文修订记录。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/extension/pair/approve", handler: func(a *App) http.HandlerFunc { return a.extensionPairApprove }, sidecar: &sidecarMeta{
			method: "mistral.clients.pair.approve", sendBody: true,
			title: "批准客户端配对", consequence: "签发新的受限访问令牌给等待审批的浏览器扩展或客户端。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/extension/pair/reject", handler: func(a *App) http.HandlerFunc { return a.extensionPairReject }, sidecar: &sidecarMeta{
			method: "mistral.clients.pair.reject", sendBody: true,
			title: "拒绝客户端配对", consequence: "拒绝该次客户端配对请求。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPatch, muxPath: "/api/v1/clients/{id}", handler: func(a *App) http.HandlerFunc { return a.adminClientHandler(a.clientAdminPatch) }, sidecar: &sidecarMeta{
			method: "mistral.clients.update", pathIDKey: "id", sendBody: true,
			title: "更新客户端授权", consequence: "修改客户端显示名称或闲置过期策略。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodDelete, muxPath: "/api/v1/clients/{id}", handler: func(a *App) http.HandlerFunc { return a.adminClientHandler(a.clientAdminDelete) }, sidecar: &sidecarMeta{
			method: "mistral.clients.delete", pathIDKey: "id",
			title: "吊销客户端授权", consequence: "立即吊销该客户端的访问令牌。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/clients/revoke", handler: func(a *App) http.HandlerFunc { return a.adminClientHandler(a.clientAdminRevoke) }, sidecar: &sidecarMeta{
			method: "mistral.clients.revoke", sendBody: true,
			title: "批量吊销客户端", consequence: "立即吊销指定的客户端访问令牌。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/clients/prune", handler: func(a *App) http.HandlerFunc { return a.adminClientHandler(a.clientAdminPrune) }, sidecar: &sidecarMeta{
			method: "mistral.clients.prune", sendBody: true,
			title: "清理过期客户端记录", consequence: "移除已结束或过期的历史客户端记录。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPut, muxPath: "/api/v1/clients/policy", handler: func(a *App) http.HandlerFunc { return a.adminClientHandler(a.clientAdminPutPolicy) }, sidecar: &sidecarMeta{
			method: "mistral.clients.policy.set", sendBody: true,
			title: "更新客户端过期策略", consequence: "修改新旧客户端的默认闲置过期天数。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/token/rotate", handler: func(a *App) http.HandlerFunc { return a.tokenRotate }, sidecar: &sidecarMeta{
			method: "mistral.token.rotate", sendBody: true,
			title: "轮换本机访问令牌", consequence: "生成新的本机管理员访问令牌，旧令牌立即失效。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/cache/clear", handler: func(a *App) http.HandlerFunc { return a.cacheClearHandler }, sidecar: &sidecarMeta{
			method: "mistral.cache.clear", sendBody: true,
			title: "清理翻译缓存", consequence: "删除指定作用域或全部本机翻译缓存条目。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/settings", handler: func(a *App) http.HandlerFunc { return a.settings }, sidecar: &sidecarMeta{
			method: "mistral.settings.save", sendBody: true,
			title: "保存全局设置", consequence: "更新翻译、运行时、保护词、缓存预算与镜像等全局设置。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/settings/reset", handler: func(a *App) http.HandlerFunc { return a.settingsReset }, sidecar: &sidecarMeta{
			method: "mistral.settings.reset", sendBody: true,
			title: "重置全局设置", consequence: "将全局设置恢复为插件模式默认值。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/storage/cleanup", handler: func(a *App) http.HandlerFunc { return a.storageCleanup }, sidecar: &sidecarMeta{
			method: "mistral.storage.cleanup", sendBody: true,
			title: "清理临时文件", consequence: "删除下载残留与临时暂存目录以释放磁盘空间。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/usage/clear", handler: func(a *App) http.HandlerFunc { return a.usageClearHandler }, sidecar: &sidecarMeta{
			method: "mistral.usage.clear", sendBody: true,
			title: "清空用量统计", consequence: "重置本地记录的云端与本地翻译调用统计。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/ocr/delete", handler: func(a *App) http.HandlerFunc { return a.ocrDelete }, sidecar: &sidecarMeta{
			method: "mistral.ocr.delete", sendBody: true,
			title: "卸载本地 OCR 组件", consequence: "删除已安装的本地 OCR 模型与运行文件。",
			risk: RiskMutation, confirmPolicy: PolicyAlways,
		}},

		// Direct client/extension and internal SSE endpoints (not exposed via sidecar RPC table)
		{httpMethod: http.MethodGet, muxPath: "/api/v1/events", handler: func(a *App) http.HandlerFunc { return a.events }},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/store/status", handler: func(a *App) http.HandlerFunc { return a.storeStatusHandler }},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/cache/flush", handler: func(a *App) http.HandlerFunc { return a.cacheFlushHandler }},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/revisions/history", handler: func(a *App) http.HandlerFunc { return a.revisionsHistoryHandler }},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/extension/pair/request", public: true, handler: func(a *App) http.HandlerFunc { return a.extensionPairRequest }},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/extension/pair/poll", public: true, handler: func(a *App) http.HandlerFunc { return a.extensionPairPoll }},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/extension/heartbeat", handler: func(a *App) http.HandlerFunc { return a.extensionHeartbeat }},
		{httpMethod: http.MethodGet, muxPath: "/api/v1/ocr/status", handler: func(a *App) http.HandlerFunc { return a.ocrStatus }},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/translate/lookup", handler: func(a *App) http.HandlerFunc { return a.translateLookup }},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/translate/priority", handler: func(a *App) http.HandlerFunc { return a.translatePriority }},
		{httpMethod: http.MethodPost, muxPath: "/api/v1/client/logout", handler: func(a *App) http.HandlerFunc { return a.clientLogoutHandler }},
	}
}
