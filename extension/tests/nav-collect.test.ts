import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectDomElement, BASE_SKIP_SELECTOR } from "../src/dom-collect";

// Minimal DOM shim for inspectDomElement (no jsdom needed).
function makeText(data: string, parent: FakeElement): any {
  const node: any = {
    nodeType: 3,
    data,
    textContent: data,
    parentElement: parent,
    parentNode: parent,
  };
  return node;
}

class FakeElement {
  nodeType = 1;
  tagName: string;
  attrs: Record<string, string>;
  childNodes: any[] = [];
  parentElement: FakeElement | null = null;
  parentNode: FakeElement | null = null;

  constructor(tag: string, attrs: Record<string, string> = {}) {
    this.tagName = tag.toUpperCase();
    this.attrs = attrs;
  }

  append(...children: any[]) {
    for (const c of children) {
      const node = typeof c === "string" ? makeText(c, this) : c;
      node.parentElement = this;
      node.parentNode = this;
      this.childNodes.push(node);
    }
    return this;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  matches(sel: string): boolean {
    const parts = sel.split(",").map((s) => s.trim());
    return parts.some((p) => {
      if (p.toLowerCase() === this.tagName.toLowerCase()) return true;
      const attrMatch = p.match(/^\[([a-z-]+)="([^"]+)"\]$/i);
      if (attrMatch) return this.attrs[attrMatch[1]] === attrMatch[2];
      return false;
    });
  }

  closest(sel: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
}

test("E-05: <nav> and role=navigation links are extracted separately, not merged", () => {
  const nav = new FakeElement("nav").append(
    new FakeElement("a").append("Essays"),
    new FakeElement("a").append("Archive"),
    new FakeElement("a").append("About"),
  );

  const navRes = inspectDomElement(nav as unknown as Element, BASE_SKIP_SELECTOR, "zh-CN");
  assert.equal(navRes.groups.length, 0, "nav should not merge links into one inline-run");
  assert.equal(navRes.descendInto.length, 3, "nav should descend into each link separately");

  const divNav = new FakeElement("div", { role: "navigation" }).append(
    new FakeElement("a").append("Home"),
    new FakeElement("a").append("Docs"),
  );
  const divRes = inspectDomElement(divNav as unknown as Element, BASE_SKIP_SELECTOR, "zh-CN");
  assert.equal(divRes.groups.length, 0, "role=navigation should not merge links");
  assert.equal(divRes.descendInto.length, 2, "role=navigation should descend into each link");
});
