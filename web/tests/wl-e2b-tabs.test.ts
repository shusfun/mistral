import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { h, render } from "preact";
import { PageTabs } from "../src/ui/page-tabs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "..");
const PRIMITIVES_CSS_PATH = path.join(WEB_ROOT, "src", "ui", "primitives.css");

interface FakeNode {
  nodeType: number;
  tagName?: string;
  data?: string;
  textContent?: string;
  parentNode: FakeElement | null;
  childNodes: FakeNode[];
  nextSibling: FakeNode | null;
}

interface FakeElement extends FakeNode {
  nodeType: 1;
  tagName: string;
  attributes: Record<string, string>;
  listeners: Record<string, Array<(e: unknown) => void>>;
  style: Record<string, string>;
  className: string;
  tabIndex?: number;
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  appendChild: (child: FakeNode) => FakeNode;
  insertBefore: (child: FakeNode, ref: FakeNode | null) => FakeNode;
  removeChild: (child: FakeNode) => FakeNode;
  addEventListener: (type: string, fn: (e: unknown) => void) => void;
  removeEventListener: (type: string, fn: (e: unknown) => void) => void;
  querySelectorAll: (selector: string) => FakeElement[];
  focus: () => void;
}

function linkSiblings(parent: FakeElement) {
  for (let i = 0; i < parent.childNodes.length; i += 1) {
    parent.childNodes[i].parentNode = parent;
    parent.childNodes[i].nextSibling = parent.childNodes[i + 1] ?? null;
  }
}

function createFakeElement(tag: string): FakeElement {
  const el: FakeElement = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attributes: {},
    listeners: {},
    style: {},
    className: "",
    tabIndex: 0,
    parentNode: null,
    childNodes: [],
    nextSibling: null,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name)
        ? this.attributes[name]
        : null;
    },
    setAttribute(name, value) {
      const str = String(value);
      this.attributes[name] = str;
      if (name === "class") this.className = str;
    },
    removeAttribute(name) {
      delete this.attributes[name];
      if (name === "class") this.className = "";
    },
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      this.childNodes.push(child);
      linkSiblings(this);
      return child;
    },
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      linkSiblings(this);
      return child;
    },
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      child.nextSibling = null;
      linkSiblings(this);
      return child;
    },
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this.listeners[type];
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    querySelectorAll(selector) {
      const out: FakeElement[] = [];
      const visit = (node: FakeNode) => {
        for (const child of node.childNodes) {
          if (child.nodeType === 1) {
            const cel = child as FakeElement;
            if (selector === '[role="tab"]' && cel.getAttribute("role") === "tab") {
              out.push(cel);
            }
            visit(cel);
          }
        }
      };
      visit(this);
      return out;
    },
    focus() {},
  };
  return el;
}

function withFakeDocument<T>(fn: () => T): T {
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    createElement: (tag: string) => createFakeElement(tag),
    createElementNS: (_ns: string, tag: string) => createFakeElement(tag),
    createTextNode: (data: string): FakeNode => ({
      nodeType: 3,
      data: String(data),
      textContent: String(data),
      parentNode: null,
      childNodes: [],
      nextSibling: null,
    }),
  };
  try {
    return fn();
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  }
}

function collectCssFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectCssFiles(full, out);
    else if (entry.name.endsWith(".css")) out.push(full);
  }
  return out;
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function parseCssRules(css: string): Array<{ selector: string; body: string }> {
  const cleaned = stripCssComments(css);
  const rules: Array<{ selector: string; body: string }> = [];
  const stack: number[] = [];
  let cursor = 0;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === "{") {
      stack.push(i);
    } else if (ch === "}") {
      const openIdx = stack.pop();
      if (openIdx === undefined) continue;
      if (stack.length === 0) {
        const selector = cleaned.slice(cursor, openIdx).trim();
        const body = cleaned.slice(openIdx + 1, i).trim();
        if (!selector.startsWith("@")) {
          rules.push({ selector, body });
        } else {
          // Recurse into @media / @supports blocks
          rules.push(...parseCssRules(body));
        }
        cursor = i + 1;
      }
    }
  }
  return rules;
}

test("WL-E2b #6: PageTabs 选中 logs 时仅有一个 aria-selected=true 且无残留选中类", () => {
  withFakeDocument(() => {
    const root = createFakeElement("div");
    const tabs = [
      { key: "tasks" as const, label: "任务", count: 2, tone: "fault" as const },
      { key: "logs" as const, label: "运行日志" },
    ];
    render(
      h(PageTabs, {
        tabs,
        value: "logs",
        label: "任务与日志",
        onSelect: () => {},
      }),
      root as unknown as Element,
    );

    const renderedTabs = root.querySelectorAll('[role="tab"]');
    assert.equal(renderedTabs.length, 2);

    const selected = renderedTabs.filter((el) => el.getAttribute("aria-selected") === "true");
    assert.equal(selected.length, 1);
    assert.equal(selected[0], renderedTabs[1]);
    assert.equal(renderedTabs[0].getAttribute("aria-selected"), "false");
    assert.equal(renderedTabs[0].getAttribute("tabIndex") ?? renderedTabs[0].getAttribute("tabindex"), "-1");
    assert.equal(renderedTabs[1].getAttribute("tabIndex") ?? renderedTabs[1].getAttribute("tabindex"), "0");

    for (const el of renderedTabs) {
      assert.doesNotMatch(el.className, /\b(is-active|is-selected|active|selected)\b/);
      assert.equal(el.getAttribute("data-active"), null);
      assert.equal(el.getAttribute("data-selected"), null);
      assert.equal(el.getAttribute("aria-pressed"), null);
    }

    // 切回 tasks 后同样只有一个选中
    render(
      h(PageTabs, {
        tabs,
        value: "tasks",
        label: "任务与日志",
        onSelect: () => {},
      }),
      root as unknown as Element,
    );
    const reSelected = root.querySelectorAll('[role="tab"]').filter(
      (el) => el.getAttribute("aria-selected") === "true",
    );
    assert.equal(reSelected.length, 1);
    assert.equal(reSelected[0], renderedTabs[0]);
  });
});

