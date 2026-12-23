"use client";

import { Check, ChevronDown } from "lucide-react";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

const gap = 6;
const edge = 12;
const maxHeight = 252;

export function OpportunityFilter({
  label,
  placeholder,
  options,
  value,
  onChange,
}: {
  label: string;
  placeholder: string;
  options: readonly string[];
  value: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLUListElement>(null);
  const search = useRef({ text: "", time: 0 });
  const [active, setActive] = useState<number | null>(null);
  const open = active !== null;
  const selected = options.indexOf(value) + 1;
  const items = [placeholder, ...options];

  useLayoutEffect(() => {
    if (!open) return;
    const button = trigger.current!;
    const list = menu.current!;
    const viewport = window.visualViewport;
    function place() {
      const rect = button.getBoundingClientRect();
      const top = viewport?.offsetTop ?? 0;
      const bottom = top + (viewport?.height ?? window.innerHeight);
      if (rect.bottom <= top || rect.top >= bottom) {
        setActive(null);
        return;
      }
      const above = rect.top - top - edge - gap;
      const below = bottom - rect.bottom - edge - gap;
      const up = below < maxHeight && above > below;
      list.style.maxHeight =
        Math.max(0, Math.min(maxHeight, up ? above : below)) + "px";
      list.style.top = up ? "auto" : `calc(100% + ${gap}px)`;
      list.style.bottom = up ? `calc(100% + ${gap}px)` : "auto";
    }
    function outside(event: PointerEvent) {
      if (!button.parentElement?.contains(event.target as Node))
        setActive(null);
    }
    place();
    window.addEventListener("scroll", place);
    window.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    viewport?.addEventListener("resize", place);
    document.addEventListener("pointerdown", outside);
    return () => {
      window.removeEventListener("scroll", place);
      window.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
      viewport?.removeEventListener("resize", place);
      document.removeEventListener("pointerdown", outside);
    };
  }, [open]);

  // Only move the list, never scroll the page to reveal a highlighted row.
  useLayoutEffect(() => {
    if (active === null) return;
    const list = menu.current!;
    const item = list.children[active] as HTMLElement;
    if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop;
    else if (
      item.offsetTop + item.offsetHeight >
      list.scrollTop + list.clientHeight
    )
      list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
  }, [active]);

  function choose(index: number) {
    onChange(index === 0 ? "" : options[index - 1]);
    setActive(null);
    trigger.current?.focus({ preventScroll: true });
  }

  function navigate(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.ctrlKey || event.metaKey) return;
    const last = items.length - 1;
    switch (event.key) {
      case "Escape":
        if (!open) return;
        setActive(null);
        break;
      case "ArrowDown":
        setActive(open ? Math.min(active + 1, last) : selected);
        break;
      case "ArrowUp":
        setActive(open ? Math.max(active - 1, 0) : selected);
        break;
      case "Home":
        setActive(0);
        break;
      case "End":
        setActive(last);
        break;
      case "Enter":
      case " ":
        if (open) choose(active);
        else setActive(selected);
        break;
      default: {
        if (event.key.length !== 1 || event.altKey) return;
        const now = performance.now();
        const key = event.key.toLowerCase();
        const text =
          (now - search.current.time < 650 ? search.current.text : "") + key;
        search.current = { text, time: now };
        const match = items.findIndex((item) =>
          item.toLowerCase().startsWith(text),
        );
        if (match >= 0) setActive(match);
      }
    }
    event.preventDefault();
  }

  return (
    <div className="field opportunity-filter">
      <span id={id + "-label"}>{label}</span>
      <div className="filter-anchor">
        <button
          ref={trigger}
          type="button"
          role="combobox"
          aria-labelledby={id + "-label"}
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          aria-activedescendant={open ? id + "-" + active : undefined}
          onClick={() => setActive(open ? null : selected)}
          onBlur={() => setActive(null)}
          onKeyDown={navigate}
        >
          <span>{value || placeholder}</span>
          <ChevronDown size={15} aria-hidden />
        </button>
        {open && (
          <ul
            id={id}
            role="listbox"
            aria-labelledby={id + "-label"}
            ref={menu}
            onMouseDown={(event) => event.preventDefault()}
          >
            {items.map((item, index) => (
              <li
                key={item}
                id={id + "-" + index}
                role="option"
                aria-selected={selected === index}
                data-active={active === index}
                onClick={() => choose(index)}
              >
                {item}
                {selected === index && <Check size={16} aria-hidden />}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
