import React, { useState, useMemo, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X, Search, Calendar, Info, Download, FileSpreadsheet, Filter, ChevronDown, ArrowUpDown, Check } from 'lucide-react';
import { jsPDF } from 'jspdf';
import * as XLSX from 'xlsx';
import { formatINR, formatDateDDMMYY } from '../utils';
import { compareRecordsByEventDateOrder } from '../utils/dateSortingAndFiltering';
import { parseDeadlineDateTimestamp } from '../utils/businessOverviewSync';
import { formatReportDate } from './BusinessOwnerDashboard';
import { useDropdownAutoClose } from './ui/useDropdownCoordinator';

export function getProjectOverdueDays(item: any): number {
  if (!item) return 0;
  if (typeof item.overdue_days === 'number' && !isNaN(item.overdue_days) && item.overdue_days > 0) {
    return item.overdue_days;
  }
  const statusStr = String(item.delivery_status || '');
  const match = statusStr.match(/overdue\s+by\s+(\d+)\s+day/i);
  if (match && match[1]) {
    const parsed = parseInt(match[1], 10);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  const deadlineStr =
    item.delivery_date ||
    item.target_delivery_date ||
    item.expected_delivery_date ||
    item.rawProd?.target_delivery_date ||
    item.rawProd?.expected_delivery_date ||
    item.rawLead?.delivery_target_date ||
    '';
  const dueTime = parseDeadlineDateTimestamp(deadlineStr);
  if (dueTime > 0) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (dueTime < today.getTime()) {
      return Math.max(0, Math.round((today.getTime() - dueTime) / (1000 * 60 * 60 * 24)));
    }
  }
  return 0;
}

export function sortOverdueProjectRecords(
  records: any[],
  order: 'oldest_first' | 'newest_first' = 'oldest_first'
): any[] {
  return [...(records || [])].sort((a, b) => {
    const daysA = getProjectOverdueDays(a);
    const daysB = getProjectOverdueDays(b);
    const hasOverdueA = daysA > 0;
    const hasOverdueB = daysB > 0;

    if (hasOverdueA !== hasOverdueB) {
      return hasOverdueA ? -1 : 1;
    }

    if (daysA !== daysB) {
      return order === 'oldest_first' ? daysB - daysA : daysA - daysB;
    }

    return compareRecordsByEventDateOrder(a, b, 'latest');
  });
}

interface ColumnDefinition {
  key: string;
  label: string;
  render?: (item: any) => React.ReactNode;
}

interface BusinessOwnerCardDetailModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  accentColor?: 'emerald' | 'blue' | 'amber' | 'rose' | 'purple' | 'pink';
  data: any[];
  columns: ColumnDefinition[];
  totalLabel?: string;
  totalValue?: React.ReactNode;
  filterDescription?: string;
  cardType?: string;
  onDownloadPDF?: (records: any[]) => void;
  onDownloadExcel?: (records: any[]) => void;
  onDownloadCSV?: (records: any[]) => void;
}

