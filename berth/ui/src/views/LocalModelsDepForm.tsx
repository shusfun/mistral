import type { ReactNode } from "react";
import { ExtButton, ExtDecisionCard, ExtQuoteCard, ExtSelect, ExtTextArea } from "@berth/ui-sdk";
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
  readonly form: DeploymentForm;
  readonly busy: boolean;
  readonly onChange: (next: DeploymentForm) => void;
  readonly onSave: () => void;
  readonly onClose: () => void;
}

export function LocalModelsDepForm({
  t,
  form,
  busy,
  onChange,
  onSave,
  onClose,
}: LocalModelsDepFormProps): ReactNode {
  return (
    <ExtQuoteCard
      title={form.id ? t("local.editDeployment", { id: form.id }) : t("local.newDeployment")}
      actions={
        <ExtButton icon="close" variant="ghost" onClick={onClose}>
          {t("common.close")}
        </ExtButton>
      }
    >
      <div className="ms-stack">
        <div className="ms-row">
          <div className="ms-field">
            <span className="ms-field-label">{t("local.field.id")}</span>
            <ExtTextArea rows={1} value={form.id} onChange={(e) => onChange({ ...form, id: e.target.value })} aria-label={t("local.field.id")} />
          </div>
          <div className="ms-field">
            <span className="ms-field-label">{t("local.field.model")}</span>
            <ExtTextArea rows={1} value={form.model} onChange={(e) => onChange({ ...form, model: e.target.value })} aria-label={t("local.field.model")} />
          </div>
          <div className="ms-field">
            <span className="ms-field-label">{t("local.field.version")}</span>
            <ExtTextArea rows={1} value={form.modelVersion} onChange={(e) => onChange({ ...form, modelVersion: e.target.value })} aria-label={t("local.field.version")} />
          </div>
        </div>
        <div className="ms-row">
          <div className="ms-field">
            <span className="ms-field-label">{t("local.field.backend")}</span>
            <ExtSelect
              label={t("local.field.backend")}
              value={form.backend}
              options={RUNTIME_BACKENDS.map((backend) => ({
                value: backend,
                label: t(`local.backend.${backend}`),
              }))}
              onChange={(next) => onChange({ ...form, backend: next })}
            />
          </div>
          <div className="ms-field">
            <span className="ms-field-label">{t("local.field.idleMinutes")}</span>
            <ExtTextArea rows={1} value={form.idleMinutes} onChange={(e) => onChange({ ...form, idleMinutes: e.target.value })} aria-label={t("local.field.idleMinutes")} />
          </div>
          <div className="ms-field">
            <span className="ms-field-label">{t("local.field.context")}</span>
            <ExtTextArea rows={1} value={form.context} onChange={(e) => onChange({ ...form, context: e.target.value })} aria-label={t("local.field.context")} />
          </div>
          <div className="ms-field">
            <span className="ms-field-label">{t("local.field.gpuLayers")}</span>
            <ExtTextArea rows={1} value={form.gpuLayers} onChange={(e) => onChange({ ...form, gpuLayers: e.target.value })} aria-label={t("local.field.gpuLayers")} />
          </div>
        </div>
        <ExtDecisionCard
          density="row"
          title={t("local.field.autoStart")}
          checked={form.autoStart}
          onCheckedChange={(checked) => onChange({ ...form, autoStart: checked })}
        />
        <div className="ms-row">
          <ExtButton variant="primary" busy={busy} onClick={onSave}>
            {t("common.save")}
          </ExtButton>
          <ExtButton variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </ExtButton>
        </div>
      </div>
    </ExtQuoteCard>
  );
}
