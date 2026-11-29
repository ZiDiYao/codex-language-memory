import assert from "node:assert/strict";
import test from "node:test";

globalThis.matchMedia ??= () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
const { Picker } = await import("../web/picker.js");

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.attributes = new Map(); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  addEventListener() {}
}

function fixture({ showSelectedCount = false, count = 12345 } = {}) {
  globalThis.document = { activeElement: null, createElement: (tag) => new Element(tag) };
  const picker = Object.assign(Object.create(Picker.prototype), {
    label: "Scene", value: "relationships", showSelectedCount, expanded: false,
    options: [{ value: "relationships", label: "Relationships & emotions", count }, { value: "all", label: "All scenes" }],
    button: new Element("button"), list: new Element("div"), popup: { position() {} },
  });
  picker.render();
  return picker;
}

test("menu counts display compactly while accessible names and tooltips retain their exact value", () => {
  for (const [count, display, exact] of [[0, "0", "0"], [54, "54", "54"], [12345, "12K", "12,345"],
    [999999, "1M", "999,999"], ["…", "…", "…"]]) {
    const picker = fixture({ count });
    const option = picker.list.children[0], number = option.children[1];
    assert.equal(number.textContent, display);
    assert.equal(number.title, exact);
    assert.equal(number.attributes.get("aria-hidden"), "true", "the option announces its explicit exact count once");
    assert.equal(option.attributes.get("aria-label"), `Relationships & emotions, ${exact}`);
    assert.equal(picker.list.children[1].children.length, 1, "a missing count is never rendered as zero");
  }
});

test("selected trigger counts share menu formatting and stay exact through count and label changes", () => {
  const picker = fixture({ showSelectedCount: true, count: 1234 });
  assert.equal(picker.button.children[1].textContent, "1.2K");
  assert.equal(picker.button.children[1].title, "1,234");
  assert.equal(picker.button.attributes.get("aria-label"), "Scene: Relationships & emotions, 1,234");
  picker.setLabel("Category");
  assert.equal(picker.button.attributes.get("aria-label"), "Category: Relationships & emotions, 1,234");
  picker.setOptions([{ value: "relationships", label: "Relationships & emotions", count: 999999 },
    { value: "all", label: "All scenes" }]);
  assert.equal(picker.button.children[1].textContent, "1M");
  assert.equal(picker.button.children[1].title, "999,999");
  assert.equal(picker.button.attributes.get("aria-label"), "Category: Relationships & emotions, 999,999");
  picker.setValue("all");
  assert.equal(picker.button.children.length, 1);
  assert.equal(picker.button.attributes.get("aria-label"), "Category", "switching to an uncounted choice clears the old count");
});
