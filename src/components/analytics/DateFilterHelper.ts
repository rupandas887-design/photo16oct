import {
  getCurrentMonthRangeYMD,
  getLocalTodayYMD,
  isWithinInclusiveDateRange,
  normalizeDateRangeBounds
} from '../../utils/dateSortingAndFiltering';

export type DatePreset =
  | 'Today'
  | 'Yesterday'
  | 'Last 7 Days'
  | 'Last 30 Days'
  | 'This Month'
  | 'Last Month'
  | 'This Year'
  | 'All Time'
  | 'Custom Range';

export interface DateRange {
  start: string; // YYYY-MM-DD (or '' for unbounded)
  end: string; // YYYY-MM-DD (or '' for unbounded)
}

export const getTodayRef = (): string => getLocalTodayYMD();

// Dynamic local calendar today (replaces legacy hardcoded '2026-06-17')
export const TODAY_REF = getLocalTodayYMD();

export function getPresetDateRange(preset: DatePreset, customStart = '', customEnd = ''): DateRange {
  const now = new Date();
  const todayStr = getLocalTodayYMD(now);
  const year = now.getFullYear();
  const month = now.getMonth();

  switch (preset) {
    case 'Today':
      return { start: todayStr, end: todayStr };
    case 'Yesterday': {
      const yesterday = new Date(year, month, now.getDate() - 1);
      const yStr = getLocalTodayYMD(yesterday);
      return { start: yStr, end: yStr };
    }
    case 'Last 7 Days': {
      const start = new Date(year, month, now.getDate() - 6);
      return { start: getLocalTodayYMD(start), end: todayStr };
    }
    case 'Last 30 Days': {
      const start = new Date(year, month, now.getDate() - 29);
      return { start: getLocalTodayYMD(start), end: todayStr };
    }
    case 'This Month': {
      return getCurrentMonthRangeYMD(now);
    }
    case 'Last Month': {
      const firstPrev = new Date(year, month - 1, 1);
      const lastPrev = new Date(year, month, 0);
      return {
        start: getLocalTodayYMD(firstPrev),
        end: getLocalTodayYMD(lastPrev)
      };
    }
    case 'This Year': {
      return {
        start: `${year}-01-01`,
        end: `${year}-12-31`
      };
    }
    case 'All Time': {
      return { start: '', end: '' };
    }
    case 'Custom Range': {
      const bounds = normalizeDateRangeBounds(customStart, customEnd);
      return {
        start: bounds.start || '',
        end: bounds.end || ''
      };
    }
    default:
      return {
        start: `${year}-01-01`,
        end: `${year}-12-31`
      };
  }
}

export function isDateInRange(dateStr: string | undefined | null, range: DateRange): boolean {
  return isWithinInclusiveDateRange(dateStr, range?.start, range?.end);
}
