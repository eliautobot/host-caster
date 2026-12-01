// Small pieces shared by the Your devices screens: the platform tile with its online dot, the 6-digit pairing code, a
// status note, a checkbox. Class prefix aw-devs-.
import { useId, type ReactNode } from 'react';
import { Check, Monitor, type LucideIcon } from 'lucide-react';
import type { AccountDevicePlatform } from '@/core/devices/types';
import { cx } from '../components';
import { PLATFORM_ICON } from './icons';
import './devices.css';

export { PLATFORM_ICON };

/** Platform icon in a rounded tile; `online` adds the status dot (undefined: no dot). */
export function DeviceTile({
  platform,
  online,
  size = 'md',
  tone = 'neutral',
}: {
  platform: AccountDevicePlatform;
  online?: boolean;
  size?: 'sm' | 'md' | 'lg';
  tone?: 'neutral' | 'signal' | 'pending';
}) {
  const Icon = PLATFORM_ICON[platform] ?? Monitor;
  return (
    <span className={cx('aw-devs-tile', `aw-devs-tile--${size}`, tone !== 'neutral' && `aw-devs-tile--${tone}`)} aria-hidden>
      <Icon />
      {online !== undefined && <span className={cx('aw-devs-dot', online && 'is-on')} />}
    </span>
  );
}

/** "Online" with a green dot, or the last-seen line with a grey one. */
export function Presence({ online, children }: { online: boolean; children: ReactNode }) {
  return (
    <span className={cx('aw-devs-presence', online && 'is-on')}>
      <span className="aw-devs-presence__dot" aria-hidden />
      {children}
    </span>
  );
}

/**
 * The 6-digit pairing code, big ('482 913'); read out digit by digit for screen readers. No code yet: two quiet groups
 * while the devices connect.
 */
export function ApprovalCode({ code, size = 'lg', label = 'Code' }: { code?: string; size?: 'md' | 'lg'; label?: string }) {
  const groups = (code ?? '').split(/[\s-]+/).filter(Boolean);
  if (!groups.length) {
    return (
      <span className="aw-devs-codewrap">
        <span className="sr-only">{`${label}: not here yet`}</span>
        <span className={cx('aw-devs-code', `aw-devs-code--${size}`, 'is-loading')} aria-hidden>
          <span>···</span>
          <span>···</span>
        </span>
      </span>
    );
  }
  return (
    <span className="aw-devs-codewrap" data-testid="pair-code">
      {/* read out digit by digit, group by group */}
      <span className="sr-only">{`${label}: ${groups.map((g) => g.split('').join(' ')).join(', ')}`}</span>
      <span className={cx('aw-devs-code', `aw-devs-code--${size}`)} aria-hidden>
        {groups.map((g, i) => (
          <span key={i}>{g}</span>
        ))}
      </span>
    </span>
  );
}

/** A short status line with an icon (pairing notes, a clock that is off). */
export function Note({ tone = 'neutral', icon: Icon, children, action }: { tone?: 'neutral' | 'warn'; icon: LucideIcon; children: ReactNode; action?: ReactNode }) {
  return (
    <div className={cx('aw-devs-note', tone === 'warn' && 'aw-devs-note--warn')} role="status">
      <Icon aria-hidden />
      <p>{children}</p>
      {action}
    </div>
  );
}

/** A checkbox row in the design system's look. */
export function Checkbox({ checked, onChange, children, className }: { checked: boolean; onChange: (on: boolean) => void; children: ReactNode; className?: string }) {
  const id = useId();
  return (
    <label className={cx('aw-devs-check', checked && 'is-on', className)} htmlFor={id}>
      <input id={id} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="aw-devs-check__box" aria-hidden>
        <Check />
      </span>
      <span className="aw-devs-check__label">{children}</span>
    </label>
  );
}