test("WL-E2b #6: CSS 中仅 [aria-selected=\"true\"] 定义 .ui-page-tab 选中态，且无 900/1280 差异与 button 胶囊泄漏", () => {
  const cssFiles = [
    ...collectCssFiles(path.join(WEB_ROOT, "src")),
    ...collectCssFiles(path.join(REPO_ROOT, "shared", "design-system")),
  ];

  // 全站仅允许 [aria-selected="true"] 给 .ui-page-tab 写选中态
  for (const file of cssFiles) {
    const css = fs.readFileSync(file, "utf8");
    const rel = path.relative(REPO_ROOT, file).replaceAll("\\", "/");
    for (const rule of parseCssRules(css)) {
      if (!rule.selector.includes(".ui-page-tab")) continue;
      if (rule.selector.includes(".ui-page-tabs") && !rule.selector.match(/\.ui-page-tab(?!s)/)) continue;
      if (rule.selector.includes(".ui-page-tab-count") || rule.selector.includes(".ui-page-tab-label")) continue;

      assert.doesNotMatch(
        rule.selector,
        /\.(is-active|is-selected|active|selected)\b|\[data-active|\[data-selected|\[aria-pressed/,
        `${rel} contains forbidden alternate selected selector on .ui-page-tab: ${rule.selector}`,
      );

      if (!rule.selector.includes('[aria-selected="true"]')) {
        for (const rawDecl of rule.body.split(";")) {
          const colon = rawDecl.indexOf(":");
          if (colon === -1) continue;
          const prop = rawDecl.slice(0, colon).trim().toLowerCase();
          const val = rawDecl.slice(colon + 1).trim();
          if (prop === "color" || prop === "border-bottom-color" || prop === "border-color" || prop === "background" || prop === "background-color") {
            assert.doesNotMatch(
              val,
              /--color-accent\b/,
              `${rel} rule "${rule.selector}" must not apply accent selected styling without [aria-selected="true"]`,
            );
          }
          if (prop === "background" || prop === "background-color") {
            assert.ok(
              val === "transparent" || val === "none",
              `${rel} rule "${rule.selector}" must not paint a non-transparent background on unselected .ui-page-tab (got: ${val})`,
            );
          }
        }
      }
    }
    // 确保无媒体查询给 .ui-page-tab 写另一套样式
    const mediaBlocks = stripCssComments(css).match(/@media[^{]*\{[\s\S]*?\}\s*\}/g) ?? [];
    for (const block of mediaBlocks) {
      assert.doesNotMatch(
        block,
        /\.ui-page-tab\b/,
        `${rel} must not override .ui-page-tab inside @media`,
      );
    }
  }

  // primitives.css 必须压过 components.css 的 button:hover:not(:disabled) / button:active:not(:disabled)
  // 并重置 button 默认胶囊圆角、阴影与最小高度
  const primitivesCss = fs.readFileSync(PRIMITIVES_CSS_PATH, "utf8");
  const primitivesRules = parseCssRules(primitivesCss);

  const baseRule = primitivesRules.find(
    (r) => /\bbutton\.ui-page-tab\b/.test(r.selector) && !r.selector.includes(":") && !r.selector.includes("["),
  );
  assert.ok(baseRule, "primitives.css must define button.ui-page-tab base reset");
  assert.match(baseRule.body, /background:\s*transparent/);
  assert.match(baseRule.body, /border-radius:\s*0\b/);
  assert.match(baseRule.body, /box-shadow:\s*none\b/);
  assert.match(baseRule.body, /min-height:\s*0\b/);

  const hoverRule = primitivesRules.find(
    (r) => /button\.ui-page-tab:hover:not\(:disabled\)/.test(r.selector),
  );
  assert.ok(
    hoverRule,
    "primitives.css must override button:hover:not(:disabled) with button.ui-page-tab:hover:not(:disabled)",
  );
  assert.match(hoverRule.body, /background:\s*transparent/);
  assert.match(hoverRule.body, /border-color:\s*transparent/);

  const activeRule = primitivesRules.find(
    (r) => /button\.ui-page-tab:active:not\(:disabled\)/.test(r.selector),
  );
  assert.ok(
    activeRule,
    "primitives.css must override button:active:not(:disabled) with button.ui-page-tab:active:not(:disabled)",
  );
  assert.match(activeRule.body, /transform:\s*none/);
  assert.match(activeRule.body, /background:\s*transparent/);

  const selectedRule = primitivesRules.find(
    (r) => /button\.ui-page-tab\[aria-selected="true"\]/.test(r.selector),
  );
  assert.ok(selectedRule, 'primitives.css must style button.ui-page-tab[aria-selected="true"]');
  assert.match(selectedRule.body, /border-bottom-color:\s*var\(--color-accent\)/);
  assert.match(selectedRule.body, /background:\s*transparent/);
});
