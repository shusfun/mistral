import { render } from "preact";
import "./manager-errors";
import "@shared/design-system/tokens.css";
import "@shared/design-system/components.css";
import "./styles.css";
import "./ui/primitives.css";
import "./ui/shell.css";
import { App } from "./App";
import { ImagePreviewPage } from "./pages/ImagePreviewPage";
import { isDesktopMode } from "./api";

const params = new URLSearchParams(window.location.search);
const isDev = import.meta.env.DEV;
const view = params.get("view");
const preview =
  (isDesktopMode || (isDev && Boolean(params.get("mock-preview")))) &&
  view === "image-preview";
const root = document.getElementById("app")!;

if (isDev && view === "op-preview") {
  void import("./pages/OperationPreviewPage").then(({ OperationPreviewPage }) => {
    render(<OperationPreviewPage />, root);
  });
} else {
  render(preview ? <ImagePreviewPage /> : <App />, root);
}
