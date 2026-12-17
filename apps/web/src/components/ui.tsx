import React from 'react';

export function Card({
  className = '',
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`rounded-xl border border-slate-800 bg-slate-900/75 p-5 shadow-sm ${className}`}>
      {children}
    </div>
  );
}

export function Button({
  variant = 'primary',
  size = 'md',
  className = '',
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  size?: 'sm' | 'md';
}) {
  const styles: Record<string, string> = {
    primary: 'bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50',
    secondary: 'bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 disabled:opacity-50',
    danger: 'bg-rose-600/90 hover:bg-rose-500 text-white disabled:opacity-50',
    ghost: 'hover:bg-slate-800 text-slate-300',
  };
  const sizes: Record<string, string> = {
    sm: 'px-2.5 py-1.5 text-xs',
    md: 'px-4 py-2 text-sm',
  };
  return (
    <button
      {...props}
      className={`inline-flex items-center justify-center gap-2 rounded-lg font-medium transition ${styles[variant]} ${sizes[size]} ${className}`}
    />
  );
}

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={`w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:border-blue-500 focus:outline-none ${props.className ?? ''}`}
    />
  );
}

export function Badge({
  color = 'slate',
  children,
}: {
  color?: 'blue' | 'emerald' | 'amber' | 'rose' | 'slate';
  children: React.ReactNode;
}) {
  const colors: Record<string, string> = {
    blue: 'bg-blue-500/15 text-blue-300 border-blue-500/30',
    emerald: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
    amber: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    rose: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
    slate: 'bg-slate-700/40 text-slate-300 border-slate-600/40',
  };
  return (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${colors[color]}`}>
      {children}
    </span>
  );
}

export function ProgressBar({ value, max, colorClass = 'bg-blue-500' }: { value: number; max: number; colorClass?: string }) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
      <div className={`h-full transition-all ${colorClass}`} style={{ width: `${pct}%` }} />
    </div>
  );
}
