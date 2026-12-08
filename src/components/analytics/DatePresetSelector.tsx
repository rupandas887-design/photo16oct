import React, { useState, useEffect } from 'react';
import { DatePreset, DateRange } from './DateFilterHelper';
import { Filter, RefreshCw, X } from 'lucide-react';
import { DateFilterInput } from '../ui/DateFilterInput';
import { normalizeDateRangeBounds } from '../../utils/dateSortingAndFiltering';
import { formatDateToDDMMYYYY } from '../../utils';

interface DatePresetSelectorProps {
  selectedPreset: DatePreset;
  onPresetChange: (preset: DatePreset) => void;
  customRange: DateRange;
  onCustomRangeChange: (range: DateRange) => void;
}

const PRESETS: DatePreset[] = [
  'Today',
  'Yesterday',
  'Last 7 Days',
  'Last 30 Days',
  'This Month',
  'Last Month',
  'This Year',
  'All Time',
  'Custom Range'
];

export const DatePresetSelector: React.FC<DatePresetSelectorProps> = ({
  selectedPreset,
  onPresetChange,
  customRange,
  onCustomRangeChange
}) => {
  const [internalStart, setInternalStart] = useState(customRange.start);
  const [internalEnd, setInternalEnd] = useState(customRange.end);

  useEffect(() => {
    setInternalStart(customRange.start);
    setInternalEnd(customRange.end);
  }, [customRange.start, customRange.end]);

  const handlePresetClick = (preset: DatePreset) => {
    onPresetChange(preset);
  };

  const handleApplyCustom = () => {
    const bounds = normalizeDateRangeBounds(internalStart, internalEnd);
    const nextStart = bounds.start || '';
    const nextEnd = bounds.end || '';
    setInternalStart(nextStart);
    setInternalEnd(nextEnd);
    onCustomRangeChange({ start: nextStart, end: nextEnd });
  };

  const handleReset = () => {
    setInternalStart('');
    setInternalEnd('');
    onPresetChange('All Time');
    onCustomRangeChange({ start: '', end: '' });
  };

  const hasActiveFilter = selectedPreset !== 'All Time' || Boolean(customRange.start || customRange.end);

  return (
    <div className="bg-zinc-900/60 border border-zinc-850 p-4 rounded-2xl flex flex-col gap-3.5 shadow-md">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <div className="p-1.5 rounded-lg bg-indigo-500/10 border border-indigo-500/20">
            <Filter className="w-4 h-4 text-indigo-400" />
          </div>
          <div>
            <h4 className="text-xs font-black uppercase text-zinc-300 font-mono tracking-wider">
              Temporal Bound Filters
            </h4>
            <p className="text-[10px] text-zinc-500 font-sans">
              Apply an inclusive date range filter across historical and upcoming records.
            </p>
          </div>
        </div>

        {/* Date Presets Row */}
        <div className="flex flex-wrap gap-1.5">
          {PRESETS.map((preset) => {
            const isSelected = selectedPreset === preset;
            return (
              <button
                key={preset}
                type="button"
                onClick={() => handlePresetClick(preset)}
                className={`px-3 py-1.5 text-[10px] font-mono rounded-lg border transition-all cursor-pointer ${
                  isSelected
                    ? 'bg-gradient-to-r from-indigo-500/15 to-purple-500/15 text-indigo-400 border-indigo-500/40 font-bold shadow-sm'
                    : 'bg-zinc-950/40 border-zinc-900 text-zinc-400 hover:bg-zinc-900/50 hover:text-zinc-200 hover:border-zinc-800'
                }`}
              >
                {preset}
              </button>
            );
          })}
        </div>
      </div>

      {/* Custom Inputs Panel (Conditional) */}
      {selectedPreset === 'Custom Range' && (
        <div className="flex flex-wrap items-center gap-3 pt-3 border-t border-zinc-850/50 animate-in fade-in slide-in-from-top-1 duration-200">
          <div className="flex items-center gap-2 text-[10px] text-zinc-450 font-mono">
            <span className="uppercase font-bold">Start Date:</span>
            <div className="w-36">
              <DateFilterInput
                value={internalStart}
                onChange={setInternalStart}
                className="bg-zinc-950/80 border border-zinc-850 rounded-lg px-2 py-1 text-zinc-300 focus:outline-none focus:border-indigo-500 font-mono text-xs"
              />
            </div>
          </div>
          <div className="flex items-center gap-2 text-[10px] text-zinc-450 font-mono">
            <span className="uppercase font-bold">End Date:</span>
            <div className="w-36">
              <DateFilterInput
                value={internalEnd}
                onChange={setInternalEnd}
                className="bg-zinc-950/80 border border-zinc-850 rounded-lg px-2 py-1 text-zinc-300 focus:outline-none focus:border-indigo-500 font-mono text-xs"
              />
            </div>
          </div>
          <button
            type="button"
            onClick={handleApplyCustom}
            className="px-3.5 py-1 text-[10px] uppercase font-mono font-bold rounded-lg border border-indigo-500/30 bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-400 transition-colors cursor-pointer"
          >
            Apply Range
          </button>
        </div>
      )}

      {/* Active Filter Badge & Reset */}
      {hasActiveFilter && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-zinc-850/60">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[10px] font-mono font-bold uppercase text-indigo-400">Active Filter:</span>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-mono font-bold bg-indigo-500/10 text-indigo-300 border border-indigo-500/30">
              <span>
                {selectedPreset}
                {(customRange.start || customRange.end) && (
                  <>
                    {' '}({customRange.start ? (formatDateToDDMMYYYY(customRange.start) || customRange.start) : 'Any'} →{' '}
                    {customRange.end ? (formatDateToDDMMYYYY(customRange.end) || customRange.end) : 'Any'})
                  </>
                )}
              </span>
              <button
                type="button"
                onClick={handleReset}
                className="text-zinc-400 hover:text-rose-400 transition-colors cursor-pointer"
                title="Clear date filter"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          </div>
          <button
            type="button"
            onClick={handleReset}
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-[10px] font-mono font-bold uppercase bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border border-rose-500/30 transition-colors cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" />
            <span>Reset Filter</span>
          </button>
        </div>
      )}
    </div>
  );
};
