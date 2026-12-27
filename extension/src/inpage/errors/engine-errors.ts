import { ACTION_INSTANCES, ACTION_MANAGER, type PageErrorSpec } from "./types";

export const ENGINE_PAGE_ERRORS: Record<string, PageErrorSpec> = {
  engine_connection_failed: {
    zh: "无法连接到本地推理引擎，请在 mistral 查看部署状态。",
    en: "Could not connect to the local inference engine. Check mistral deployments.",
    action: ACTION_INSTANCES,
  },
  engine_missing: {
    zh: "尚未安装本地推理引擎，请在 mistral 下载。",
    en: "Local inference engine is missing. Download it in mistral.",
    action: ACTION_INSTANCES,
  },
  engine_binary_missing: {
    zh: "本地推理引擎可执行文件缺失，请重新安装引擎。",
    en: "Local inference engine binary is missing. Reinstall the engine in mistral.",
    action: ACTION_INSTANCES,
  },
  engine_not_ready: {
    zh: "本地推理引擎尚未就绪，请稍候重试。",
    en: "Local inference engine is not ready yet. Retry shortly.",
    action: ACTION_INSTANCES,
  },
  deployment_busy: {
    zh: "该部署实例正忙，请等待当前任务完成。",
    en: "This deployment is busy. Wait for the current operation to finish.",
    action: ACTION_INSTANCES,
  },
  deployment_id_reserved: {
    zh: "该部署 ID 为保留名称，请换一个名称。",
    en: "This deployment ID is reserved. Choose another name.",
    action: ACTION_INSTANCES,
  },
  invalid_deployment_id: {
    zh: "部署 ID 格式无效，请检查后重试。",
    en: "Invalid deployment ID format.",
    action: ACTION_INSTANCES,
  },
  stop_before_switch: {
    zh: "切换前请先停止正在运行的本地模型实例。",
    en: "Stop the running local model instance before switching.",
    action: ACTION_INSTANCES,
  },
  previous_engine_missing: {
    zh: "没有可回滚的上一版本推理引擎。",
    en: "No previous runtime version is available to roll back to.",
    action: ACTION_INSTANCES,
  },
  previous_model_missing: {
    zh: "没有可回滚的上一版本模型。",
    en: "No previous model version is available to roll back to.",
    action: ACTION_INSTANCES,
  },
  asset_missing: {
    zh: "找不到所需的资产文件，请在 mistral 重新下载。",
    en: "Required asset file is missing. Download it again in mistral.",
    action: ACTION_INSTANCES,
  },
  asset_signature_invalid: {
    zh: "下载文件签名校验未通过，已停止安装。",
    en: "Asset signature verification failed. Installation aborted.",
    action: ACTION_MANAGER,
  },
  asset_signature_missing: {
    zh: "这个引擎的发布包缺少签名，暂时不能在线安装；已经安装的引擎不受影响。",
    en: "This engine release package is missing a signature and cannot be installed online yet. Already installed engines are unaffected.",
    action: ACTION_MANAGER,
  },
  official_digest_missing: {
    zh: "缺少官方完整性摘要，无法安全安装该文件。",
    en: "Official integrity digest is missing; cannot install safely.",
    action: ACTION_MANAGER,
  },
  manifest_invalid: {
    zh: "更新或资产清单格式无效，请稍后重试。",
    en: "Asset or update manifest is invalid. Retry later.",
    action: ACTION_MANAGER,
  },
  supplement_repository_required: {
    zh: "需要配置签名补充构建仓库地址。",
    en: "A signed supplement repository is required.",
    action: ACTION_MANAGER,
  },
  download_connection_failed: {
    zh: "下载连接中断，请检查网络或镜像设置后重试。",
    en: "Download connection failed. Check your network or mirror settings.",
    action: ACTION_MANAGER,
  },
  installation_in_progress: {
    zh: "已有安装任务正在运行，请等待完成。",
    en: "An installation is already in progress. Wait for it to finish.",
    action: ACTION_MANAGER,
  },
  task_in_progress: {
    zh: "已有后台任务正在运行，请等待完成后重试。",
    en: "Another background task is already running. Retry after it finishes.",
    action: ACTION_MANAGER,
  },
  operation_failed: {
    zh: "后台任务未能完成，请重试。",
    en: "Background task failed. Please retry.",
    action: ACTION_MANAGER,
  },
  invalid_asset: {
    zh: "所选资产无效，请刷新列表后重试。",
    en: "Invalid asset selection. Refresh the list and retry.",
    action: ACTION_INSTANCES,
  },
  invalid_backend: {
    zh: "不支持指定的硬件加速后端。",
    en: "Unsupported acceleration backend.",
    action: ACTION_INSTANCES,
  },
  backend_invalid: {
    zh: "不支持指定的硬件加速后端。",
    en: "Unsupported acceleration backend.",
    action: ACTION_INSTANCES,
  },
  invalid_kind: {
    zh: "不支持的资产或任务类型。",
    en: "Unsupported asset or task type.",
    action: ACTION_MANAGER,
  },
  invalid_language: {
    zh: "不支持的界面或目标语言代码。",
    en: "Unsupported language code.",
    action: ACTION_MANAGER,
  },
  invalid_theme: {
    zh: "不支持的主题设置。",
    en: "Unsupported theme setting.",
    action: ACTION_MANAGER,
  },
  invalid_idle_minutes: {
    zh: "空闲自动卸载时间无效。",
    en: "Invalid idle unload timeout value.",
    action: ACTION_MANAGER,
  },
  invalid_mirror: {
    zh: "镜像地址格式无效，请检查后重试。",
    en: "Invalid mirror URL format.",
    action: ACTION_MANAGER,
  },
  invalid_repository: {
    zh: "仓库名称或地址无效。",
    en: "Invalid repository identifier or URL.",
    action: ACTION_MANAGER,
  },
  invalid_tuning: {
    zh: "推理参数配置无效，请检查数值范围。",
    en: "Invalid inference tuning parameters.",
    action: ACTION_INSTANCES,
  },
  invalid_isq: {
    zh: "不支持的量化档位（ISQ）设置。",
    en: "Unsupported ISQ quantization setting.",
    action: ACTION_INSTANCES,
  },
  invalid_kv_cache: {
    zh: "不支持的 KV 缓存类型。",
    en: "Unsupported KV cache setting.",
    action: ACTION_INSTANCES,
  },
  paged_attention_memory_unsupported: {
    zh: "当前后端不支持 PagedAttention 显存参数。",
    en: "PagedAttention memory settings are not supported on this backend.",
    action: ACTION_INSTANCES,
  },
  model_unknown: {
    zh: "找不到指定的模型，请刷新列表。",
    en: "Model not found. Refresh the list.",
    action: ACTION_INSTANCES,
  },
  model_in_use: {
    zh: "该模型正被部署使用，请先停止或删除相关部署。",
    en: "This model is in use by a deployment. Stop or remove it first.",
    action: ACTION_INSTANCES,
  },
  model_files_missing: {
    zh: "模型目录缺少必要文件，请重新下载或导入。",
    en: "Required model files are missing. Re-download or re-import.",
    action: ACTION_INSTANCES,
  },
  model_weights_missing: {
    zh: "找不到模型权重文件，请检查目录。",
    en: "Model weight files are missing. Check the directory.",
    action: ACTION_INSTANCES,
  },
  model_support_files_missing: {
    zh: "缺少分词器或配置文件等模型附属文件。",
    en: "Tokenizer or config files required by the model are missing.",
    action: ACTION_INSTANCES,
  },
  model_format_unsupported: {
    zh: "不支持该模型文件格式。",
    en: "Unsupported model file format.",
    action: ACTION_INSTANCES,
  },
  model_index_invalid: {
    zh: "模型分片索引文件无效或已损坏。",
    en: "Model shard index file is invalid or corrupted.",
    action: ACTION_INSTANCES,
  },
  model_symlink_unsupported: {
    zh: "模型导入不支持符号链接，请使用实际文件。",
    en: "Symbolic links are not supported during model import.",
    action: ACTION_INSTANCES,
  },
  invalid_model_path: {
    zh: "模型路径无效，请检查目录是否存在。",
    en: "Invalid model path. Verify the directory exists.",
    action: ACTION_INSTANCES,
  },
  directory_missing: {
    zh: "找不到指定的目录。",
    en: "Specified directory does not exist.",
    action: ACTION_MANAGER,
  },
  process_supervision_failed: {
    zh: "本地推理进程托管异常，请在 mistral 查看日志。",
    en: "Local engine process supervision failed. Check logs in mistral.",
    action: ACTION_INSTANCES,
  },
};
