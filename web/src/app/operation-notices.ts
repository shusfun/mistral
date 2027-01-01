import { toUiLang, type ManagerLocale } from "../i18n";
import { routeForOperation } from "../long-task";
import {
  formatOperationStep,
  formatOperationToastMessage,
  isGlossaryCurateSkippedStep,
} from "../operation-labels";
import type { OperationItem, RouteId } from "../types";

export interface OperationToastOptions {
  dedupeKey: string;
  actionLabel: string;
  onAction: () => void;
}

export interface OperationNotifierDeps {
  navigateRoute: (route: RouteId) => void;
  toast: (message: string, tone: "info" | "success", options: OperationToastOptions) => void;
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
        const targetRoute = routeForOperation(op);
        const toastOpts: OperationToastOptions = {
          dedupeKey: `op:${op.id}:${op.state}`,
          actionLabel: loc === "en-US" ? "Open" : "查看",
          onAction: () => deps.navigateRoute(targetRoute),
        };
        const lang = toUiLang(loc);
        if (op.kind === "glossary_curate" && isGlossaryCurateSkippedStep(op.step)) {
          const skipMsg = op.detail || formatOperationStep(op.step, lang);
          if (!deps.isHidden()) {
            deps.toast(skipMsg, "info", toastOpts);
          }
          continue;
        }
        const msg = formatOperationToastMessage(op, lang);
        if (!deps.isHidden()) {
          deps.toast(msg, "success", toastOpts);
        }
      }
    }
  };
}
