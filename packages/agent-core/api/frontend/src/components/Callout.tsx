import { AlertTriangle, Info, Lightbulb } from 'lucide-react';
import type { ReactNode } from 'react';

export type CalloutVariant = 'note' | 'tip' | 'warning';

export interface CalloutProps {
  readonly variant: CalloutVariant;
  readonly title?: string;
  readonly children: ReactNode;
}

const DEFAULT_TITLES: Record<CalloutVariant, string> = {
  note: 'Note',
  tip: 'Tip',
  warning: 'Important',
};

export function Callout({ variant, title, children }: CalloutProps) {
  const heading = title?.trim() || DEFAULT_TITLES[variant];
  const Icon =
    variant === 'tip' ? Lightbulb : variant === 'warning' ? AlertTriangle : Info;

  return (
    <aside className={`callout-box callout-${variant}`} role="note">
      <div className="callout-header">
        <Icon size={16} strokeWidth={2.2} aria-hidden="true" />
        <span>{heading}</span>
      </div>
      <div className="callout-body">{children}</div>
    </aside>
  );
}
