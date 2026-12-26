// 抽屉与弹窗共用的关闭规则（纯函数，组件只负责把事件喂进来）：
// - 点遮罩一律不关，免得误点丢掉已填内容；
// - 只有右上角 X、「取消」、Esc 能关；
// - 有未保存修改时先就地确认；
// - Esc 只交给最上层浮层，且下拉、菜单展开时只收起它们。

export type OverlayCloseSource =
  | "backdrop"
  | "close-button"
  | "cancel"
  | "escape";
export type OverlayCloseDecision = "ignore" | "close" | "confirm";

export interface OverlayCloseState {
  /** 表单有未保存修改。 */
  dirty: boolean;
  /** 调用方给了关闭回调；必须先做选择的弹窗（如首次选语言）为 false。 */
  closable: boolean;
  /** 当前浮层在最上层（确认框盖在抽屉上时，抽屉不是最上层）。 */
  isTop: boolean;
  /** 抽屉或弹窗里有展开的下拉、菜单。 */
  popoverOpen: boolean;
}

export function decideOverlayClose(
  source: OverlayCloseSource,
  state: OverlayCloseState,
): OverlayCloseDecision {
  if (!state.closable || source === "backdrop") return "ignore";
  if (source === "escape" && (!state.isTop || state.popoverOpen))
    return "ignore";
  return state.dirty ? "confirm" : "close";
}

export interface OverlayStack {
  push(): number;
  remove(id: number): void;
  isTop(id: number): boolean;
  size(): number;
}

/** 按打开顺序记录浮层，判断谁在最上层；Esc 只交给最上层。 */
export function createOverlayStack(): OverlayStack {
  let next = 1;
  let ids: number[] = [];
  return {
    push() {
      const id = next++;
      ids = [...ids, id];
      return id;
    },
    remove(id) {
      ids = ids.filter((x) => x !== id);
    },
    isTop(id) {
      return ids.length > 0 && ids[ids.length - 1] === id;
    },
    size() {
      return ids.length;
    },
  };
}
