/**
 * Minimal zero-dependency DOM + HTML parser harness for testing web/app.js
 * behavior deterministically on both Node.js 24 and Magpie Bun 1.5.
 */

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const BOOL_ATTRS = new Set(['hidden', 'disabled', 'checked', 'autofocus', 'open', 'readonly']);

function camelToKebab(str) {
  return String(str).replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
}

function decodeEntities(str) {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseCompound(part) {
  let rest = part.trim();
  let tag = null;
  let id = null;
  const classes = [];
  const attrs = [];
  const pseudos = [];

  const tagMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(rest);
  if (tagMatch) {
    tag = tagMatch[0].toUpperCase();
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length > 0) {
    if (rest[0] === '#') {
      const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m) break;
      id = m[1];
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '.') {
      const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m) break;
      classes.push(m[1]);
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      const m = /^\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(rest);
      if (!m) break;
      const val = m[2] ?? m[3] ?? m[4] ?? null;
      attrs.push([m[1].toLowerCase(), val]);
      rest = rest.slice(m[0].length);
    } else if (rest[0] === ':') {
      const m = /^:([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m) break;
      pseudos.push(m[1]);
      rest = rest.slice(m[0].length);
    } else {
      break;
    }
  }
  return { tag, id, classes, attrs, pseudos };
}

function matchesCompound(node, spec) {
  if (!node || node.nodeType !== 1) return false;
  if (spec.tag && node.tagName !== spec.tag) return false;
  if (spec.id && node.id !== spec.id) return false;
  if (spec.classes.length) {
    const list = new Set(String(node.className || '').split(/\s+/).filter(Boolean));
    for (const c of spec.classes) if (!list.has(c)) return false;
  }
  for (const [k, v] of spec.attrs) {
    if (!node.hasAttribute(k)) return false;
    if (v !== null && node.getAttribute(k) !== v) return false;
  }
  for (const p of spec.pseudos) {
    if (p === 'checked' && !node.checked) return false;
    if (p === 'disabled' && !node.disabled) return false;
  }
  return true;
}

function matchesSelector(node, selector) {
  const groups = String(selector || '').split(',').map(s => s.trim()).filter(Boolean);
  for (const group of groups) {
    const parts = group.split(/\s+/).map(parseCompound);
    if (!parts.length) continue;
    if (!matchesCompound(node, parts[parts.length - 1])) continue;
    let cur = node.parentNode;
    let idx = parts.length - 2;
    while (idx >= 0 && cur) {
      if (matchesCompound(cur, parts[idx])) idx--;
      cur = cur.parentNode;
    }
    if (idx < 0) return true;
  }
  return false;
}

class MiniTextNode {
  constructor(text) {
    this.nodeType = 3;
    this.parentNode = null;
    this.textContent = String(text ?? '');
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
}

class MiniElement {
  constructor(tagName, ownerDocument) {
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this._attrs = new Map();
    this._listeners = new Map();
    this._checked = false;
    this._value = undefined;
    this.indeterminate = false;
    this.returnValue = '';
    this.colSpan = 1;
    this.max = 1;
    this.rows = 2;

    this.dataset = new Proxy(
      {},
      {
        get: (_, prop) => {
          if (typeof prop !== 'string') return undefined;
          return this._attrs.get(`data-${camelToKebab(prop)}`);
        },
        set: (_, prop, value) => {
          if (typeof prop !== 'string') return false;
          this._attrs.set(`data-${camelToKebab(prop)}`, String(value));
          return true;
        },
        deleteProperty: (_, prop) => {
          if (typeof prop !== 'string') return false;
          this._attrs.delete(`data-${camelToKebab(prop)}`);
          return true;
        },
        has: (_, prop) => typeof prop === 'string' && this._attrs.has(`data-${camelToKebab(prop)}`),
      },
    );
  }

  get children() {
    return this.childNodes.filter(n => n.nodeType === 1);
  }

  get options() {
    return this.children.filter(n => n.tagName === 'OPTION');
  }

