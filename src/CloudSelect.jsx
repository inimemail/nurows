import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { autoUpdate, computePosition, flip, hide, offset, shift, size } from '@floating-ui/dom';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import { MOBILE_DIALOG_MEDIA } from './mobile-viewport.js';

const NO_OPTIONS = [];

export default function CloudSelect({ label, hideLabel, value, onChange, items = NO_OPTIONS, none, required, disabled, placeholder, selectedLabel }) {
  const id = useId(), anchor = useRef(null), popup = useRef(null), search = useRef(null);
  const dismiss = useRef(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(-1);
  const [mobile, setMobile] = useState(false);
  const item = items.find(option => String(option.id) === String(value));
  const picked = item?.name ?? item?.label ?? selectedLabel ?? (value || none || placeholder || '请选择');
  const options = useMemo(() => !open ? NO_OPTIONS : (none !== undefined && !required ? [{ id: '', name: none }, ...items] : items), [open, items, none, required]);
  const keyword = query.trim().toLowerCase();
  const searchable = options.length > 7;
  const matched = useMemo(() => !keyword ? options : options.filter(option =>
    [option.id, option.name || option.label, option.detail].some(part => String(part ?? '').toLowerCase().includes(keyword))), [options, keyword]);
  const shown = matched.length > 120 ? matched.slice(0, 120) : matched;
  const dialog = open && anchor.current?.closest('.dialog');
  const host = open && ((mobile ? dialog?.parentElement : dialog) || document.body);

  function close(focus = false) {
    setOpen(false);
    if (focus) anchor.current?.focus({ preventScroll: true });
  }

  function choose(option) {
    if (option.disabled) return;
    onChange(String(option.id));
    close(true);
  }

  useLayoutEffect(() => {
    if (!open || !popup.current || !anchor.current) return;
    if (mobile) {
      dismiss.current?.focus({ preventScroll: true });
      return;
    }
    const element = popup.current;
    let ready = true;
    const update = () => computePosition(anchor.current, element, {
      placement: 'bottom-start', strategy: host === document.body ? 'fixed' : 'absolute',
      middleware: [offset(6), flip({ padding: 10 }), shift({ padding: 10 }), size({
        padding: 10,
        apply({ availableHeight, availableWidth, rects }) {
          Object.assign(element.style, { maxHeight: Math.min(320, availableHeight) + 'px',
            width: Math.min(availableWidth, Math.max(220, rects.reference.width)) + 'px' });
        }
      }), hide()]
    }).then(({ x, y, strategy, middlewareData }) => {
      if (!ready) return;
      const hidden = middlewareData.hide?.referenceHidden;
      Object.assign(element.style, { position: strategy, left: x + 'px', top: y + 'px', visibility: hidden ? 'hidden' : 'visible' });
    });
    const stop = autoUpdate(anchor.current, element, update);
    const frame = requestAnimationFrame(() => {
      if (searchable && !matchMedia('(pointer: coarse)').matches) search.current?.focus({ preventScroll: true });
    });
    return () => { ready = false; cancelAnimationFrame(frame); stop(); };
  }, [host, open, mobile, searchable]);

  useEffect(() => {
    if (!open) return;
    const outside = event => {
      if (event.target.classList?.contains('cloud-select-scrim')) return;
      if (!popup.current?.contains(event.target) && !anchor.current?.contains(event.target)) setOpen(false);
    };
    const viewport = matchMedia(MOBILE_DIALOG_MEDIA);
    const resize = event => setMobile(event.matches);
    viewport.addEventListener('change', resize);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      viewport.removeEventListener('change', resize);
    };
  }, [open]);

  useEffect(() => {
    if (active >= 0) popup.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  function toggle() {
    if (open) { close(); return; }
    setMobile(matchMedia(MOBILE_DIALOG_MEDIA).matches); setQuery(''); setActive(-1); setOpen(true);
  }

  function keydown(event) {
    if (!open) {
      if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); toggle(); }
      return;
    }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
    if (mobile && event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      const next = document.activeElement === dismiss.current ? search.current : dismiss.current;
      (next || dismiss.current)?.focus({ preventScroll: true });
    }
    if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      const step = event.key === 'ArrowUp' ? -1 : 1;
      setActive(index => {
        for (let next = index < 0 && step < 0 ? shown.length - 1 : index + step; next >= 0 && next < shown.length; next += step) {
          if (!shown[next].disabled) return next;
        }
        return index;
      });
    }
    if (event.key === 'Enter' && shown[active]) { event.preventDefault(); choose(shown[active]); }
  }

  const menu = host && <div ref={popup} className={'cloud-select-popover ' + (mobile ? 'cloud-select-sheet' : '')}
      role={mobile ? 'dialog' : undefined} aria-modal={mobile || undefined} aria-label={mobile ? label : undefined}
      style={mobile ? undefined : { position: host === document.body ? 'fixed' : 'absolute', left: 0, top: 0, visibility: 'hidden' }} onKeyDown={keydown}>
      {mobile && <div className="cloud-select-sheet-head"><strong>{label}</strong>
        <button ref={dismiss} type="button" className="ghost icon-button" aria-label={'关闭' + label + '列表'} onClick={() => close(true)}><X size={18} /></button>
      </div>}
      {searchable && <label className="cloud-select-search"><Search size={15} /><input ref={search} aria-label={'搜索' + label}
        value={query} onChange={event => { setQuery(event.target.value); setActive(-1); }} placeholder="输入名称或代码" /></label>}
      <div id={id} role="listbox" aria-label={label} className="cloud-select-list">
        {shown.map((option, index) => <button key={option.id} tabIndex={-1} id={id + '-' + index} data-index={index} type="button" role="option"
          className={active === index ? 'active' : ''} aria-selected={String(option.id) === String(value)} disabled={option.disabled}
          onMouseDown={event => event.preventDefault()} onClick={() => choose(option)}>
          <span><strong>{option.name || option.label}</strong>
            {option.detail && <small>{option.detail}</small>}</span>
          {String(option.id) === String(value) && <Check size={15} />}
        </button>)}
        {!shown.length && <p>没有匹配的选项</p>}
        {matched.length > shown.length && <p>输入关键词继续筛选</p>}
      </div>
    </div>;

  return <div className={'cloud-field ' + (hideLabel ? 'cloud-filter' : '')}>
    {!hideLabel && <span>{label}</span>}
    <button className="cloud-select-trigger" ref={anchor} type="button" role="combobox" aria-label={label}
      aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined} aria-required={Boolean(required)}
      aria-activedescendant={open && shown[active] ? id + '-' + active : undefined} disabled={disabled}
      title={String(picked)} onClick={toggle} onKeyDown={keydown}>
      <span className={value ? '' : 'placeholder'}>{picked}</span><ChevronDown size={15} />
    </button>
    {host && createPortal(mobile ? <div className={'cloud-select-mobile-layer' + (dialog ? ' in-dialog' : '')}>
      <div className="cloud-select-scrim" onClick={() => close(true)} />
      {menu}
    </div> : menu, host)}
  </div>;
}
