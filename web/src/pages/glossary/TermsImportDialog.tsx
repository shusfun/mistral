import { useState } from "preact/hooks";
import {
  Button,
  Dialog,
  FilePickerButton,
  SegmentedControl,
  SettingRow,
  Textarea,
  useFeedbackStore,
  type UiLang,
} from "@shared/design-system";
import { FaultBanner } from "../../ui/fault-banner";
import { parseGlossaryImportFile } from "./glossary-page-view";

// CSV 示例的逗号是字段分隔符（数据，不是中文文案），按字段拼接，避免与中文标点规则混淆。
const CSV_EXAMPLE = [
  ["en", "translation", "keep_original"],
  ["contract", "契约", "false"],
  ["Qingyi", "", "true"],
]
  .map((cells) => cells.join(","))
  .join("\n");

const JSON_EXAMPLE = `[{"en":"contract","translation":"契约"},{"en":"Qingyi","keep_original":true}]`;

export function TermsImportDialog({
  open,
  targetLang,
  uiLang,
  onClose,
  onSubmitPayload,
}: {
  open: boolean;
  targetLang: string;
  uiLang: UiLang;
  onClose: () => void;
  onSubmitPayload: (payload: Record<string, unknown>, count?: number) => Promise<void>;
}) {
  const en = uiLang === "en";
  const store = useFeedbackStore();
  const [format, setFormat] = useState<"csv" | "json">("csv");
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setText("");
    setFile(null);
    setError(null);
    onClose();
  };

  const handleFileSelect = async (selected: File | null) => {
    setFile(selected);
    setError(null);
    if (!selected) return;
    if (selected.name.toLowerCase().endsWith(".json")) {
      setFormat("json");
    } else if (selected.name.toLowerCase().endsWith(".csv")) {
      setFormat("csv");
    }
    try {
      const content = await selected.text();
      setText(content);
    } catch {
      setError(en ? "Failed to read file." : "读取文件失败。");
    }
  };

  const handleSubmit = async () => {
    const parsed = parseGlossaryImportFile(text, format, targetLang, en);
    if ("error" in parsed) {
      setError(parsed.error);
      return;
    }
    setError(null);
    await onSubmitPayload(parsed.payload, parsed.count);
    reset();
  };

  return (
    <Dialog
      open={open}
      title={en ? "Import CSV / JSON" : "导入 CSV / JSON"}
      dirty={Boolean(text.trim() || file)}
      lang={uiLang}
      onClose={reset}
    >
      {(requestCancel) => (
        <div class="glp-dialog-body">
          <SettingRow title={en ? "Format" : "文件格式"}>
            <SegmentedControl
              value={format}
              ariaLabel={en ? "Import format" : "导入格式"}
              onChange={(next) => {
                setFormat(next);
                setError(null);
              }}
              options={[
                { value: "csv", label: "CSV" },
                { value: "json", label: "JSON" },
              ]}
            />
          </SettingRow>
          <FilePickerButton
            file={file}
            onSelect={(f) => void handleFileSelect(f)}
            accept=".csv,.json,text/csv,application/json"
            label={en ? "Choose file (optional)" : "选择本地文件（可选）"}
            en={en}
          />
          <SettingRow
            title={en ? "Content" : "导入内容"}
            description={
              en
                ? "Imported as pending terms for review; manual entries are never overwritten."
                : "导入为待确认术语；已有手动词条不会被覆盖。"
            }
            vertical
          >
            <Textarea
              rows={7}
              value={text}
              placeholder={en ? "Paste content here" : "把内容粘贴到这里"}
              onValueInput={(v) => {
                setText(v);
                if (error) setError(null);
              }}
            />
          </SettingRow>
          <div class="glp-format-example">
            <span class="hint">
              {format === "csv"
                ? en
                  ? "Three columns: source term, translation, keep original (true / false, optional)."
                  : "三列依次是：英文原词、译文、是否保留原文（true / false，可省略）"
                : en
                  ? "Each item has en (source term), translation, and keep_original (boolean, optional)."
                  : "每项含 en（英文原词）、translation（译文）、keep_original（是否保留原文，可省略）"}
            </span>
            <span class="hint">{en ? "Example format:" : "格式示例："}</span>
            <pre class="ui-mono glp-format-code">
              {format === "csv" ? CSV_EXAMPLE : JSON_EXAMPLE}
            </pre>
          </div>
          {error ? <FaultBanner reason={error} tone="fault" lang={uiLang} /> : null}
          <div class="glp-dialog-actions">
            <Button size="sm" variant="ghost" onClick={requestCancel}>
              {en ? "Cancel" : "取消"}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!text.trim()}
              busy={store.isBusy("glossary:import")}
              onClick={() => void handleSubmit()}
            >
              {en ? "Import" : "导入"}
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

export function TermsSeedImportDialog({
  open,
  uiLang,
  onClose,
  onSubmitSeed,
}: {
  open: boolean;
  uiLang: UiLang;
  onClose: () => void;
  onSubmitSeed: (rawText: string) => Promise<void>;
}) {
  const en = uiLang === "en";
  const store = useFeedbackStore();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setText("");
    setError(null);
    onClose();
  };

  const handleSubmit = async () => {
    if (!text.trim()) {
      setError(en ? "Import content is empty." : "请输入要导入的词条。");
      return;
    }
    setError(null);
    await onSubmitSeed(text.trim());
    reset();
  };

  return (
    <Dialog
      open={open}
      title={en ? "Import seed terms" : "按行导入词条"}
      dirty={Boolean(text.trim())}
      lang={uiLang}
      onClose={reset}
    >
      {(requestCancel) => (
        <div class="glp-dialog-body">
          <SettingRow
            title={en ? "en=translation lines" : "「en=中文」文本"}
            description={
              en
                ? "Imported as pending seed terms; manual entries are never overwritten."
                : "导入为待确认词条；已有手动词条不会被覆盖。"
            }
            vertical
          >
            <Textarea
              rows={8}
              placeholder={"contract=契约\nlane=泳道\nQingyi=保留原文"}
              value={text}
              onValueInput={(v) => {
                setText(v);
                if (error) setError(null);
              }}
            />
          </SettingRow>
          {error ? <FaultBanner reason={error} tone="fault" lang={uiLang} /> : null}
          <div class="glp-dialog-actions">
            <Button size="sm" variant="ghost" onClick={requestCancel}>
              {en ? "Cancel" : "取消"}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!text.trim()}
              busy={store.isBusy("glossary:import")}
              onClick={() => void handleSubmit()}
            >
              {en ? "Import" : "导入"}
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
