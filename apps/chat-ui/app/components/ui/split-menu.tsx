import * as React from 'react';
import { CaretDown } from 'phosphor-react';
import { cn } from '~/lib/utils';
import { Button } from './button';

export interface SplitMenuItem {
  label: string;
  description: string;
  /** A short tag after the label, e.g. "Default" or "Resets". */
  tag?: string;
  onSelect: () => void;
}

/** The menu's widest, and the space it keeps from the edges of the screen (the page gutter). */
const MENU_WIDTH = 288;
const GUTTER = 16;
const GAP = 8;

/**
 * Where the open menu goes, relative to the split button: right-aligned with it when it fits,
 * otherwise slid along so it stays on screen (a button that wraps to the left of a phone screen
 * would push a right-aligned menu off it), and above the button when there is no room below.
 */
function placeMenu(button: DOMRect, menuHeight: number): React.CSSProperties {
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const width = Math.min(MENU_WIDTH, vw - 2 * GUTTER);
  const left = Math.max(GUTTER, Math.min(button.right - width, vw - GUTTER - width));
  const below = vh - button.bottom - GAP;
  const up = menuHeight > below && button.top - GAP > below;
  return {
    width,
    left: left - button.left,
    ...(up ? { bottom: '100%', marginBottom: GAP } : { top: '100%', marginTop: GAP }),
  };
}

/**
 * A button with a menu of variations beside it: the main button does the usual thing, the caret
 * opens the less usual ones, each explained. Escape or a click elsewhere closes it, and focus
 * returns to the caret. The menu is placed when it opens so it is always on screen.
 */
export function SplitMenu({
  label,
  busyLabel,
  busy = false,
  disabled = false,
  icon,
  variant = 'default',
  items,
  onPrimary,
}: {
  label: string;
  busyLabel: string;
  busy?: boolean;
  disabled?: boolean;
  icon?: React.ReactNode;
  variant?: 'default' | 'outline';
  items: SplitMenuItem[];
  onPrimary: () => void;
}) {
  const [open, setOpen] = React.useState(false);
  const root = React.useRef<HTMLDivElement>(null);
  const caret = React.useRef<HTMLButtonElement>(null);
  const menu = React.useRef<HTMLDivElement>(null);
  const menuId = React.useId();
  // Null until measured: the menu renders hidden first, so it never flashes in the wrong place.
  const [placement, setPlacement] = React.useState<React.CSSProperties | null>(null);

  React.useLayoutEffect(() => {
    if (!open) {
      setPlacement(null);
      return;
    }
    const place = () => {
      const box = root.current?.getBoundingClientRect();
      if (box && menu.current) setPlacement(placeMenu(box, menu.current.offsetHeight));
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);

  React.useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        caret.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={root} className="relative inline-flex">
      <Button
        variant={variant}
        onClick={onPrimary}
        disabled={disabled}
        className="rounded-r-none border-r-0"
      >
        {icon}
        {busy ? busyLabel : label}
      </Button>
      <Button
        ref={caret}
        variant={variant}
        disabled={disabled}
        aria-label={`More ways to ${label.toLowerCase()}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen(o => !o)}
        className={cn(
          'rounded-l-none px-2.5',
          variant === 'default' && 'border-l border-l-foreground/15'
        )}
      >
        <CaretDown size={14} aria-hidden />
      </Button>
      {open && (
        <div
          ref={menu}
          id={menuId}
          role="menu"
          style={placement ?? { top: '100%', right: 0, visibility: 'hidden' }}
          className="absolute z-50 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-border-strong bg-popover p-1.5 shadow-lg"
        >
          {items.map(item => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
              className="block w-full rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
            >
              <span className="flex items-center gap-2 text-[15px] font-medium">
                {item.label}
                {item.tag && (
                  <span className="font-mono text-[10px] font-normal uppercase tracking-[0.08em] text-text-2">
                    {item.tag}
                  </span>
                )}
              </span>
              <span className="mt-0.5 block text-[13px] text-text-2">{item.description}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
