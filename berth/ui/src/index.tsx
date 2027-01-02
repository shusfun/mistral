import "./styles.css";
import type { ReactNode } from "react";
import type {
  ExtensionContext,
  ExtensionModule,
  WorkspaceViewProps,
  WorkspaceViewTabSpec,
} from "@berth/ui-sdk";
import type { NotifyToast } from "./helpers";
import { createTranslator } from "./i18n";
import { MistralWorkbench, buildSubTabs } from "./views/MistralWorkbench";

export const sdkMajor = 1;

export function buildDefaultSubTabs(locale: string | undefined): WorkspaceViewTabSpec[] {
  return buildSubTabs(locale);
}

export function activate(ctx: ExtensionContext<ReactNode>): () => void {
  const t = createTranslator(ctx.locale);
  const defaultTabs = buildDefaultSubTabs(ctx.locale);
  const onToast: NotifyToast = (message, tone = "ok") => {
    ctx.ui?.toast(message, tone);
  };

  const WorkbenchEntry = (props: WorkspaceViewProps): ReactNode => (
    <MistralWorkbench
      viewProps={props}
      client={ctx.client}
      files={ctx.files}
      services={ctx.services}
      onToast={onToast}
    />
  );

  return ctx.slots.mount({
    slotKind: "workspace.view",
    key: "mistral.workbench",
    order: 15,
    viewId: "workbench",
    title: t("plugin.title"),
    icon: "globe",
    subnavLayout: "sidebar",
    defaultTabs,
    component: WorkbenchEntry,
  });
}

const extensionModule: ExtensionModule<ReactNode> = {
  sdkMajor,
  activate,
};

export default extensionModule;
