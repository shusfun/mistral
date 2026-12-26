import { render } from "preact";
import "@shared/design-system/tokens.css";
import "@shared/design-system/components.css";
import "./ui/tokens-ladder.css";
import "./ui/pages.css";
import { App } from "./options-app/App";

const root = document.getElementById("app");
if (root) {
  render(<App />, root);
}
