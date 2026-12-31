/* FlClash Anchored Liquid-Glass Dropdown Menus
 * Progressively enhances `.select-shell > select` while keeping the underlying
 * <select> in the DOM and synchronized for accessibility and automated tests.
 * Zero innerHTML, strict-CSP safe, Top-Layer (<dialog>) aware, MiniDOM safe.
 */

const instances = new WeakMap();
let openInstance = null;
let globalListenersBound = false;
let scrollRafId = 0;

function isRealBrowser() {
  return (
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    typeof document.createElementNS === 'function' &&
    typeof Element !== 'undefined' &&
    typeof Element.prototype?.getBoundingClientRect === 'function'
  );
}

function makeSvgIcon(pathD, size = 14) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', pathD);
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.8');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

function closeOpenMenu(restoreFocus = false) {
  if (!openInstance) return;
  const inst = openInstance;
  openInstance = null;
  inst.close(restoreFocus);
}

function getStickyHeaderBottom(trigger) {
  if (trigger.closest?.('.header-card')) return 0;
  const header = document.querySelector?.('.header-card');
  if (!header || typeof header.getBoundingClientRect !== 'function') return 0;
  const hRect = header.getBoundingClientRect();
  return hRect.height > 0 && hRect.bottom > 0 && hRect.top <= 24 ? hRect.bottom : 0;
}

function isTriggerClippedOut(trigger) {
  const rect = trigger.getBoundingClientRect();
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 720;
  if (rect.width === 0 && rect.height === 0) return true;

  const hostDialog = trigger.closest?.('dialog[open]');
  if (hostDialog) {
    const clipEl = trigger.closest?.('.modal-body') || hostDialog;
    const cRect = clipEl.getBoundingClientRect();
    return (
      rect.bottom <= cRect.top + 2 ||
      rect.top >= cRect.bottom - 2 ||
      rect.right <= cRect.left + 2 ||
      rect.left >= cRect.right - 2
    );
  }

  const topClip = getStickyHeaderBottom(trigger);
  return rect.bottom <= topClip + 2 || rect.top >= vh - 2 || rect.right <= 2 || rect.left >= vw - 2;
}

function bindGlobalListeners() {
  if (globalListenersBound || !isRealBrowser()) return;
  globalListenersBound = true;

  document.addEventListener('pointerdown', event => {
    if (!openInstance) return;
    const t = event.target;
    if (openInstance.menu?.contains(t) || openInstance.trigger.contains(t)) return;
    closeOpenMenu(false);
  }, true);

  document.addEventListener('keydown', event => {
    if (!openInstance) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeOpenMenu(true);
    }
  }, true);

  window.addEventListener('resize', () => {
    if (openInstance) openInstance.reposition();
  }, { passive: true });

  window.addEventListener('scroll', event => {
    if (!openInstance) return;
    const t = event.target;
    if (openInstance.menu && t && openInstance.menu.contains?.(t)) return;
    const affectsTrigger =
      t === window ||
      t === document ||
      t === document.documentElement ||
      t === document.body ||
      (typeof t?.contains === 'function' && t.contains(openInstance.trigger));
    if (!affectsTrigger) return;
    if (scrollRafId) return;
    scrollRafId = requestAnimationFrame(() => {
      scrollRafId = 0;
      if (!openInstance) return;
      if (isTriggerClippedOut(openInstance.trigger)) {
        closeOpenMenu(false);
      } else {
        openInstance.reposition();
      }
    });
  }, { capture: true, passive: true });
}

