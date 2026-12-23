import { render } from "preact";
import "./manager-errors";
import "@shared/design-system/tokens.css";
import "@shared/design-system/components.css";
import "./styles.css";
import { App } from "./App";
import { ImagePreviewPage } from "./pages/ImagePreviewPage";
import { isDesktopMode } from "./api";

const params = new URLSearchParams(window.location.search);
const isDev = Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV);
const preview =
  (isDesktopMode || (isDev && Boolean(params.get("mock-preview")))) &&
  params.get("view") === "image-preview";

render(preview ? <ImagePreviewPage /> : <App />, document.getElementById("app")!);
