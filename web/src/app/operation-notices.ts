import { formatCurateSkipReason } from "../glossary-view";
import { toUiLang, type ManagerLocale } from "../i18n";
import { routeForOperation } from "../long-task";
import {
  formatOperationToastMessage,
  isGlossaryCurateSkippedStep,
  shouldRefreshModelsForOperation,
} from "../operation-labels";
import type { OperationItem, RouteId } from "../types";

export interface OperationToastOptions {
  dedupeKey: string;
  actionLabel: string;
  onAction: () => void;
}

export interface OperationNotifierDeps {
  navigateRoute: (route: RouteId) => void;
  reloadModels: () => void | Promise<unknown>;
  toast: (message: string, tone: "info" | "success", options: OperationToastOptions) => void;
  nativeCommand: (kind: string, value: string, trace: string) => Promise<unknown>;
  isDesktopMode: boolean;
  isHidden: () => boolean;
}

export function createOperationNotifier(deps: OperationNotifierDeps) {
  let seenCompletedOps: Set<string> | null = null;

  return (ops: OperationItem[], loc: ManagerLocale): void => {
    if (!seenCompletedOps) {
      seenCompletedOps = new Set(
        ops
          .filter((o) => o.state !== "running")
          .map((o) => `${o.id}:${o.state}`),
      );
      return;
    }

    for (const op of ops) {
      if (op.state === "running") continue;
      const key = `${op.id}:${op.state}`;
      if (seenCompletedOps.has(key)) continue;
      seenCompletedOps.add(key);

      if (op.state === "success") {
        if (op.kind === "update" && op.step === "already_current") {
          continue;
        }
        const targetRoute = routeForOperation(op);
        const toastOpts: OperationToastOptions = {
          dedupeKey: `op:${op.id}:${op.state}`,
          actionLabel: loc === "en-US" ? "Open" : "查看",
          onAction: () => deps.navigateRoute(targetRoute),
        };
        if (op.kind === "glossary_curate" && isGlossaryCurateSkippedStep(op.step)) {
          const skipMsg = op.detail || formatCurateSkipReason(op.step, loc === "en-US");
          if (deps.isDesktopMode || !deps.isHidden()) {
            deps.toast(skipMsg, "info", toastOpts);
          }
          continue;
        }
        const lang = toUiLang(loc);
        const msg = formatOperationToastMessage(op, lang);
        if (deps.isDesktopMode) {
          void deps
            .nativeCommand("task-notification", op.id, op.trace_id)
            .then((sent) => {
              if (!sent) deps.toast(msg, "success", toastOpts);
            })
            .catch(() => deps.toast(msg, "success", toastOpts));
        } else if (!deps.isHidden()) {
          deps.toast(msg, "success", toastOpts);
        }
        if (shouldRefreshModelsForOperation(op.kind)) {
          void deps.reloadModels();
        }
      }
    }
  };
}
