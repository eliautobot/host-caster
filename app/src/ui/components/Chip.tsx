import type { ReactNode } from 'react';
import { X, type LucideIcon } from 'lucide-react';
import { cx } from './cx';
import './Chip.css';

export interface ChipProps {
  children: ReactNode;
  icon?: LucideIcon;
  selected?: boolean;
  onClick?: () => void;
  onRemove?: () => void;
  /** the remove button's name for screen readers ("Stop playing only Fleetwood Mac") */
  removeLabel?: string;
  size?: 'sm' | 'md';
  className?: string;
}

export function Chip({ children, icon: Icon, selected, onClick, onRemove, removeLabel = 'Remove', size = 'md', className }: ChipProps) {
  const cls = cx('aw-chip', selected && 'aw-chip--selected', size === 'sm' && 'aw-chip--sm', className);
  const body = (
    <>
      {Icon && <Icon aria-hidden />}
      {children}
    </>
  );
  if (onClick && !onRemove) {
    return (
      <button type="button" className={cls} aria-pressed={selected} onClick={onClick}>
        {body}
      </button>
    );
  }
  return (
    <span className={cls}>
      {body}
      {onRemove && (
        <button type="button" className="aw-chip__remove" aria-label={removeLabel} onClick={onRemove}>
          <X size={13} aria-hidden />
        </button>
      )}
    </span>
  );
}
