import type { ReactNode } from "react";
import {
  ExtFormDialog,
  ExtFormPair,
  ExtFormRow,
  ExtSelect,
  ExtSettingRow,
  ExtSwitch,
  ExtTextField,
  type ExtBannerError,
} from "@berth/ui-sdk";
import { RUNTIME_BACKENDS } from "../contract.gen";
import type { TranslateFn } from "../i18n";

export interface DeploymentForm {
  id: string;
  model: string;
  modelVersion: string;
  backend: string;
  idleMinutes: string;
  context: string;
  gpuLayers: string;
  autoStart: boolean;
}

export function emptyDeploymentForm(): DeploymentForm {
  return {
    id: "",
    model: "",
    modelVersion: "",
    backend: "auto",
    idleMinutes: "10",
    context: "4096",
    gpuLayers: "",
    autoStart: false,
  };
}

export interface LocalModelsDepFormProps {
  readonly t: TranslateFn;
  readonly open: boolean;
  readonly editingId?: string;
  readonly form: DeploymentForm;
  readonly busy: boolean;
  readonly error?: ExtBannerError | null;
  readonly onChange: (next: DeploymentForm) => void;
  readonly onSave: () => void;
  readonly onClose: () => void;
}

export function LocalModelsDepForm({
  t,
  open,
  editingId,
  form,
  busy,
  error,
  onChange,
  onSave,
  onClose,
}: LocalModelsDepFormProps): ReactNode {
  return (
    <ExtFormDialog
      title={editingId ? t("local.editDeployment", { id: editingId }) : t("local.newDeployment")}
      open={open}
      onClose={onClose}
      onSubmit={onSave}
      submitLabel={t("common.save")}
      submitVariant="primary"
      submitting={busy}
      canSubmit={form.model.trim().length > 0}
      error={error}
      width="md"
    >
      <div className="ms-stack-sm">
        <ExtFormRow label={t("local.field.id")} htmlFor="ms-dep-id">
          <ExtTextField
            id="ms-dep-id"
            type="text"
            mono
            value={form.id}
            onChange={(e) => onChange({ ...form, id: e.target.value })}
            aria-label={t("local.field.id")}
          />
        </ExtFormRow>

        <ExtFormRow label={t("local.field.model")} htmlFor="ms-dep-model">
          <ExtFormPair
            secondaryLabel={t("local.field.version")}
            secondaryWidth="minmax(0, 1fr)"
            secondaryHtmlFor="ms-dep-version"
            secondary={
              <ExtTextField
                id="ms-dep-version"
                type="text"
                mono
                value={form.modelVersion}
                onChange={(e) => onChange({ ...form, modelVersion: e.target.value })}
                aria-label={t("local.field.version")}
              />
            }
          >
            <ExtTextField
              id="ms-dep-model"
              type="text"
              mono
              required
              value={form.model}
              onChange={(e) => onChange({ ...form, model: e.target.value })}
              aria-label={t("local.field.model")}
            />
          </ExtFormPair>
        </ExtFormRow>

        <ExtFormRow label={t("local.field.backend")}>
          <ExtFormPair
            secondaryLabel={t("local.field.idleMinutes")}
            secondaryWidth="minmax(0, 1fr)"
            secondaryHtmlFor="ms-dep-idle"
            secondary={
              <ExtTextField
                id="ms-dep-idle"
                type="number"
                inputMode="numeric"
                min={0}
                mono
                value={form.idleMinutes}
                onChange={(e) => onChange({ ...form, idleMinutes: e.target.value })}
                aria-label={t("local.field.idleMinutes")}
              />
            }
          >
            <ExtSelect
              label={t("local.field.backend")}
              value={form.backend}
              options={RUNTIME_BACKENDS.map((backend) => ({
                value: backend,
                label: t(`local.backend.${backend}`),
              }))}
              onChange={(next) => onChange({ ...form, backend: next })}
            />
          </ExtFormPair>
        </ExtFormRow>

        <ExtFormRow label={t("local.field.context")} htmlFor="ms-dep-context">
          <ExtFormPair
            secondaryLabel={t("local.field.gpuLayers")}
            secondaryWidth="minmax(0, 1fr)"
            secondaryHtmlFor="ms-dep-gpu-layers"
            secondary={
              <ExtTextField
                id="ms-dep-gpu-layers"
                type="number"
                inputMode="numeric"
                min={0}
                mono
                value={form.gpuLayers}
                onChange={(e) => onChange({ ...form, gpuLayers: e.target.value })}
                aria-label={t("local.field.gpuLayers")}
              />
            }
          >
            <ExtTextField
              id="ms-dep-context"
              type="number"
              inputMode="numeric"
              min={1}
              mono
              value={form.context}
              onChange={(e) => onChange({ ...form, context: e.target.value })}
              aria-label={t("local.field.context")}
            />
          </ExtFormPair>
        </ExtFormRow>

        <ExtSettingRow title={t("local.field.autoStart")} hint={t("local.autoStartHint")}>
          <ExtSwitch
            checked={form.autoStart}
            onChange={(checked) => onChange({ ...form, autoStart: checked })}
            label={t("local.field.autoStart")}
          />
        </ExtSettingRow>
      </div>
    </ExtFormDialog>
  );
}
