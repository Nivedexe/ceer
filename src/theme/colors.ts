export const Colors = {
  bg: '#080A0F',
  surface: '#111520',
  surfaceElevated: '#181E2E',
  surfaceHighlight: '#232B40',
  border: '#262F45',
  textPrimary: '#F8FAFC',
  textSecondary: '#94A3B8',
  textMuted: '#64748B',
  recordRed: '#FF3358',
  recordRedSoft: 'rgba(255, 51, 88, 0.16)',
  cyan: '#00E5FF',
  cyanSoft: 'rgba(0, 229, 255, 0.15)',
  violet: '#8B5CF6',
  violetSoft: 'rgba(139, 92, 246, 0.18)',
  amber: '#F59E0B',
  amberSoft: 'rgba(245, 158, 11, 0.18)',
  emerald: '#10B981',
  emeraldSoft: 'rgba(16, 185, 129, 0.16)',
};

export function formatDurationMs(ms: number, includeTenths = true): string {
  const safe = Math.max(0, Math.round(ms));
  const totalSec = Math.floor(safe / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  const tenths = Math.floor((safe % 1000) / 100);
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return includeTenths ? `${mm}:${ss}.${tenths}` : `${mm}:${ss}`;
}
