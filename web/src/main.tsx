import { render } from "preact";
import "./manager-errors";
import "@shared/design-system/tokens.css";
import "@shared/design-system/components.css";
import "./styles.css";
import "./ui/primitives.css";
import "./ui/shell.css";
import { App } from "./App";

const root = document.getElementById("app")!;
render(<App />, root);
