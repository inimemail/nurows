import { useEffect, useMemo, useRef, useState } from 'react';
import { GripVertical } from 'lucide-react';
import { dnsGuardOrder, moveDnsGuard } from '../shared/dns-guard-order.js';

export default function GuardSortableList({ items, records, order, scope, api, onState, onOrder, toast, onSaving, onReorder, resource = 'dns-guards', orderKey = 'dnsGuardOrder', disabled = false, showHandle = true, dragFromContent = false, children }) {
  const [preview, setPreview] = useState(null);
  const [saving, setSaving] = useState(false);
  const root = useRef(null);
  const drag = useRef(null);
  const frame = useRef(0);
  const pending = useRef(false);
  const suppressClick = useRef(false);
  const mounted = useRef(true);
  const currentOrder = useMemo(() => dnsGuardOrder(records, order || []), [records, order]);
  const visible = useMemo(() => {
    const byId = new Map(items.map(item => [item.id, item]));
    return (preview ? dnsGuardOrder(records, preview) : currentOrder).map(id => byId.get(id)).filter(Boolean);
  }, [items, records, currentOrder, preview]);

  const cancel = () => {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    const value = drag.current;
    drag.current = null;
    if (value?.handle.hasPointerCapture?.(value.pointerId)) value.handle.releasePointerCapture(value.pointerId);
    value?.source?.classList.remove('is-dragging');
    if (value?.target) value.target.element.classList.remove(`drop-${value.target.placement}`);
  };
  useEffect(() => {
    mounted.current = true;
    const hidden = () => { if (document.hidden) cancel(); };
    window.addEventListener('blur', cancel);
    window.addEventListener('resize', cancel);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      mounted.current = false;
      cancel();
      window.removeEventListener('blur', cancel);
      window.removeEventListener('resize', cancel);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, []);
  // Filtering while dragging must not drop onto a now-hidden task.
  const ids = useMemo(() => visible.map(item => item.id).join('|'), [visible]);
  useEffect(() => { cancel(); }, [scope, ids, disabled, showHandle, dragFromContent]);
  useEffect(() => { if (drag.current) drag.current.rows = null; }, [visible]);

  const save = async (id, targetId, placement) => {
    if (pending.current || disabled) return;
    const next = moveDnsGuard(currentOrder, id, targetId, placement);
    if (next.every((value, index) => value === currentOrder[index])) return;
    if (onSaving?.(true) === false) { toast('正在保存排序，请稍候'); return; }
    pending.current = true;
    setSaving(true);
    setPreview(next);
    try {
      if (onReorder) await onReorder({ id, targetId, placement });
      else {
        const data = await api(`/api/${resource}/order`, { method: 'PUT', timeoutMs: 15000, body: JSON.stringify({ id, targetId, placement }) });
        if (!Array.isArray(data[orderKey])) throw new Error('服务器未返回排序结果');
        if (onOrder) onOrder(data);
        else onState(current => ({ ...current, [orderKey]: data[orderKey] }));
      }
      toast('排序已保存');
    } catch (error) { toast(`排序保存失败：${error.message}`); }
    finally {
      pending.current = false;
      onSaving?.(false);
      if (mounted.current) { setSaving(false); setPreview(null); }
    }
  };

  const track = (timestamp, final = false) => {
    frame.current = 0;
    const value = drag.current;
    if (!value?.moved) return;
    if (!value.rows) {
      const offset = value.scroller.scrollTop;
      value.rows = [...(root.current?.children || [])]
        .filter(row => row.dataset.guardSortId !== value.id)
        .map(element => {
          const rect = element.getBoundingClientRect();
          return { element, id: element.dataset.guardSortId, center: (rect.top + rect.bottom) / 2 + offset };
        });
    }
    const bounds = value.scroller === document.scrollingElement
      ? { top: 0, bottom: window.innerHeight } : value.scroller.getBoundingClientRect();
    const edge = Math.min(64, (bounds.bottom - bounds.top) / 4);
    const speed = value.y < bounds.top + edge ? -1 : value.y > bounds.bottom - edge ? 1 : 0;
    const elapsed = Math.min(32, Math.max(1, timestamp - (value.lastFrameAt ?? timestamp - 16)));
    value.lastFrameAt = timestamp;
    const previousScroll = value.scroller.scrollTop;
    if (speed && !final) value.scroller.scrollTop += speed * Math.max(1, .75 * elapsed);
    const y = value.y + value.scroller.scrollTop;
    let low = 0, high = value.rows.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (value.rows[mid].center < y) low = mid + 1;
      else high = mid;
    }
    const previous = value.rows[low - 1], following = value.rows[low];
    const row = !following || (previous && y - previous.center < following.center - y) ? previous : following;
    const placement = row && (y < row.center ? 'before' : 'after');
    if (row?.element !== value.target?.element || placement !== value.target?.placement) {
      // The pointer only changes two rows. Keep these transient styles out of React rendering.
      if (value.target) value.target.element.classList.remove(`drop-${value.target.placement}`);
      value.target = row ? { element: row.element, targetId: row.id, placement } : null;
      row?.element.classList.add(`drop-${placement}`);
    }
    if (!final && previousScroll !== value.scroller.scrollTop) frame.current = requestAnimationFrame(track);
  };

  const start = (event, id) => {
    if (disabled || pending.current || visible.length < 2 || (event.pointerType === 'mouse' && event.button !== 0) || event.isPrimary === false) return;
    if (!dragFromContent) event.preventDefault();
    suppressClick.current = false;
    cancel();
    let scroller = root.current?.parentElement;
    while (scroller && (!/(auto|scroll)/.test(getComputedStyle(scroller).overflowY) || scroller.scrollHeight <= scroller.clientHeight)) scroller = scroller.parentElement;
    drag.current = { id, handle: event.currentTarget, pointerId: event.pointerId, y: event.clientY, startY: event.clientY, startX: event.clientX, moved: false, scroller: scroller || document.scrollingElement };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const move = event => {
    const value = drag.current;
    if (!value || value.pointerId !== event.pointerId) return;
    value.y = event.clientY;
    if (!value.moved && Math.hypot(event.clientX - value.startX, event.clientY - value.startY) > 5) {
      value.moved = true;
      value.source = value.handle.closest?.('[data-guard-sort-id]');
      value.source?.classList.add('is-dragging');
    }
    if (value.moved && !frame.current) frame.current = requestAnimationFrame(track);
  };
  const finish = event => {
    const value = drag.current;
    if (!value || value.pointerId !== event.pointerId) return;
    // Hit-test the final pointer position even if no animation frame ran yet.
    move(event);
    cancelAnimationFrame(frame.current);
    track(value.lastFrameAt ?? 0, true);
    const target = value.moved && value.target;
    suppressClick.current = value.moved;
    cancel();
    if (target) void save(value.id, target.targetId, target.placement);
  };

  return <div className={`guard-sort-list${saving ? ' is-saving' : ''}`} ref={root} aria-busy={saving}>
    {visible.map((item, index) => <div key={item.id} data-guard-sort-id={item.id}
      className="guard-sort-item">
      {showHandle ? <button className="guard-sort-handle" type="button" disabled={disabled || saving || visible.length < 2}
        aria-label={`拖动排序：${item.name}`} title="拖动排序，也可用上下方向键移动"
        onPointerDown={event => start(event, item.id)} onPointerMove={move} onPointerUp={finish}
        onPointerCancel={cancel} onLostPointerCapture={cancel}
        onKeyDown={event => {
          if (event.key === 'Escape') { cancel(); return; }
          const target = visible[index + (event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0)];
          if (!['ArrowUp', 'ArrowDown'].includes(event.key) || !target) return;
          event.preventDefault();
          cancel();
          void save(item.id, target.id, event.key === 'ArrowUp' ? 'before' : 'after');
        }}>
        <GripVertical size={14} aria-hidden="true" />
      </button> : null}
      {children(item, dragFromContent ? {
        onPointerDown: event => {
          if (event.isPrimary === false) return;
          suppressClick.current = false;
          const control = event.target?.closest('button, a, input, select, textarea, [contenteditable], [role="button"]');
          if (control && control !== event.currentTarget) return;
          if (event.pointerType === 'touch' && !event.target?.closest('[data-sort-touch-target]')) return;
          start(event, item.id);
        },
        onPointerMove: move,
        onPointerUp: finish,
        onPointerCancel: cancel,
        onLostPointerCapture: cancel,
        onClickCapture: event => {
          if (!suppressClick.current || event.detail === 0) return;
          suppressClick.current = false;
          event.preventDefault();
          event.stopPropagation();
        }
      } : undefined)}
    </div>)}
  </div>;
}