function enhanceSelect(select) {
  if (!select || instances.has(select)) return;
  const shell = select.closest?.('.select-shell');
  if (!shell) return;

  select.classList.add('sr-select');
  select.setAttribute('tabindex', '-1');

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'fl-select-trigger lg-interactive';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  const ariaLabel = select.getAttribute('aria-label');
  if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel);

  const labelSpan = document.createElement('span');
  labelSpan.className = 'fl-select-label';
  const chevron = makeSvgIcon('M4 6l4 4 4-4', 14);
  chevron.classList.add('fl-select-chevron');
  trigger.append(labelSpan, chevron);
  shell.append(trigger);

  let menu = null;
  let closingMenuNode = null;
  let activeIndex = -1;
  let removeTimer = 0;
  let renderedOptionsSig = '';
  let renderedValue = '';

  function flushClosingMenu() {
    if (removeTimer) {
      clearTimeout(removeTimer);
      removeTimer = 0;
    }
    if (closingMenuNode) {
      closingMenuNode.remove();
      closingMenuNode = null;
    }
  }

  const getOptions = () => [...select.options];
  const getOptionsSignature = () => getOptions().map(o => `${o.value}\0${o.textContent || ''}\0${o.disabled ? 1 : 0}`).join('\x1f');

  function updateTrigger() {
    const opts = getOptions();
    const selected = opts.find(o => o.value === select.value) || opts[select.selectedIndex] || opts[0];
    labelSpan.textContent = selected ? selected.textContent : '请选择';
    trigger.disabled = Boolean(select.disabled || opts.length === 0);
  }

  function highlightOption(index) {
    if (!menu) return;
    const items = [...menu.querySelectorAll('.fl-dropdown-item')];
    if (!items.length) return;
    const clamped = Math.max(0, Math.min(items.length - 1, index));
    activeIndex = clamped;
    items.forEach((btn, i) => {
      btn.dataset.active = String(i === clamped);
    });
    const el = items[clamped];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }

  function selectValue(val) {
    const changed = select.value !== val;
    select.value = val;
    updateTrigger();
    closeOpenMenu(true);
    if (changed) {
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function populateMenuItems(list) {
    const opts = getOptions();
    renderedOptionsSig = getOptionsSignature();
    renderedValue = select.value;
    activeIndex = -1;
    const nodes = opts.map((opt, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fl-dropdown-item';
      btn.setAttribute('role', 'option');
      const isSelected = opt.value === select.value;
      btn.setAttribute('aria-selected', String(isSelected));
      btn.dataset.value = opt.value;
      btn.disabled = Boolean(opt.disabled);

      const text = document.createElement('span');
      text.className = 'fl-dropdown-item-label';
      text.textContent = opt.textContent || opt.value;
      btn.append(text);

      if (isSelected) {
        const chk = makeSvgIcon('M3.5 8.5l3 3 6-6.5', 14);
        chk.classList.add('fl-dropdown-check');
        btn.append(chk);
        activeIndex = i;
      }

      btn.addEventListener('pointerenter', () => highlightOption(i));
      btn.addEventListener('click', () => {
        if (!btn.disabled) selectValue(opt.value);
      });
      return btn;
    });
    list.replaceChildren(...nodes);
  }

  function buildMenu() {
    const list = document.createElement('div');
    list.className = 'fl-dropdown-menu';
    list.setAttribute('role', 'listbox');
    if (ariaLabel) list.setAttribute('aria-label', ariaLabel);
    populateMenuItems(list);
    return list;
  }

  function reposition() {
    if (!menu) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;

    const hostDialog = trigger.closest?.('dialog[open]');
    let boundLeft = 8;
    let boundTop = hostDialog ? 8 : Math.max(8, getStickyHeaderBottom(trigger) + 6);
    let boundRight = vw - 8;
    let boundBottom = vh - 8;
    let offsetLeft = 0;
    let offsetTop = 0;
    if (hostDialog) {
      const dRect = hostDialog.getBoundingClientRect();
      offsetLeft = dRect.left;
      offsetTop = dRect.top;
      // Clip bounds to the dialog box (dialogs clip overflow for rounded corners)
      boundLeft = Math.max(8, dRect.left + 10);
      boundTop = Math.max(8, dRect.top + 10);
      boundRight = Math.min(vw - 8, dRect.right - 10);
      boundBottom = Math.min(vh - 8, dRect.bottom - 10);
    }

    const menuWidth = Math.min(Math.max(rect.width, 168), Math.max(168, boundRight - boundLeft));
    const desiredHeight = Math.min(286, getOptions().length * 36 + 12);
    const spaceBelow = Math.max(0, boundBottom - rect.bottom - 6);
    const spaceAbove = Math.max(0, rect.top - boundTop - 6);
    const openUp = spaceBelow < Math.min(desiredHeight, 180) && spaceAbove > spaceBelow;
    const maxHeight = Math.max(96, Math.min(286, openUp ? spaceAbove : spaceBelow));
    const left = Math.max(boundLeft, Math.min(rect.left, boundRight - menuWidth)) - offsetLeft;

    menu.dataset.placement = openUp ? 'top' : 'bottom';
    menu.style.minWidth = `${Math.round(menuWidth)}px`;
    menu.style.maxWidth = `${Math.min(420, Math.round(boundRight - boundLeft))}px`;
    menu.style.maxHeight = `${Math.round(maxHeight)}px`;
    menu.style.left = `${Math.round(left)}px`;

    const actualHeight = Math.min(maxHeight, Math.max(menu.scrollHeight || 0, 0) || desiredHeight);
    const top = (openUp
      ? Math.max(boundTop, rect.top - actualHeight - 6)
      : Math.min(boundBottom - actualHeight, rect.bottom + 6)) - offsetTop;
    menu.style.top = `${Math.round(top)}px`;
  }

  function close(restoreFocus = false) {
    if (!menu) return;
    flushClosingMenu();
    const closingMenu = menu;
    menu = null;
    closingMenuNode = closingMenu;
    trigger.setAttribute('aria-expanded', 'false');
    closingMenu.classList.remove('is-open');
    closingMenu.classList.add('is-closing');
    removeTimer = setTimeout(() => {
      removeTimer = 0;
      if (closingMenuNode === closingMenu) closingMenuNode = null;
      closingMenu.remove();
    }, 150);
    if (restoreFocus && typeof trigger.focus === 'function') {
      trigger.focus();
    }
  }

  function open() {
    if (trigger.disabled) return;
    if (openInstance && openInstance !== api) closeOpenMenu(false);
    if (menu) {
      closeOpenMenu(true);
      return;
    }
    flushClosingMenu();

    menu = buildMenu();
    const hostDialog = trigger.closest?.('dialog[open]');
    (hostDialog || document.body).append(menu);
    reposition();
    trigger.setAttribute('aria-expanded', 'true');
    openInstance = api;

    requestAnimationFrame(() => {
      if (!menu) return;
      menu.classList.add('is-open');
      if (activeIndex >= 0) highlightOption(activeIndex);
      else highlightOption(0);
    });
  }

  trigger.addEventListener('click', () => open());
  trigger.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
      if (!menu) {
        event.preventDefault();
        open();
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        highlightOption(activeIndex + 1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        highlightOption(activeIndex - 1);
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        const items = [...menu.querySelectorAll('.fl-dropdown-item')];
        items[activeIndex]?.click();
      }
    } else if (event.key === 'Home' && menu) {
      event.preventDefault();
      highlightOption(0);
    } else if (event.key === 'End' && menu) {
      event.preventDefault();
      highlightOption(getOptions().length - 1);
    }
  });

  select.addEventListener('change', () => updateTrigger());

  const api = {
    trigger,
    get menu() { return menu; },
    sync() {
      updateTrigger();
      if (menu && openInstance === api) {
        const nextSig = getOptionsSignature();
        if (nextSig === renderedOptionsSig && select.value === renderedValue) return;
        const prevScrollTop = menu.scrollTop;
        populateMenuItems(menu);
        reposition();
        menu.scrollTop = prevScrollTop;
      }
    },
    reposition,
    close,
  };

  instances.set(select, api);
  updateTrigger();
}

export function initDropdowns(root = document) {
  if (!isRealBrowser()) return;
  bindGlobalListeners();
  const selects = root.querySelectorAll?.('.select-shell > select') || [];
  for (const sel of selects) {
    enhanceSelect(sel);
  }
}

export function syncDropdown(select) {
  if (!select) return;
  const api = instances.get(select);
  if (api) api.sync();
}