export const BusinessOwnerCardDetailModal: React.FC<BusinessOwnerCardDetailModalProps> = ({
  isOpen,
  onClose,
  title,
  subtitle,
  accentColor = 'amber',
  data,
  columns,
  totalLabel = 'Total Value',
  totalValue,
  filterDescription,
  cardType,
  onDownloadPDF,
  onDownloadExcel,
  onDownloadCSV
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [eventEndFilter, setEventEndFilter] = useState<'all' | 'uploaded' | 'not_uploaded'>('not_uploaded');
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [overdueSortOrder, setOverdueSortOrder] = useState<'oldest_first' | 'newest_first'>('oldest_first');
  const [overdueMenuOpen, setOverdueMenuOpen] = useState(false);

  const filterBtnRef = useRef<HTMLButtonElement>(null);
  const filterMenuRef = useRef<HTMLDivElement>(null);
  const overdueBtnRef = useRef<HTMLButtonElement>(null);
  const overdueMenuRef = useRef<HTMLDivElement>(null);

  const isEventEndModal = cardType === 'ops_event_end';
  const isOverdueModal = cardType === 'prod_project_overdue' || cardType === 'prod_overdue';

  useDropdownAutoClose({
    isOpen: filterMenuOpen,
    setIsOpen: setFilterMenuOpen,
    triggerRef: filterBtnRef,
    menuRef: filterMenuRef,
    instanceId: 'event_end_filter_dropdown',
    closeOnEscape: true,
    closeOnOutsideClick: true,
    closeOnOtherDropdownOpen: true,
  });

  useDropdownAutoClose({
    isOpen: overdueMenuOpen,
    setIsOpen: setOverdueMenuOpen,
    triggerRef: overdueBtnRef,
    menuRef: overdueMenuRef,
    instanceId: 'overdue_projects_sort_dropdown',
    closeOnEscape: true,
    closeOnOutsideClick: true,
    closeOnOtherDropdownOpen: true,
  });

  useEffect(() => {
    if (isOpen) {
      setSearchTerm('');
      setEventEndFilter(isEventEndModal ? 'not_uploaded' : 'all');
      setFilterMenuOpen(false);
      setOverdueSortOrder('oldest_first');
      setOverdueMenuOpen(false);
    }
  }, [isOpen, isEventEndModal]);

  const hasFootageLink = (item: any): boolean => {
    const link = item?.footage_link;
    if (!link || typeof link !== 'string') return false;
    const trimmed = link.trim();
    return (
      trimmed !== '' &&
      trimmed !== 'null' &&
      trimmed !== 'undefined' &&
      trimmed !== '—' &&
      trimmed !== '-' &&
      trimmed !== 'N/A' &&
      trimmed.toLowerCase() !== 'not uploaded' &&
      trimmed.length > 3
    );
  };

  const uploadedCount = useMemo(() => {
    return (data || []).filter(hasFootageLink).length;
  }, [data]);

  const notUploadedCount = useMemo(() => {
    return (data || []).filter(item => !hasFootageLink(item)).length;
  }, [data]);

  // Search filter, Event End footage filter, and Overdue duration sort inside the modal
  const filteredData = useMemo(() => {
    let list = data || [];
    if (isEventEndModal) {
      if (eventEndFilter === 'uploaded') {
        list = list.filter(hasFootageLink);
      } else if (eventEndFilter === 'not_uploaded') {
        list = list.filter(item => !hasFootageLink(item));
      }
      // 'all' includes all records without filtering
    }
    if (searchTerm.trim()) {
      const lowerSearch = searchTerm.toLowerCase();
      list = list.filter(item => {
        return Object.values(item).some(val => {
          if (val === null || val === undefined) return false;
          return String(val).toLowerCase().includes(lowerSearch);
        });
      });
    }
    if (isOverdueModal) {
      return sortOverdueProjectRecords(list, overdueSortOrder);
    }
    return [...list].sort((a, b) => compareRecordsByEventDateOrder(a, b, 'latest'));
  }, [data, searchTerm, isEventEndModal, eventEndFilter, isOverdueModal, overdueSortOrder]);

  // Helper to detect date column or value
  const isDateColumnOrValue = (key: string, label: string, val: any): boolean => {
    if (val === null || val === undefined || val === '' || val === '-') return false;
    const k = key.toLowerCase();
    const l = label.toLowerCase();
    if (k.includes('date') || k.includes('_at') || l.includes('date')) return true;
    if (val instanceof Date) return true;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (/^\d{4}[-/.]\d{1,3}[-/.]\d{1,2}/.test(trimmed)) return true;
      if (/^\d{1,2}[-/.]\d{1,3}[-/.]\d{4}/.test(trimmed)) return true;
    }
    return false;
  };

  // Download handlers for the displayed/filtered records
  const handleDownloadPDF = () => {
    if (onDownloadPDF) {
      onDownloadPDF(filteredData);
      return;
    }
    const doc = new jsPDF({ orientation: 'landscape' });
    doc.setFontSize(16);
    doc.text(`${title || 'Detail Report'}`, 14, 15);
    doc.setFontSize(10);
    doc.text(`Generated on: ${formatReportDate(new Date())} | Period: ${subtitle || 'All'} | Displayed Records: ${filteredData.length}`, 14, 22);

    if (totalLabel && totalValue) {
      doc.setFontSize(11);
      doc.text(`${totalLabel}: ${typeof totalValue === 'string' || typeof totalValue === 'number' ? totalValue : ''}`, 14, 30);
    }

    let y = 38;
    doc.setFontSize(9);
    doc.setTextColor(100);

    const printableCols = columns.filter(c => c.key !== 'actions' && c.label.toLowerCase() !== 'action');
    let x = 14;
    const colWidth = Math.max(25, Math.floor(260 / (printableCols.length || 1)));
    printableCols.forEach((c) => {
      doc.text(c.label.substring(0, 18), x, y);
      x += colWidth;
    });

    y += 3;
    doc.line(14, y, 280, y);
    y += 6;

    doc.setTextColor(0);
    filteredData.forEach((row) => {
      if (y > 185) {
        doc.addPage();
        y = 20;
      }
      x = 14;
      printableCols.forEach((c) => {
        let val = row[c.key];
        if (isDateColumnOrValue(c.key, c.label, val)) {
          val = formatReportDate(val);
        } else if (typeof val === 'number' && (c.key.toLowerCase().includes('revenue') || c.key.toLowerCase().includes('received') || c.key.toLowerCase().includes('outstanding') || c.key.toLowerCase().includes('amount') || c.key.toLowerCase().includes('balance'))) {
          val = `Rs.${val.toLocaleString('en-IN')}`;
        } else if (val === null || val === undefined) {
          val = '-';
        }
        doc.text(String(val).substring(0, 18), x, y);
        x += colWidth;
      });
      y += 6;
    });

    const cleanTitle = (title || 'Report').replace(/[^a-zA-Z0-9_-]/g, '_');
    doc.save(`${cleanTitle}_${new Date().toISOString().split('T')[0]}.pdf`);
  };

  const handleDownloadExcel = () => {
    if (onDownloadExcel) {
      onDownloadExcel(filteredData);
      return;
    }
    const printableCols = columns.filter(c => c.key !== 'actions' && c.label.toLowerCase() !== 'action');
    const excelData = filteredData.map(row => {
      const formattedRow: Record<string, any> = {};
      printableCols.forEach(c => {
        let val = row[c.key];
        if (isDateColumnOrValue(c.key, c.label, val)) {
          val = formatReportDate(val);
        } else if (val === null || val === undefined) {
          val = '';
        }
        formattedRow[c.label] = val;
      });
      return formattedRow;
    });

    const worksheet = XLSX.utils.json_to_sheet(excelData);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Filtered Report');
    const cleanTitle = (title || 'Report').replace(/[^a-zA-Z0-9_-]/g, '_');
    XLSX.writeFile(workbook, `${cleanTitle}_${new Date().toISOString().split('T')[0]}.xlsx`);
  };

  const handleDownloadCSV = () => {
    if (onDownloadCSV) {
      onDownloadCSV(filteredData);
      return;
    }
    const printableCols = columns.filter(c => c.key !== 'actions' && c.label.toLowerCase() !== 'action');
    const headers = printableCols.map(c => `"${c.label.replace(/"/g, '""')}"`);
    const rows = filteredData.map(row => {
      return printableCols.map(c => {
        let val = row[c.key];
        if (isDateColumnOrValue(c.key, c.label, val)) {
          val = formatReportDate(val);
        } else if (val === null || val === undefined) {
          val = '';
        }
        return `"${String(val).replace(/"/g, '""')}"`;
      }).join(',');
    });

    const csvContent = "\uFEFF" + [headers.join(','), ...rows].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    const cleanTitle = (title || 'Report').replace(/[^a-zA-Z0-9_-]/g, '_');
    link.setAttribute("download", `${cleanTitle}_${new Date().toISOString().split('T')[0]}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  // Background scroll lock is managed centrally by modalViewportHandler

  if (!isOpen || typeof document === 'undefined') return null;

  // Determine colors based on accent type
  const colorMap: Record<string, { border: string; bg: string; text: string; badge: string; dot: string }> = {
    emerald: {
      border: 'border-emerald-500/30',
      bg: 'from-emerald-950/20 to-zinc-950',
      text: 'text-emerald-400',
      badge: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20',
      dot: 'bg-emerald-500'
    },
    blue: {
      border: 'border-blue-500/30',
      bg: 'from-blue-950/20 to-zinc-950',
      text: 'text-blue-400',
      badge: 'bg-blue-500/10 text-blue-400 border-blue-500/20',
      dot: 'bg-blue-500'
    },
    amber: {
      border: 'border-amber-500/30',
      bg: 'from-amber-950/20 to-zinc-950',
      text: 'text-amber-400',
      badge: 'bg-amber-500/10 text-amber-400 border-amber-500/20',
      dot: 'bg-amber-500'
    },
    rose: {
      border: 'border-rose-500/30',
      bg: 'from-rose-950/20 to-zinc-950',
      text: 'text-rose-400',
      badge: 'bg-rose-500/10 text-rose-400 border-rose-500/20',
      dot: 'bg-rose-500'
    },
    purple: {
      border: 'border-purple-500/30',
      bg: 'from-purple-950/20 to-zinc-950',
      text: 'text-purple-400',
      badge: 'bg-purple-500/10 text-purple-400 border-purple-500/20',
      dot: 'bg-purple-500'
    },
    pink: {
      border: 'border-pink-500/30',
      bg: 'from-pink-950/20 to-zinc-950',
      text: 'text-pink-400',
      badge: 'bg-pink-500/10 text-pink-400 border-pink-500/20',
      dot: 'bg-pink-500'
    }
  };

  const activeColors = (accentColor && colorMap[accentColor]) || colorMap.amber;

  return createPortal(
    <div 
      className="fixed inset-0 bg-black/85 z-[150] flex items-center justify-center p-4 backdrop-blur-md"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div 
        className={`bg-zinc-950 border ${activeColors.border} rounded-2xl w-full max-w-5xl 2xl:max-w-7xl min-[1920px]:max-w-[1600px] min-[2560px]:max-w-[2000px] min-[3840px]:max-w-[2800px] max-h-[90vh] flex flex-col shadow-2xl overflow-hidden text-zinc-100 animate-in fade-in zoom-in-95 duration-200`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="p-6 border-b border-zinc-900 flex items-start justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <div className={`w-2.5 h-2.5 rounded-full ${activeColors.dot}`} />
              <h2 className="text-base font-black uppercase tracking-wider text-white font-mono">
                {title}
              </h2>
            </div>
            {subtitle && (
              <p className="text-xs text-zinc-400 flex items-center gap-1.5 font-sans">
                <Calendar className="w-3.5 h-3.5 text-zinc-500" />
                <span>{subtitle}</span>
              </p>
            )}
          </div>

          <button
            onClick={onClose}
            className="p-1.5 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors cursor-pointer"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Info & Metrics Bar */}
        <div className="px-6 py-4 bg-zinc-900/40 border-b border-zinc-900/80 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-3">
            {/* Card Value representation */}
            <div className="px-4 py-2 bg-zinc-950 border border-zinc-850 rounded-xl flex items-center gap-3 shadow-inner">
              <span className="text-xs font-mono text-zinc-400">{isEventEndModal ? 'Total Ended Events' : totalLabel}:</span>
              <span className={`text-sm sm:text-base font-black font-mono ${activeColors.text}`}>
                {isEventEndModal ? (data || []).length : totalValue}
              </span>
            </div>

            {/* Record count representation */}
            <div className="px-4 py-2 bg-zinc-950 border border-zinc-850 rounded-xl flex items-center gap-3 shadow-inner">
              <span className="text-xs font-mono text-zinc-400">Records Count:</span>
              <span className="text-sm sm:text-base font-black font-mono text-zinc-200">
                {filteredData.length} {filteredData.length === 1 ? 'Record' : 'Records'}
                {(searchTerm.trim() || (isEventEndModal && eventEndFilter !== 'all')) && data.length !== filteredData.length && (
                  <span className="text-[10px] text-zinc-500 font-normal ml-1">of {data.length}</span>
                )}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/* Search inside popup */}
            <div className="relative w-full sm:w-56">
              <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-2.5" />
              <input
                type="text"
                placeholder="Search records..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full bg-zinc-950 border border-zinc-800 rounded-xl pl-8.5 pr-3 py-2 text-xs text-zinc-300 focus:outline-none focus:border-zinc-700 font-mono"
              />
            </div>

            {/* OVERDUE PROJECTS: Oldest / Newest Overdue Project Filter */}
            {isOverdueModal && (
              <div className="relative">
                <button
                  ref={overdueBtnRef}
                  type="button"
                  onClick={() => setOverdueMenuOpen(prev => !prev)}
                  className={`px-3.5 py-2 rounded-xl border text-xs font-mono font-bold flex items-center gap-2 cursor-pointer shadow-sm transition-all ${
                    overdueMenuOpen
                      ? 'bg-rose-600 text-white border-rose-500 shadow-rose-900/30'
                      : 'bg-zinc-950 hover:bg-zinc-900 text-rose-300 border-rose-500/40 hover:border-rose-500/70'
                  }`}
                  aria-expanded={overdueMenuOpen}
                  aria-label="Filter overdue projects by overdue duration"
                  data-testid="overdue-projects-sort-filter-btn"
                >
                  <ArrowUpDown className="w-3.5 h-3.5 text-rose-400" />
                  <span>
                    {overdueSortOrder === 'oldest_first'
                      ? 'Oldest Overdue First'
                      : 'Newest Overdue First'}
                  </span>
                  <span className="px-1.5 py-0.5 rounded-md text-[10px] bg-rose-500/15 text-rose-200 border border-rose-500/30 font-mono">
                    {overdueSortOrder === 'oldest_first' ? 'Highest → Lowest' : 'Lowest → Highest'}
                  </span>
                  <ChevronDown className={`w-3.5 h-3.5 text-zinc-400 transition-transform duration-200 ${overdueMenuOpen ? 'rotate-180' : ''}`} />
                </button>

                {overdueMenuOpen && (
                  <div
                    ref={overdueMenuRef}
                    className="absolute right-0 top-full mt-2 w-80 max-w-[calc(100vw-2rem)] bg-zinc-950 border border-zinc-800 rounded-2xl shadow-2xl p-3 z-50 space-y-2 animate-in fade-in zoom-in-95 duration-150"
                  >
                    <div className="text-[10px] font-mono font-bold text-zinc-400 uppercase tracking-wider px-2 flex items-center justify-between">
                      <span>Sort by Overdue Duration</span>
                      <ArrowUpDown className="w-3 h-3 text-rose-400" />
                    </div>
                    <div className="border-t border-zinc-850" />
                    <div className="space-y-1">
                      <button
                        type="button"
                        onClick={() => {
                          setOverdueSortOrder('oldest_first');
                          setOverdueMenuOpen(false);
                        }}
                        className={`w-full px-3 py-2.5 rounded-xl text-left text-xs font-mono font-bold flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                          overdueSortOrder === 'oldest_first'
                            ? 'bg-rose-500/15 text-rose-300 border border-rose-500/40 shadow-sm'
                            : 'text-zinc-300 hover:bg-zinc-900 hover:text-white border border-transparent'
                        }`}
                        data-testid="overdue-sort-oldest-first"
                      >
                        <div className="space-y-0.5">
                          <div className="flex items-center gap-2">
                            <span className="w-2 h-2 rounded-full bg-rose-500 flex-shrink-0" />
                            <span>Oldest Overdue First</span>
                          </div>
                          <p className="text-[10px] font-sans font-normal text-zinc-400 pl-4">
                            Highest → Lowest overdue days (e.g. 360d before 356d)
                          </p>
                        </div>
                        {overdueSortOrder === 'oldest_first' && (
                          <Check className="w-4 h-4 text-rose-400 flex-shrink-0" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setOverdueSortOrder('newest_first');
                          setOverdueMenuOpen(false);
                        }}
                        className={`w-full px-3 py-2.5 rounded-xl text-left text-xs font-mono font-bold flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                          overdueSortOrder === 'newest_first'
                            ? 'bg-rose-500/15 text-rose-300 border border-rose-500/40 shadow-sm'
                            : 'text-zinc-300 hover:bg-zinc-900 hover:text-white border border-transparent'
                        }`}
                        data-testid="overdue-sort-newest-first"
                      >
                        <div className="space-y-0.5">
                          <div className="flex items-center gap-2">
                            <span className="w-2 h-2 rounded-full bg-amber-400 flex-shrink-0" />
                            <span>Newest Overdue First</span>
                          </div>
                          <p className="text-[10px] font-sans font-normal text-zinc-400 pl-4">
                            Lowest → Highest overdue days (Reverse order)
                          </p>
                        </div>
                        {overdueSortOrder === 'newest_first' && (
                          <Check className="w-4 h-4 text-rose-400 flex-shrink-0" />
                        )}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* EVENT END: Single Filter Button with popup containing filters & downloads */}
            {isEventEndModal ? (
              <div className="relative">
                <button
                  ref={filterBtnRef}
                  type="button"
                  onClick={() => setFilterMenuOpen(prev => !prev)}
                  className={`px-3.5 py-2 rounded-xl border text-xs font-mono font-bold flex items-center gap-2 cursor-pointer shadow-sm transition-all ${
                    eventEndFilter !== 'all' || filterMenuOpen
                      ? 'bg-purple-600 text-white border-purple-500 shadow-purple-900/30'
                      : 'bg-zinc-950 hover:bg-zinc-900 text-zinc-200 border-zinc-800 hover:border-zinc-700'
                  }`}
                  aria-expanded={filterMenuOpen}
                  aria-label="Filter and download options"
                >
                  <Filter className="w-3.5 h-3.5" />
                  <span>Filter</span>
                  {eventEndFilter !== 'all' && (
                    <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-white/20 text-white font-sans font-semibold">
                      {eventEndFilter === 'uploaded' ? 'Uploaded' : 'Not Uploaded'}
                    </span>
                  )}
                  <ChevronDown className={`w-3.5 h-3.5 text-zinc-400 transition-transform duration-200 ${filterMenuOpen ? 'rotate-180' : ''}`} />
                </button>

                {/* Filter and Download Popup */}
                {filterMenuOpen && (
                  <div
                    ref={filterMenuRef}
                    className="absolute right-0 top-full mt-2 w-72 max-w-[calc(100vw-2rem)] bg-zinc-950 border border-zinc-800 rounded-2xl shadow-2xl p-3 z-50 space-y-3 animate-in fade-in zoom-in-95 duration-150"
                  >
                    {/* Filter Options */}
                    <div>
                      <div className="text-[10px] font-mono font-bold text-zinc-400 uppercase tracking-wider mb-2 px-2">
                        Filter by Footage:
                      </div>
                      <div className="space-y-1">
                        <button
                          type="button"
                          onClick={() => {
                            setEventEndFilter('all');
                            setFilterMenuOpen(false);
                          }}
                          className={`w-full px-3 py-2 rounded-xl text-xs font-mono font-bold flex items-center justify-between transition-colors cursor-pointer ${
                            eventEndFilter === 'all'
                              ? 'bg-purple-600 text-white shadow-sm'
                              : 'text-zinc-300 hover:bg-zinc-900 hover:text-white'
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <div className={`w-2 h-2 rounded-full ${eventEndFilter === 'all' ? 'bg-white ring-2 ring-purple-300' : 'bg-zinc-600'}`} />
                            <span>All</span>
                          </div>
                          <span className={`px-2 py-0.5 rounded-md text-[10px] ${
                            eventEndFilter === 'all' ? 'bg-purple-800/80 text-purple-100' : 'bg-zinc-900 text-zinc-400 border border-zinc-800'
                          }`}>
                            {(data || []).length}
                          </span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setEventEndFilter('uploaded');
                            setFilterMenuOpen(false);
                          }}
                          className={`w-full px-3 py-2 rounded-xl text-xs font-mono font-bold flex items-center justify-between transition-colors cursor-pointer ${
                            eventEndFilter === 'uploaded'
                              ? 'bg-purple-600 text-white shadow-sm'
                              : 'text-zinc-300 hover:bg-zinc-900 hover:text-white'
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <div className={`w-2 h-2 rounded-full ${eventEndFilter === 'uploaded' ? 'bg-white ring-2 ring-emerald-300' : 'bg-emerald-500'}`} />
                            <span>Final Link Uploaded</span>
                          </div>
                          <span className={`px-2 py-0.5 rounded-md text-[10px] ${
                            eventEndFilter === 'uploaded' ? 'bg-purple-800/80 text-purple-100' : 'bg-zinc-900 text-zinc-400 border border-zinc-800'
                          }`}>
                            {uploadedCount}
                          </span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setEventEndFilter('not_uploaded');
                            setFilterMenuOpen(false);
                          }}
                          className={`w-full px-3 py-2 rounded-xl text-xs font-mono font-bold flex items-center justify-between transition-colors cursor-pointer ${
                            eventEndFilter === 'not_uploaded'
                              ? 'bg-purple-600 text-white shadow-sm'
                              : 'text-zinc-300 hover:bg-zinc-900 hover:text-white'
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <div className={`w-2 h-2 rounded-full ${eventEndFilter === 'not_uploaded' ? 'bg-white ring-2 ring-zinc-300' : 'bg-zinc-500'}`} />
                            <span>Final Link Not Uploaded</span>
                          </div>
                          <span className={`px-2 py-0.5 rounded-md text-[10px] ${
                            eventEndFilter === 'not_uploaded' ? 'bg-purple-800/80 text-purple-100' : 'bg-zinc-900 text-zinc-400 border border-zinc-800'
                          }`}>
                            {notUploadedCount}
                          </span>
                        </button>
                      </div>
                    </div>

                    {/* Divider */}
                    <div className="border-t border-zinc-850" />

                    {/* Download Options */}
                    <div>
                      <div className="text-[10px] font-mono font-bold text-zinc-400 uppercase tracking-wider mb-2 px-2 flex items-center justify-between">
                        <span>Download Report:</span>
                        <span className="text-[10px] font-normal text-zinc-500">{filteredData.length} records</span>
                      </div>
                      <div className="grid grid-cols-3 gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            handleDownloadPDF();
                            setFilterMenuOpen(false);
                          }}
                          className="p-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-850 text-zinc-200 border border-zinc-800 hover:border-zinc-700 text-xs font-mono font-bold flex flex-col items-center gap-1.5 cursor-pointer transition-colors"
                          title="Download PDF report for current records"
                        >
                          <Download className="w-4 h-4 text-rose-400" />
                          <span className="text-[11px]">PDF</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            handleDownloadExcel();
                            setFilterMenuOpen(false);
                          }}
                          className="p-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-850 text-zinc-200 border border-zinc-800 hover:border-zinc-700 text-xs font-mono font-bold flex flex-col items-center gap-1.5 cursor-pointer transition-colors"
                          title="Download Excel (.xlsx) report for current records"
                        >
                          <FileSpreadsheet className="w-4 h-4 text-emerald-400" />
                          <span className="text-[11px]">Excel</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            handleDownloadCSV();
                            setFilterMenuOpen(false);
                          }}
                          className="p-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-850 text-zinc-200 border border-zinc-800 hover:border-zinc-700 text-xs font-mono font-bold flex flex-col items-center gap-1.5 cursor-pointer transition-colors"
                          title="Download CSV report for current records"
                        >
                          <Download className="w-4 h-4 text-blue-400" />
                          <span className="text-[11px]">CSV</span>
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              /* NON-EVENT-END MODALS: Standard permanent download buttons */
              <div className="flex items-center gap-1.5 bg-zinc-950 border border-zinc-800 p-1 rounded-xl shadow-sm">
                <div className="flex items-center gap-1.5 px-2 text-[10px] font-mono font-bold text-zinc-400 uppercase tracking-wider">
                  <Download className="w-3.5 h-3.5 text-amber-400" />
                  <span className="hidden sm:inline">Download:</span>
                </div>
                <button
                  type="button"
                  onClick={handleDownloadPDF}
                  className="px-2.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-800 hover:border-zinc-700 text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer shadow-sm transition-all"
                  title="Download PDF report for current records"
                >
                  <Download className="w-3.5 h-3.5 text-rose-400" />
                  <span>PDF</span>
                </button>
                <button
                  type="button"
                  onClick={handleDownloadExcel}
                  className="px-2.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-800 hover:border-zinc-700 text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer shadow-sm transition-all"
                  title="Download Excel (.xlsx) report for current records"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Excel (.xlsx)</span>
                </button>
                <button
                  type="button"
                  onClick={handleDownloadCSV}
                  className="px-2.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-800 hover:border-zinc-700 text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer shadow-sm transition-all"
                  title="Download CSV report for current records"
                >
                  <Download className="w-3.5 h-3.5 text-blue-400" />
                  <span>CSV</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Content Table Container */}
        <div className="flex-1 overflow-y-auto p-6">
          {(searchTerm.trim() || (isEventEndModal && eventEndFilter !== 'all')) && (
            <div className="mb-4 px-3.5 py-2.5 bg-amber-500/10 border border-amber-500/25 rounded-xl flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[10px] font-mono font-bold uppercase text-amber-400">Active Filters:</span>
                {searchTerm.trim() && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg text-[11px] font-mono font-bold bg-zinc-900 text-amber-300 border border-amber-500/30">
                    <span>Search: "{searchTerm.trim()}"</span>
                    <button
                      type="button"
                      onClick={() => setSearchTerm('')}
                      className="text-zinc-400 hover:text-rose-400 cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                )}
                {isEventEndModal && eventEndFilter !== 'all' && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg text-[11px] font-mono font-bold bg-zinc-900 text-purple-300 border border-purple-500/30">
                    <span>Footage: {eventEndFilter === 'uploaded' ? 'Final Link Uploaded' : 'Final Link Not Uploaded'}</span>
                    <button
                      type="button"
                      onClick={() => setEventEndFilter('all')}
                      className="text-zinc-400 hover:text-rose-400 cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  setSearchTerm('');
                  if (isEventEndModal) setEventEndFilter('all');
                }}
                className="px-2.5 py-1 rounded-lg text-[10px] font-mono font-bold uppercase bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/30 cursor-pointer"
              >
                Reset Filters
              </button>
            </div>
          )}
          {filterDescription && (
            <div className="mb-4 p-3 bg-zinc-900/60 border border-zinc-850 rounded-xl flex items-start gap-2.5 text-xs text-zinc-400">
              <Info className={`w-4 h-4 ${activeColors.text} mt-0.5 flex-shrink-0`} />
              <span>{filterDescription}</span>
            </div>
          )}

          {filteredData.length === 0 ? (
            <div className="py-12 text-center space-y-2 border border-dashed border-zinc-850 rounded-2xl">
              <p className="text-sm text-zinc-400 font-bold">No records found</p>
              <p className="text-xs text-zinc-500 max-w-sm mx-auto">
                There are no matching items for the current active filters or search terms.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Table View */}
              <div className="border border-zinc-900 rounded-xl overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse min-w-max">
                    <thead>
                      <tr className="bg-zinc-950/80 border-b border-zinc-900 text-[10px] font-mono text-zinc-400 uppercase tracking-wider">
                        {columns.map(col => (
                          <th key={col.key} className="py-3 px-4 font-bold">
                            {isOverdueModal && col.key === 'delivery_status' ? (
                              <button
                                type="button"
                                onClick={() =>
                                  setOverdueSortOrder(prev =>
                                    prev === 'oldest_first' ? 'newest_first' : 'oldest_first'
                                  )
                                }
                                className="inline-flex items-center gap-1.5 text-rose-300 hover:text-rose-200 cursor-pointer transition-colors"
                                title="Click to toggle overdue duration sort order"
                              >
                                <span>{col.label}</span>
                                <ArrowUpDown className="w-3 h-3 text-rose-400" />
                                <span className="px-1.5 py-0.5 rounded bg-rose-500/15 border border-rose-500/30 text-[9px] text-rose-300 normal-case">
                                  {overdueSortOrder === 'oldest_first' ? 'Oldest First' : 'Newest First'}
                                </span>
                              </button>
                            ) : (
                              col.label
                            )}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-900 bg-zinc-950/20 text-xs">
                      {filteredData.map((item, idx) => (
                        <tr 
                          key={item.id || item.order_id || item.lead_id || idx} 
                          className="hover:bg-zinc-900/40 transition-colors"
                        >
                          {columns.map(col => (
                            <td key={col.key} className="py-3 px-4 text-zinc-300 font-sans">
                              {col.render ? col.render(item) : String(item[col.key] || 'N/A')}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 bg-zinc-950 border-t border-zinc-900 flex justify-end">
          <button
            onClick={onClose}
            className="px-4 py-2 bg-zinc-900 border border-zinc-800 rounded-xl text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 font-mono transition-colors cursor-pointer"
          >
            Close Detail View
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
