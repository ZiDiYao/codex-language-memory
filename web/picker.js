import { AnchoredPopup } from "./popup.js";
import { formatCount, formatExactCount } from "./count-format.js";

function appendCount(button, value) {
  const count = document.createElement("small");
  count.textContent = formatCount(value);
  count.title = formatExactCount(value);
  count.setAttribute("aria-hidden", "true");
  button.append(count);
}

/** Small accessible listbox with the same styling as the surrounding page. */
export class Picker {
  constructor(host, { label, options = [], value = "", onChange, showSelectedCount = false }) {
    this.host = host;
    this.label = label;
    this.options = options;
    this.value = value;
    this.onChange = onChange;
    this.showSelectedCount = showSelectedCount;
    this.expanded = false;
    this.button = document.createElement("button");
    this.button.type = "button";
    this.button.className = "picker-trigger";
    this.button.setAttribute("role", "combobox");
    this.button.setAttribute("aria-haspopup", "listbox");
    this.button.setAttribute("aria-expanded", "false");
    this.list = document.createElement("div");
    this.list.id = host.id + "-options";
    this.list.className = "picker-options";
    this.list.setAttribute("role", "listbox");
    this.list.hidden = true;
    this.button.setAttribute("aria-controls", this.list.id);
    host.classList.add("picker");
    host.append(this.button, this.list);
    this.popup = new AnchoredPopup(this.button, this.list, { onDismiss: () => this.close() });
    this.button.addEventListener("click", () =>
      this.expanded ? this.close(true) : this.open(),
    );
    this.button.addEventListener("keydown", (event) => {
      if (["ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault();
        this.open();
      }
    });
    this.list.addEventListener("keydown", (event) => {
      const buttons = [...this.list.children];
      let index = buttons.indexOf(document.activeElement);
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.close(true);
        return;
      }
      if (event.key === "Tab") return this.close(true);
      if (event.key === "ArrowDown") index = (index + 1) % buttons.length;
      else if (event.key === "ArrowUp")
        index = (index - 1 + buttons.length) % buttons.length;
      else if (event.key === "Home") index = 0;
      else if (event.key === "End") index = buttons.length - 1;
      else if (event.key.length === 1 && event.key !== " ") {
        index = this.options.findIndex((option) =>
          option.label
            .toLocaleLowerCase()
            .startsWith(event.key.toLocaleLowerCase()),
        );
      } else return;
      event.preventDefault();
      this.popup.focus(buttons[index]);
    });
    document.addEventListener("click", (event) => {
      const path = typeof event.composedPath === "function" ? event.composedPath() : null;
      if (!(path ? path.includes(host) : host.contains(event.target))) this.close();
    });
    host.addEventListener("focusout", (event) => {
      if (!this.rendering && !host.contains(event.relatedTarget)) this.close();
    });
    this.render();
  }

  setOptions(options) {
    if (JSON.stringify(options) === JSON.stringify(this.options)) return;
    this.options = options;
    this.render();
  }

  setValue(value) {
    if (this.value === value) return;
    this.value = value;
    this.render();
  }

  setLabel(label) {
    this.label = label;
    this.updateButtonLabel();
    this.list.setAttribute("aria-label", label);
    if (!this.options.some((option) => option.value === this.value)) this.render();
  }

  updateButtonLabel(selected = this.options.find((option) => option.value === this.value)) {
    const label = this.showSelectedCount && selected?.count !== undefined
      ? `${this.label}: ${selected.label}, ${formatExactCount(selected.count)}`
      : this.label;
    this.button.setAttribute("aria-label", label);
  }

  render() {
    this.rendering = true;
    const focusedIndex = [...this.list.children].indexOf(document.activeElement);
    this.list.setAttribute("aria-label", this.label);
    const selectedLabel = document.createElement("span");
    const selected = this.options.find((option) => option.value === this.value);
    this.updateButtonLabel(selected);
    selectedLabel.textContent = selected?.label || this.label;
    this.button.replaceChildren(selectedLabel);
    if (this.showSelectedCount && selected?.count !== undefined) {
      appendCount(this.button, selected.count);
    }
    this.list.replaceChildren(
      ...this.options.map((option) => {
        const button = document.createElement("button");
        button.type = "button";
        button.tabIndex = -1;
        button.setAttribute("role", "option");
        button.setAttribute(
          "aria-selected",
          String(option.value === this.value),
        );
        const label = document.createElement("span");
        label.textContent = option.label;
        button.append(label);
        if (option.count !== undefined) {
          appendCount(button, option.count);
          button.setAttribute("aria-label", `${option.label}, ${formatExactCount(option.count)}`);
        }
        button.addEventListener("click", () => {
          this.close(true);
          this.value = option.value;
          this.render();
          this.onChange?.(option.value);
        });
        return button;
      }),
    );
    if (this.expanded && focusedIndex >= 0) this.popup.focus(this.list.children[focusedIndex]);
    this.rendering = false;
    this.popup?.position();
  }

  open() {
    if (!this.options.length) return;
    if (this.expanded) return;
    this.expanded = true;
    void this.popup.show();
    this.button.setAttribute("aria-expanded", "true");
    this.popup.focus(
      this.list.querySelector('[aria-selected="true"]') ||
      this.list.firstElementChild
    );
  }

  close(focus = false) {
    if (!this.expanded) return;
    this.expanded = false;
    this.button.setAttribute("aria-expanded", "false");
    void this.popup.hide();
    if (focus) this.button.focus({ preventScroll: true });
  }
}