  get id() { return this._attrs.get('id') || ''; }
  set id(v) { this.setAttribute('id', v); }

  get className() { return this._attrs.get('class') || ''; }
  set className(v) { this.setAttribute('class', v); }

  get name() { return this._attrs.get('name') || ''; }
  set name(v) { this.setAttribute('name', v); }

  get content() { return this._attrs.get('content') || ''; }
  set content(v) { this.setAttribute('content', v); }

  get type() { return this._attrs.get('type') || ''; }
  set type(v) { this.setAttribute('type', v); }

  get title() { return this._attrs.get('title') || ''; }
  set title(v) { this.setAttribute('title', v); }

  get placeholder() { return this._attrs.get('placeholder') || ''; }
  set placeholder(v) { this.setAttribute('placeholder', v); }

  get hidden() { return this._attrs.has('hidden'); }
  set hidden(v) {
    if (v) this._attrs.set('hidden', '');
    else this._attrs.delete('hidden');
  }

  get disabled() { return this._attrs.has('disabled'); }
  set disabled(v) {
    if (v) this._attrs.set('disabled', '');
    else this._attrs.delete('disabled');
  }

  get open() { return this._attrs.has('open'); }
  set open(v) {
    if (v) this._attrs.set('open', '');
    else this._attrs.delete('open');
  }

  get checked() { return this._checked; }
  set checked(v) {
    this._checked = Boolean(v);
    if (this._checked) this._attrs.set('checked', '');
    else this._attrs.delete('checked');
  }

  get value() {
    if (this.tagName === 'SELECT') {
      const opts = this.options;
      if (this._value !== undefined && opts.some(o => o.value === this._value)) return this._value;
      return opts[0]?.value ?? '';
    }
    if (this._value !== undefined) return this._value;
    if (this._attrs.has('value')) return this._attrs.get('value');
    if (this.tagName === 'OPTION') return this.textContent;
    return '';
  }
  set value(v) {
    this._value = String(v ?? '');
    if (this.tagName !== 'SELECT') this._attrs.set('value', this._value);
  }

  get valueAsNumber() {
    return Number(this.value);
  }

  get text() {
    return this.textContent;
  }
  set text(v) {
    this.textContent = v;
  }

  get textContent() {
    return this.childNodes.map(n => n.textContent).join('');
  }
  set textContent(v) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    const s = String(v ?? '');
    if (s.length) {
      const tn = new MiniTextNode(s);
      tn.parentNode = this;
      this.childNodes.push(tn);
    }
  }

  setAttribute(name, value) {
    const k = String(name).toLowerCase();
    const v = String(value ?? '');
    if (k === 'id') {
      const oldId = this._attrs.get('id');
      if (oldId && this.ownerDocument._byId.get(oldId) === this) {
        this.ownerDocument._byId.delete(oldId);
      }
      if (v) this.ownerDocument._byId.set(v, this);
    }
    if (k === 'checked') this._checked = true;
    if (k === 'value') this._value = v;
    this._attrs.set(k, v);
  }

  getAttribute(name) {
    const k = String(name).toLowerCase();
    return this._attrs.has(k) ? this._attrs.get(k) : null;
  }

  hasAttribute(name) {
    return this._attrs.has(String(name).toLowerCase());
  }

  removeAttribute(name) {
    const k = String(name).toLowerCase();
    if (k === 'checked') this._checked = false;
    this._attrs.delete(k);
  }

  append(...items) {
    for (const item of items) {
      if (item === null || item === undefined) continue;
      const node = typeof item === 'string' ? new MiniTextNode(item) : item;
      if (node.parentNode) node.remove();
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }

  replaceChildren(...items) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this.append(...items);
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }

  insertRow() {
    const tr = this.ownerDocument.createElement('tr');
    this.append(tr);
    return tr;
  }

  insertCell() {
    const td = this.ownerDocument.createElement('td');
    this.append(td);
    return td;
  }

  showModal() {
    this.open = true;
  }

