import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { useRole } from '../RoleContext';
import { 
  Calendar, 
  CheckCircle2, 
  Clock, 
  Eye, 
  ExternalLink, 
  X, 
  Search, 
  Layers, 
  Camera,
  Package,
  Play,
  CheckCircle,
  Filter,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Loader2,
  AlertCircle,
  Users,
  RefreshCw,
  MapPin
} from 'lucide-react';
import { formatDateDDMMYY, formatTime12Hour, resolveStorageUrl } from '../../utils';
import {
  UploadStageType,
  EventProofImage,
  CategorizedProofsResult,
  OperationsReportEvent,
  StaffEventDataset,
  buildOperationsEventsDataset,
  filterEventsForStaffMember,
  fetchFreshStaffEventDataset,
  doesCandidateMatchStaff,
  normalizeStaffName,
  stripInvisibleChars
} from './staffRosterEventLookup';

export type OperationsReportDateFilter = 'This Month' | 'Last Month' | 'Last 3 Months' | 'Custom Date' | null;

/** Convert any date representation to YYYY-MM-DD */
const toYMD = (dateInput?: string | null | Date): string | null => {
  if (!dateInput) return null;
  if (dateInput instanceof Date) {
    if (isNaN(dateInput.getTime())) return null;
    const y = dateInput.getFullYear();
    const m = String(dateInput.getMonth() + 1).padStart(2, '0');
    const d = String(dateInput.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const str = String(dateInput).trim();
  if (!str || str === '—' || str === '-' || str === 'N/A' || str === 'null' || str === 'undefined') return null;

  // 1. YYYY-MM-DD or YYYY/MM/DD
  const ymdMatch = str.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (ymdMatch) {
    const y = ymdMatch[1];
    const m = ymdMatch[2].padStart(2, '0');
    const d = ymdMatch[3].padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  // 2. DD MMM YYYY or DD-MMM-YYYY (e.g. "19 Sep 2026", "08 October 2026")
  const MONTHS_MAP: Record<string, string> = {
    jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
    jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12'
  };
  const dMmmYMatch = str.match(/^(\d{1,2})[\s\-\/\.]*([a-zA-Z]{3,9})[\s\-\/\.,]*(\d{2,4})/);
  if (dMmmYMatch) {
    const d = dMmmYMatch[1].padStart(2, '0');
    const mStr = dMmmYMatch[2].slice(0, 3).toLowerCase();
    const m = MONTHS_MAP[mStr];
    let y = dMmmYMatch[3];
    if (y.length === 2) y = '20' + y;
    if (m) {
      return `${y}-${m}-${d}`;
    }
  }

  // 3. DD/MM/YYYY or DD-MM-YYYY
  const dmyMatch = str.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
  if (dmyMatch) {
    const d = dmyMatch[1].padStart(2, '0');
    const m = dmyMatch[2].padStart(2, '0');
    let y = dmyMatch[3];
    if (y.length === 2) y = '20' + y;
    return `${y}-${m}-${d}`;
  }

  // 4. Fallback Date parsing
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, '0');
    const d = String(parsed.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  return null;
};

/** Compute standard DateRange based on selected preset */
const computePresetRange = (preset: 'This Month' | 'Last Month' | 'Last 3 Months'): { start: string; end: string } => {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth(); // 0-indexed

  const formatYMD = (d: Date) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  if (preset === 'This Month') {
    return {
      start: formatYMD(new Date(year, month, 1)),
      end: formatYMD(new Date(year, month + 1, 0))
    };
  }
  if (preset === 'Last Month') {
    return {
      start: formatYMD(new Date(year, month - 1, 1)),
      end: formatYMD(new Date(year, month, 0))
    };
  }
  // 'Last 3 Months': previous 2 months plus current month
  return {
    start: formatYMD(new Date(year, month - 2, 1)),
    end: formatYMD(new Date(year, month + 1, 0))
  };
};

/** Check if date falls in range */
const isDateInRange = (
  dateStr: string | null | undefined,
  start: string | null,
  end: string | null
): boolean => {
  if (!start && !end) return true;
  if (!dateStr) return false;
  const ymd = toYMD(dateStr);
  if (!ymd) return false;

  if (start && end) {
    const minD = start <= end ? start : end;
    const maxD = start <= end ? end : start;
    return ymd >= minD && ymd <= maxD;
  }
  if (start) {
    return ymd >= start;
  }
  if (end) {
    return ymd <= end;
  }
  return true;
};

interface OperationsStaffReportProps {
  onBack?: () => void;
}

export type {
  UploadStageType,
  EventProofImage,
  CategorizedProofsResult,
  OperationsReportEvent
};

interface ReportProofCardProps {
  proof: EventProofImage;
  stageLabel: string;
  orderId: string;
  eventCategory: string;
  onPreview: (data: { url: string; title: string; subtitle?: string; timestamp?: string }) => void;
}

const ReportProofCard: React.FC<ReportProofCardProps> = ({
  proof,
  stageLabel,
  orderId,
  eventCategory,
  onPreview
}) => {
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const resolvedUrl = resolveStorageUrl(proof.url) || proof.url;

  return (
    <div className="bg-zinc-900/90 border border-zinc-800 rounded-xl p-3 flex flex-col gap-2.5 hover:border-zinc-700 transition-colors shadow-sm">
      <div 
        onClick={() => onPreview({
          url: resolvedUrl,
          title: proof.title,
          subtitle: `${stageLabel} • ${eventCategory} (${orderId})`,
          timestamp: proof.rawTimestamp
        })}
        className="relative w-full h-44 rounded-lg overflow-hidden bg-zinc-950 border border-zinc-800 group cursor-pointer flex items-center justify-center"
        title="Click to view full preview"
      >
        {isLoading && !hasError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-zinc-950 text-zinc-400 text-[10px] font-mono gap-1.5 z-10">
            <Loader2 className="w-5 h-5 animate-spin text-amber-400" />
            <span>Loading proof image...</span>
          </div>
        )}

        {hasError ? (
          <div className="flex flex-col items-center justify-center p-3 text-center text-zinc-400 gap-1.5 w-full h-full bg-zinc-950">
            <AlertCircle className="w-6 h-6 text-amber-500" />
            <span className="text-[11px] font-mono font-bold text-zinc-300">Proof photo not accessible</span>
            <span className="text-[10px] text-zinc-500">Click below to open direct link</span>
          </div>
        ) : (
          <img
            src={resolvedUrl}
            alt={proof.title}
            loading="lazy"
            referrerPolicy="no-referrer"
            onLoad={() => setIsLoading(false)}
            onError={() => {
              setIsLoading(false);
              setHasError(true);
            }}
            className={`w-full h-full object-contain transition-all duration-200 ${isLoading ? 'opacity-0' : 'opacity-100 group-hover:scale-105'}`}
          />
        )}

        {!hasError && !isLoading && (
          <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-2 pointer-events-none">
            <span className="px-2.5 py-1 rounded-md bg-black/80 text-white text-xs font-mono font-bold flex items-center gap-1 shadow-md">
              <Eye className="w-3.5 h-3.5" />
              <span>Zoom</span>
            </span>
          </div>
        )}
      </div>

      <div className="space-y-1">
        <div className="text-xs font-bold text-zinc-200 truncate" title={proof.title}>
          {proof.title}
        </div>
        <div className="flex items-center justify-between text-[11px] text-zinc-400 font-mono pt-1.5 border-t border-zinc-800">
          <span className="text-zinc-300">📅 {proof.uploadedDate}</span>
          <span className="text-amber-400">⏰ {proof.uploadedTime}</span>
        </div>
      </div>

      <div className="pt-1 flex items-center justify-between">
        <button
          type="button"
          onClick={() => onPreview({
            url: resolvedUrl,
            title: proof.title,
            subtitle: `${stageLabel} • ${eventCategory} (${orderId})`,
            timestamp: proof.rawTimestamp
          })}
          className="inline-flex items-center gap-1 text-[11px] font-mono font-bold text-emerald-400 hover:text-emerald-300 transition-colors cursor-pointer"
        >
          <Eye className="w-3 h-3" />
          <span>View Image</span>
        </button>
        <a
          href={resolvedUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-[11px] font-mono font-bold text-sky-400 hover:text-sky-300 transition-colors"
        >
          <span>Open Full</span>
          <ExternalLink className="w-3 h-3" />
        </a>
      </div>
    </div>
  );
};

const ReportProofZoomModal: React.FC<{
  previewImage: { url: string; title: string; subtitle?: string; timestamp?: string };
  onClose: () => void;
}> = ({ previewImage, onClose }) => {
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const resolvedUrl = resolveStorageUrl(previewImage.url) || previewImage.url;

  return (
    <div 
      className="fixed inset-0 bg-black/90 backdrop-blur-md z-[70] pointer-events-auto flex items-center justify-center p-4 animate-in fade-in duration-200"
      onClick={onClose}
    >
      <div 
        className="bg-zinc-900 border border-zinc-800 rounded-2xl w-full max-w-3xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between p-4 border-b border-zinc-800 bg-zinc-950/80">
          <div>
            <h3 className="text-sm font-bold text-white">{previewImage.title}</h3>
            {previewImage.subtitle && (
              <p className="text-xs text-zinc-400 mt-0.5">{previewImage.subtitle}</p>
            )}
            {previewImage.timestamp && (
              <p className="text-[10px] font-mono text-amber-400 mt-1">
                Captured: {formatDateDDMMYY(previewImage.timestamp)} at {formatTime12Hour(previewImage.timestamp)}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <a
              href={resolvedUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="px-2.5 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs rounded-lg flex items-center gap-1.5 cursor-pointer font-bold"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Open Full</span>
            </a>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-zinc-400 hover:text-white rounded-lg hover:bg-zinc-800 cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <div className="p-4 overflow-auto flex-1 flex items-center justify-center bg-zinc-950 min-h-[300px] relative">
          {isLoading && !hasError && (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-zinc-950 text-zinc-400 text-xs font-mono gap-2 z-10">
              <Loader2 className="w-6 h-6 animate-spin text-amber-400" />
              <span>Loading full preview image...</span>
            </div>
          )}
          {hasError ? (
            <div className="flex flex-col items-center justify-center p-8 text-center text-zinc-400 gap-2">
              <AlertCircle className="w-8 h-8 text-amber-500" />
              <span className="text-sm font-mono font-bold text-zinc-200">Proof image could not be loaded</span>
              <a
                href={resolvedUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 bg-amber-500/10 text-amber-400 border border-amber-500/30 rounded-lg text-xs font-bold"
              >
                <span>Direct Link</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          ) : (
            <img
              src={resolvedUrl}
              alt={previewImage.title || 'Full Preview'}
              referrerPolicy="no-referrer"
              onLoad={() => setIsLoading(false)}
              onError={() => {
                setIsLoading(false);
                setHasError(true);
              }}
              className={`max-h-[70vh] max-w-full object-contain rounded-xl shadow-2xl border border-zinc-800 transition-opacity duration-200 ${isLoading ? 'opacity-0' : 'opacity-100'}`}
            />
          )}
        </div>

        <div className="p-3 border-t border-zinc-800 bg-zinc-950/80 flex items-center justify-between text-xs text-zinc-400">
          <span className="font-mono text-[11px] truncate max-w-md">{resolvedUrl}</span>
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded-lg font-bold cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};

const MODAL_EVENTS_PAGE_SIZE = 25;

const isEventInProgress = (ev: OperationsReportEvent): boolean => {
  if (ev.isCompleted) return false;
  const lower = ev.currentStatus.toLowerCase();
  return (
    ev.proofs.length > 0 ||
    ['event started', 'in progress', 'started', 'equipment received'].includes(lower) ||
    lower.includes('started') ||
    lower.includes('in progress')
  );
};

export const OperationsStaffReport: React.FC<OperationsStaffReportProps> = () => {
  const { 
    currentUser, 
    staff, 
    leads,
    allLeads,
    orders,
    allOrders,
    operations,
    staffAssignments, 
    leadEquipmentHistory,
    refreshData
  } = useRole();

  // Resolve logged-in operations staff member (if logged in as an individual crew member)
  const staffMember = (staff || []).find((s) => 
    (s.staff_id && currentUser?.id && s.staff_id === currentUser.id) ||
    (s.id && currentUser?.id && s.id === currentUser.id) ||
    (s.mobile && currentUser?.mobile && s.mobile === currentUser.mobile) || 
    (s.email && currentUser?.email && s.email.toLowerCase() === currentUser.email.toLowerCase())
  );
  const isIndividualCrewMember =
    (currentUser?.role === 'Operation Staff' || (currentUser?.role as string) === 'Operations Staff') &&
    !!staffMember;

  // Selected staff state: 'all' to view whole roster summary, or a specific staff_id / name
  const [selectedStaffId, setSelectedStaffId] = useState<string>(
    isIndividualCrewMember
      ? stripInvisibleChars(staffMember?.staff_id || staffMember?.id || staffMember?.name) || 'all'
      : 'all'
  );
  const [staffSearchQuery, setStaffSearchQuery] = useState('');
  const [staffStatusFilter, setStaffStatusFilter] = useState<'All' | 'Active' | 'Inactive'>('All');
  const [isRefreshing, setIsRefreshing] = useState(false);

  // Paginated dataset fetched from Supabase (prevents 1,000-row truncation & joins lead_events)
  const [paginatedDataset, setPaginatedDataset] = useState<StaffEventDataset | null>(null);

  // Staff Assigned Events Modal state (opened by clicking "View Events")
  const [eventsModalStaff, setEventsModalStaff] = useState<any | null>(null);
  const [isLoadingStaffEvents, setIsLoadingStaffEvents] = useState(false);
  const [eventsModalPage, setEventsModalPage] = useState(1);
  const [showAllModalPages, setShowAllModalPages] = useState(false);
  const fetchRequestIdRef = useRef(0);

  // Modal filter states
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'completed' | 'in_progress' | 'not_started'>('all');

  // Date Filter state inside Staff Assigned Events Modal
  const [isFilterOpen, setIsFilterOpen] = useState(false);
  const [activeFilterType, setActiveFilterType] = useState<OperationsReportDateFilter>(null);
  const [selectedOption, setSelectedOption] = useState<OperationsReportDateFilter>(null);
  const [customStartDate, setCustomStartDate] = useState('');
  const [customEndDate, setCustomEndDate] = useState('');
  const [appliedDateRange, setAppliedDateRange] = useState<{ start: string; end: string } | null>(null);
  const filterRef = useRef<HTMLDivElement>(null);

  // Proof modals state
  const [selectedProofEvent, setSelectedProofEvent] = useState<OperationsReportEvent | null>(null);
  const [activeProofTab, setActiveProofTab] = useState<'all' | UploadStageType>('all');
  const [previewImage, setPreviewImage] = useState<{
    url: string;
    title: string;
    subtitle?: string;
    timestamp?: string;
  } | null>(null);

  const openProofModal = (eventItem: OperationsReportEvent, initialTab: 'all' | UploadStageType = 'all') => {
    setSelectedProofEvent(eventItem);
    setActiveProofTab(initialTab);
  };

  // Base context dataset from RoleContext
  const contextDataset = useMemo<StaffEventDataset>(() => {
    const resolvedLeads = allLeads && allLeads.length > 0 ? allLeads : leads || [];
    const resolvedOrders = allOrders && allOrders.length > 0 ? allOrders : orders || [];
    return {
      staffAssignments: staffAssignments || [],
      leadEvents: [],
      orders: resolvedOrders,
      leads: resolvedLeads,
      operations: operations || [],
      leadEquipmentHistory: leadEquipmentHistory || []
    };
  }, [allLeads, leads, allOrders, orders, operations, staffAssignments, leadEquipmentHistory]);

  const contextDatasetRef = useRef(contextDataset);
  contextDatasetRef.current = contextDataset;

  // Merge paginated Supabase dataset (>1,000 rows + lead_events) with live RoleContext updates
  const effectiveDataset = useMemo<StaffEventDataset>(() => {
    if (!paginatedDataset) return contextDataset;

    const mergeByKey = (primary: any[], live: any[], getKey: (r: any, i: number) => string) => {
      const map = new Map<string, any>();
      (primary || []).forEach((r, i) => {
        if (r) map.set(getKey(r, i), r);
      });
      (live || []).forEach((r, i) => {
        if (r) map.set(getKey(r, i), r);
      });
      return Array.from(map.values());
    };

    return {
      staffAssignments: mergeByKey(
        paginatedDataset.staffAssignments,
        contextDataset.staffAssignments,
        (r, i) => String(r.assignment_id || `${r.order_id}_${r.event_id}_${r.staff_id}_${i}`)
      ),
      leadEvents: paginatedDataset.leadEvents,
      orders: mergeByKey(
        paginatedDataset.orders,
        contextDataset.orders,
        (r, i) => String(r.order_id || r.id || i)
      ),
      leads: mergeByKey(
        paginatedDataset.leads,
        contextDataset.leads,
        (r, i) => String(r.lead_id || i)
      ),
      operations: mergeByKey(
        paginatedDataset.operations,
        contextDataset.operations,
        (r, i) => String(r.operation_id || r.order_id || i)
      ),
      leadEquipmentHistory: mergeByKey(
        paginatedDataset.leadEquipmentHistory,
        contextDataset.leadEquipmentHistory,
        (r, i) => String(r.id || `${r.order_id}_${r.returned_at}_${i}`)
      )
    };
  }, [paginatedDataset, contextDataset]);

  // Background initial paginated load so roster counts match multi-event & >1,000-row data
  useEffect(() => {
    let cancelled = false;
    fetchFreshStaffEventDataset(contextDatasetRef.current)
      .then((fresh) => {
        if (!cancelled) {
          setPaginatedDataset(fresh);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const handleClearFilter = useCallback(() => {
    setActiveFilterType(null);
    setSelectedOption(null);
    setCustomStartDate('');
    setCustomEndDate('');
    setAppliedDateRange(null);
    setIsFilterOpen(false);
  }, []);

  const resetModalFilters = useCallback(() => {
    setSearchQuery('');
    setStatusFilter('all');
    handleClearFilter();
    setEventsModalPage(1);
    setShowAllModalPages(false);
  }, [handleClearFilter]);

  // Triggered when "View Events" button (or Assigned Events count badge) is clicked
  const handleViewStaffEvents = useCallback(
    async (targetStaff: any, options?: { preserveFilters?: boolean }) => {
      if (!targetStaff) return;
      const stableKey =
        stripInvisibleChars(targetStaff.staff_id || targetStaff.id) ||
        stripInvisibleChars(targetStaff.name) ||
        'all';

      setSelectedStaffId(stableKey);
      setEventsModalStaff(targetStaff);
      if (!options?.preserveFilters) {
        resetModalFilters();
      }

      const reqId = ++fetchRequestIdRef.current;
      setIsLoadingStaffEvents(true);
      try {
        const fresh = await fetchFreshStaffEventDataset(contextDatasetRef.current, targetStaff);
        if (fetchRequestIdRef.current === reqId) {
          setPaginatedDataset(fresh);
        }
      } catch (err) {
        console.warn('[OperationsStaffRoster] Failed to fetch paginated staff events:', err);
      } finally {
        if (fetchRequestIdRef.current === reqId) {
          setIsLoadingStaffEvents(false);
        }
      }
    },
    [resetModalFilters]
  );

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      const [, fresh] = await Promise.all([
        refreshData ? refreshData().catch(() => {}) : Promise.resolve(),
        fetchFreshStaffEventDataset(contextDatasetRef.current, eventsModalStaff || undefined)
      ]);
      setPaginatedDataset(fresh);
    } catch (e) {
      console.warn('[OperationsStaffRoster] refresh error:', e);
    } finally {
      setIsRefreshing(false);
    }
  };

  // Close filter dropdown on click outside or when another dropdown opens
  useEffect(() => {
    if (!isFilterOpen) return;

    const handleClickOutside = (event: MouseEvent | TouchEvent) => {
      if (filterRef.current && !filterRef.current.contains(event.target as Node)) {
        setIsFilterOpen(false);
      }
    };

    const handleOtherDropdownOpen = (e: Event) => {
      const customEvent = e as CustomEvent<{ sourceId?: string }>;
      if (customEvent.detail?.sourceId !== 'ops-roster-filter') {
        setIsFilterOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('touchstart', handleClickOutside);
    window.addEventListener('app:dropdown-open', handleOtherDropdownOpen);
    window.addEventListener('close-all-event-dropdowns', handleOtherDropdownOpen);

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('touchstart', handleClickOutside);
      window.removeEventListener('app:dropdown-open', handleOtherDropdownOpen);
      window.removeEventListener('close-all-event-dropdowns', handleOtherDropdownOpen);
    };
  }, [isFilterOpen]);

  // Close modals on Escape key in strict stack order
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (previewImage) {
          setPreviewImage(null);
        } else if (selectedProofEvent) {
          setSelectedProofEvent(null);
        } else if (isFilterOpen) {
          setIsFilterOpen(false);
        } else if (eventsModalStaff) {
          setEventsModalStaff(null);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [previewImage, selectedProofEvent, isFilterOpen, eventsModalStaff]);

  // Reset modal page to 1 whenever search, status, or date filters change
  useEffect(() => {
    setEventsModalPage(1);
  }, [searchQuery, statusFilter, appliedDateRange]);

  // Date filter actions
  const handleSelectPreset = (preset: 'This Month' | 'Last Month' | 'Last 3 Months') => {
    const range = computePresetRange(preset);
    setActiveFilterType(preset);
    setSelectedOption(preset);
    setAppliedDateRange(range);
    setIsFilterOpen(false);
  };

  const handleApplyCustomFilter = () => {
    if (customStartDate || customEndDate) {
      setActiveFilterType('Custom Date');
      setAppliedDateRange({
        start: customStartDate ? toYMD(customStartDate) || customStartDate : '',
        end: customEndDate ? toYMD(customEndDate) || customEndDate : ''
      });
      setIsFilterOpen(false);
    }
  };

  // Resolved active staff member selected in summary / table
  const selectedStaff = useMemo(() => {
    const cleanSelected = stripInvisibleChars(selectedStaffId);
    if (!cleanSelected || cleanSelected === 'all') return null;
    return (
      (staff || []).find((s) => {
        const sId = stripInvisibleChars(s.staff_id || s.id);
        if (sId && sId.toLowerCase() === cleanSelected.toLowerCase()) return true;
        const sName = normalizeStaffName(s.name);
        return Boolean(sName && sName === normalizeStaffName(cleanSelected));
      }) || null
    );
  }, [selectedStaffId, staff]);

  // Build unified events across ALL Operations Staff members (single- and multi-event orders)
  const allOperationsEvents = useMemo(() => {
    return buildOperationsEventsDataset(effectiveDataset);
  }, [effectiveDataset]);

  // Build consolidated Staff Roster rows (EVERY registered operations staff is included)
  const staffRosterRows = useMemo(() => {
    return (staff || []).map((st, idx) => {
      const sName = stripInvisibleChars(st.name) || 'Unnamed Staff';
      const sId = stripInvisibleChars(st.staff_id || st.id);
      const sMobile = stripInvisibleChars(st.mobile);
      const sRole = stripInvisibleChars(st.role) || 'Field Crew';
      const sDept = stripInvisibleChars(st.department) || 'Operations';
      const sStatus = stripInvisibleChars(st.status) || 'Active';
      const sType = stripInvisibleChars(st.staff_type || (st as any).Staff_Type) || 'In-House';

      const stEvents = filterEventsForStaffMember(allOperationsEvents, st);
      const totalAssigned = stEvents.length;
      const completed = stEvents.filter((e) => e.isCompleted).length;
      const inProgress = stEvents.filter((e) => isEventInProgress(e)).length;
      const notStarted = stEvents.filter((e) => !e.isCompleted && !isEventInProgress(e)).length;

      return {
        staffId: sId,
        rawStaff: st,
        index: idx + 1,
        name: sName,
        mobile: sMobile,
        role: sRole,
        department: sDept,
        status: sStatus,
        staffType: sType,
        totalAssigned,
        completed,
        inProgress,
        notStarted
      };
    });
  }, [staff, allOperationsEvents]);

  // Filtered staff roster rows by search and active/inactive status
  const filteredStaffRosterRows = useMemo(() => {
    return staffRosterRows.filter((row) => {
      if (staffStatusFilter !== 'All') {
        if (row.status.toLowerCase() !== staffStatusFilter.toLowerCase()) return false;
      }
      if (staffSearchQuery.trim()) {
        const q = staffSearchQuery.trim().toLowerCase();
        const matchName = row.name.toLowerCase().includes(q);
        const matchRole = row.role.toLowerCase().includes(q);
        const matchMobile = row.mobile.toLowerCase().includes(q);
        if (!matchName && !matchRole && !matchMobile) return false;
      }
      return true;
    });
  }, [staffRosterRows, staffSearchQuery, staffStatusFilter]);

  // Top KPI summary cards reflect selectedStaff if filtered, otherwise all operations crew
  const targetEvents = useMemo(() => {
    if (!selectedStaffId || selectedStaffId === 'all') {
      return allOperationsEvents;
    }
    if (selectedStaff) {
      return filterEventsForStaffMember(allOperationsEvents, selectedStaff);
    }
    return allOperationsEvents;
  }, [allOperationsEvents, selectedStaffId, selectedStaff]);

  const statusCounts = useMemo(() => {
    const totalEvents = targetEvents.length;
    const completedCount = targetEvents.filter((e) => e.isCompleted).length;
    const startedCount = targetEvents.filter((e) => isEventInProgress(e)).length;
    const notStartedCount = targetEvents.filter((e) => !e.isCompleted && !isEventInProgress(e)).length;

    return {
      total: totalEvents,
      started: startedCount,
      completed: completedCount,
      notStarted: notStartedCount
    };
  }, [targetEvents]);

  // Resolve up-to-date staff object for the open Assigned Events Modal
  const resolvedModalStaff = useMemo(() => {
    if (!eventsModalStaff) return null;
    const mId = stripInvisibleChars(eventsModalStaff.staff_id || eventsModalStaff.id);
    if (mId) {
      const found = (staff || []).find(
        (s) => stripInvisibleChars(s.staff_id || s.id).toLowerCase() === mId.toLowerCase()
      );
      if (found) return found;
    }
    return eventsModalStaff;
  }, [eventsModalStaff, staff]);

  // All assigned events strictly belonging to the staff member in the modal
  const modalStaffAllEvents = useMemo(() => {
    if (!resolvedModalStaff) return [];
    return filterEventsForStaffMember(allOperationsEvents, resolvedModalStaff);
  }, [allOperationsEvents, resolvedModalStaff]);

  const modalStaffStats = useMemo(() => {
    const total = modalStaffAllEvents.length;
    const completed = modalStaffAllEvents.filter((e) => e.isCompleted).length;
    const inProgress = modalStaffAllEvents.filter((e) => isEventInProgress(e)).length;
    const notStarted = modalStaffAllEvents.filter((e) => !e.isCompleted && !isEventInProgress(e)).length;
    return { total, completed, inProgress, notStarted };
  }, [modalStaffAllEvents]);

  // Apply search, status, and date filters inside the Staff Assigned Events Modal
  const modalFilteredEvents = useMemo(() => {
    return modalStaffAllEvents.filter((item) => {
      if (appliedDateRange) {
        const dateCandidate = item.rawReportingDate || item.reportingDate || item.eventCompleteDate;
        if (!isDateInRange(dateCandidate, appliedDateRange.start, appliedDateRange.end)) {
          return false;
        }
      }

      if (searchQuery.trim()) {
        const q = searchQuery.trim().toLowerCase();
        const matchOrder = item.orderId.toLowerCase().includes(q);
        const matchCustomer = item.customerName.toLowerCase().includes(q);
        const matchCategory = item.eventCategory.toLowerCase().includes(q);
        const matchEventName = (item.eventName || '').toLowerCase().includes(q);
        const matchRole = (item.staffRole || '').toLowerCase().includes(q);
        const matchVenue = (item.venue || '').toLowerCase().includes(q);
        if (!matchOrder && !matchCustomer && !matchCategory && !matchEventName && !matchRole && !matchVenue) {
          return false;
        }
      }

      if (statusFilter !== 'all') {
        if (statusFilter === 'completed') return item.isCompleted;
        if (statusFilter === 'in_progress') return isEventInProgress(item);
        if (statusFilter === 'not_started') return !item.isCompleted && !isEventInProgress(item);
      }

      return true;
    });
  }, [modalStaffAllEvents, appliedDateRange, searchQuery, statusFilter]);

  const modalTotalPages = Math.max(1, Math.ceil(modalFilteredEvents.length / MODAL_EVENTS_PAGE_SIZE));
  const safeModalPage = Math.min(eventsModalPage, modalTotalPages);
  const modalDisplayedEvents = useMemo(() => {
    if (showAllModalPages) return modalFilteredEvents;
    const startIdx = (safeModalPage - 1) * MODAL_EVENTS_PAGE_SIZE;
    return modalFilteredEvents.slice(startIdx, startIdx + MODAL_EVENTS_PAGE_SIZE);
  }, [modalFilteredEvents, safeModalPage, showAllModalPages]);

  const hasActiveModalFilters = Boolean(
    searchQuery.trim() || statusFilter !== 'all' || appliedDateRange
  );

  // Status badge styling helper
  const getStatusBadgeClass = (status: string) => {
    const s = status.toLowerCase();
    if (s.includes('complete') || s === 'closed') {
      return 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30';
    }
    if (s.includes('start') || s.includes('progress')) {
      return 'bg-sky-500/15 text-sky-400 border border-sky-500/30';
    }
    if (s.includes('handover') || s.includes('received')) {
      return 'bg-amber-500/15 text-amber-400 border border-amber-500/30';
    }
    return 'bg-zinc-800 text-zinc-400 border border-zinc-700';
  };

  return (
    <div className="p-4 sm:p-6 bg-black min-h-screen text-white font-sans selection:bg-amber-500/30">
      <div className="max-w-[1400px] mx-auto space-y-6">

        {/* 4 SUMMARY ANALYTIC CARDS */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
          
          {/* Card 1: Total Assigned Events */}
          <div className="bg-zinc-950/90 border border-zinc-800 rounded-2xl p-4 sm:p-5 shadow-lg relative overflow-hidden group hover:border-zinc-700 transition-all">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-mono font-bold text-zinc-400 uppercase tracking-wider">
                Total Assigned Events
              </span>
              <div className="w-8 h-8 rounded-xl bg-purple-500/10 border border-purple-500/20 flex items-center justify-center text-purple-400">
                <Layers className="w-4 h-4" />
              </div>
            </div>
            <div className="text-2xl sm:text-3xl font-black text-white font-mono mt-3">
              {statusCounts.total}
            </div>
            <p className="text-[10px] text-zinc-500 font-mono mt-1">
              {selectedStaff ? `Events for ${selectedStaff.name}` : 'All Operations Crew events'}
            </p>
          </div>

          {/* Card 2: Event Start Completed */}
          <div className="bg-zinc-950/90 border border-zinc-800 rounded-2xl p-4 sm:p-5 shadow-lg relative overflow-hidden group hover:border-zinc-700 transition-all">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-mono font-bold text-sky-400 uppercase tracking-wider">
                Event Started
              </span>
              <div className="w-8 h-8 rounded-xl bg-sky-500/10 border border-sky-500/20 flex items-center justify-center text-sky-400">
                <Clock className="w-4 h-4" />
              </div>
            </div>
            <div className="text-2xl sm:text-3xl font-black text-sky-400 font-mono mt-3">
              {statusCounts.started}
            </div>
            <p className="text-[10px] text-zinc-500 font-mono mt-1">
              Started or in-progress
            </p>
          </div>

          {/* Card 3: Event Complete */}
          <div className="bg-zinc-950/90 border border-zinc-800 rounded-2xl p-4 sm:p-5 shadow-lg relative overflow-hidden group hover:border-zinc-700 transition-all">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-mono font-bold text-emerald-400 uppercase tracking-wider">
                Event Complete
              </span>
              <div className="w-8 h-8 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400">
                <CheckCircle2 className="w-4 h-4" />
              </div>
            </div>
            <div className="text-2xl sm:text-3xl font-black text-emerald-400 font-mono mt-3">
              {statusCounts.completed}
            </div>
            <p className="text-[10px] text-zinc-500 font-mono mt-1">
              Events completed successfully
            </p>
          </div>

          {/* Card 4: Not Started */}
          <div className="bg-zinc-950/90 border border-zinc-800 rounded-2xl p-4 sm:p-5 shadow-lg relative overflow-hidden group hover:border-zinc-700 transition-all">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-mono font-bold text-amber-400 uppercase tracking-wider">
                Not Started
              </span>
              <div className="w-8 h-8 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400">
                <Calendar className="w-4 h-4" />
              </div>
            </div>
            <div className="text-2xl sm:text-3xl font-black text-amber-400 font-mono mt-3">
              {statusCounts.notStarted}
            </div>
            <p className="text-[10px] text-zinc-500 font-mono mt-1">
              Awaiting kickoff / start
            </p>
          </div>

        </div>

        {/* OPERATIONS STAFF ROSTER TABLE */}
        <div className="bg-zinc-950/90 border border-zinc-800 rounded-2xl overflow-hidden shadow-2xl space-y-4 p-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-zinc-850 pb-4">
            <div>
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400">
                  <Users className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-sm font-black text-white uppercase tracking-wider font-mono flex items-center gap-2">
                    Operations Staff Roster
                  </h2>
                  <p className="text-[11px] text-zinc-400 mt-0.5">
                    Consolidated active crew assignments, completed events, and live status tracking ({filteredStaffRosterRows.length} staff members).
                  </p>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2.5 flex-wrap">
              {/* Staff Search */}
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  placeholder="Search staff by name, role, mobile..."
                  value={staffSearchQuery}
                  onChange={(e) => setStaffSearchQuery(e.target.value)}
                  className="bg-zinc-900 border border-zinc-800 rounded-xl pl-8 pr-3 py-1.5 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-amber-500/50 w-52 sm:w-60 font-mono"
                />
                {staffSearchQuery && (
                  <button
                    type="button"
                    onClick={() => setStaffSearchQuery('')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-white"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>

              {/* Status Filter */}
              <select
                value={staffStatusFilter}
                onChange={(e) => setStaffStatusFilter(e.target.value as any)}
                className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-1.5 text-xs text-zinc-300 focus:outline-none focus:border-amber-500/50 font-mono cursor-pointer"
              >
                <option value="All">All Statuses</option>
                <option value="Active">Active</option>
                <option value="Inactive">Inactive</option>
              </select>

              {/* Clear Staff Filter if a staff is currently selected */}
              {selectedStaff && (
                <button
                  type="button"
                  onClick={() => setSelectedStaffId('all')}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 rounded-xl text-xs font-mono font-bold transition-all cursor-pointer"
                  title="Show all crew events"
                >
                  <span>Filtering: {selectedStaff.name}</span>
                  <X className="w-3 h-3" />
                </button>
              )}

              {/* Refresh button */}
              <button
                type="button"
                onClick={handleRefresh}
                disabled={isRefreshing}
                className="p-2 bg-zinc-900 hover:bg-zinc-850 text-zinc-400 hover:text-white border border-zinc-800 rounded-xl transition-colors cursor-pointer disabled:opacity-50"
                title="Refresh Roster Data"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-amber-400' : ''}`} />
              </button>
            </div>
          </div>

          {/* Roster Table */}
          <div className="overflow-x-auto rounded-xl border border-zinc-850 bg-zinc-950/40">
            <table className="w-full text-left border-collapse min-w-[900px] text-xs">
              <thead>
                <tr className="border-b border-zinc-850 bg-zinc-900/60 font-mono text-[10px] text-zinc-400 uppercase tracking-wider">
                  <th className="px-3.5 py-3 font-bold text-center w-14 whitespace-nowrap">S.No</th>
                  <th className="px-4 py-3 font-bold">Staff Name</th>
                  <th className="px-3.5 py-3 font-bold">Type / Dept</th>
                  <th className="px-3.5 py-3 font-bold text-center">Assigned Events</th>
                  <th className="px-3.5 py-3 font-bold text-center">In Progress</th>
                  <th className="px-3.5 py-3 font-bold text-center">Completed</th>
                  <th className="px-3.5 py-3 font-bold text-center">Not Started</th>
                  <th className="px-3.5 py-3 font-bold">Status</th>
                  <th className="px-3.5 py-3 font-bold text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-900 text-zinc-300 font-sans">
                {filteredStaffRosterRows.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-10 text-center text-zinc-500 font-mono text-xs">
                      No matching operations staff found.
                    </td>
                  </tr>
                ) : (
                  filteredStaffRosterRows.map((row, idx) => {
                    const isSelected = Boolean(
                      selectedStaff &&
                        doesCandidateMatchStaff(selectedStaff, {
                          staffId: row.staffId,
                          staffName: row.name,
                          staffMobile: row.mobile
                        })
                    );
                    const isModalOpenForRow = Boolean(
                      resolvedModalStaff &&
                        doesCandidateMatchStaff(resolvedModalStaff, {
                          staffId: row.staffId,
                          staffName: row.name,
                          staffMobile: row.mobile
                        })
                    );

                    return (
                      <tr 
                        key={row.staffId || `staff-${idx}`}
                        className={`transition-colors cursor-pointer ${
                          isSelected ? 'bg-amber-500/[0.08] border-l-2 border-l-amber-500 hover:bg-amber-500/[0.12]' : 'hover:bg-zinc-900/40'
                        }`}
                        onClick={() => {
                          if (isSelected) {
                            setSelectedStaffId('all');
                          } else {
                            setSelectedStaffId(row.staffId || row.name);
                          }
                        }}
                      >
                        {/* 1. S.No */}
                        <td className="px-3.5 py-3 font-mono text-zinc-400 text-center font-bold whitespace-nowrap">
                          {idx + 1}
                        </td>

                        {/* 2. Staff Name */}
                        <td className="px-4 py-3">
                          <div className="font-bold text-white text-xs flex items-center gap-2">
                            <span>{row.name}</span>
                            {isSelected && (
                              <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[9px] font-mono font-bold">
                                ACTIVE
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2 text-[11px] text-zinc-400 font-mono mt-0.5">
                            {row.role && <span>{row.role}</span>}
                            {row.mobile && (
                              <span className="text-zinc-500">📞 {row.mobile}</span>
                            )}
                          </div>
                        </td>

                        {/* 3. Type / Dept */}
                        <td className="px-3.5 py-3 whitespace-nowrap">
                          <div className="text-xs text-zinc-300">{row.staffType}</div>
                          <div className="text-[10px] text-zinc-500 font-mono">{row.department}</div>
                        </td>

                        {/* 4. Assigned Events */}
                        <td
                          className="px-3.5 py-3 text-center relative z-10"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              handleViewStaffEvents(row.rawStaff);
                            }}
                            className={`relative z-10 pointer-events-auto inline-flex items-center justify-center min-w-[32px] px-2.5 py-1 text-xs font-bold font-mono rounded-lg transition-all cursor-pointer select-none ${
                              row.totalAssigned > 0
                                ? 'bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 shadow-sm'
                                : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-400 border border-zinc-800'
                            }`}
                            title={`View assigned events for ${row.name}`}
                          >
                            {row.totalAssigned}
                          </button>
                        </td>

                        {/* 5. In Progress */}
                        <td className="px-3.5 py-3 text-center">
                          <span className={`inline-flex items-center justify-center min-w-[28px] px-2 py-0.5 text-xs font-bold font-mono rounded-lg ${
                            row.inProgress > 0
                              ? 'bg-sky-500/15 text-sky-300 border border-sky-500/30'
                              : 'text-zinc-600'
                          }`}>
                            {row.inProgress}
                          </span>
                        </td>

                        {/* 6. Completed */}
                        <td className="px-3.5 py-3 text-center">
                          <span className={`inline-flex items-center justify-center min-w-[28px] px-2 py-0.5 text-xs font-bold font-mono rounded-lg ${
                            row.completed > 0
                              ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                              : 'text-zinc-600'
                          }`}>
                            {row.completed}
                          </span>
                        </td>

                        {/* 7. Not Started */}
                        <td className="px-3.5 py-3 text-center">
                          <span className={`inline-flex items-center justify-center min-w-[28px] px-2 py-0.5 text-xs font-bold font-mono rounded-lg ${
                            row.notStarted > 0
                              ? 'bg-amber-500/10 text-amber-400 border border-amber-500/20'
                              : 'text-zinc-600'
                          }`}>
                            {row.notStarted}
                          </span>
                        </td>

                        {/* 8. Status */}
                        <td className="px-3.5 py-3 whitespace-nowrap">
                          <span className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase border ${
                            row.status.toLowerCase() === 'active'
                              ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                              : 'bg-zinc-800 text-zinc-400 border-zinc-700'
                          }`}>
                            {row.status}
                          </span>
                        </td>

                        {/* 9. Actions */}
                        <td
                          className="px-3.5 py-3 text-right whitespace-nowrap relative z-10"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              handleViewStaffEvents(row.rawStaff);
                            }}
                            className={`relative z-10 pointer-events-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-mono font-bold transition-all cursor-pointer select-none border ${
                              isModalOpenForRow
                                ? 'bg-amber-500 text-black border-amber-400 shadow-sm'
                                : isSelected
                                  ? 'bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border-amber-500/40'
                                  : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-200 hover:text-white border-zinc-700 hover:border-amber-500/40'
                            }`}
                          >
                            <Eye className="w-3.5 h-3.5 shrink-0" />
                            <span>View Events</span>
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* STAFF ASSIGNED EVENTS MODAL (OPENED BY "VIEW EVENTS") */}
      {resolvedModalStaff && (
        <div
          className="fixed inset-0 bg-black/85 backdrop-blur-md z-50 pointer-events-auto flex items-center justify-center p-3 sm:p-5 animate-in fade-in duration-200"
          onClick={() => setEventsModalStaff(null)}
        >
          <div
            className="bg-zinc-950 border border-zinc-800 rounded-2xl w-full max-w-6xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh]"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 sm:p-5 border-b border-zinc-800 bg-zinc-950">
              <div className="flex items-start sm:items-center gap-3">
                <div className="p-2.5 rounded-xl bg-amber-500/10 text-amber-400 border border-amber-500/25 shrink-0">
                  <Calendar className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="text-base sm:text-lg font-black text-white tracking-wide">
                      {stripInvisibleChars(resolvedModalStaff.name) || 'Staff Member'}
                    </h3>
                    <span className="px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30 font-mono text-[11px] font-bold">
                      {stripInvisibleChars(resolvedModalStaff.role) || 'Field Crew'}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-zinc-900 text-zinc-300 border border-zinc-800 font-mono text-[10px] font-bold">
                      {stripInvisibleChars(resolvedModalStaff.staff_type || resolvedModalStaff.Staff_Type) || 'In-House'} •{' '}
                      {stripInvisibleChars(resolvedModalStaff.department) || 'Operations'}
                    </span>
                    {isLoadingStaffEvents && (
                      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-sky-500/10 text-sky-300 border border-sky-500/25 font-mono text-[10px] font-bold">
                        <Loader2 className="w-3 h-3 animate-spin" />
                        <span>Syncing all pages...</span>
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-3 text-xs text-zinc-400 font-mono mt-1 flex-wrap">
                    <span>Assigned Events Roster & Proof Log</span>
                    {stripInvisibleChars(resolvedModalStaff.mobile) && (
                      <span className="text-emerald-400">📞 {stripInvisibleChars(resolvedModalStaff.mobile)}</span>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 self-end sm:self-center">
                <button
                  type="button"
                  onClick={() => handleViewStaffEvents(resolvedModalStaff, { preserveFilters: true })}
                  disabled={isLoadingStaffEvents}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 hover:text-white border border-zinc-800 rounded-xl text-xs font-mono font-bold transition-colors cursor-pointer disabled:opacity-50"
                  title="Refresh assigned events"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isLoadingStaffEvents ? 'animate-spin text-amber-400' : ''}`} />
                  <span>Refresh</span>
                </button>
                <button
                  type="button"
                  onClick={() => setEventsModalStaff(null)}
                  className="p-2 text-zinc-400 hover:text-white rounded-xl hover:bg-zinc-800 cursor-pointer transition-colors"
                  title="Close modal"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Summary KPI Strip for This Staff Member */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 px-4 sm:px-5 py-3 bg-zinc-900/40 border-b border-zinc-850">
              <div className="bg-zinc-950/90 border border-zinc-800 rounded-xl px-3.5 py-2.5 flex items-center justify-between">
                <div>
                  <div className="text-[10px] font-mono uppercase text-zinc-400 font-bold">Total Assigned</div>
                  <div className="text-lg font-black font-mono text-white mt-0.5">{modalStaffStats.total}</div>
                </div>
                <Layers className="w-4 h-4 text-purple-400" />
              </div>
              <div className="bg-zinc-950/90 border border-zinc-800 rounded-xl px-3.5 py-2.5 flex items-center justify-between">
                <div>
                  <div className="text-[10px] font-mono uppercase text-sky-400 font-bold">In Progress</div>
                  <div className="text-lg font-black font-mono text-sky-400 mt-0.5">{modalStaffStats.inProgress}</div>
                </div>
                <Clock className="w-4 h-4 text-sky-400" />
              </div>
              <div className="bg-zinc-950/90 border border-zinc-800 rounded-xl px-3.5 py-2.5 flex items-center justify-between">
                <div>
                  <div className="text-[10px] font-mono uppercase text-emerald-400 font-bold">Completed</div>
                  <div className="text-lg font-black font-mono text-emerald-400 mt-0.5">{modalStaffStats.completed}</div>
                </div>
                <CheckCircle2 className="w-4 h-4 text-emerald-400" />
              </div>
              <div className="bg-zinc-950/90 border border-zinc-800 rounded-xl px-3.5 py-2.5 flex items-center justify-between">
                <div>
                  <div className="text-[10px] font-mono uppercase text-amber-400 font-bold">Not Started</div>
                  <div className="text-lg font-black font-mono text-amber-400 mt-0.5">{modalStaffStats.notStarted}</div>
                </div>
                <Calendar className="w-4 h-4 text-amber-400" />
              </div>
            </div>

            {/* Modal Body */}
            <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
              {isLoadingStaffEvents && modalStaffAllEvents.length === 0 ? (
                <div className="py-16 px-4 bg-zinc-900/30 border border-zinc-850 rounded-2xl flex flex-col items-center justify-center text-center gap-3">
                  <Loader2 className="w-8 h-8 animate-spin text-amber-400" />
                  <div className="text-sm font-bold text-white font-mono">
                    Fetching assigned events for {stripInvisibleChars(resolvedModalStaff.name)}...
                  </div>
                  <p className="text-xs text-zinc-400 max-w-md">
                    Checking single- and multi-event order assignments across all records.
                  </p>
                </div>
              ) : modalStaffAllEvents.length === 0 ? (
                /* CLEAN EMPTY STATE WHEN STAFF HAS NO ASSIGNED EVENTS */
                <div className="py-16 px-6 bg-zinc-900/30 border border-dashed border-zinc-800 rounded-2xl flex flex-col items-center justify-center text-center gap-3">
                  <div className="w-12 h-12 rounded-2xl bg-zinc-900 border border-zinc-800 flex items-center justify-center text-zinc-400">
                    <Calendar className="w-6 h-6 text-amber-400/80" />
                  </div>
                  <div className="space-y-1">
                    <h4 className="text-sm sm:text-base font-bold text-white font-mono">
                      No Assigned Events
                    </h4>
                    <p className="text-xs text-zinc-400 max-w-md leading-relaxed">
                      {stripInvisibleChars(resolvedModalStaff.name) || 'This staff member'} currently has no assigned events across single- or multi-event orders.
                    </p>
                  </div>
                </div>
              ) : (
                <>
                  {/* Search, Status & Date Filter Toolbar */}
                  <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                    <div className="relative flex-1 max-w-md">
                      <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        placeholder="Search Order ID, customer, event, role, venue..."
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-xl pl-8 pr-8 py-2 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-amber-500/50 font-mono"
                      />
                      {searchQuery && (
                        <button
                          type="button"
                          onClick={() => setSearchQuery('')}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-white cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                      {/* Status Filter */}
                      <select
                        value={statusFilter}
                        onChange={(e) => setStatusFilter(e.target.value as any)}
                        className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2 text-xs text-zinc-200 focus:outline-none focus:border-amber-500/50 font-mono cursor-pointer"
                      >
                        <option value="all">All Statuses ({modalStaffStats.total})</option>
                        <option value="not_started">Not Started ({modalStaffStats.notStarted})</option>
                        <option value="in_progress">In Progress ({modalStaffStats.inProgress})</option>
                        <option value="completed">Completed ({modalStaffStats.completed})</option>
                      </select>

                      {/* Date Filter Dropdown */}
                      <div className="relative" ref={filterRef}>
                        <button
                          type="button"
                          onClick={() => setIsFilterOpen((prev) => !prev)}
                          className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-mono font-bold border transition-colors cursor-pointer ${
                            activeFilterType
                              ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                              : 'bg-zinc-900 text-zinc-300 border-zinc-800 hover:text-white'
                          }`}
                        >
                          <Filter className="w-3.5 h-3.5" />
                          <span>{activeFilterType || 'All Dates'}</span>
                          <ChevronDown className="w-3.5 h-3.5" />
                        </button>

                        {isFilterOpen && (
                          <div className="absolute right-0 mt-2 w-64 bg-zinc-900 border border-zinc-800 rounded-xl shadow-2xl p-3 z-30 space-y-2">
                            <div className="text-[10px] font-mono uppercase text-zinc-400 font-bold px-1">
                              Reporting Date Filter
                            </div>
                            {(['This Month', 'Last Month', 'Last 3 Months'] as const).map((preset) => (
                              <button
                                key={preset}
                                type="button"
                                onClick={() => handleSelectPreset(preset)}
                                className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs font-mono transition-colors cursor-pointer ${
                                  activeFilterType === preset
                                    ? 'bg-amber-500/20 text-amber-300 font-bold'
                                    : 'text-zinc-300 hover:bg-zinc-800'
                                }`}
                              >
                                {preset}
                              </button>
                            ))}

                            <div className="pt-2 border-t border-zinc-800 space-y-2">
                              <button
                                type="button"
                                onClick={() => setSelectedOption('Custom Date')}
                                className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs font-mono transition-colors cursor-pointer ${
                                  selectedOption === 'Custom Date' || activeFilterType === 'Custom Date'
                                    ? 'bg-amber-500/20 text-amber-300 font-bold'
                                    : 'text-zinc-300 hover:bg-zinc-800'
                                }`}
                              >
                                Custom Date Range
                              </button>
                              {(selectedOption === 'Custom Date' || activeFilterType === 'Custom Date') && (
                                <div className="space-y-2 px-1">
                                  <input
                                    type="date"
                                    value={customStartDate}
                                    onChange={(e) => setCustomStartDate(e.target.value)}
                                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono"
                                  />
                                  <input
                                    type="date"
                                    value={customEndDate}
                                    onChange={(e) => setCustomEndDate(e.target.value)}
                                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono"
                                  />
                                  <button
                                    type="button"
                                    onClick={handleApplyCustomFilter}
                                    className="w-full py-1.5 bg-amber-500 hover:bg-amber-400 text-black font-mono text-xs font-bold rounded-lg cursor-pointer"
                                  >
                                    Apply Range
                                  </button>
                                </div>
                              )}
                            </div>

                            {activeFilterType && (
                              <button
                                type="button"
                                onClick={handleClearFilter}
                                className="w-full py-1.5 text-xs font-mono text-rose-400 hover:bg-rose-500/10 rounded-lg cursor-pointer"
                              >
                                Clear Date Filter
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      {hasActiveModalFilters && (
                        <button
                          type="button"
                          onClick={resetModalFilters}
                          className="inline-flex items-center gap-1 px-2.5 py-2 bg-zinc-900 hover:bg-zinc-800 text-amber-300 border border-amber-500/30 rounded-xl text-xs font-mono font-bold cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                          <span>Reset Filters</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {modalFilteredEvents.length === 0 ? (
                    <div className="py-12 px-4 bg-zinc-900/30 border border-dashed border-zinc-800 rounded-2xl flex flex-col items-center justify-center text-center gap-2.5">
                      <Search className="w-6 h-6 text-zinc-500" />
                      <div className="text-sm font-bold text-zinc-200 font-mono">
                        No assigned events match current filters
                      </div>
                      <p className="text-xs text-zinc-500">
                        Showing 0 of {modalStaffAllEvents.length} total assigned events.
                      </p>
                      <button
                        type="button"
                        onClick={resetModalFilters}
                        className="mt-1 px-3 py-1.5 bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 rounded-xl text-xs font-mono font-bold cursor-pointer"
                      >
                        Reset Filters
                      </button>
                    </div>
                  ) : (
                    <div className="overflow-x-auto rounded-xl border border-zinc-850 bg-zinc-950/60">
                      <table className="w-full text-left border-collapse min-w-[960px] text-xs">
                        <thead>
                          <tr className="border-b border-zinc-850 bg-zinc-900/70 font-mono text-[10px] text-zinc-400 uppercase tracking-wider">
                            <th className="px-3 py-3 font-bold text-center w-12">S.No</th>
                            <th className="px-3.5 py-3 font-bold">Order ID</th>
                            <th className="px-3.5 py-3 font-bold">Customer</th>
                            <th className="px-3.5 py-3 font-bold">Event</th>
                            <th className="px-3.5 py-3 font-bold">Assigned Role</th>
                            <th className="px-3.5 py-3 font-bold">Reporting Date & Time</th>
                            <th className="px-3.5 py-3 font-bold">Venue</th>
                            <th className="px-3.5 py-3 font-bold text-center">Proofs</th>
                            <th className="px-3.5 py-3 font-bold">Complete Date</th>
                            <th className="px-3.5 py-3 font-bold">Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-zinc-900 text-zinc-300">
                          {modalDisplayedEvents.map((ev, index) => {
                            const serialNumber = showAllModalPages
                              ? index + 1
                              : (safeModalPage - 1) * MODAL_EVENTS_PAGE_SIZE + index + 1;
                            const showDistinctEventName =
                              ev.eventName &&
                              ev.eventName.toLowerCase() !== ev.eventCategory.toLowerCase();

                            return (
                              <tr key={ev.key} className="hover:bg-zinc-900/50 transition-colors">
                                <td className="px-3 py-3 text-center font-mono text-zinc-400 font-bold">
                                  {serialNumber}
                                </td>
                                <td className="px-3.5 py-3 whitespace-nowrap">
                                  <div className="font-mono font-bold text-violet-400">{ev.orderId}</div>
                                  {ev.isMultiEvent && (
                                    <span className="inline-block mt-0.5 px-1.5 py-0.5 rounded bg-purple-500/15 text-purple-300 border border-purple-500/30 font-mono text-[9px] font-bold uppercase">
                                      Multi-Event
                                    </span>
                                  )}
                                </td>
                                <td className="px-3.5 py-3">
                                  <div className="font-bold text-white">{ev.customerName}</div>
                                  {ev.customerMobile && (
                                    <div className="text-[11px] font-mono text-zinc-400 mt-0.5">
                                      📞 {ev.customerMobile}
                                    </div>
                                  )}
                                </td>
                                <td className="px-3.5 py-3">
                                  <div className="font-bold text-amber-300">{ev.eventCategory}</div>
                                  {showDistinctEventName && (
                                    <div className="text-[11px] text-zinc-400 mt-0.5">{ev.eventName}</div>
                                  )}
                                </td>
                                <td className="px-3.5 py-3 whitespace-nowrap">
                                  <span className="px-2 py-0.5 rounded bg-zinc-900 text-zinc-200 border border-zinc-800 font-mono text-[11px] font-bold">
                                    {ev.staffRole || 'Crew'}
                                  </span>
                                </td>
                                <td className="px-3.5 py-3 whitespace-nowrap font-mono">
                                  <div className="text-zinc-200 font-bold">📅 {ev.reportingDate}</div>
                                  <div className="text-[11px] text-amber-400 mt-0.5">⏰ {ev.reportingTime}</div>
                                </td>
                                <td className="px-3.5 py-3 max-w-[180px]">
                                  <div className="flex items-start gap-1 text-zinc-300 text-xs">
                                    {ev.venue && ev.venue !== '—' && (
                                      <MapPin className="w-3.5 h-3.5 text-zinc-500 shrink-0 mt-0.5" />
                                    )}
                                    <span className="truncate" title={ev.venue}>
                                      {ev.venue}
                                    </span>
                                  </div>
                                </td>
                                <td className="px-3.5 py-3 text-center whitespace-nowrap">
                                  <button
                                    type="button"
                                    onClick={() => openProofModal(ev)}
                                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-mono font-bold transition-colors cursor-pointer border ${
                                      ev.proofs.length > 0
                                        ? 'bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 border-sky-500/30'
                                        : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-400 border-zinc-800'
                                    }`}
                                  >
                                    <Camera className="w-3 h-3" />
                                    <span>View ({ev.proofs.length})</span>
                                  </button>
                                </td>
                                <td className="px-3.5 py-3 whitespace-nowrap font-mono text-[11px]">
                                  <span className={ev.isCompleted ? 'text-emerald-400 font-bold' : 'text-zinc-500'}>
                                    {ev.eventCompleteDate}
                                  </span>
                                </td>
                                <td className="px-3.5 py-3 whitespace-nowrap">
                                  <span
                                    className={`px-2.5 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase tracking-wider ${getStatusBadgeClass(
                                      ev.currentStatus
                                    )}`}
                                  >
                                    {ev.currentStatus}
                                  </span>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Modal Footer & Pagination Controls */}
            <div className="p-3.5 sm:px-5 border-t border-zinc-800 bg-zinc-950 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-xs font-mono text-zinc-400">
                {modalFilteredEvents.length > 0 ? (
                  <span>
                    Showing{' '}
                    <strong className="text-white">
                      {showAllModalPages
                        ? `1–${modalFilteredEvents.length}`
                        : `${(safeModalPage - 1) * MODAL_EVENTS_PAGE_SIZE + 1}–${Math.min(
                            safeModalPage * MODAL_EVENTS_PAGE_SIZE,
                            modalFilteredEvents.length
                          )}`}
                    </strong>{' '}
                    of <strong className="text-white">{modalFilteredEvents.length}</strong> assigned{' '}
                    {modalFilteredEvents.length === 1 ? 'event' : 'events'}
                  </span>
                ) : (
                  <span>Total assigned: {modalStaffAllEvents.length}</span>
                )}
              </div>

              <div className="flex items-center gap-2 flex-wrap justify-end">
                {modalFilteredEvents.length > MODAL_EVENTS_PAGE_SIZE && (
                  <>
                    <button
                      type="button"
                      onClick={() => setShowAllModalPages((prev) => !prev)}
                      className="px-2.5 py-1.5 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800 rounded-lg text-xs font-mono font-bold cursor-pointer"
                    >
                      {showAllModalPages ? `Paginate (${MODAL_EVENTS_PAGE_SIZE}/page)` : `Show All (${modalFilteredEvents.length})`}
                    </button>
                    {!showAllModalPages && (
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setEventsModalPage((p) => Math.max(1, p - 1))}
                          disabled={safeModalPage <= 1}
                          className="p-1.5 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800 rounded-lg cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <ChevronLeft className="w-4 h-4" />
                        </button>
                        <span className="px-2.5 py-1 text-xs font-mono text-zinc-300">
                          Page {safeModalPage} / {modalTotalPages}
                        </span>
                        <button
                          type="button"
                          onClick={() => setEventsModalPage((p) => Math.min(modalTotalPages, p + 1))}
                          disabled={safeModalPage >= modalTotalPages}
                          className="p-1.5 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800 rounded-lg cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <ChevronRight className="w-4 h-4" />
                        </button>
                      </div>
                    )}
                  </>
                )}

                <button
                  type="button"
                  onClick={() => setEventsModalStaff(null)}
                  className="px-4 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-mono font-bold rounded-xl cursor-pointer transition-colors"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* SINGLE EVENT PROOF MODAL FOR ASSIGNED EVENT */}
      {selectedProofEvent && (
        <div 
          className="fixed inset-0 bg-black/85 backdrop-blur-md z-[60] pointer-events-auto flex items-center justify-center p-4 animate-in fade-in duration-200"
          onClick={() => setSelectedProofEvent(null)}
        >
          <div 
            className="bg-zinc-900 border border-zinc-800 rounded-2xl w-full max-w-4xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="flex items-center justify-between p-4 sm:p-5 border-b border-zinc-800 bg-zinc-950/90">
              <div className="flex items-center gap-3">
                <div className="p-2 rounded-xl bg-sky-500/10 text-sky-400 border border-sky-500/20">
                  <Camera className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2.5 flex-wrap">
                    <h3 className="text-base font-bold text-white tracking-wide">
                      ORDER: <span className="text-violet-400 font-mono">{selectedProofEvent.orderId}</span>
                    </h3>
                    <span className="px-2.5 py-0.5 rounded-full bg-amber-500/15 text-amber-300 font-mono text-[11px] font-bold border border-amber-500/30">
                      {selectedProofEvent.eventCategory}
                    </span>
                    <span className="px-2.5 py-0.5 rounded-full bg-sky-500/10 text-sky-300 font-mono text-[11px] font-bold border border-sky-500/20">
                      {selectedProofEvent.proofs.length} {selectedProofEvent.proofs.length === 1 ? 'Proof Image' : 'Proof Images'}
                    </span>
                  </div>
                  <p className="text-xs text-zinc-400 mt-1">
                    Customer: <strong className="text-zinc-200">{selectedProofEvent.customerName}</strong>
                    {selectedProofEvent.customerMobile && (
                      <span className="font-mono text-emerald-400 ml-2">📞 {selectedProofEvent.customerMobile}</span>
                    )}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedProofEvent(null)}
                className="p-2 text-zinc-400 hover:text-white rounded-xl hover:bg-zinc-800 cursor-pointer transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Filter Tabs for Section Browsing */}
            <div className="flex items-center gap-1.5 overflow-x-auto px-4 sm:px-6 pt-3 pb-2.5 border-b border-zinc-800 bg-zinc-950/60">
              <button
                type="button"
                onClick={() => setActiveProofTab('all')}
                className={`px-3 py-1.5 rounded-lg text-xs font-mono font-bold whitespace-nowrap transition-all cursor-pointer border ${
                  activeProofTab === 'all'
                    ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                    : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:text-white'
                }`}
              >
                All Sections ({selectedProofEvent.proofs.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveProofTab('equipment_received')}
                className={`px-3 py-1.5 rounded-lg text-xs font-mono font-bold whitespace-nowrap transition-all cursor-pointer border ${
                  activeProofTab === 'equipment_received'
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                    : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:text-white'
                }`}
              >
                Equipment Received ({selectedProofEvent.equipmentReceivedProofs.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveProofTab('event_start')}
                className={`px-3 py-1.5 rounded-lg text-xs font-mono font-bold whitespace-nowrap transition-all cursor-pointer border ${
                  activeProofTab === 'event_start'
                    ? 'bg-sky-500/15 text-sky-300 border-sky-500/30'
                    : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:text-white'
                }`}
              >
                Event Start ({selectedProofEvent.eventStartProofs.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveProofTab('event_end')}
                className={`px-3 py-1.5 rounded-lg text-xs font-mono font-bold whitespace-nowrap transition-all cursor-pointer border ${
                  activeProofTab === 'event_end'
                    ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                    : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:text-white'
                }`}
              >
                Event End ({selectedProofEvent.eventEndProofs.length})
              </button>
            </div>

            {/* Scrollable Proof Content divided strictly into the 3 sections */}
            <div className="p-4 sm:p-6 overflow-y-auto flex-1 space-y-6">
              
              {/* Event Header Banner */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-zinc-850">
                <div className="flex items-center gap-2.5">
                  <h4 className="text-sm sm:text-base font-bold text-white tracking-wide">
                    Event — <span className="text-amber-400">{selectedProofEvent.eventCategory}</span>
                  </h4>
                </div>
                <div className="flex items-center gap-2 flex-wrap text-xs font-mono">
                  <span className="text-zinc-400 bg-zinc-900 px-2.5 py-1 rounded-lg border border-zinc-800">
                    📅 {selectedProofEvent.reportingDate} • ⏰ {selectedProofEvent.reportingTime}
                  </span>
                  <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider ${getStatusBadgeClass(selectedProofEvent.currentStatus)}`}>
                    {selectedProofEvent.currentStatus}
                  </span>
                </div>
              </div>

              {/* SECTION 1: EQUIPMENT RECEIVED */}
              {(activeProofTab === 'all' || activeProofTab === 'equipment_received') && (
                <div className="bg-zinc-950/70 border border-zinc-800 rounded-xl p-4 sm:p-5 space-y-3.5 shadow-md">
                  <div className="flex items-center justify-between pb-2.5 border-b border-zinc-850">
                    <div className="flex items-center gap-2">
                      <div className="p-1 rounded bg-emerald-500/15 text-emerald-400">
                        <Package className="w-4 h-4" />
                      </div>
                      <h5 className="text-xs sm:text-sm font-mono font-bold text-zinc-200 tracking-wider uppercase">
                        Equipment Received
                      </h5>
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-zinc-850 text-zinc-400 border border-zinc-750">
                        {selectedProofEvent.equipmentReceivedProofs.length} {selectedProofEvent.equipmentReceivedProofs.length === 1 ? 'Image' : 'Images'}
                      </span>
                    </div>
                    {selectedProofEvent.equipmentReceivedProofs.length === 0 && (
                      <span className="text-xs font-mono text-zinc-500 italic">Not Uploaded</span>
                    )}
                  </div>

                  {selectedProofEvent.equipmentReceivedProofs.length === 0 ? (
                    <div className="py-6 px-4 bg-zinc-900/30 border border-dashed border-zinc-800 rounded-xl text-center flex flex-col items-center justify-center gap-1.5">
                      <span className="text-xs font-mono font-medium text-zinc-500 italic">
                        Not Uploaded
                      </span>
                      <span className="text-[11px] text-zinc-600 font-sans">
                        No Equipment Received image uploaded for this event
                      </span>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3.5">
                      {selectedProofEvent.equipmentReceivedProofs.map((proof, pIdx) => (
                        <ReportProofCard
                          key={proof.id || pIdx}
                          proof={proof}
                          stageLabel="1. Equipment Received"
                          orderId={selectedProofEvent.orderId}
                          eventCategory={selectedProofEvent.eventCategory}
                          onPreview={setPreviewImage}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* SECTION 2: EVENT START */}
              {(activeProofTab === 'all' || activeProofTab === 'event_start') && (
                <div className="bg-zinc-950/70 border border-zinc-800 rounded-xl p-4 sm:p-5 space-y-3.5 shadow-md">
                  <div className="flex items-center justify-between pb-2.5 border-b border-zinc-850">
                    <div className="flex items-center gap-2">
                      <div className="p-1 rounded bg-sky-500/15 text-sky-400">
                        <Play className="w-4 h-4 fill-sky-400/20" />
                      </div>
                      <h5 className="text-xs sm:text-sm font-mono font-bold text-zinc-200 tracking-wider uppercase">
                        Event Start
                      </h5>
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-zinc-850 text-zinc-400 border border-zinc-750">
                        {selectedProofEvent.eventStartProofs.length} {selectedProofEvent.eventStartProofs.length === 1 ? 'Image' : 'Images'}
                      </span>
                    </div>
                    {selectedProofEvent.eventStartProofs.length === 0 && (
                      <span className="text-xs font-mono text-zinc-500 italic">Not Uploaded</span>
                    )}
                  </div>

                  {selectedProofEvent.eventStartProofs.length === 0 ? (
                    <div className="py-6 px-4 bg-zinc-900/30 border border-dashed border-zinc-800 rounded-xl text-center flex flex-col items-center justify-center gap-1.5">
                      <span className="text-xs font-mono font-medium text-zinc-500 italic">
                        Not Uploaded
                      </span>
                      <span className="text-[11px] text-zinc-600 font-sans">
                        No Event Start image uploaded for this event
                      </span>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3.5">
                      {selectedProofEvent.eventStartProofs.map((proof, pIdx) => (
                        <ReportProofCard
                          key={proof.id || pIdx}
                          proof={proof}
                          stageLabel="2. Event Start"
                          orderId={selectedProofEvent.orderId}
                          eventCategory={selectedProofEvent.eventCategory}
                          onPreview={setPreviewImage}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* SECTION 3: EVENT END / COMPLETE */}
              {(activeProofTab === 'all' || activeProofTab === 'event_end') && (
                <div className="bg-zinc-950/70 border border-zinc-800 rounded-xl p-4 sm:p-5 space-y-3.5 shadow-md">
                  <div className="flex items-center justify-between pb-2.5 border-b border-zinc-850">
                    <div className="flex items-center gap-2">
                      <div className="p-1 rounded bg-amber-500/15 text-amber-400">
                        <CheckCircle className="w-4 h-4" />
                      </div>
                      <h5 className="text-xs sm:text-sm font-mono font-bold text-zinc-200 tracking-wider uppercase">
                        Event End
                      </h5>
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-zinc-855 text-zinc-400 border border-zinc-750">
                        {selectedProofEvent.eventEndProofs.length} {selectedProofEvent.eventEndProofs.length === 1 ? 'Image' : 'Images'}
                      </span>
                    </div>
                    {selectedProofEvent.eventEndProofs.length === 0 && (
                      <span className="text-xs font-mono text-zinc-500 italic">Not Uploaded</span>
                    )}
                  </div>

                  {selectedProofEvent.eventEndProofs.length === 0 ? (
                    <div className="py-6 px-4 bg-zinc-900/30 border border-dashed border-zinc-800 rounded-xl text-center flex flex-col items-center justify-center gap-1.5">
                      <span className="text-xs font-mono font-medium text-zinc-500 italic">
                        Not Uploaded
                      </span>
                      <span className="text-[11px] text-zinc-600 font-sans">
                        No Event End image uploaded for this event
                      </span>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3.5">
                      {selectedProofEvent.eventEndProofs.map((proof, pIdx) => (
                        <ReportProofCard
                          key={proof.id || pIdx}
                          proof={proof}
                          stageLabel="3. Event End"
                          orderId={selectedProofEvent.orderId}
                          eventCategory={selectedProofEvent.eventCategory}
                          onPreview={setPreviewImage}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}

            </div>

            {/* Footer */}
            <div className="p-3 border-t border-zinc-800 bg-zinc-950/80 flex justify-end">
              <button
                type="button"
                onClick={() => setSelectedProofEvent(null)}
                className="px-4 py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-bold rounded-xl cursor-pointer transition-colors"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* FULL IMAGE ZOOM PREVIEW MODAL */}
      {previewImage && (
        <ReportProofZoomModal
          previewImage={previewImage}
          onClose={() => setPreviewImage(null)}
        />
      )}

    </div>
  );
};

export { OperationsStaffReport as OperationsStaffRoster };
export default OperationsStaffReport;
