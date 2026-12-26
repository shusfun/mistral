// 页内标签页：合并页（本地模型 / 词库与术语 / 任务与日志）共用。
// 选中态由调用方通过路由子路径决定（onSelect 里调 onNavigate），刷新与切页返回都能停在原标签。
import type { ComponentChildren, JSX } from "preact";
import { useRef } from "preact/hooks";

export interface PageTab<K extends string> {
  key: K;
  label: ComponentChildren;
  /** 计数角标；undefined 或 0 不显示。 */
  count?: number;
  /** 角标语气：fault 红、attention 橙，默认中性灰。 */
  tone?: "fault" | "attention" | "info";
}

export function PageTabs<K extends string>({
  tabs,
  value,
  onSelect,
  label,
}: {
  tabs: readonly PageTab<K>[];
  value: K;
  onSelect: (key: K) => void;
  label: string;
}): JSX.Element {
  const listRef = useRef<HTMLDivElement>(null);
  const focusTab = (index: number) => {
    const items = listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    if (!items?.length) return;
    const next = (index + items.length) % items.length;
    items[next].focus();
    onSelect(tabs[next].key);
  };
  return (
    <div ref={listRef} class="ui-page-tabs" role="tablist" aria-label={label}>
      {tabs.map((tab, index) => {
        const selected = tab.key === value;
        return (
          <button
            key={tab.key}
            type="button"
            role="tab"
            class="ui-page-tab"
            aria-selected={selected ? "true" : "false"}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(tab.key)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight") {
                e.preventDefault();
                focusTab(index + 1);
              } else if (e.key === "ArrowLeft") {
                e.preventDefault();
                focusTab(index - 1);
              }
            }}
          >
            <span class="ui-page-tab-label">{tab.label}</span>
            {tab.count && tab.count > 0 ? (
              <span class="ui-page-tab-count" data-tone={tab.tone}>
                {tab.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