  close(returnValue) {
    if (returnValue !== undefined) this.returnValue = String(returnValue);
    this.open = false;
    this.dispatchEvent({ type: 'close', bubbles: false });
  }

  focus() {}
  select() {}
  setSelectionRange() {}
  reportValidity() { return true; }

  addEventListener(type, fn, opts) {
    if (typeof fn !== 'function') return;
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push({ fn, once: Boolean(opts?.once) });
  }

  dispatchEvent(rawEvent) {
    const type = typeof rawEvent === 'string' ? rawEvent : rawEvent.type;
    const bubbles = rawEvent?.bubbles !== false;
    let stopped = false;
    let defaultPrevented = false;
    const ev = {
      type,
      bubbles,
      target: this,
      currentTarget: this,
      get defaultPrevented() { return defaultPrevented; },
      preventDefault() { defaultPrevented = true; },
      stopPropagation() { stopped = true; },
      key: rawEvent?.key,
      isComposing: rawEvent?.isComposing,
    };

    let cur = this;
    while (cur && !stopped) {
      ev.currentTarget = cur;
      const list = cur._listeners?.get(type);
      if (list && list.length) {
        const snapshot = [...list];
        for (const entry of snapshot) {
          if (entry.once) {
            const idx = list.indexOf(entry);
            if (idx >= 0) list.splice(idx, 1);
          }
          entry.fn.call(cur, ev);
          if (stopped) break;
        }
      }
      if (!bubbles) break;
      cur = cur.parentNode;
    }
    return !defaultPrevented;
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click', bubbles: true });
  }

  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = node => {
      for (const child of node.childNodes) {
        if (child.nodeType !== 1) continue;
        if (matchesSelector(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

export function createMiniDomFromHtml(html) {
  const doc = {
    _byId: new Map(),
    hidden: false,
    documentElement: null,
    head: null,
    body: null,
    createElement(tag) {
      return new MiniElement(tag, doc);
    },
    createTextNode(text) {
      return new MiniTextNode(text);
    },
    getElementById(id) {
      return doc._byId.get(id) || null;
    },
    querySelector(sel) {
      return doc.documentElement?.querySelector(sel) || null;
    },
    querySelectorAll(sel) {
      return doc.documentElement?.querySelectorAll(sel) || [];
    },
    execCommand() {
      return true;
    },
  };

  const root = new MiniElement('html', doc);
  doc.documentElement = root;
  const stack = [root];

  const stripped = String(html)
    .replace(/<!doctype[^>]*>/i, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  const tokenRe = /<(\/)?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(stripped)) !== null) {
    const [, isClose, rawTag, rawAttrs, rawText] = m;
    const parent = stack[stack.length - 1];
    if (rawText !== undefined) {
      if (rawText.length) {
        const tn = new MiniTextNode(decodeEntities(rawText));
        tn.parentNode = parent;
        parent.childNodes.push(tn);
      }
      continue;
    }

    const tag = rawTag.toLowerCase();
    if (isClose) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === tag.toUpperCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    if (tag === 'html') {
      continue;
    }

    const node = new MiniElement(tag, doc);
    const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am;
    while ((am = attrRe.exec(rawAttrs || '')) !== null) {
      const k = am[1].toLowerCase();
      const v = am[2] ?? am[3] ?? am[4];
      if (v === undefined) {
        if (BOOL_ATTRS.has(k) || k.startsWith('data-') || k.startsWith('aria-')) {
          node.setAttribute(k, '');
        }
      } else {
        node.setAttribute(k, decodeEntities(v));
      }
    }

    parent.append(node);
    if (tag === 'head') doc.head = node;
    if (tag === 'body') doc.body = node;

    const selfClose = /\/\s*$/.test(rawAttrs || '') || VOID_TAGS.has(tag);
    if (!selfClose) stack.push(node);
  }

  class MiniOption extends MiniElement {
    constructor(text = '', value) {
      super('option', doc);
      this.textContent = text;
      this.value = value !== undefined ? String(value) : String(text);
    }
  }

  return { document: doc, Option: MiniOption };
}
