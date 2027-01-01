import { useCallback, useState } from "preact/hooks";
import {
  Button,
  Dialog,
  FeedbackBanner,
  TextInput,
  feedbackStore,
  runTracked,
  useFeedbackStore,
} from "@shared/design-system";
import { api } from "../api";
import { t, toUiLang, type ManagerLocale } from "../i18n";

// M-04, M-20, M-27: Real <form> Enter submit, Esc closes cleanly to unauthorized view without 10s popup spam
export function LoginModal({
  open,
  locale,
  onSuccess,
  onDismiss,
}: {
  open: boolean;
  locale: ManagerLocale;
  onSuccess: () => Promise<void>;
  onDismiss: () => void;
}) {
  const store = useFeedbackStore();
  const [tokenInput, setTokenInput] = useState("");
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const dismiss = useCallback(() => {
    setTokenInput("");
    feedbackStore.clearBanner("login-modal");
    onDismiss();
  }, [onDismiss]);

  const handleSubmit = (e: Event) => {
    e.preventDefault();
    const cleaned = tokenInput.trim();
    if (!cleaned) {
      feedbackStore.reportError(
        "login-modal",
        new Error("invalid_token"),
        uiLang,
      );
      return;
    }
    void runTracked(
      { key: "auth:login", scope: "login-modal", lang: uiLang },
      async () => {
        await api(
          "/api/v1/session",
          {},
          { tokenOverride: cleaned, suppressAuthTrigger: true },
        );
        setTokenInput("");
        feedbackStore.clearBanner("login-modal");
        await onSuccess();
      },
    );
  };

  return (
    <Dialog
      open={open}
      title={t(locale, "loginTitle")}
      labelledById="login-modal-title"
      onClose={dismiss}
      dirty={tokenInput.trim() !== ""}
      lang={uiLang}
    >
      {(requestCancel) => (
      <form onSubmit={handleSubmit}>
        <p class="muted">{t(locale, "loginHint")}</p>
        <FeedbackBanner scope="login-modal" lang={uiLang} inline />
        <TextInput
          type="password"
          label={t(locale, "tokenLabel")}
          placeholder={en ? "Paste 64-char hex token…" : "粘贴本机 64 位访问 Token…"}
          autocomplete="off"
          value={tokenInput}
          onValueInput={(v) => setTokenInput(v)}
        />
        <div class="actions">
          <Button
            type="submit"
            variant="primary"
            busy={store.isBusy("auth:login")}
          >
            {t(locale, "connectBtn")}
          </Button>
          <Button type="button" variant="ghost" onClick={requestCancel}>
            {t(locale, "cancelBtn")}
          </Button>
        </div>
      </form>
      )}
    </Dialog>
  );
}
