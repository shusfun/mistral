import { createContext } from "preact";
import { useContext } from "preact/hooks";
import type { LiveSnapshot } from "./types";

export const LiveSnapshotContext = createContext<LiveSnapshot | null>(null);

/** 读取最新 SSE `live` 实时快照（未订阅或后端未推送时为 null）。 */
export function useLiveSnapshot(): LiveSnapshot | null {
  return useContext(LiveSnapshotContext);
}
