import {
  NumberStepper,
  Select,
  Slider,
  TextInput,
} from "@shared/design-system";
import type { CapabilitiesResponse } from "../../types";
import type { InstanceFormErrors, InstanceFormValues } from "./instances-view";

export function InstanceAdvancedTuning({
  form,
  fieldErrors,
  capabilities,
  en,
  onUpdate,
}: {
  form: InstanceFormValues;
  fieldErrors: InstanceFormErrors;
  capabilities: CapabilitiesResponse | null;
  en: boolean;
  onUpdate: <K extends keyof InstanceFormValues>(
    key: K,
    val: InstanceFormValues[K],
  ) => void;
}) {
  const cap = capabilities?.features || {};
  const cpuOnly = form.backend === "cpu";

  return (
    <div class="lm-adv-grid">
      <NumberStepper
        label={en ? "Max context tokens (0 auto)" : "上下文长度（0 自动）"}
        en={en}
        min={0}
        max={1048576}
        value={form.context}
        onValueInput={(v) => onUpdate("context", Number(v) || 0)}
      />
      <NumberStepper
        label={en ? "Max concurrent sequences" : "并发序列数"}
        en={en}
        min={0}
        max={4096}
        value={form.sequences}
        onValueInput={(v) => onUpdate("sequences", Number(v) || 0)}
      />
      <div class="lm-field-stack">
        <NumberStepper
          label={en ? "GPU layers (0 auto)" : "GPU 层数（0 自动）"}
          en={en}
          min={0}
          disabled={cap.gpu_layers === false || cpuOnly}
          value={form.gpuLayers}
          onValueInput={(v) => onUpdate("gpuLayers", Number(v) || 0)}
        />
        {form.gpuLayers === 0 ? (
          <span class="hint">{en ? "Auto" : "自动"}</span>
        ) : null}
      </div>
      <Slider
        label={en ? "GPU memory ratio (0–1)" : "显存比例（0–1）"}
        min={0}
        max={1}
        step={0.05}
        disabled={cap.gpu_memory_utilization === false || cpuOnly}
        value={form.gpuUtil}
        onValueInput={(v) => onUpdate("gpuUtil", v)}
      />
      <TextInput
        label={en ? "KV Cache limit" : "KV Cache 上限"}
        placeholder="512MiB"
        disabled={cap.kv_cache === false || cpuOnly}
        value={form.kvCache}
        error={fieldErrors.kvCache}
        onValueInput={(v) => onUpdate("kvCache", v)}
      />
      <Select
        label={en ? "ISQ quantization" : "ISQ 加载量化"}
        value={form.isq}
        options={[
          { value: "", label: en ? "None (GGUF native)" : "不启用（GGUF 原生）" },
          { value: "Q4K", label: "Q4K" },
          { value: "Q6K", label: "Q6K" },
          { value: "Q8_0", label: "Q8_0" },
        ]}
        onValueChange={(v) => onUpdate("isq", v)}
      />
    </div>
  );
}
