import { render, type ComponentChild } from 'preact';
import { vi } from 'vitest';

// A stand-in for the page: just enough of the DOM for Preact to draw the panel
// in Node, with the text, the images and the buttons a person would see.

export class FakeElement {
  parentNode: FakeElement | null = null;
  childNodes: FakeElement[] = [];
  attributes: Record<string, unknown> = {};
  listeners: Record<string, (event: unknown) => void> = {};
  style = { setProperty: () => undefined };
  constructor(
    readonly localName: string,
    public data = '',
  ) {}
  get nodeType() {
    return this.localName ? 1 : 3;
  }
  get firstChild(): FakeElement | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeElement | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  insertBefore(child: FakeElement, before: FakeElement | null) {
    child.remove();
    child.parentNode = this;
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, child);
  }
  remove() {
    this.parentNode?.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1);
    this.parentNode = null;
  }
  setAttribute(name: string, value: unknown) {
    this.attributes[name] = value;
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners[type] = listener;
  }
  removeEventListener(type: string) {
    delete this.listeners[type];
  }
  get text(): string {
    return this.data + this.childNodes.map((child) => child.text).join('');
  }
  all(): FakeElement[] {
    return [this, ...this.childNodes.flatMap((child) => child.all())];
  }
}

/** Draws a component on a fake page. */
export function draw(content: ComponentChild) {
  vi.stubGlobal('document', {
    createElementNS: (_: string, name: string) => new FakeElement(name),
    createTextNode: (data: string) => new FakeElement('', data),
  });
  const root = new FakeElement('div');
  render(content, root as unknown as HTMLElement);
  const find = (check: (element: FakeElement) => boolean) => {
    const found = root.all().find(check);
    if (!found) throw new Error(`Not on the page: ${root.text}`);
    return found;
  };
  /** The button with this text or label. */
  const button = (name: string) =>
    find(
      (element) => element.localName === 'button' && [element.text, element.attributes['aria-label']].includes(name),
    );
  const send = (element: FakeElement, type: string, more: object) =>
    element.listeners[type]!.call(element, { type, currentTarget: element, preventDefault: () => undefined, ...more });
  return {
    text: () => root.text,
    images: () => root.all().flatMap((element) => (element.localName === 'img' ? [element.attributes.src] : [])),
    disabled: (name: string) => button(name).attributes.disabled === true,
    click: (name: string) => send(button(name), 'click', {}),
    /** Types into the field with this id. */
    type: (id: string, value: string) => {
      const field = find((element) => element.attributes.id === id);
      send(field, 'input', { currentTarget: { value } });
    },
  };
}
