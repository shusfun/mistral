import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkFaultActions,
  requiredFaultActions,
} from "../src/fault-actions";

test("WL-E2A: requiredFaultActions 中文规则覆盖", () => {
  assert.deepEqual(requiredFaultActions("后台任务未能完成，请重试。"), {
    required: ["retry"],
    forbidden: [],
  });

  assert.deepEqual(
    requiredFaultActions(
      "官方下载源没有适合本机的 OCR 安装包，重试不会成功；可到「设置 → 高级」换下载镜像，或在「运行日志」查看详情。",
    ),
    {
      required: ["open-logs", "open-settings-advanced"],
      forbidden: ["retry"],
    },
  );

  assert.deepEqual(
    requiredFaultActions("当前环境无法重试，请查看日志。"),
    {
      required: ["open-logs"],
      forbidden: ["retry"],
    },
  );

  assert.deepEqual(
    requiredFaultActions("OCR 引擎异常退出：可重试、到「设置→高级」换下载镜像，或日志查看。"),
    {
      required: ["retry", "open-logs", "open-settings-advanced"],
      forbidden: [],
    },
  );

  assert.deepEqual(
    requiredFaultActions("请去本地模型处理该实例。"),
    {
      required: ["open-local-models"],
      forbidden: [],
    },
  );

  assert.deepEqual(requiredFaultActions("已保存配置"), {
    required: [],
    forbidden: [],
  });
  assert.deepEqual(requiredFaultActions(""), {
    required: [],
    forbidden: [],
  });
});

test("WL-E2A: requiredFaultActions 英文同义词覆盖", () => {
  assert.deepEqual(requiredFaultActions("Background task failed. Please retry."), {
    required: ["retry"],
    forbidden: [],
  });

  assert.deepEqual(
    requiredFaultActions(
      "The official source has no runtime build for this machine, so retrying will not help. Check Logs or Settings → Advanced.",
    ),
    {
      required: ["open-logs", "open-settings-advanced"],
      forbidden: ["retry"],
    },
  );

  assert.deepEqual(
    requiredFaultActions("Retry won't help here; check the Logs tab."),
    {
      required: ["open-logs"],
      forbidden: ["retry"],
    },
  );

  assert.deepEqual(requiredFaultActions("Cannot retry this task."), {
    required: [],
    forbidden: ["retry"],
  });

  assert.deepEqual(requiredFaultActions("Everything looks normal."), {
    required: [],
    forbidden: [],
  });
});

test("WL-E2A: checkFaultActions 检测缺失与禁止按钮", () => {
  const nonRetryMsg =
    "官方下载源没有适合本机的 OCR 安装包，重试不会成功；可到「设置 → 高级」换下载镜像，或在「运行日志」查看详情。";
  assert.equal(checkFaultActions(nonRetryMsg, ["retry"]).length > 0, true);
  assert.equal(
    checkFaultActions(nonRetryMsg, ["open-settings-advanced"]).length > 0,
    true,
  );
  assert.deepEqual(
    checkFaultActions(nonRetryMsg, ["open-settings-advanced", "open-logs"]),
    [],
  );

  const retryMsg = "后台任务未能完成，请重试。";
  assert.equal(checkFaultActions(retryMsg, []).length > 0, true);
  assert.equal(checkFaultActions(retryMsg, ["open-local-models"]).length > 0, true);
  assert.deepEqual(checkFaultActions(retryMsg, ["retry"]), []);
  assert.deepEqual(checkFaultActions(retryMsg, ["retry", "open-local-models"]), []);
});
