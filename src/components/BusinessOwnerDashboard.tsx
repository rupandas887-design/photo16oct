import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { supabaseClient } from '../supabaseClient';
import { cleanupRealtimeChannel } from '../utils/runtimeResilience';
import { fetchSharedTableRows, invalidateSharedLookupCache } from '../utils/sharedLookupCache';
import { upsertSanitizedNotifications } from '../utils/notificationDbHelper';
import { useRole } from './RoleContext';
import { DashboardGreetingHeader } from './DashboardGreetingHeader';
import { jsPDF } from 'jspdf';
import * as XLSX from 'xlsx';
import { 
  DollarSign, 
  PackageCheck, 
  Clock, 
  AlertCircle, 
  Calendar as CalendarIcon, 
  CheckSquare, 
  FileText, 
  Search, 
  Filter, 
  Download, 
  CheckCircle2, 
  ChevronLeft, 
  ChevronRight, 
  ChevronDown,
  ChevronUp,
  X, 
  Eye, 
  ShieldCheck, 
  User, 
  Phone, 
  Tag, 
  MapPin, 
  LayoutDashboard, 
  ArrowUpRight,
  RefreshCw,
  Sparkles,
  FileSpreadsheet,
  Printer,
  Ban,
  BarChart3,
  ExternalLink,
  Image as ImageIcon,
  TrendingUp,
  Briefcase,
  Video,
  History,
  Maximize2
} from 'lucide-react';
import { CameraLensStatsCard, CameraLensTheme } from './CameraLensStatsCard';
import { calculateAllPendingRecords } from '../utils/paymentCalculations';
import { OwnerStaffPerformanceReport } from './OwnerModule';
import { BusinessOwnerCardDetailModal } from './BusinessOwnerCardDetailModal';
import { PaymentHistoryModal } from './PaymentHistoryModal';
import { AddNoteModal } from './AddNoteModal';
import { OrderHistoryModal } from './OrderHistoryModal';
import { SafeProofImage } from './ui/SafeProofImage';
import { formatINR, formatTime12Hour, formatDateDDMMYY, formatDateToDDMMYYYY, deserializeLeadEvents, resolveStorageUrl } from '../utils';
import { performBusinessOwnerReview } from '../utils/businessOwnerReview';
import { Order, Lead, Production, Payment, UserRole } from '../types';
import { AssignedStaffDropdown } from './AssignedStaffDropdown';
import { OwnerPasswordResetModule } from './OwnerPasswordResetModule';
import { compareRecordsByDate, compareAlphanumeric } from './ui/ListSortFilter';
import { getAllMatchingOrderIds } from './SalesUtils';
import { DateFilterInput } from './ui/DateFilterInput';
import { broadcastDropdownOpen } from './ui/useDropdownCoordinator';
import { computeOperationsManagerBuckets, computeProductionManagerBuckets, getProductionDeliveryStatus } from '../utils/businessOverviewSync';
import {
  buildEventSortLookupContext,
  compareByUpcomingEventDate,
  extractChronologicalEventDateYMDs,
  getLocalTodayYMD,
  isWithinInclusiveDateRange,
  normalizeDateRangeBounds,
  normalizeToYMD,
} from '../utils/dateSortingAndFiltering';

const REPORT_MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Strict D MMM YYYY Date Formatter for Downloaded Reports (PDF & CSV)
 * Converts any Date, ISO string, or timestamp into 'D MMM YYYY' format without timezone shifts.
 * Examples:
 *  - 2026/11/11 -> 11 Nov 2026
 *  - 2026-11-01 -> 1 Nov 2026
 *  - 2026-01-05 -> 5 Jan 2026
 */
export const formatReportDate = (dateInput?: string | null | Date | number): string => {
  if (!dateInput && (dateInput as any) !== 0) return '-';

  if (dateInput instanceof Date) {
    if (isNaN(dateInput.getTime())) return '-';
    const day = dateInput.getDate();
    const month = REPORT_MONTH_NAMES[dateInput.getMonth()];
    const year = dateInput.getFullYear();
    return `${day} ${month} ${year}`;
  }

  let s = String(dateInput).trim();
  if (!s || s === '—' || s === '-' || s === 'N/A' || s === 'null' || s === 'undefined' || s === 'TBD') return '-';

  // 0. Remove time component if present (e.g. "2026-11-11T00:00:00.000Z" or "2026/11/11 10:30:00")
  const dateOnlyPart = s.split(/[T\s]/)[0].trim();

  // 1. Check for YYYY[-/. ]MM[-/. ]DD (e.g. 2026/11/11, 2026-11-01, 2026/011/11, 2026-01-05)
  // Handles month with 1 to 3 digits (sanitizes '011' -> 11 -> Nov)
  const ymdMatch = dateOnlyPart.match(/^(\d{4})[-/.](\d{1,3})[-/.](\d{1,2})$/);
  if (ymdMatch) {
    const year = ymdMatch[1];
    let mNum = parseInt(ymdMatch[2], 10);
    if (mNum > 12 && ymdMatch[2].startsWith('0')) {
      mNum = parseInt(ymdMatch[2].replace(/^0+/, ''), 10);
    }
    const day = parseInt(ymdMatch[3], 10);
    if (mNum >= 1 && mNum <= 12 && day >= 1 && day <= 31) {
      return `${day} ${REPORT_MONTH_NAMES[mNum - 1]} ${year}`;
    }
  }

  // 2. Check for DD[-/. ]MM[-/. ]YYYY (e.g. 11/11/2026, 01-11-2026, 05/01/2026)
  const dmyMatch = dateOnlyPart.match(/^(\d{1,2})[-/.](\d{1,3})[-/.](\d{4})$/);
  if (dmyMatch) {
    const day = parseInt(dmyMatch[1], 10);
    let mNum = parseInt(dmyMatch[2], 10);
    if (mNum > 12 && dmyMatch[2].startsWith('0')) {
      mNum = parseInt(dmyMatch[2].replace(/^0+/, ''), 10);
    }
    const year = dmyMatch[3];
    if (mNum >= 1 && mNum <= 12 && day >= 1 && day <= 31) {
      return `${day} ${REPORT_MONTH_NAMES[mNum - 1]} ${year}`;
    }
  }

  // 3. If already formatted like '11 Nov 2026', '01 Nov 2026', '5 Jan 2026', '1 Nov 2026'
  const alreadyFormattedMatch = s.match(/^(\d{1,2})\s+([a-zA-Z]{3,9})\s+(\d{4})/);
  if (alreadyFormattedMatch) {
    const day = parseInt(alreadyFormattedMatch[1], 10);
    const mStr = alreadyFormattedMatch[2];
    const mCapitalized = mStr.charAt(0).toUpperCase() + mStr.slice(1, 3).toLowerCase();
    const year = alreadyFormattedMatch[3];
    return `${day} ${mCapitalized} ${year}`;
  }

  // 4. Text month first like "Nov 11, 2026" or "November 11, 2026"
  const textMonthFirst = s.match(/^([a-zA-Z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})/);
  if (textMonthFirst) {
    const mStr = textMonthFirst[1];
    const mCapitalized = mStr.charAt(0).toUpperCase() + mStr.slice(1, 3).toLowerCase();
    const day = parseInt(textMonthFirst[2], 10);
    const year = textMonthFirst[3];
    return `${day} ${mCapitalized} ${year}`;
  }

  // 5. Fallback Date parse (with clean local calendar components)
  const d = new Date(s);
  if (!isNaN(d.getTime())) {
    const day = d.getDate();
    const month = REPORT_MONTH_NAMES[d.getMonth()];
    const year = d.getFullYear();
    return `${day} ${month} ${year}`;
  }

  // 6. Loose regex fallback for any string containing YYYY followed by digits
  const looseMatch = s.match(/(\d{4})[^\d]+(\d{1,3})[^\d]+(\d{1,2})/);
  if (looseMatch) {
    const year = looseMatch[1];
    let mNum = parseInt(looseMatch[2], 10);
    if (mNum > 12 && looseMatch[2].startsWith('0')) {
      mNum = parseInt(looseMatch[2].replace(/^0+/, ''), 10);
    }
    const day = parseInt(looseMatch[3], 10);
    if (mNum >= 1 && mNum <= 12 && day >= 1 && day <= 31) {
      return `${day} ${REPORT_MONTH_NAMES[mNum - 1]} ${year}`;
    }
  }

  return s;
};

// Backwards-compatible alias for report download handlers and external imports
export const formatToDDMMYYYY = formatReportDate;

export interface NoteRecord {
  id: string;
  text: string;
  staff: string;
  timestamp: string;
  formattedDate?: string;
}

export const getLeadNotesRecords = (leadObj: any, orderObj: any, statusHistoryList: any[] = []): NoteRecord[] => {
  const map = new Map<string, NoteRecord>();

  const add = (text?: string, staff?: string, ts?: string) => {
    if (!text || typeof text !== 'string') return;
    const clean = text.trim();
    if (!clean || ['n/a', 'na', '-', '—', 'none'].includes(clean.toLowerCase())) return;
    const key = `${clean}_${staff || 'System'}`;
    if (!map.has(key)) {
      const timestamp = ts || new Date().toISOString();
      map.set(key, {
        id: `note_${Math.random().toString(36).slice(2, 7)}`,
        text: clean,
        staff: staff ? staff.split('|')[0].trim() : 'System',
        timestamp,
        formattedDate: `${formatDateDDMMYY(timestamp)} ${formatTime12Hour(timestamp)}`
      });
    }
  };

  if (leadObj) {
    add(leadObj.remarks, leadObj.sales_person || leadObj.created_by, leadObj.updated_at || leadObj.created_at);
    add(leadObj.notes, leadObj.sales_person || leadObj.created_by, leadObj.updated_at || leadObj.created_at);
    add(leadObj.follow_up_notes, leadObj.sales_person || leadObj.created_by, leadObj.updated_at);
    add(leadObj.Lost_Notes || leadObj.lost_notes, leadObj.sales_person || leadObj.created_by, leadObj.updated_at);

    if (leadObj.notes_special_customizations) {
      try {
        const parsed = deserializeLeadEvents(leadObj.notes_special_customizations);
        if (parsed.notes) add(parsed.notes, 'Sales Staff', leadObj.updated_at);
        if (Array.isArray(parsed.events)) {
          parsed.events.forEach((ev: any) => {
            if (ev.notes || ev.remarks) add(ev.notes || ev.remarks, ev.staff_name || 'Staff', ev.created_at || leadObj.updated_at);
          });
        }
      } catch (e) {}
    }
  }

  if (orderObj) {
    add(orderObj.remarks, orderObj.sales_person || orderObj.created_by, orderObj.updated_at || orderObj.created_at);
    add(orderObj.notes, orderObj.sales_person || orderObj.created_by, orderObj.updated_at || orderObj.created_at);
    if (orderObj.notes_special_customizations) {
      try {
        const parsed = deserializeLeadEvents(orderObj.notes_special_customizations);
        if (parsed.notes) add(parsed.notes, 'Staff', orderObj.updated_at);
      } catch (e) {}
    }
  }

  const matchingIds = getAllMatchingOrderIds(orderObj?.order_id, leadObj?.lead_id, [], []);
  (statusHistoryList || []).forEach((sh: any) => {
    const shOrd = String(sh.order_id || '').trim();
    const shLd = String(sh.lead_id || '').trim();
    if ((shOrd && matchingIds.includes(shOrd)) || (shLd && matchingIds.includes(shLd))) {
      if (sh.remarks || sh.notes) {
        add(sh.remarks || sh.notes, sh.changed_by || sh.staff_name || 'System', sh.created_at || sh.timestamp);
      }
    }
  });

  const list = Array.from(map.values());
  list.sort((a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime());
  return list;
};

export const extractLeadNotes = (item: any, leadsList: any[] = [], ordersList: any[] = [], statusHistoryList: any[] = []) => {
  const leadObj = item?.rawLead || leadsList.find(l => l.lead_id === item?.lead_id || (item?.order_id && l.order_id === item?.order_id)) || item;
  const orderObj = item?.rawOrder || ordersList.find(o => (item?.order_id && o.order_id === item?.order_id) || (item?.lead_id && o.lead_id === item?.lead_id)) || item;
  
  return getLeadNotesRecords(leadObj, orderObj, statusHistoryList);
};

export function getOrderRemainingPendingAmount(
  order: any, 
  ordersList: any[] = [], 
  leadsList: any[] = [], 
  paymentsList: any[] = [], 
  paymentHistoryList: any[] = []
): { finalQuotation: number; totalPaid: number; remaining: number; payStatus: string } {
  if (!order) return { finalQuotation: 0, totalPaid: 0, remaining: 0, payStatus: 'Pending' };

  const orderId = order.order_id || order.orderId || '';
  const leadId = order.lead_id || order.leadId || (order.lead && order.lead.lead_id) || '';
  const matchingOrderIds = getAllMatchingOrderIds(orderId, leadId, ordersList, leadsList);

  const orderObj = ordersList.find(o => (orderId && o.order_id === orderId) || (leadId && o.lead_id === leadId)) || order;
  const paymentObj = paymentsList.find(p => (orderId && p.order_id === orderId) || (leadId && p.lead_id === leadId) || (orderObj && p.order_id === orderObj.order_id));
  const leadObj = leadsList.find(l => (leadId && l.lead_id === leadId) || (orderObj && l.lead_id === orderObj.lead_id));

  const finalQuotation = Number(leadObj?.Final_Quotation_Amount) || 
    Number((leadObj as any)?.final_quotation_amount) || 
    Number(orderObj?.quotation_amount) || 
    Number(order?.quotation_amount) || 
    Number(order?.totalRevenue) || 
    Number(order?.finalPackageAmount) || 
    Number(leadObj?.final_amount) || 
    Number(leadObj?.budget) || 0;

  let approvedIds = new Set<string>();
  try {
    const approvedSaved = localStorage.getItem('approved_payment_history_ids');
    if (approvedSaved) approvedIds = new Set(JSON.parse(approvedSaved));
  } catch (_) {}

  let rejectedIds = new Set<string>();
  try {
    const rejectedSaved = localStorage.getItem('rejected_payment_history_ids');
    if (rejectedSaved) rejectedIds = new Set(JSON.parse(rejectedSaved));
  } catch (_) {}

  const orderHistories = (paymentHistoryList || []).filter((h: any) => {
    const hid = String(h.order_id || '').trim();
    return matchingOrderIds.includes(hid);
  });

  const approvedItems = orderHistories.filter((h: any) => {
    const histId = String(h.id || h.payment_history_id || '');
    if (rejectedIds.has(histId) || h.approval_status === 'Rejected') return false;
    const isExplicitlyRejected = typeof h.notes === 'string' && (
      h.notes.endsWith('- Rejected') || 
      h.notes.toLowerCase().includes('rejected by business owner')
    );
    if (isExplicitlyRejected) return false;

    return (
      h.approval_status === 'Approved' ||
      approvedIds.has(histId) ||
      (typeof h.notes === 'string' && h.notes.includes('Approved') && !h.notes.includes('Waiting for Approval')) ||
      (!h.notes && h.approval_status !== 'Waiting for Approval')
    );
  });

  const pendingItems = orderHistories.filter((h: any) => {
    const histId = String(h.id || h.payment_history_id || '');
    if (rejectedIds.has(histId) || h.approval_status === 'Rejected') return false;
    if (approvedItems.includes(h)) return false;
    return h.approval_status === 'Waiting for Approval' || (typeof h.notes === 'string' && h.notes.includes('Waiting for Approval'));
  });

  let totalPaid = approvedItems.reduce((sum: number, h: any) => sum + (Number(h.amount) || 0), 0);
  if (orderHistories.length === 0 && paymentObj && paymentObj.payment_status !== 'Waiting for Approval') {
    totalPaid = (Number(paymentObj.advance_received) || 0) + (Number(paymentObj.final_payment_received) || 0) + (Number(paymentObj.additional_received) || 0);
  } else if (orderHistories.length === 0 && !paymentObj) {
    totalPaid = Number(orderObj?.advance_received || order?.advance_received) || 0;
  }

  const remaining = Math.max(0, finalQuotation - totalPaid);

  let payStatus = 'Pending';
  if (pendingItems.length > 0 || paymentObj?.payment_status === 'Waiting for Approval') {
    payStatus = 'Waiting for Approval';
  } else if (remaining <= 0 && finalQuotation > 0) {
    payStatus = 'Fully Paid';
  } else if (totalPaid > 0) {
    payStatus = 'Partially Paid';
  }

  return {
    finalQuotation,
    totalPaid,
    remaining,
    payStatus
  };
}

export function getOrderCreationOrUpdateTimestamp(r: any): number {
  if (!r) return 0;
  const timestamps: number[] = [];

  const addTime = (val: any) => {
    if (!val) return;
    if (typeof val === 'number' && !isNaN(val) && val > 0) {
      timestamps.push(val);
      return;
    }
    if (typeof val === 'string' && val.trim()) {
      const t = new Date(val.trim()).getTime();
      if (!isNaN(t) && t > 0) timestamps.push(t);
    }
  };

  addTime(r.updated_at);
  addTime(r.updatedAt);
  addTime(r.created_at);
  addTime(r.createdAt);
  addTime(r.paymentDate);
  
  if (r.order) {
    addTime(r.order.updated_at);
    addTime(r.order.created_at);
  }
  if (r.lead) {
    addTime(r.lead.updated_at);
    addTime(r.lead.created_at);
  }
  if (r.payment) {
    addTime(r.payment.updated_at);
    addTime(r.payment.created_at);
    addTime(r.payment.payment_date);
  }

  const numericIdMatch = String(r.orderId || r.order_id || r.leadId || '').match(/\d+/g);
  let idNumber = 0;
  if (numericIdMatch && numericIdMatch.length > 0) {
    idNumber = parseInt(numericIdMatch[numericIdMatch.length - 1], 10) || 0;
  }

  if (timestamps.length > 0) {
    return Math.max(...timestamps);
  }

  return idNumber;
}

interface BusinessOwnerDashboardProps {
  activeSection?: string;
  onSectionChange?: (section: string) => void;
}

export const BusinessOwnerDashboard: React.FC<BusinessOwnerDashboardProps> = ({
  activeSection: initialSection = 'overview',
  onSectionChange
}) => {
  const { 
    orders, 
    leads, 
    operations,
    payments, 
    production, 
    editorAssignments,
    notifications,
    paymentHistory,
    currentUserName, 
    currentRole,
    currentUser,
    staff = [],
    staffAssignments = [],
    rawFootage = [],
    users = [],
    clientAcceptanceVerifications = [],
    leadEquipmentHistory = [],
    leadPackages = [],
    quotations = [],
    productionStaff = [],
    getLeadCurrentStatus,
    updateOrderStage, 
    updateLead,
    updateProduction, 
    logActivity,
    refreshData,
    globalDateRange,
    setGlobalDateRange,
    statusHistory = []
  } = useRole();

  const [finalImageLightbox, setFinalImageLightbox] = useState<{
    url: string;
    customerName: string;
    projectId: string;
    eventName: string;
    fileName?: string;
    uploadedAt?: string;
  } | null>(null);

  const resolveFinalImageForProject = useCallback((orderOrItem: any, matchedProd?: Production | null, matchedLead?: Lead | null) => {
    const prod = matchedProd || (orderOrItem?.rawProd as Production | undefined) || (production || []).find(p =>
      (orderOrItem?.production_id && p.production_id === orderOrItem.production_id) ||
      (orderOrItem?.order_id && ((p as any).order_id === orderOrItem.order_id || p.tracking_id === orderOrItem.order_id)) ||
      (orderOrItem?.lead_id && ((p as any).lead_id === orderOrItem.lead_id || p.tracking_id === orderOrItem.lead_id))
    );
    const valUploads = (prod?.validated_server_uploads && typeof prod.validated_server_uploads === 'object')
      ? prod.validated_server_uploads
      : {};
    const ids = [
      orderOrItem?.order_id,
      orderOrItem?.lead_id,
      (prod as any)?.order_id,
      prod?.tracking_id,
      prod?.production_id
    ].filter(Boolean).map(v => String(v).trim().toLowerCase());

    const matchingVerifs = (clientAcceptanceVerifications || []).filter(v => {
      if (!v.final_image_url) return false;
      const vOrd = String(v.order_id || '').trim().toLowerCase();
      const vProd = String(v.final_image_production_id || '').trim().toLowerCase();
      return (vProd && ids.includes(vProd)) || (vOrd && ids.includes(vOrd));
    });
    const prodIdLower = String(prod?.production_id || '').trim().toLowerCase();
    const matchingVerif =
      matchingVerifs.find(v => prodIdLower && String(v.final_image_production_id || '').trim().toLowerCase() === prodIdLower) ||
      matchingVerifs[0];

    const rawUrl =
      (valUploads as any).final_image_url ||
      (prod as any)?.final_image_url ||
      orderOrItem?.final_image_url ||
      matchingVerif?.final_image_url ||
      '';
    const resolvedUrl = resolveStorageUrl(rawUrl) || (rawUrl ? String(rawUrl).trim() : null);

    return {
      url: resolvedUrl,
      fileName:
        (valUploads as any).final_image_name ||
        (prod as any)?.final_image_name ||
        matchingVerif?.final_image_name ||
        '',
      uploadedAt:
        (valUploads as any).final_image_uploaded_at ||
        (prod as any)?.final_image_uploaded_at ||
        matchingVerif?.final_image_uploaded_at ||
        matchingVerif?.updated_at ||
        '',
      eventName:
        (valUploads as any).final_image_event_name ||
        (prod as any)?.final_image_event_name ||
        matchingVerif?.final_image_event_name ||
        orderOrItem?.custom_event_name ||
        orderOrItem?.event_type ||
        matchedLead?.custom_event_name ||
        matchedLead?.event_type ||
        'Main Event',
      customerName:
        (valUploads as any).final_image_customer_name ||
        matchingVerif?.final_image_customer_name ||
        orderOrItem?.customer_name ||
        matchedLead?.customer_name ||
        (prod as any)?.customer_name ||
        'Customer',
      projectId:
        (valUploads as any).final_image_production_id ||
        prod?.production_id ||
        orderOrItem?.order_id ||
        'N/A'
    };
  }, [production, clientAcceptanceVerifications]);

  // Logged-in Business Owner mobile computation
  const loggedInBusinessOwnerMobile = useMemo(() => {
    if (currentUser?.mobile) return currentUser.mobile;
    if ((currentUser as any)?.phone) return (currentUser as any).phone;

    // Look up in users list
    const userMatch = (users || []).find((u: any) =>
      (u.mobile && currentUser?.mobile && u.mobile === currentUser.mobile) ||
      (u.email && currentUser?.email && u.email.toLowerCase() === currentUser.email.toLowerCase()) ||
      (u.name && currentUser?.name && u.name.trim().toLowerCase() === currentUser.name.trim().toLowerCase()) ||
      (u.role === 'Business Owner' && (u.mobile || (u as any).phone))
    );
    if (userMatch?.mobile) return userMatch.mobile;
    if ((userMatch as any)?.phone) return (userMatch as any).phone;

    // Look up in staff list
    const staffMatch = (staff || []).find((s: any) =>
      (s.mobile && currentUser?.mobile && s.mobile === currentUser.mobile) ||
      (s.email && currentUser?.email && s.email.toLowerCase() === currentUser.email.toLowerCase()) ||
      (s.name && currentUser?.name && s.name.trim().toLowerCase() === currentUser.name.trim().toLowerCase())
    );
    if (staffMatch?.mobile) return staffMatch.mobile;
    if ((staffMatch as any)?.phone) return (staffMatch as any).phone;

    // Match by currentUserName
    if (currentUserName) {
      const matchByName = (users || []).find((u: any) =>
        (u.name && u.name.trim().toLowerCase() === currentUserName.trim().toLowerCase()) ||
        (u.full_name && u.full_name.trim().toLowerCase() === currentUserName.trim().toLowerCase())
      );
      if (matchByName?.mobile) return matchByName.mobile;
      if ((matchByName as any)?.phone) return (matchByName as any).phone;
    }

    return '';
  }, [currentUser, users, staff, currentUserName]);

  const businessOwnerName = useMemo(() => {
    if (currentUser?.name) return currentUser.name;
    if ((currentUser as any)?.full_name) return (currentUser as any).full_name;
    if (currentUserName && currentUserName !== 'Business Owner') return currentUserName;
    return '';
  }, [currentUser, currentUserName]);

  // Internal section tab state if not controlled externally
  const [internalSection, setInternalSection] = useState<'overview' | 'calendar' | 'approval' | 'summary' | 'leads_report' | 'staff_performance' | 'password_reset'>('overview');
  
  // Normalize current section ID
  const currentSection = useMemo(() => {
    if (initialSection === 'owner_overview' || initialSection === 'overview') return 'overview';
    if (initialSection === 'owner_calendar' || initialSection === 'calendar') return 'calendar';
    if (initialSection === 'owner_approval' || initialSection === 'approval') return 'approval';
    if (initialSection === 'owner_summary' || initialSection === 'summary') return 'summary';
    if (initialSection === 'owner_leads_report' || initialSection === 'leads_report') return 'leads_report';
    if (initialSection === 'owner_staff_performance' || initialSection === 'staff_performance') return 'staff_performance';
    if (initialSection === 'password_reset' || initialSection === 'owner_password_reset') return 'password_reset';
    return internalSection;
  }, [initialSection, internalSection]);

  const handleSectionSwitch = (sec: 'overview' | 'calendar' | 'approval' | 'summary' | 'leads_report' | 'staff_performance' | 'password_reset') => {
    setInternalSection(sec);
    if (onSectionChange) {
      const mapKey = sec === 'overview' ? 'owner_overview' : sec === 'calendar' ? 'owner_calendar' : sec === 'approval' ? 'owner_approval' : sec === 'summary' ? 'owner_summary' : sec === 'leads_report' ? 'owner_leads_report' : sec === 'staff_performance' ? 'owner_staff_performance' : 'password_reset';
      onSectionChange(mapKey);
    }
  };

  // Date Filter State
  const [showFilters, setShowFilters] = useState(false);
  const [datePreset, setDatePreset] = useState<'all' | 'today' | 'this_month' | 'last_month' | 'last_3_months' | 'this_year' | 'custom'>('all');

  const formatYMD = (d: Date) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');

  const overviewNormalizedBounds = useMemo(
    () => (datePreset === 'all' ? { start: null, end: null } : normalizeDateRangeBounds(startDate, endDate)),
    [datePreset, startDate, endDate]
  );

  const hasActiveOverviewDateFilter = Boolean(
    datePreset !== 'all' && (overviewNormalizedBounds.start || overviewNormalizedBounds.end)
  );

  // Apply date preset inclusively across old and new date ranges
  const handlePresetChange = (preset: 'all' | 'today' | 'this_month' | 'last_month' | 'last_3_months' | 'this_year' | 'custom') => {
    setDatePreset(preset);
    const today = new Date();
    const todayStr = formatYMD(today);

    if (preset === 'today') {
      setStartDate(todayStr);
      setEndDate(todayStr);
    } else if (preset === 'this_month') {
      const firstDay = formatYMD(new Date(today.getFullYear(), today.getMonth(), 1));
      const lastDay = formatYMD(new Date(today.getFullYear(), today.getMonth() + 1, 0));
      setStartDate(firstDay);
      setEndDate(lastDay);
    } else if (preset === 'last_month') {
      const firstDay = formatYMD(new Date(today.getFullYear(), today.getMonth() - 1, 1));
      const lastDay = formatYMD(new Date(today.getFullYear(), today.getMonth(), 0));
      setStartDate(firstDay);
      setEndDate(lastDay);
    } else if (preset === 'last_3_months') {
      const firstDay = formatYMD(new Date(today.getFullYear(), today.getMonth() - 2, 1));
      const lastDay = formatYMD(new Date(today.getFullYear(), today.getMonth() + 1, 0));
      setStartDate(firstDay);
      setEndDate(lastDay);
    } else if (preset === 'this_year') {
      const firstDayOfYear = formatYMD(new Date(today.getFullYear(), 0, 1));
      const lastDayOfYear = formatYMD(new Date(today.getFullYear(), 11, 31));
      setStartDate(firstDayOfYear);
      setEndDate(lastDayOfYear);
    } else if (preset === 'all') {
      setStartDate('');
      setEndDate('');
    }
  };

  // Filter & sort orders based on active inclusive date range (earliest upcoming event date at top, null/empty at bottom)
  const filteredOrders = useMemo(() => {
    const todayYMD = getLocalTodayYMD();
    return orders
      .filter(order => {
        if (datePreset === 'all' || (!overviewNormalizedBounds.start && !overviewNormalizedBounds.end)) return true;
        const dateToCheck = order.event_date || order.created_at;
        return isWithinInclusiveDateRange(dateToCheck, overviewNormalizedBounds.start, overviewNormalizedBounds.end);
      })
      .sort((a, b) => compareByUpcomingEventDate(a, b, { todayYMD }));
  }, [orders, overviewNormalizedBounds, datePreset]);

  const filteredLeads = useMemo(() => {
    const todayYMD = getLocalTodayYMD();
    return leads
      .filter(lead => {
        if (datePreset === 'all' || (!overviewNormalizedBounds.start && !overviewNormalizedBounds.end)) return true;
        const dateToCheck = lead.created_date || lead.created_at || lead.event_date || '';
        return isWithinInclusiveDateRange(dateToCheck, overviewNormalizedBounds.start, overviewNormalizedBounds.end);
      })
      .sort((a, b) => compareByUpcomingEventDate(a, b, { todayYMD }));
  }, [leads, overviewNormalizedBounds, datePreset]);

  const filteredOperations = useMemo(() => {
    return operations.filter(op => {
      if (datePreset === 'all' || (!overviewNormalizedBounds.start && !overviewNormalizedBounds.end)) return true;
      const dateToCheck = op.event_date || op.created_at || '';
      return isWithinInclusiveDateRange(dateToCheck, overviewNormalizedBounds.start, overviewNormalizedBounds.end);
    });
  }, [operations, overviewNormalizedBounds, datePreset]);

  const filteredProduction = useMemo(() => {
    return production.filter(prod => {
      if (datePreset === 'all' || (!overviewNormalizedBounds.start && !overviewNormalizedBounds.end)) return true;
      const dateToCheck = prod.event_date || prod.created_at || '';
      return isWithinInclusiveDateRange(dateToCheck, overviewNormalizedBounds.start, overviewNormalizedBounds.end);
    });
  }, [production, overviewNormalizedBounds, datePreset]);

  const [unlockRequests, setUnlockRequests] = useState<any[]>([]);

  useEffect(() => {
    if (!supabaseClient) return;

    let isMounted = true;
    const fetchUnlockRequests = async (forceRefresh = false) => {
      const { data, error } = await fetchSharedTableRows(supabaseClient, 'unlock_requests', { forceRefresh });
        
      if (isMounted && !error && data) {
        const pendingRows = data.filter((r: any) => (r.request_status || r.status || 'Pending') === 'Pending');
        const normalized = pendingRows.map((r: any) => ({
          ...r,
          status: r.request_status || r.status || 'Pending',
          reason: r.request_reason || r.reason || '',
          sales_staff_name: r.requested_by_name || r.sales_staff_name || '',
          sales_staff_id: r.requested_by_user_id || r.sales_staff_id || ''
        }));
        setUnlockRequests(normalized);
      }
    };

    fetchUnlockRequests(false);

    const channel = supabaseClient
      .channel('rt-unlock_requests-owner')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'unlock_requests' }, () => {
        invalidateSharedLookupCache('unlock_requests');
        if (isMounted) {
          fetchUnlockRequests(true);
        }
      })
      .subscribe();

    return () => {
      isMounted = false;
      void cleanupRealtimeChannel(supabaseClient, channel);
    };
  }, []);

  // Orders waiting for approval dataset - Unified across orders, production, and leads
  const waitingApprovalOrders = useMemo(() => {
    const validApprovalStages = [
      'client acceptance',
      'client accepted',
      'customer acceptance',
      'business owner review',
      'final approval',
      'accepted',
      'approved'
    ];

    const isApprovalStage = (st?: string) => {
      if (!st) return false;
      const lower = st.trim().toLowerCase();
      return validApprovalStages.some(s => lower === s || lower.includes('client acceptance'));
    };

    const isClosedStage = (st?: string) => {
      if (!st) return false;
      const lower = st.trim().toLowerCase();
      return lower === 'order closed' || lower === 'closed' || lower === 'project closed' || lower === 'completed' || lower === 'project completed';
    };

    const candidatesMap = new Map<string, Order>();

    const addOrMergeCandidate = (
      baseOrder: Order,
      relatedProd?: Production,
      relatedLead?: Lead,
      relatedPay?: Payment
    ) => {
      const key = baseOrder.order_id || baseOrder.lead_id;
      if (!key) return;

      const currentStage = baseOrder.current_stage || relatedProd?.editing_status || relatedProd?.production_status || 'Client Acceptance';

      if (isClosedStage(currentStage) || isClosedStage(relatedProd?.editing_status) || isClosedStage(baseOrder.order_status)) {
        return;
      }

      const orderMatch = isApprovalStage(baseOrder.current_stage) || isApprovalStage(baseOrder.order_status);
      const prodMatch = relatedProd && (
        isApprovalStage(relatedProd.editing_status) ||
        isApprovalStage(relatedProd.production_status) ||
        isApprovalStage(relatedProd.customer_review_status)
      );

      if (orderMatch || prodMatch) {
        const totalQuotation = baseOrder.quotation_amount || (relatedLead as any)?.quotation_amount || (relatedLead as any)?.total_quotation_amount || 0;
        const advanceRec = baseOrder.advance_received || relatedPay?.advance_received || (relatedLead as any)?.advance_received || 0;
        const finalRec = relatedPay?.final_payment_received || 0;
        const totalRec = advanceRec + finalRec;
        const balDue = relatedPay ? relatedPay.balance_due : (baseOrder.balance_amount || Math.max(0, totalQuotation - totalRec));

        const pAny = relatedProd as any;
        const lAny = relatedLead as any;
        const payAny = relatedPay as any;
        const bAny = baseOrder as any;

        const fullOrder: Order = {
          ...baseOrder,
          order_id: baseOrder.order_id || pAny?.order_id || pAny?.tracking_id || key,
          lead_id: baseOrder.lead_id || pAny?.lead_id || lAny?.lead_id || key,
          customer_name: baseOrder.customer_name || lAny?.customer_name || pAny?.customer_name || 'Client',
          mobile: bAny?.customer_phone || bAny?.mobile || lAny?.phone || lAny?.mobile || payAny?.customer_phone || '',
          custom_event_name: baseOrder.custom_event_name || baseOrder.event_type || lAny?.event_name || lAny?.event_type || 'Event',
          event_type: baseOrder.event_type || lAny?.event_type || 'Photography & Videography',
          event_date: baseOrder.event_date || pAny?.event_date || lAny?.event_date || '',
          current_stage: isApprovalStage(relatedProd?.editing_status) ? 'Client Acceptance' : (baseOrder.current_stage || 'Client Acceptance'),
          quotation_amount: totalQuotation,
          advance_received: advanceRec,
          balance_amount: balDue,
          created_at: baseOrder.created_at || pAny?.created_at || lAny?.created_at || new Date().toISOString()
        };

        candidatesMap.set(key, fullOrder);
      }
    };

    // 1. Evaluate existing orders
    (orders || []).forEach(order => {
      const prod = (production || []).find(p => 
        p.tracking_id === order.lead_id || 
        (p as any).order_id === order.lead_id || 
        p.tracking_id === order.order_id ||
        (p as any).order_id === order.order_id ||
        p.production_id === order.order_id ||
        (p as any).lead_id === order.lead_id ||
        p.production_id === `PRD-${order.lead_id}` ||
        p.production_id === `PRD-${order.order_id}`
      );
      const lead = (leads || []).find(l => l.lead_id === order.lead_id || l.lead_id === order.order_id);
      const pay = (payments || []).find(p => p.order_id === order.order_id || p.lead_id === order.lead_id);
      addOrMergeCandidate(order, prod, lead, pay);
    });

    // 2. Evaluate production records that might not be in orders array
    (production || []).forEach(prod => {
      const pAny = prod as any;
      if (isApprovalStage(prod.editing_status) || isApprovalStage(prod.production_status) || isApprovalStage(prod.customer_review_status)) {
        if (isClosedStage(prod.editing_status) || isClosedStage(prod.production_status)) return;

        const existingKey = Array.from(candidatesMap.keys()).find(k => 
          k === pAny.order_id || k === prod.tracking_id || k === pAny.lead_id || k === prod.production_id
        );

        if (!existingKey) {
          const matchingOrder = (orders || []).find(o => 
            o.order_id === pAny.order_id || o.order_id === prod.tracking_id || o.lead_id === pAny.lead_id || o.lead_id === prod.tracking_id
          );
          const lead = (leads || []).find(l => l.lead_id === pAny.lead_id || l.lead_id === prod.tracking_id || l.lead_id === pAny.order_id);
          const pay = (payments || []).find(p => p.order_id === pAny.order_id || p.tracking_id === prod.tracking_id || p.lead_id === pAny.lead_id);
          const lAny = lead as any;

          const baseOrder: Order = matchingOrder || {
            order_id: pAny.order_id || prod.tracking_id || prod.production_id,
            lead_id: pAny.lead_id || prod.tracking_id || pAny.order_id,
            customer_name: pAny.customer_name || lAny?.customer_name || 'Client',
            customer_phone: pAny.customer_mobile || lAny?.phone || lAny?.mobile || '',
            custom_event_name: lAny?.event_name || lAny?.event_type || 'Photography & Videography',
            event_type: lAny?.event_type || 'Photography & Videography',
            event_date: pAny.event_date || lAny?.event_date || '',
            current_stage: 'Client Acceptance',
            order_status: 'Client Acceptance',
            quotation_amount: lAny?.quotation_amount || 0,
            advance_received: lAny?.advance_received || 0,
            balance_amount: lAny?.balance_amount || 0,
            created_at: pAny.created_at || lAny?.created_at || new Date().toISOString()
          };

          addOrMergeCandidate(baseOrder, prod, lead, pay);
        }
      }
    });

    const todayYMD = getLocalTodayYMD();
    return Array.from(candidatesMap.values()).sort((a, b) => compareByUpcomingEventDate(a, b, { todayYMD }));
  }, [orders, production, leads, payments]);

  // KPI Metrics Calculation for Overview
  const totalRevenue = useMemo(() => {
    return filteredOrders.reduce((sum, o) => sum + (o.quotation_amount || o.advance_received || 0), 0);
  }, [filteredOrders]);

  const activeOrdersCount = useMemo(() => {
    return filteredOrders.filter(o => o.current_stage !== 'Order Closed' && o.current_stage !== 'Closed' && o.current_stage !== 'Event Cancelled').length;
  }, [filteredOrders]);

  // Unified Lifecycle Pipeline across Sales, Operations, Production, Acceptance & Closed
  const unifiedPipeline = useMemo(() => {
    const safeLeads = Array.isArray(leads) ? leads : [];
    const safeOrders = Array.isArray(orders) ? orders : [];
    const safeOps = Array.isArray(operations) ? operations : [];
    const safeProd = Array.isArray(production) ? production : [];

    const itemMap = new Map<string, any>();

    const getOrCreate = (key: string) => {
      if (!itemMap.has(key)) {
        itemMap.set(key, {
          id: key,
          lead_id: key,
          order_id: '',
          customer_name: 'Client',
          mobile: '',
          custom_event_name: 'Event',
          event_type: '',
          event_date: '',
          delivery_date: '',
          quotation_amount: 0,
          sales_person: 'Unassigned',
          sales_status: 'New Lead',
          ops_status: 'Not Started',
          prod_status: 'Not Started',
          acceptance_status: 'Pending',
          closed_status: 'Active',
          current_status: 'New Lead',
          assigned_crew: 'Unassigned',
          editor: 'Unassigned',
          hasEnteredSales: true,
          hasEnteredOps: false,
          hasEnteredProd: false,
          hasEnteredAcceptance: false,
          isClosed: false,
          created_at: '',
          rawLead: undefined,
          rawOrder: undefined,
          rawOps: undefined,
          rawProd: undefined
        });
      }
      return itemMap.get(key);
    };

    // 1. Process Leads
    safeLeads.forEach(lead => {
      if (!lead || !lead.lead_id) return;
      const item = getOrCreate(lead.lead_id);
      item.lead_id = lead.lead_id;
      item.customer_name = lead.customer_name || item.customer_name;
      item.mobile = lead.mobile || lead.phone || item.mobile;
      item.custom_event_name = lead.custom_event_name || lead.event_name || lead.event_type || item.custom_event_name;
      item.event_type = lead.event_type || item.event_type;
      item.event_date = lead.event_date || item.event_date;
      item.quotation_amount = lead.quotation_amount || lead.grand_total || lead.final_quotation_amount || lead.package_price || lead.budget || item.quotation_amount;
      item.sales_person = lead.sales_person || lead.sales_staff_name || lead.created_by || item.sales_person;
      item.sales_status = lead.current_status || lead.status || 'Active Lead';
      item.current_status = item.sales_status;
      item.created_at = lead.created_date || lead.created_at || item.created_at;
      item.rawLead = lead;
    });

    // 2. Process Orders
    safeOrders.forEach(order => {
      if (!order) return;
      const key = order.lead_id || order.order_id;
      if (!key) return;
      const item = getOrCreate(key);

      if (order.lead_id) item.lead_id = order.lead_id;
      if (order.order_id) item.order_id = order.order_id;

      item.customer_name = order.customer_name || item.customer_name;
      item.mobile = (order as any).customer_phone || (order as any).mobile || item.mobile;
      item.custom_event_name = order.custom_event_name || order.event_type || item.custom_event_name;
      item.event_type = order.event_type || item.event_type;
      item.event_date = order.event_date || item.event_date;
      item.quotation_amount = order.quotation_amount || order.grand_total || item.quotation_amount;
      item.created_at = order.created_at || item.created_at;
      item.rawOrder = order;

      item.hasEnteredSales = true;
      item.hasEnteredOps = true;

      const oStage = (order.current_stage || order.order_status || '').trim();
      const oLower = oStage.toLowerCase();

      if (oLower.includes('confirm')) {
        item.sales_status = 'Order Confirmed';
      }

      if (oLower.includes('closed') || oLower.includes('completed')) {
        item.hasEnteredProd = true;
        item.hasEnteredAcceptance = true;
        item.isClosed = true;
        item.closed_status = 'Order Closed';
        item.ops_status = 'Operations Completed';
        item.prod_status = 'Production Completed';
        item.acceptance_status = 'Client Accepted';
        item.current_status = 'Order Closed';
      } else if (oLower.includes('acceptance') || oLower.includes('approved') || oLower.includes('customer review')) {
        item.hasEnteredProd = true;
        item.hasEnteredAcceptance = true;
        item.ops_status = 'Operations Completed';
        item.prod_status = 'Proof Uploaded';
        item.acceptance_status = 'Acceptance Pending';
        item.current_status = 'Acceptance Pending';
      } else if (oLower.includes('production') || oLower.includes('editing') || oLower.includes('proof')) {
        item.hasEnteredProd = true;
        item.ops_status = 'Operations Completed';
        item.prod_status = oStage || 'In Production';
        item.current_status = oStage || 'Production Started';
      } else if (oLower.includes('operation')) {
        item.ops_status = oStage || 'Operations Assigned';
        item.current_status = oStage || 'Operations Assigned';
      } else if (oStage) {
        item.current_status = oStage;
      }
    });

    // 3. Process Operations
    safeOps.forEach(op => {
      if (!op) return;
      const opOrderId = op.order_id || (op as any).tracking_id;
      if (!opOrderId) return;

      let item = Array.from(itemMap.values()).find(i => i.order_id === opOrderId || i.lead_id === opOrderId || i.id === opOrderId);
      if (!item) {
        item = getOrCreate(opOrderId);
        item.order_id = opOrderId;
      }

      item.rawOps = op;
      item.hasEnteredOps = true;

      if (op.event_date) item.event_date = op.event_date;
      if ((op as any).customer_name) item.customer_name = (op as any).customer_name;

      const crewList = [op.photographer_assigned, op.videographer_assigned, op.drone_operator_assigned, op.assistant_assigned].filter(Boolean);
      const assignedCrew = crewList.length > 0 ? crewList.join(', ') : ((op as any).assigned_photographer || (op as any).assigned_crew || (op as any).assigned_staff || item.assigned_crew);
      item.assigned_crew = assignedCrew;

      const rawOpStatus = op.event_status || (op as any).operations_status || (op as any).status || 'Assigned';
      item.ops_status = rawOpStatus;

      const opLower = rawOpStatus.toLowerCase();
      if (opLower.includes('complete') || opLower.includes('delivered') || opLower.includes('closed') || opLower.includes('handover')) {
        item.ops_status = 'Operations Completed';
        item.hasEnteredProd = true;
        if (item.current_status === 'New Lead' || item.current_status === 'Order Confirmed' || item.current_status.toLowerCase().includes('operation')) {
          item.current_status = 'Production Started';
        }
      } else {
        if (!item.hasEnteredProd && !item.isClosed && !item.hasEnteredAcceptance) {
          item.current_status = `Operations: ${rawOpStatus}`;
        }
      }
    });

    // 4. Process Production
    safeProd.forEach(prod => {
      if (!prod) return;
      const pOrderId = prod.order_id || prod.tracking_id || (prod as any).production_id;
      if (!pOrderId) return;

      let item = Array.from(itemMap.values()).find(i => i.order_id === pOrderId || i.lead_id === pOrderId || i.id === pOrderId);
      if (!item) {
        item = getOrCreate(pOrderId);
        item.order_id = pOrderId;
      }

      item.rawProd = prod;
      item.hasEnteredOps = true;
      item.hasEnteredProd = true;

      if (prod.expected_delivery_date || (prod as any).delivery_date || prod.target_delivery_date) {
        item.delivery_date = prod.expected_delivery_date || (prod as any).delivery_date || prod.target_delivery_date;
      }
      if (prod.editor_assigned || (prod as any).assigned_editor || (prod as any).assigned_staff) {
        item.editor = prod.editor_assigned || (prod as any).assigned_editor || (prod as any).assigned_staff;
      }
      if (prod.proof_url || (prod as any).proof_link) {
        item.proof_url = prod.proof_url || (prod as any).proof_link;
      }
      if (prod.footage_url) {
        item.footage_url = prod.footage_url;
      }
      const finalImgMeta = resolveFinalImageForProject(item, prod, item.rawLead);
      if (finalImgMeta.url) {
        item.final_image_url = finalImgMeta.url;
        item.final_image_name = finalImgMeta.fileName;
        item.final_image_event_name = finalImgMeta.eventName;
        item.final_image_uploaded_at = finalImgMeta.uploadedAt;
      }

      const rawProdStatus = prod.editing_status || prod.production_status || (prod as any).status || 'Editing Started';
      item.prod_status = rawProdStatus;

      const prLower = rawProdStatus.toLowerCase();
      if (prLower.includes('client acceptance') || prLower.includes('customer review') || prLower.includes('proof uploaded')) {
        item.hasEnteredAcceptance = true;
        item.acceptance_status = 'Acceptance Pending';
        if (!item.isClosed) {
          item.current_status = 'Proof Uploaded (Acceptance Pending)';
        }
      } else if (prLower.includes('closed') || (prLower.includes('complete') && prLower.includes('project'))) {
        item.hasEnteredAcceptance = true;
        item.isClosed = true;
        item.closed_status = 'Order Closed';
        item.current_status = 'Order Closed';
      } else {
        if (!item.isClosed && !item.hasEnteredAcceptance) {
          item.current_status = rawProdStatus;
        }
      }
    });

    // Inclusive date range filtering helper
    const isWithinDate = (dateStr?: string) => {
      if (datePreset === 'all' || (!overviewNormalizedBounds.start && !overviewNormalizedBounds.end)) return true;
      return isWithinInclusiveDateRange(dateStr, overviewNormalizedBounds.start, overviewNormalizedBounds.end);
    };

    const todayYMD = getLocalTodayYMD();
    return Array.from(itemMap.values())
      .filter(item => {
        const d = item.event_date || item.created_at || '';
        return isWithinDate(d);
      })
      .sort((a, b) => compareByUpcomingEventDate(a, b, { todayYMD }));
  }, [leads, orders, operations, production, overviewNormalizedBounds, datePreset]);

  // Dedicated Production Projects Pipeline with Strict Event-Level Isolation and Zero Operations Data
  const productionProjects = useMemo(() => {
    const safeProd = Array.isArray(production) ? production : [];
    const safeOrders = Array.isArray(orders) ? orders : [];
    const safeLeads = Array.isArray(leads) ? leads : [];
    const safeAssignments = Array.isArray(editorAssignments) ? editorAssignments : [];

    // Pre-production stages that belong strictly to Sales or Operations
    const preProductionStages = [
      'new lead', 'follow up', 'follow-up', 'quotation sent', 'booking requested',
      'order confirmed', 'confirm order', 'new order', 'order created',
      'operations assigned', 'assigned crew', 'staff assigned', 'crew assigned',
      'event scheduled', 'event started', 'event completed', 'event ended',
      'footage handover', 'raw footage handover'
    ];

    // Build quick lookup maps for orders and leads
    const orderMap = new Map<string, Order>();
    safeOrders.forEach(o => {
      if (o.order_id) orderMap.set(o.order_id, o);
      if (o.lead_id) orderMap.set(o.lead_id, o);
    });

    const leadMap = new Map<string, Lead>();
    safeLeads.forEach(l => {
      if (l.lead_id) leadMap.set(l.lead_id, l);
    });

    // Helper to extract events for an order/lead
    const getEventsForOrderLead = (ord?: Order, ld?: Lead): any[] => {
      const rawLeadEvents = ld?.events && Array.isArray(ld.events) && ld.events.length > 0
        ? ld.events
        : (ord?.events && Array.isArray(ord.events) && ord.events.length > 0 ? ord.events : []);
      const deserialized = (!rawLeadEvents || rawLeadEvents.length === 0) && (ld?.notes_special_customizations || ord?.notes_special_customizations)
        ? deserializeLeadEvents(ld?.notes_special_customizations || ord?.notes_special_customizations).events
        : [];
      return rawLeadEvents.length > 0 ? rawLeadEvents : (deserialized.length > 0 ? deserialized : []);
    };

    const projectItems: any[] = [];
    const processedEventKeys = new Set<string>();

    // 1. Group production records by order/lead
    const prodByTracking = new Map<string, Production[]>();
    safeProd.forEach(p => {
      if (!p || !p.production_id) return;
      const tId = p.order_id || p.tracking_id || p.production_id;
      if (!prodByTracking.has(tId)) {
        prodByTracking.set(tId, []);
      }
      prodByTracking.get(tId)!.push(p);
    });

    // 2. Group assignments by order
    const assignmentsByOrder = new Map<string, typeof safeAssignments>();
    safeAssignments.forEach(a => {
      if (!a) return;
      const key = a.order_id || a.production_id;
      if (!key) return;
      if (!assignmentsByOrder.has(key)) {
        assignmentsByOrder.set(key, []);
      }
      assignmentsByOrder.get(key)!.push(a);
    });

    // Gather all candidate keys that have production presence
    const allCandidateKeys = new Set<string>([
      ...prodByTracking.keys(),
      ...assignmentsByOrder.keys()
    ]);

    // Also include orders marked in production / completed stages
    safeOrders.forEach(o => {
      const st = (o.current_stage || '').toLowerCase().trim();
      if (
        st.includes('production') ||
        st.includes('editing') ||
        st.includes('proof') ||
        st.includes('client acceptance') ||
        st.includes('approval') ||
        st.includes('completed') ||
        st.includes('closed')
      ) {
        if (o.order_id) allCandidateKeys.add(o.order_id);
        if (o.lead_id) allCandidateKeys.add(o.lead_id);
      }
    });

    allCandidateKeys.forEach(candidateKey => {
      const linkedOrder = orderMap.get(candidateKey) || safeOrders.find(o => o.order_id === candidateKey || o.lead_id === candidateKey);
      const linkedLead = leadMap.get(candidateKey) || (linkedOrder?.lead_id ? leadMap.get(linkedOrder.lead_id) : undefined);

      const prodsForThis = prodByTracking.get(candidateKey) || 
        (linkedOrder?.order_id ? prodByTracking.get(linkedOrder.order_id) : undefined) ||
        (linkedOrder?.lead_id ? prodByTracking.get(linkedOrder.lead_id) : undefined) ||
        [];

      const assignmentsForThis = assignmentsByOrder.get(candidateKey) ||
        (linkedOrder?.order_id ? assignmentsByOrder.get(linkedOrder.order_id) : undefined) ||
        (linkedOrder?.lead_id ? assignmentsByOrder.get(linkedOrder.lead_id) : undefined) ||
        [];

      const hasProdRecord = prodsForThis.length > 0;
      const hasAssignments = assignmentsForThis.length > 0;
      const orderStage = (linkedOrder?.current_stage || '').toLowerCase().trim();
      const isProdOrderStage = orderStage.includes('production') || orderStage.includes('editing') || orderStage.includes('proof') || orderStage.includes('acceptance') || orderStage.includes('closed') || orderStage.includes('completed');

      if (!hasProdRecord && !hasAssignments && !isProdOrderStage) {
        return;
      }

      // If strictly in operations or sales without production handover, skip
      if (preProductionStages.includes(orderStage) && !hasProdRecord && !hasAssignments) {
        return;
      }

      // Resolve events for this candidate
      const events = getEventsForOrderLead(linkedOrder, linkedLead);

      if (events.length > 1) {
        // STRICT EVENT-LEVEL ISOLATION FOR MULTIPLE EVENTS
        events.forEach((ev: any, idx: number) => {
          const eventId = ev.id || ev.event_id || `EVT-${idx + 1}`;
          const eventName = ev.event_name || ev.event_type || `Event ${idx + 1}`;
          const uniqueEventKey = `${linkedOrder?.order_id || candidateKey}_${eventId}`;

          if (processedEventKeys.has(uniqueEventKey)) return;
          processedEventKeys.add(uniqueEventKey);

          // Find production record specific to this event
          const eventProd = prodsForThis.find(p => 
            (p.event_id && (p.event_id === eventId || p.event_id === ev.id || p.event_id === ev.event_id)) ||
            (p.custom_event_name && (p.custom_event_name === eventName || p.custom_event_name === ev.event_name || p.custom_event_name === ev.event_type))
          ) || (prodsForThis.length === 1 && (!prodsForThis[0].event_id || prodsForThis[0].event_id === 'MULTIPLE') ? prodsForThis[0] : undefined);

          // Find assignments strictly for this event
          const eventAssignments = assignmentsForThis.filter(a => 
            (a.event_id && (a.event_id === eventId || a.event_id === ev.id || a.event_id === ev.event_id || a.event_id === eventName))
          );

          // Target delivery date strictly for this event
          let targetDate = ev.target_delivery_date || '';
          if (!targetDate && eventProd?.target_delivery_date) targetDate = eventProd.target_delivery_date;
          if (!targetDate && eventProd?.expected_delivery_date) targetDate = eventProd.expected_delivery_date;
          if (!targetDate && eventAssignments.length > 0) {
            const aDate = eventAssignments.find(a => a.target_finish_date && a.target_finish_date.trim() !== '')?.target_finish_date;
            if (aDate) targetDate = aDate;
          }

          // Assigned editor strictly for this event
          const editorNames = Array.from(new Set([
            eventProd?.editor_assigned,
            eventProd?.assigned_staff,
            ...eventAssignments.map(a => a.staff_name).filter(Boolean)
          ].filter(n => n && n !== 'Unassigned' && n !== 'None'))).join(', ') || 'Unassigned';

          // Status strictly for this event
          let status = eventProd?.editing_status || eventProd?.production_status || 'Pending';
          if (eventAssignments.length > 0) {
            const allDone = eventAssignments.every(a => ['Completed', 'Project Completed', 'Editing Complete', 'Editing Completed'].includes(a.status));
            const anyActive = eventAssignments.some(a => ['Editing Started', 'In Progress', 'Customer Review', 'Client Review', 'Revision'].includes(a.status));
            if (allDone) status = 'Editing Completed';
            else if (anyActive) status = 'Editing In Progress';
          }

          projectItems.push({
            id: uniqueEventKey,
            production_id: eventProd?.production_id || `PRD-${uniqueEventKey}`,
            order_id: linkedOrder?.order_id || candidateKey,
            lead_id: linkedLead?.lead_id || linkedOrder?.lead_id || candidateKey,
            customer_name: linkedOrder?.customer_name || linkedLead?.customer_name || eventProd?.customer_name || 'Client',
            customer_mobile: linkedOrder?.mobile || linkedLead?.mobile || (eventProd as any)?.customer_mobile || '',
            custom_event_name: eventName,
            event_id: eventId,
            event_date: ev.event_date || linkedOrder?.event_date || '',
            delivery_date: targetDate,
            editor: editorNames,
            assigned_editor: editorNames,
            prod_status: status,
            proof_url: eventProd?.proof_url || (eventProd as any)?.delivery_link || '',
            rawProd: eventProd,
            rawOrder: linkedOrder,
            rawLead: linkedLead,
            created_at: (eventProd as any)?.created_at || linkedOrder?.created_at || linkedLead?.created_date || ''
          });
        });
      } else {
        // SINGLE EVENT OR STANDALONE PRODUCTION RECORD
        const primaryProd = prodsForThis[0];
        const primaryEv = events[0];
        const uniqueKey = linkedOrder?.order_id || primaryProd?.production_id || candidateKey;

        if (processedEventKeys.has(uniqueKey)) return;
        processedEventKeys.add(uniqueKey);

        const eventName = primaryProd?.custom_event_name || primaryEv?.event_name || primaryEv?.event_type || linkedOrder?.custom_event_name || linkedOrder?.event_type || linkedLead?.custom_event_name || linkedLead?.event_type || 'Event Project';
        const eventDate = primaryProd?.event_date || primaryEv?.event_date || linkedOrder?.event_date || linkedLead?.event_date || '';

        let targetDate = primaryProd?.target_delivery_date || primaryProd?.expected_delivery_date || primaryProd?.delivery_date || primaryEv?.target_delivery_date || (linkedLead as any)?.delivery_target_date || '';
        if (!targetDate && assignmentsForThis.length > 0) {
          const aDate = assignmentsForThis.find(a => a.target_finish_date && a.target_finish_date.trim() !== '')?.target_finish_date;
          if (aDate) targetDate = aDate;
        }

        const editorNames = Array.from(new Set([
          primaryProd?.editor_assigned,
          primaryProd?.assigned_staff,
          ...assignmentsForThis.map(a => a.staff_name).filter(Boolean)
        ].filter(n => n && n !== 'Unassigned' && n !== 'None'))).join(', ') || 'Unassigned';

        let status = primaryProd?.editing_status || primaryProd?.production_status || (linkedOrder?.current_stage && isProdOrderStage ? linkedOrder.current_stage : 'Pending');
        if (assignmentsForThis.length > 0) {
          const allDone = assignmentsForThis.every(a => ['Completed', 'Project Completed', 'Editing Complete', 'Editing Completed'].includes(a.status));
          const anyActive = assignmentsForThis.some(a => ['Editing Started', 'In Progress', 'Customer Review', 'Client Review', 'Revision'].includes(a.status));
          if (allDone) status = 'Editing Completed';
          else if (anyActive) status = 'Editing In Progress';
        }

        projectItems.push({
          id: uniqueKey,
          production_id: primaryProd?.production_id || `PRD-${uniqueKey}`,
          order_id: linkedOrder?.order_id || candidateKey,
          lead_id: linkedLead?.lead_id || linkedOrder?.lead_id || candidateKey,
          customer_name: primaryProd?.customer_name || linkedOrder?.customer_name || linkedLead?.customer_name || 'Client',
          customer_mobile: (primaryProd as any)?.customer_mobile || linkedOrder?.mobile || linkedLead?.mobile || '',
          custom_event_name: eventName,
          event_id: primaryProd?.event_id || primaryEv?.id || 'EVT-01',
          event_date: eventDate,
          delivery_date: targetDate,
          editor: editorNames,
          assigned_editor: editorNames,
          prod_status: status,
          proof_url: primaryProd?.proof_url || (primaryProd as any)?.delivery_link || '',
          rawProd: primaryProd,
          rawOrder: linkedOrder,
          rawLead: linkedLead,
          created_at: (primaryProd as any)?.created_at || linkedOrder?.created_at || linkedLead?.created_date || ''
        });
      }
    });

    // Inclusive date range filtering helper
    const isWithinDate = (dateStr?: string) => {
      if (datePreset === 'all' || (!overviewNormalizedBounds.start && !overviewNormalizedBounds.end)) return true;
      return isWithinInclusiveDateRange(dateStr, overviewNormalizedBounds.start, overviewNormalizedBounds.end);
    };

    const todayYMD = getLocalTodayYMD();
    return projectItems
      .filter(item => {
        const d = item.event_date || item.delivery_date || item.created_at || '';
        return isWithinDate(d);
      })
      .sort((a, b) => compareByUpcomingEventDate(a, b, { todayYMD }));
  }, [production, orders, leads, editorAssignments, overviewNormalizedBounds, datePreset]);

  const boCardsData = useMemo(() => {
    // SALES
    const salesTotalLeads = unifiedPipeline.filter(i => i.hasEnteredSales);
    const salesConverted = salesTotalLeads.filter(i => (i.sales_status || '').toLowerCase().includes('confirm') || i.order_id);
    const salesLost = salesTotalLeads.filter(i => (i.sales_status || '').toLowerCase().includes('lost'));
    const salesFollowup = salesTotalLeads.filter(i => (i.sales_status || '').toLowerCase().includes('quotation'));

    // OPERATIONS
    const opsAll = unifiedPipeline.filter(i => i.hasEnteredOps);
    const opsNew = opsAll.filter(i => (i.ops_status || '').toLowerCase().includes('pending') || (i.ops_status || '').toLowerCase().includes('assigned') || (i.ops_status || '').toLowerCase() === 'not started');
    const opsCompleted = opsAll.filter(i => (i.ops_status || '').toLowerCase().includes('complete') || (i.ops_status || '').toLowerCase().includes('delivered'));
    const opsUpcoming = opsAll.filter(i => i.event_date && new Date(i.event_date) >= new Date() && !(i.ops_status || '').toLowerCase().includes('complete'));
    const opsScheduled = opsAll.filter(i => (i.ops_status || '').toLowerCase().includes('scheduled') || i.assigned_crew !== 'Unassigned');

    // OPERATIONS - Event End (orders whose event end date has passed or reached Event End stage)
    const isPastDate = (targetDateStr?: string | null): boolean => {
      if (!targetDateStr || targetDateStr === 'N/A' || targetDateStr === '—' || targetDateStr === 'null' || targetDateStr === 'undefined') {
        return false;
      }
      const trimmed = targetDateStr.trim();
      let d: Date;
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        const [y, m, day] = trimmed.split('-').map(Number);
        d = new Date(y, m - 1, day, 23, 59, 59, 999);
      } else if (/^\d{2}[-/]\d{2}[-/]\d{4}$/.test(trimmed)) {
        const parts = trimmed.split(/[-/]/).map(Number);
        d = new Date(parts[2], parts[1] - 1, parts[0], 23, 59, 59, 999);
      } else {
        d = new Date(trimmed);
      }
      return !isNaN(d.getTime()) && d.getTime() <= Date.now();
    };

    const isEventEndOrPostStatus = (st?: string | null): boolean => {
      if (!st || typeof st !== 'string') return false;
      const s = st.trim().toLowerCase();
      return (
        s === 'event ended' ||
        s === 'event end' ||
        s === 'event completed' ||
        s === 'event complete' ||
        s.includes('footage') ||
        s.includes('production') ||
        s.includes('editing') ||
        s.includes('client acceptance') ||
        s.includes('order closed') ||
        s === 'closed' ||
        s === 'completed'
      );
    };

    const getLatestFootageLink = (orderId: string, leadId?: string): string | null => {
      // 1. Check raw_footage sorted by uploaded_date desc (newest upload first)
      const matchedRF = (rawFootage || []).filter((f: any) => 
        (orderId && (f.order_id === orderId || f.tracking_id === orderId)) ||
        (leadId && (f.tracking_id === leadId || f.order_id === leadId))
      );
      matchedRF.sort((a: any, b: any) => {
        const tA = new Date(a.uploaded_date || a.created_at || 0).getTime();
        const tB = new Date(b.uploaded_date || b.created_at || 0).getTime();
        return tB - tA;
      });
      for (const rf of matchedRF) {
        const link = rf.server_path || rf.drive_link;
        if (link && typeof link === 'string' && link.trim() && link.trim() !== 'null' && link.trim() !== 'undefined' && link.trim() !== '—' && link.trim() !== 'N/A' && link.trim().length > 3) {
          return link.trim();
        }
      }

      // 2. Check operations drive links
      const op = (operations || []).find((o: any) => o.order_id === orderId);
      if (op) {
        const opLinks = [
          op.consolidated_drive_link,
          op.Consolidated_Drive_Link,
          op.raw_footage_drive_link,
          op.Raw_Footage_Drive_Link,
          op['Raw_Footage_Drive Link']
        ];
        for (const l of opLinks) {
          if (l && typeof l === 'string' && l.trim() && l.trim() !== 'null' && l.trim() !== 'undefined' && l.trim() !== '—' && l.trim() !== 'N/A' && l.trim().length > 3) {
            return l.trim();
          }
        }
      }

      // 3. Check production links
      const prod = (production || []).find((p: any) => p.order_id === orderId || (leadId && p.lead_id === leadId));
      if (prod) {
        const prodLinks = [
          prod.final_consolidated_drive_link,
          prod.final_edited_footage_link,
          prod.edited_drive_link,
          prod.delivery_link,
          prod.raw_footage_location,
          prod.server_path,
          prod.upload_link_path
        ];
        for (const l of prodLinks) {
          if (l && typeof l === 'string' && l.trim() && l.trim() !== 'null' && l.trim() !== 'undefined' && l.trim() !== '—' && l.trim() !== 'N/A' && l.trim().length > 3) {
            return l.trim();
          }
        }
      }

      // 4. Check staff assignments for this order
      const matchedSA = (staffAssignments || []).filter((s: any) => s.order_id === orderId || (leadId && s.lead_id === leadId));
      matchedSA.sort((a: any, b: any) => {
        const tA = new Date(a.updated_at || a.created_at || 0).getTime();
        const tB = new Date(b.updated_at || b.created_at || 0).getTime();
        return tB - tA;
      });
      for (const s of matchedSA) {
        if (s.raw_footage_link && typeof s.raw_footage_link === 'string' && s.raw_footage_link.trim() && s.raw_footage_link.trim() !== 'null' && s.raw_footage_link.trim().length > 3) {
          return s.raw_footage_link.trim();
        }
        if (s.proofs) {
          try {
            const parsed = typeof s.proofs === 'string' ? JSON.parse(s.proofs) : s.proofs;
            if (parsed?.raw_footage_link && typeof parsed.raw_footage_link === 'string' && parsed.raw_footage_link.trim() && parsed.raw_footage_link.trim() !== 'null' && parsed.raw_footage_link.trim().length > 3) {
              return parsed.raw_footage_link.trim();
            }
          } catch (_) {}
        }
      }

      return null;
    };

    // Inclusive date range filtering helper
    const isWithinDate = (dateStr?: string | null) => {
      if (datePreset === 'all' || (!overviewNormalizedBounds.start && !overviewNormalizedBounds.end)) return true;
      return isWithinInclusiveDateRange(dateStr, overviewNormalizedBounds.start, overviewNormalizedBounds.end);
    };

    const opsEventEndList: any[] = [];
    const processedOrderIds = new Set<string>();

    (orders || []).forEach((ord: any) => {
      if (!ord || !ord.order_id) return;
      if (processedOrderIds.has(ord.order_id)) return;

      const stageLower = (ord.current_stage || ord.order_status || '').toLowerCase().trim();
      if (stageLower.includes('cancel') || stageLower.includes('lost')) return;

      const ld = (leads || []).find((l: any) => l.lead_id === ord.lead_id);
      const op = (operations || []).find((o: any) => o.order_id === ord.order_id);
      const saList = (staffAssignments || []).filter((s: any) => s.order_id === ord.order_id);

      let eventDate = ord.event_date || op?.event_date || ld?.event_date || null;
      let eventEndDate = ld?.Event_End_Date || ld?.event_end_date || ord?.Event_End_Date || ord?.event_end_date || eventDate;

      // Filter by active Business Overview date range filter
      if (!isWithinDate(eventDate || eventEndDate || ord.created_at)) return;

      if (ld?.events) {
        try {
          const parsedLeadEvents = deserializeLeadEvents(ld.events);
          const leadEvents = Array.isArray(parsedLeadEvents) ? parsedLeadEvents : (parsedLeadEvents?.events || []);
          if (leadEvents && leadEvents.length > 0) {
            const matchedEv = leadEvents.find((e: any) => e.event_name && ord.custom_event_name && e.event_name.trim().toLowerCase() === ord.custom_event_name.trim().toLowerCase()) || leadEvents[0];
            if (matchedEv) {
              if (matchedEv.event_date) eventDate = matchedEv.event_date;
              if (matchedEv.Event_End_Date || (matchedEv as any).event_end_date) {
                eventEndDate = matchedEv.Event_End_Date || (matchedEv as any).event_end_date;
              }
            }
          }
        } catch (_) {}
      }

      const datePassed = isPastDate(eventEndDate) || isPastDate(eventDate);
      const statusEnded = isEventEndOrPostStatus(ord.current_stage) || 
        isEventEndOrPostStatus(ord.order_status) || 
        isEventEndOrPostStatus(op?.event_status) ||
        saList.some((s: any) => isEventEndOrPostStatus(s.task_status) || isEventEndOrPostStatus(s.assignment_status));

      // Condition 1 & 2: Include all orders whose event end date has already passed,
      // as well as orders whose status indicates the event has ended/completed.
      if (!datePassed && !statusEnded) return;

      processedOrderIds.add(ord.order_id);

      const footageLink = getLatestFootageLink(ord.order_id, ord.lead_id);

      // Collect real assigned crew names, avoiding "Unassigned" pollution
      const rawCrew = [
        ...saList.map((s: any) => s.staff_name),
        op?.photographer_assigned,
        op?.videographer_assigned,
        op?.drone_operator_assigned,
        op?.assistant_assigned
      ].filter((n: any) => n && typeof n === 'string' && n.trim() && n.trim().toLowerCase() !== 'unassigned');

      const uniqueCrew = Array.from(new Set(rawCrew.map((n: string) => n.trim())));
      const staffName = uniqueCrew.length > 0 
        ? uniqueCrew.join(', ') 
        : (saList[0]?.staff_name || ord.sales_person || 'Unassigned');

      // Event End Status: Show only current/latest status fetched from actual latest database record / status history
      let resolvedStatus = ord.current_stage || ord.order_status || 'Event Ended';
      if (statusHistory && Array.isArray(statusHistory) && statusHistory.length > 0) {
        const oIdStr = ord.order_id ? String(ord.order_id).trim() : '';
        const lIdStr = ord.lead_id ? String(ord.lead_id).trim() : '';
        const matchingHistory = statusHistory.filter((h: any) => {
          if (!h || !h.new_status || h.old_status === 'NOTE' || h.new_status === 'NOTE') return false;
          const hOrd = h.order_id ? String(h.order_id).trim() : '';
          const hLead = h.lead_id ? String(h.lead_id).trim() : '';
          return (oIdStr && hOrd === oIdStr) || (lIdStr && hLead === lIdStr);
        });

        if (matchingHistory.length > 0) {
          matchingHistory.sort((a: any, b: any) => {
            const tA = a.created_at ? new Date(a.created_at).getTime() : 0;
            const tB = b.created_at ? new Date(b.created_at).getTime() : 0;
            if (tA !== tB) return tA - tB;
            return String(a.id || '').localeCompare(String(b.id || ''));
          });
          const latestHist = matchingHistory[matchingHistory.length - 1];
          if (latestHist && latestHist.new_status) {
            const histTime = latestHist.created_at ? new Date(latestHist.created_at).getTime() : 0;
            const ordTime = ord.updated_at ? new Date(ord.updated_at).getTime() : 0;
            if (histTime >= ordTime) {
              resolvedStatus = String(latestHist.new_status).trim();
            }
          }
        }
      }
      const eventEndStatus = resolvedStatus;

      const eventName = ord.custom_event_name || ord.event_type || ld?.custom_event_name || ld?.event_type || 'Event';
      const customerName = ord.customer_name || ld?.customer_name || 'Client';

      opsEventEndList.push({
        id: `event_end_${ord.order_id}`,
        order_id: ord.order_id,
        lead_id: ord.lead_id,
        customer_name: customerName,
        event_name: eventName,
        event_date: eventDate,
        event_end_status: eventEndStatus,
        staff_name: staffName,
        footage_link: footageLink,
        rawOrder: ord,
        rawLead: ld,
        rawOps: op,
        rawSAs: saList
      });
    });

    // Sort most recent ended events first
    opsEventEndList.sort((a, b) => {
      const tA = new Date(a.event_date || 0).getTime();
      const tB = new Date(b.event_date || 0).getTime();
      return tB - tA;
    });

    // PRODUCTION - STRICTLY PRODUCTION-ONLY DATA & EVENT-LEVEL ISOLATED
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const isCompletedProject = (item: any) => {
      const st = (item.production_status || item.prod_status || '').toLowerCase().trim();
      return (
        st.includes('completed') ||
        st.includes('delivered') ||
        st.includes('order closed') ||
        st === 'closed' ||
        st.includes('client acceptance') ||
        st.includes('approved') ||
        st.includes('final approval') ||
        st.includes('client accepted')
      );
    };

    const isOverdueProject = (item: any) => {
      if (isCompletedProject(item)) return false;
      const deadlineStr = item.delivery_date || (item.rawProd && (item.rawProd.target_delivery_date || item.rawProd.expected_delivery_date || item.rawProd.delivery_date));
      if (!deadlineStr || deadlineStr.trim() === '' || deadlineStr === 'Pending' || deadlineStr === 'N/A' || deadlineStr === '—') return false;
      const cleanDate = deadlineStr.split('T')[0];
      const deadline = new Date(cleanDate);
      if (isNaN(deadline.getTime())) return false;
      return deadline < today;
    };

    const isInProgressProject = (item: any) => {
      if (isCompletedProject(item)) return false;
      const editingStatus = (item.editing_status || '').toLowerCase().trim();
      const prodStatus = (item.production_status || item.prod_status || '').toLowerCase().trim();
      
      // The user specified:
      // - Editing Started
      // - Customer Review
      return (
        editingStatus === 'editing started' ||
        editingStatus === 'customer review' ||
        prodStatus === 'editing started' ||
        prodStatus === 'customer review'
      );
    };

    const isPendingProject = (item: any) => {
      if (isCompletedProject(item) || isInProgressProject(item)) return false;
      return true;
    };

    const opsManagerBuckets = computeOperationsManagerBuckets({
      orders: filteredOrders,
      leads,
      operations,
      production,
      staffAssignments,
      leadEquipmentHistory,
      leadPackages,
      getLeadCurrentStatus,
    });

    const prodManagerBuckets = computeProductionManagerBuckets({
      orders,
      leads,
      operations,
      production,
      rawFootage,
      editorAssignments,
      quotations,
      productionStaff,
      staff,
      statusHistory,
      datePreset,
      startDate: overviewNormalizedBounds.start || '',
      endDate: overviewNormalizedBounds.end || '',
    });

    const prodTotal = productionProjects;
    const prodPending = productionProjects.filter(isPendingProject);
    const prodInProgress = productionProjects.filter(isInProgressProject);
    const prodCompleted = productionProjects.filter(isCompletedProject);
    const prodOverdue = productionProjects.filter(isOverdueProject);

    return {
      salesTotalLeads, salesConverted, salesLost, salesFollowup,
      opsNew, opsCompleted, opsUpcoming, opsScheduled, opsAll,
      opsEventEnd: opsEventEndList,
      // Operations Manager Dashboard synced 5 cards
      opsNewProjectArrived: opsManagerBuckets.newProjectArrived,
      opsAssignedCrew: opsManagerBuckets.assignedCrew,
      opsEventStarted: opsManagerBuckets.eventStarted,
      opsEventEnded: opsManagerBuckets.eventEnded,
      opsFootageHandover: opsManagerBuckets.footageHandover,
      // Production Manager Dashboard synced 5 cards
      prodNewProjectReceived: prodManagerBuckets.newProjectReceived,
      prodEditingStarted: prodManagerBuckets.editingStarted,
      prodCustomerReview: prodManagerBuckets.customerReview,
      prodEditingCompleted: prodManagerBuckets.editingCompleted,
      prodClientAcceptance: prodManagerBuckets.clientAcceptance,
      prodProjectOverdue: prodManagerBuckets.projectOverdue,
      // Production - 5 standardized production-only metrics & backwards-compatible aliases
      prodTotal, prodPending, prodInProgress, prodCompleted, prodOverdue,
      prodNew: prodPending,
      prodAll: prodTotal
    };
  }, [unifiedPipeline, productionProjects, filteredOrders, orders, leads, operations, production, staffAssignments, rawFootage, leadEquipmentHistory, leadPackages, quotations, productionStaff, staff, editorAssignments, statusHistory, getLeadCurrentStatus, overviewNormalizedBounds, datePreset]);

  // Unified pending payment records matching Sales Dashboard Payment Pending exactly
  const allPendingRecords = useMemo(() => {
    return calculateAllPendingRecords(orders, leads, payments, paymentHistory);
  }, [orders, leads, payments, paymentHistory]);

  const outstandingPaymentTotal = useMemo(() => {
    return allPendingRecords.reduce((sum, r) => sum + (r.paymentStatus === 'Fully Paid' ? 0 : r.remainingAmount), 0);
  }, [allPendingRecords]);

  // Clickable card modal state
  const [selectedCard, setSelectedCard] = useState<string | null>(null);

  useEffect(() => {
    const handleOpenCard = (e: any) => setSelectedCard(e.detail);
    window.addEventListener('open-business-owner-card', handleOpenCard);
    return () => window.removeEventListener('open-business-owner-card', handleOpenCard);
  }, []);

  // Configs for Overview Card details
  const modalData = useMemo(() => {
    if (!selectedCard) return [];
    if (selectedCard === 'overview_revenue') return filteredOrders;
    if (selectedCard === 'overview_active') return filteredOrders.filter(o => o.current_stage !== 'Order Closed' && o.current_stage !== 'Closed' && o.current_stage !== 'Event Cancelled');
    if (selectedCard === 'overview_approval') return waitingApprovalOrders;
    if (selectedCard === 'overview_outstanding') return allPendingRecords.filter(r => r.remainingAmount > 0).map(r => ({
      ...r.order,
      order_id: r.orderId,
      customer_name: r.customerName,
      event_type: r.eventType,
      event_date: r.eventDate,
      totalRevenue: r.finalPackageAmount,
      paymentReceived: r.totalPaidAmount,
      outstandingAmount: r.remainingAmount
    }));

    // SALES CARDS
    if (selectedCard === 'sales_total_leads' || selectedCard === 'overview_sales') {
      return boCardsData.salesTotalLeads;
    }
    if (selectedCard === 'sales_total_converted') {
      return boCardsData.salesConverted;
    }
    if (selectedCard === 'sales_total_lost') {
      return boCardsData.salesLost;
    }
    if (selectedCard === 'sales_quotation_followup') {
      return boCardsData.salesFollowup;
    }

    // OPERATIONS CARDS (Manager Dashboard Synced + Backwards-Compatible Aliases)
    if (selectedCard === 'ops_new_project') return boCardsData.opsNewProjectArrived;
    if (selectedCard === 'ops_assigned_crew') return boCardsData.opsAssignedCrew;
    if (selectedCard === 'ops_event_started') return boCardsData.opsEventStarted;
    if (selectedCard === 'ops_event_ended') return boCardsData.opsEventEnded;
    if (selectedCard === 'ops_footage_handover') return boCardsData.opsFootageHandover;

    if (selectedCard === 'ops_event_end') {
      return boCardsData.opsEventEnd;
    }
    if (selectedCard === 'ops_new' || selectedCard === 'ops_completed' || selectedCard === 'ops_upcoming' || selectedCard === 'ops_scheduled' || selectedCard === 'overview_ops') {
      return selectedCard === 'ops_new' ? boCardsData.opsNew
        : selectedCard === 'ops_completed' ? boCardsData.opsCompleted
        : selectedCard === 'ops_upcoming' ? boCardsData.opsUpcoming
        : selectedCard === 'ops_scheduled' ? boCardsData.opsScheduled
        : boCardsData.opsAll;
    }

    // PRODUCTION CARDS (Manager Dashboard Synced + Backwards-Compatible Aliases)
    if (selectedCard === 'prod_new_project_received') return boCardsData.prodNewProjectReceived;
    if (selectedCard === 'prod_editing_started') return boCardsData.prodEditingStarted;
    if (selectedCard === 'prod_customer_review') return boCardsData.prodCustomerReview;
    if (selectedCard === 'prod_editing_completed') return boCardsData.prodEditingCompleted;
    if (selectedCard === 'prod_project_overdue') return boCardsData.prodProjectOverdue;
    if (selectedCard === 'prod_client_acceptance') return boCardsData.prodClientAcceptance;

    if (
      selectedCard === 'prod_total' ||
      selectedCard === 'prod_pending' ||
      selectedCard === 'prod_new' ||
      selectedCard === 'prod_inprogress' ||
      selectedCard === 'prod_completed' ||
      selectedCard === 'prod_overdue' ||
      selectedCard === 'overview_prod' ||
      selectedCard === 'overview_acceptance'
    ) {
      return selectedCard === 'prod_total' ? boCardsData.prodTotal
        : (selectedCard === 'prod_pending' || selectedCard === 'prod_new') ? boCardsData.prodPending
        : selectedCard === 'prod_inprogress' ? boCardsData.prodInProgress
        : (selectedCard === 'prod_completed' || selectedCard === 'overview_acceptance') ? boCardsData.prodCompleted
        : selectedCard === 'prod_overdue' ? boCardsData.prodOverdue
        : boCardsData.prodTotal;
    }

    if (selectedCard === 'overview_closed') {
      return unifiedPipeline.filter(i => i.isClosed);
    }

    return [];
  }, [selectedCard, filteredOrders, waitingApprovalOrders, payments, boCardsData, unifiedPipeline]);

  const modalColumns = useMemo(() => {
    const actionCol = { 
      key: 'actions', 
      label: 'Action', 
      render: (item: any) => (
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => setSelectedHistoryOrder({
              ...item,
              ...(item.rawLead || {}),
              ...(item.rawOrder || {}),
              ...(item.rawProd || {}),
              order_id: item.order_id || item.rawOrder?.order_id || item.rawLead?.order_id || '',
              lead_id: item.lead_id || item.rawLead?.lead_id || item.rawOrder?.lead_id || '',
              customer_name: item.customer_name || item.rawOrder?.customer_name || item.rawLead?.customer_name || '',
              current_stage: item.prod_status || item.current_status || item.event_end_status || item.sales_status || item.ops_status || item.rawOrder?.current_stage || item.rawLead?.status,
              production_id: item.production_id || item.rawProd?.production_id,
              rawOrder: item.rawOrder,
              rawLead: item.rawLead,
              rawProd: item.rawProd,
              rawOps: item.rawOps
            })}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-blue-500/10 hover:bg-blue-500/20 text-blue-400 border border-blue-500/30 text-xs font-mono font-bold transition-all cursor-pointer shadow-sm"
            title="View Project History & Timeline"
          >
            <History className="w-3.5 h-3.5" />
            <span>History</span>
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              const leadId = item.lead_id || item.rawLead?.lead_id || item.order_id || item.rawOrder?.lead_id || '';
              const orderId = item.order_id || item.rawOrder?.order_id || (item.rawLead?.order_id && item.rawLead.order_id !== 'N/A' && !item.rawLead.order_id.startsWith('TRK-') ? item.rawLead.order_id : '') || '';
              const customerName = item.customer_name || item.rawOrder?.customer_name || item.rawLead?.customer_name || 'Customer';
              setNoteModalOrder({
                lead_id: leadId || orderId,
                order_id: orderId || undefined,
                customer_name: customerName
              });
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 border border-amber-500/30 text-xs font-mono font-bold transition-all cursor-pointer shadow-sm"
            title="View Notes & Add Note"
          >
            <FileText className="w-3.5 h-3.5" />
            <span>View / Add Note</span>
          </button>
        </div>
      )
    };

    const modalEventSortCtx = buildEventSortLookupContext({ leads, orders });
    const renderChronologicalEventDates = (item: any, className = 'font-mono text-zinc-400 text-xs') => {
      const ymds = extractChronologicalEventDateYMDs(item, modalEventSortCtx);
      if (ymds.length > 1) {
        return (
          <div className={`flex flex-col gap-0.5 ${className}`}>
            {ymds.map((d, idx) => (
              <span key={`${d}-${idx}`}>{formatDateDDMMYY(d)}</span>
            ))}
          </div>
        );
      }
      if (ymds.length === 1) {
        return <span className={className}>{formatDateDDMMYY(ymds[0])}</span>;
      }
      return <span className={className}>{item.event_date ? formatDateDDMMYY(item.event_date) : 'N/A'}</span>;
    };

    const baseOrderCols = [
      { key: 'order_id', label: 'Order ID', render: (item: any) => <span className="font-mono text-zinc-400">{item.order_id || item.lead_id}</span> },
      { key: 'customer_name', label: 'Customer Name', render: (item: any) => <span className="font-bold text-white">{item.customer_name}</span> },
      { key: 'custom_event_name', label: 'Event Name', render: (item: any) => <span className="text-zinc-200">{item.custom_event_name || item.event_type || 'Photography'}</span> },
      { key: 'assigned_staff', label: 'Assigned Staff', render: (item: any) => <AssignedStaffDropdown orderId={item.order_id || item.orderId} leadId={item.lead_id || item.leadId} lead={item.rawLead} order={item.rawOrder} /> },
      { key: 'event_date', label: 'Event Date', render: (item: any) => renderChronologicalEventDates(item, 'font-mono text-zinc-400') }
    ];

    const baseLeadCols = [
      { key: 'lead_id', label: 'Lead ID', render: (item: any) => <span className="font-mono text-zinc-400 font-bold">{item.lead_id}</span> },
      { key: 'order_id', label: 'Order ID', render: (item: any) => <span className="font-mono text-zinc-300 font-bold">{item.order_id || 'N/A'}</span> },
      { key: 'customer_name', label: 'Customer Name', render: (item: any) => (
        <div>
          <span className="font-bold text-white block">{item.customer_name}</span>
          {item.mobile && item.mobile !== 'N/A' && <span className="text-[10px] text-zinc-400 font-mono">{item.mobile}</span>}
        </div>
      )},
      { key: 'custom_event_name', label: 'Event / Type', render: (item: any) => <span className="text-zinc-300">{item.custom_event_name || 'Event'}</span> },
      { key: 'event_date', label: 'Event Date', render: (item: any) => renderChronologicalEventDates(item, 'font-mono text-zinc-400 text-xs') },
      { key: 'assigned_staff', label: 'Assigned Staff', render: (item: any) => {
        const matchedLead = item.rawLead || leads.find(l => l.lead_id === item.lead_id || (item.order_id && l.order_id === item.order_id));
        const matchedOrder = item.rawOrder || orders.find(o => (item.order_id && o.order_id === item.order_id) || (item.lead_id && o.lead_id === item.lead_id));
        const rawStaff = 
          item.sales_person || 
          item.sales_staff_name || 
          matchedLead?.sales_person || 
          matchedLead?.sales_staff_name || 
          matchedOrder?.sales_person || 
          matchedOrder?.sales_staff_name;
        
        let staffName = 'Unassigned';
        if (rawStaff && typeof rawStaff === 'string') {
          const trimmed = rawStaff.trim();
          if (
            trimmed && 
            trimmed !== '-' && 
            trimmed !== '—' && 
            trimmed.toLowerCase() !== 'n/a' && 
            trimmed.toLowerCase() !== 'unassigned' && 
            trimmed.toLowerCase() !== 'none' && 
            trimmed.toLowerCase() !== 'null'
          ) {
            staffName = trimmed;
          }
        }
        return (
          <span className={`text-xs font-mono font-medium ${staffName === 'Unassigned' ? 'text-zinc-500 italic' : 'text-zinc-200'}`}>
            {staffName}
          </span>
        );
      }},
      { key: 'quotation_amount', label: 'Quotation Amount', render: (item: any) => <span className="font-mono text-emerald-400 font-bold text-xs">{formatINR(item.quotation_amount || 0)}</span> },
      { key: 'current_status', label: 'Status', render: (item: any) => (
        <span className={`px-2 py-0.5 rounded-lg border font-bold font-mono text-[10px] ${
          (item.current_status || '').toLowerCase().includes('closed') ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20' :
          (item.current_status || '').toLowerCase().includes('lost') ? 'bg-rose-500/10 text-rose-400 border-rose-500/20' :
          (item.current_status || '').toLowerCase().includes('production') ? 'bg-purple-500/10 text-purple-400 border-purple-500/20' :
          'bg-amber-500/10 text-amber-400 border-amber-500/20'
        }`}>
          {item.current_status || item.sales_status || 'Pending'}
        </span>
      )}
    ];

    const baseOpsCols = [
      { key: 'lead_id', label: 'Lead ID', render: (item: any) => <span className="font-mono text-zinc-400 font-bold">{item.lead_id}</span> },
      { key: 'order_id', label: 'Order ID', render: (item: any) => <span className="font-mono text-zinc-300 font-bold">{item.order_id || 'N/A'}</span> },
      { key: 'customer_name', label: 'Customer Name', render: (item: any) => <span className="font-bold text-white">{item.customer_name}</span> },
      { key: 'custom_event_name', label: 'Event / Shoot Type', render: (item: any) => <span className="text-zinc-200">{item.custom_event_name}</span> },
      { key: 'event_date', label: 'Shoot Date', render: (item: any) => renderChronologicalEventDates(item, 'font-mono text-zinc-400 text-xs') },
      { key: 'assigned_staff', label: 'Assigned Staff', render: (item: any) => <AssignedStaffDropdown leadId={item.lead_id} orderId={item.order_id} lead={item.rawLead} order={item.rawOrder} /> },
      { key: 'current_status', label: 'Status', render: (item: any) => (
        <span className={`px-2 py-0.5 rounded-lg border font-bold font-mono text-[10px] ${
          (item.current_status || '').toLowerCase().includes('closed') ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20' :
          (item.current_status || '').toLowerCase().includes('production') ? 'bg-purple-500/10 text-purple-400 border-purple-500/20' :
          (item.current_status || '').toLowerCase().includes('acceptance') ? 'bg-indigo-500/10 text-indigo-400 border-indigo-500/20' :
          'bg-blue-500/10 text-blue-400 border-blue-500/20'
        }`}>
          {item.current_status || item.ops_status || 'Pending'}
        </span>
      )}
    ];

    const baseProdCols = [
      { key: 'lead_id', label: 'Lead ID', render: (item: any) => <span className="font-mono text-zinc-400 font-bold">{item.lead_id}</span> },
      { key: 'order_id', label: 'Order ID', render: (item: any) => <span className="font-mono text-zinc-300 font-bold">{item.order_id || 'N/A'}</span> },
      { key: 'customer_name', label: 'Customer Name', render: (item: any) => <span className="font-bold text-white">{item.customer_name}</span> },
      { key: 'custom_event_name', label: 'Event / Deliverable', render: (item: any) => <span className="text-zinc-200">{item.custom_event_name}</span> },
      { key: 'delivery_date', label: 'Target Delivery', render: (item: any) => <span className="font-mono text-zinc-400 text-xs">{item.delivery_date ? formatDateDDMMYY(item.delivery_date) : 'N/A'}</span> },
      { key: 'assigned_editor', label: 'Assigned Editor', render: (item: any) => <span className="font-mono text-zinc-300 text-xs font-semibold">{item.editor || item.assigned_editor || 'Unassigned'}</span> },
      { key: 'prod_status', label: 'Status', render: (item: any) => (
        <span className={`px-2 py-0.5 rounded-lg border font-bold font-mono text-[10px] ${
          (item.prod_status || '').toLowerCase().includes('acceptance') || (item.prod_status || '').toLowerCase().includes('approved') || (item.prod_status || '').toLowerCase().includes('complete') || (item.prod_status || '').toLowerCase().includes('delivered') || (item.prod_status || '').toLowerCase().includes('closed') ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20' :
          (item.prod_status || '').toLowerCase().includes('progress') || (item.prod_status || '').toLowerCase().includes('started') || (item.prod_status || '').toLowerCase().includes('editing') || (item.prod_status || '').toLowerCase().includes('review') ? 'bg-orange-500/10 text-orange-400 border-orange-500/20' :
          (item.prod_status || '').toLowerCase().includes('overdue') ? 'bg-rose-500/10 text-rose-400 border-rose-500/20' :
          'bg-purple-500/10 text-purple-400 border-purple-500/20'
        }`}>
          {item.prod_status || 'Pending'}
        </span>
      )},
      { key: 'proof_url', label: 'Proof Link', render: (item: any) => item.proof_url ? (
        <a href={item.proof_url} target="_blank" rel="noreferrer" className="text-xs text-indigo-400 hover:underline font-mono">
          View Proof
        </a>
      ) : <span className="text-zinc-500 text-xs">No Proof</span> }
    ];

    const finalImageOrderCol = {
      key: 'final_image_url',
      label: 'Final Image',
      render: (item: any) => {
        const meta = resolveFinalImageForProject(item, item.rawProd, item.rawLead);
        if (!meta.url) {
          return (
            <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-zinc-900 border border-zinc-800 text-zinc-400 font-mono text-[10px]">
              Not Uploaded
            </span>
          );
        }
        return (
          <button
            type="button"
            onClick={() => setFinalImageLightbox({
              url: meta.url!,
              customerName: meta.customerName,
              projectId: meta.projectId,
              eventName: meta.eventName,
              fileName: meta.fileName,
              uploadedAt: meta.uploadedAt
            })}
            className="inline-flex items-center gap-2 group cursor-pointer bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 rounded-lg p-1 pr-2.5 transition-colors"
            title="View Final Image"
          >
            <img
              src={meta.url}
              alt="Final"
              referrerPolicy="no-referrer"
              className="w-8 h-6 rounded object-cover border border-zinc-800 shrink-0"
            />
            <span className="text-[10px] font-mono font-bold text-emerald-300">View</span>
          </button>
        );
      }
    };

    if (selectedCard === 'overview_revenue') return [...baseOrderCols, { key: 'quotation_amount', label: 'Quotation Amount', render: (item: any) => <span className="font-mono text-emerald-400 font-bold">{formatINR(item.quotation_amount || 0)}</span> }, { key: 'advance_received', label: 'Advance Received', render: (item: any) => <span className="font-mono text-zinc-400">{formatINR(item.advance_received || 0)}</span> }, actionCol];
    if (selectedCard === 'overview_active') return [...baseOrderCols, { key: 'current_stage', label: 'Status', render: (item: any) => <span className="px-2.5 py-1 rounded-lg bg-blue-500/10 text-blue-400 border border-blue-500/20 font-bold font-mono text-[10px]">{item.current_stage || 'In Progress'}</span> }, actionCol];
    if (selectedCard === 'overview_approval') return [...baseOrderCols, { key: 'current_stage', label: 'Status', render: (item: any) => <span className="px-2.5 py-1 rounded-lg bg-amber-500/10 text-amber-400 border border-amber-500/20 font-bold font-mono text-[10px]">{item.current_stage || 'Awaiting Approval'}</span> }, finalImageOrderCol, actionCol];
    if (selectedCard === 'overview_outstanding') return [...baseOrderCols, { key: 'totalRevenue', label: 'Total Revenue', render: (item: any) => <span className="font-mono text-zinc-400">{formatINR(item.totalRevenue || 0)}</span> }, { key: 'paymentReceived', label: 'Received', render: (item: any) => <span className="font-mono text-emerald-400">{formatINR(item.paymentReceived || 0)}</span> }, { key: 'outstandingAmount', label: 'Outstanding Balance', render: (item: any) => <span className="font-mono text-rose-400 font-bold">{formatINR(item.outstandingAmount || 0)}</span> }, actionCol];

    if (selectedCard === 'ops_event_end') {
      return [
        { 
          key: 'customer_name', 
          label: 'Customer Name', 
          render: (item: any) => (
            <div>
              <span className="font-bold text-white block">{item.customer_name || 'Client'}</span>
              {item.order_id && <span className="text-[10px] text-zinc-400 font-mono">{item.order_id}</span>}
            </div>
          ) 
        },
        { 
          key: 'event_name', 
          label: 'Event Name', 
          render: (item: any) => (
            <span className="text-zinc-200 font-medium">{item.event_name || 'Event'}</span>
          ) 
        },
        { 
          key: 'event_date', 
          label: 'Event Date', 
          render: (item: any) => (
            <span className="font-mono text-zinc-300 text-xs">
              {item.event_date ? formatDateDDMMYY(item.event_date) : 'N/A'}
            </span>
          ) 
        },
        { 
          key: 'event_end_status', 
          label: 'Event End Status', 
          render: (item: any) => (
            <span className="px-2.5 py-1 rounded-lg bg-purple-500/10 text-purple-400 border border-purple-500/20 font-bold font-mono text-xs">
              {item.event_end_status || 'Event Ended'}
            </span>
          ) 
        },
        { 
          key: 'staff_name', 
          label: 'Staff Name', 
          render: (item: any) => (
            <span className="font-mono text-zinc-200 font-semibold">{item.staff_name || 'Unassigned'}</span>
          ) 
        },
        { 
          key: 'footage_link', 
          label: 'Footage Link', 
          render: (item: any) => {
            if (item.footage_link && typeof item.footage_link === 'string' && item.footage_link.trim()) {
              const url = item.footage_link.trim().startsWith('http') 
                ? item.footage_link.trim() 
                : `https://${item.footage_link.trim()}`;
              return (
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 font-bold font-mono text-xs transition-colors"
                  onClick={(e) => e.stopPropagation()}
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Uploaded</span>
                </a>
              );
            }
            return (
              <span className="inline-flex items-center px-2.5 py-1 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-500 font-mono text-xs">
                Not Uploaded
              </span>
            );
          } 
        },
        actionCol
      ];
    }

    if (selectedCard && (selectedCard.startsWith('sales_') || selectedCard === 'overview_sales')) return [...baseLeadCols, actionCol];
    if (selectedCard && (selectedCard.startsWith('ops_') || selectedCard === 'overview_ops')) return [...baseOpsCols, actionCol];
    if (selectedCard === 'prod_project_overdue') {
      const deliveryStatusCol = {
        key: 'delivery_status',
        label: 'Delivery Status',
        render: (item: any) => {
          const info = item.delivery_status
            ? { label: item.delivery_status, tone: item.delivery_status_tone }
            : getProductionDeliveryStatus({
                prod: item.rawProd || item,
                order: item.rawOrder,
                displayStatus: item.prod_status || item.current_status,
                deliveryDate: item.delivery_date,
                assignedEditorsText: item.assigned_editor || item.editor,
              });
          const badgeCls =
            info.tone === 'overdue'
              ? 'bg-red-500/10 text-red-400 border-red-500/20 font-bold'
              : info.tone === 'due_soon'
              ? 'bg-yellow-500/10 text-yellow-400 border-yellow-500/20 font-bold'
              : info.tone === 'on_time'
              ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20 font-bold'
              : info.tone === 'pending'
              ? 'bg-zinc-900/50 text-zinc-400 border-zinc-700 font-bold'
              : info.tone === 'completed'
              ? 'bg-zinc-800/70 text-zinc-400 border-zinc-700 font-bold'
              : 'bg-zinc-900 text-zinc-500 border-zinc-800';
          return (
            <span className={`px-2 py-0.5 rounded-lg border font-mono text-[10px] whitespace-nowrap ${badgeCls}`}>
              {info.label}
            </span>
          );
        },
      };
      return [...baseProdCols.slice(0, 5), deliveryStatusCol, ...baseProdCols.slice(5), actionCol];
    }
    if (selectedCard && (selectedCard.startsWith('prod_') || selectedCard === 'overview_prod' || selectedCard === 'overview_acceptance')) return [...baseProdCols, actionCol];
    if (selectedCard === 'overview_closed') return [...baseOrderCols, { key: 'current_stage', label: 'Status', render: () => <span className="px-2.5 py-1 rounded-lg bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 font-bold font-mono text-[10px]">Closed & Completed</span> }, finalImageOrderCol, actionCol];

    return [...baseOrderCols, actionCol];
  }, [selectedCard, resolveFinalImageForProject]);

  const modalTitleAndMeta = useMemo(() => {
    switch (selectedCard) {
      case 'overview_revenue': return { title: 'Total Revenue Breakdown', totalLabel: 'Total Revenue Sum', totalValue: formatINR(totalRevenue), accentColor: 'emerald' as const, filterDescription: `This list displays all ${filteredOrders.length} orders created within the active date range, contributing to the total revenue calculation.` };
      case 'overview_active': return { title: 'Active Orders Details', totalLabel: 'Active Projects Count', totalValue: `${modalData.length} Projects`, accentColor: 'blue' as const, filterDescription: 'This list displays all active projects that are currently in progress.' };
      case 'overview_approval': return { title: 'Awaiting Business Owner Approval', totalLabel: 'Awaiting Approvals Count', totalValue: `${modalData.length} Projects`, accentColor: 'amber' as const, filterDescription: 'This list displays all projects currently waiting for review and final closure.' };
      case 'overview_outstanding': return { title: 'Outstanding Payments List', totalLabel: 'Total Outstanding Balance', totalValue: formatINR(outstandingPaymentTotal), accentColor: 'rose' as const, filterDescription: 'This list displays all orders that have a non-zero outstanding balance.' };

      case 'sales_total_leads':
      case 'overview_sales': return { title: 'Total Leads Breakdown', totalLabel: 'Total Leads Count', totalValue: `${modalData.length}`, accentColor: 'amber' as const, filterDescription: 'All leads currently logged in the Sales pipeline.' };
      case 'sales_total_converted': return { title: 'Total Converted Leads', totalLabel: 'Converted Count', totalValue: `${modalData.length}`, accentColor: 'emerald' as const, filterDescription: 'Leads that have been successfully confirmed and transitioned into active orders.' };
      case 'sales_total_lost': return { title: 'Total Leads Lost', totalLabel: 'Lost Leads Count', totalValue: `${modalData.length}`, accentColor: 'rose' as const, filterDescription: 'Leads whose status has been marked as Lost.' };
      case 'sales_quotation_followup': return { title: 'Total Quotation Follow-up', totalLabel: 'Follow-up Count', totalValue: `${modalData.length}`, accentColor: 'amber' as const, filterDescription: 'Leads requiring active quotation follow-up.' };

      case 'ops_new_project': return { title: 'New Project Arrived', totalLabel: 'New Projects Count', totalValue: `${modalData.length}`, accentColor: 'blue' as const, filterDescription: 'Confirmed orders awaiting crew allocation or stage progression in Operations.' };
      case 'ops_assigned_crew': return { title: 'Assigned Crew', totalLabel: 'Assigned Crew Count', totalValue: `${modalData.length}`, accentColor: 'purple' as const, filterDescription: 'Projects with rostered crew awaiting event start.' };
      case 'ops_event_started': return { title: 'Event Started', totalLabel: 'Active Events Count', totalValue: `${modalData.length}`, accentColor: 'blue' as const, filterDescription: 'Projects where shoot operations are currently live on-site.' };
      case 'ops_event_ended': return { title: 'Event Ended', totalLabel: 'Event Ended Count', totalValue: `${modalData.length}`, accentColor: 'purple' as const, filterDescription: 'Projects where shoot execution has wrapped and is awaiting footage handover.' };
      case 'ops_footage_handover': return { title: 'Footage Handover', totalLabel: 'Handover Count', totalValue: `${modalData.length}`, accentColor: 'rose' as const, filterDescription: 'Projects at footage handover / drive upload stage awaiting verification.' };
      case 'ops_new': return { title: 'Total New Projects (Operations)', totalLabel: 'New Projects Count', totalValue: `${modalData.length}`, accentColor: 'blue' as const, filterDescription: 'New incoming shoot assignments requiring operational planning and crew deployment.' };
      case 'ops_completed': return { title: 'Total Completed Shoot Projects', totalLabel: 'Completed Count', totalValue: `${modalData.length}`, accentColor: 'emerald' as const, filterDescription: 'Shoot assignments successfully completed on location.' };
      case 'ops_upcoming': return { title: 'Total Upcoming Shoots', totalLabel: 'Upcoming Count', totalValue: `${modalData.length}`, accentColor: 'blue' as const, filterDescription: 'Scheduled shoots with future event dates.' };
      case 'ops_scheduled': return { title: 'Total Scheduled Shoots', totalLabel: 'Scheduled Count', totalValue: `${modalData.length}`, accentColor: 'blue' as const, filterDescription: 'Events where crew, equipment, and shoot timing have been scheduled.' };
      case 'ops_event_end': return { title: 'Event End Details', totalLabel: 'Total Events Reached Event End / Passed', totalValue: `${modalData.length}`, accentColor: 'purple' as const, filterDescription: 'Detailed view of events whose event end date has passed or have reached the Event End stage/status in Operations.' };
      case 'overview_ops': return { title: 'Operations Pipeline Breakdown', totalLabel: 'Total Operations Count', totalValue: `${modalData.length}`, accentColor: 'blue' as const, filterDescription: 'Comprehensive overview of all operations tasks and event shoots.' };

      case 'prod_new_project_received': return { title: 'New Project Received', totalLabel: 'New Projects Count', totalValue: `${modalData.length}`, accentColor: 'blue' as const, filterDescription: 'Verified raw footage projects ready for editing and editor allocation.' };
      case 'prod_editing_started': return { title: 'Editing Started', totalLabel: 'Active Editing Count', totalValue: `${modalData.length}`, accentColor: 'purple' as const, filterDescription: 'Projects actively in editing or internal QC review.' };
      case 'prod_customer_review': return { title: 'Customer Review', totalLabel: 'Customer Review Count', totalValue: `${modalData.length}`, accentColor: 'amber' as const, filterDescription: 'Projects sent for client feedback or undergoing requested revisions.' };
      case 'prod_editing_completed': return { title: 'Editing Completed', totalLabel: 'Editing Completed Count', totalValue: `${modalData.length}`, accentColor: 'emerald' as const, filterDescription: 'Projects where master cuts and editing deliverables are completed.' };
      case 'prod_project_overdue': return { title: 'Project Overdue', totalLabel: 'Overdue Projects Count', totalValue: `${modalData.length}`, accentColor: 'rose' as const, filterDescription: 'Projects where editing work is past the target delivery deadline and not yet completed.' };
      case 'prod_client_acceptance': return { title: 'Client Acceptance', totalLabel: 'Client Acceptance Count', totalValue: `${modalData.length}`, accentColor: 'blue' as const, filterDescription: 'Projects approved by client, delivered, or closed.' };
      case 'prod_total': return { title: 'Total Production Projects', totalLabel: 'Total Projects Count', totalValue: `${modalData.length}`, accentColor: 'purple' as const, filterDescription: 'All post-production projects across all editing workflows.' };
      case 'prod_pending':
      case 'prod_new': return { title: 'Pending Production Projects', totalLabel: 'Pending Projects Count', totalValue: `${modalData.length}`, accentColor: 'amber' as const, filterDescription: 'Production projects awaiting editor allocation or editing start.' };
      case 'prod_inprogress': return { title: 'Total In Progress Editing', totalLabel: 'In Progress Count', totalValue: `${modalData.length}`, accentColor: 'orange' as const, filterDescription: 'Projects actively being edited, reviewed, or revised by production staff.' };
      case 'prod_completed':
      case 'overview_acceptance': return { title: 'Total Completed Production Projects', totalLabel: 'Completed Count', totalValue: `${modalData.length}`, accentColor: 'emerald' as const, filterDescription: 'Projects where post-production editing is completed, delivered, or approved.' };
      case 'prod_overdue': return { title: 'Overdue Production Projects', totalLabel: 'Overdue Count', totalValue: `${modalData.length}`, accentColor: 'rose' as const, filterDescription: 'Projects whose expected delivery date has passed and are not yet completed.' };
      case 'overview_prod': return { title: 'Production Overview Breakdown', totalLabel: 'Total Production Count', totalValue: `${modalData.length}`, accentColor: 'purple' as const, filterDescription: 'Comprehensive overview of deliverables across all editing phases.' };
      case 'overview_closed': return { title: 'Closed & Completed Orders', totalLabel: 'Closed Orders Count', totalValue: `${modalData.length}`, accentColor: 'emerald' as const, filterDescription: 'Projects successfully completed, fully paid, and closed.' };

      default: return { title: 'Detail View', totalLabel: 'Total Count', totalValue: `${modalData.length}`, accentColor: 'amber' as const, filterDescription: 'Detailed view of matching records.' };
    }
  }, [selectedCard, totalRevenue, outstandingPaymentTotal, modalData.length, filteredOrders.length]);
  // Review & Close Modal State
  const [reviewModalOrder, setReviewModalOrder] = useState<Order | null>(null);
  const [selectedHistoryOrder, setSelectedHistoryOrder] = useState<Order | null>(null);
  const [noteModalOrder, setNoteModalOrder] = useState<any | null>(null);
  const [approvalFeedback, setApprovalFeedback] = useState<string | null>(null);

  // Calendar Event Selection Modal State
  const [calendarEventModal, setCalendarEventModal] = useState<any | null>(null);
  
  // Quotation Unlock Request Modal State
  const [unlockRequestModal, setUnlockRequestModal] = useState<any | null>(null);
  
  const inFlightClosingOrderRef = useRef<Set<string>>(new Set());
  const inFlightUnlockRef = useRef<Set<string>>(new Set());

  const handleApproveUnlock = async (request: any) => {
    if (!request) return;
    const reqKey = request.request_id || request.order_id || request.lead_id || 'unlock';
    if (inFlightUnlockRef.current.has(reqKey)) return;
    inFlightUnlockRef.current.add(reqKey);

    try {
      console.log("[DEBUG handleApproveUnlock] Step 1: Read unlock request:", request);
      if (!request) {
        throw new Error("No unlock request selected.");
      }

      const targetLeadId = request.lead_id || request.order_id;
      const targetOrderId = request.order_id || request.lead_id;

      // Find order or lead in props
      let order = (orders || []).find(o => o.order_id === targetOrderId || o.lead_id === targetLeadId || o.order_id === targetLeadId);
      let lead = (leads || []).find(l => l.lead_id === targetLeadId || l.lead_id === targetOrderId);

      // If not in memory props, fetch directly from Supabase
      if (!order && !lead && supabaseClient) {
        if (targetLeadId) {
          const { data: dbLeads, error: leadFetchErr } = await supabaseClient
            .from('leads')
            .select('*')
            .or(`lead_id.eq.${targetLeadId}`);
          if (leadFetchErr) console.warn("[DEBUG handleApproveUnlock] Lead fetch warning:", leadFetchErr.message);
          if (dbLeads && dbLeads.length > 0) {
            lead = dbLeads[0];
          }
        }

        if (targetOrderId) {
          const { data: dbOrders, error: orderFetchErr } = await supabaseClient
            .from('orders')
            .select('*')
            .or(`order_id.eq.${targetOrderId}`);
          if (orderFetchErr) console.warn("[DEBUG handleApproveUnlock] Order fetch warning:", orderFetchErr.message);
          if (dbOrders && dbOrders.length > 0) {
            order = dbOrders[0];
          }
        }
      }

      const effectiveLeadId = lead?.lead_id || order?.lead_id || targetLeadId;
      const effectiveOrderId = order?.order_id || targetOrderId;

      console.log("[DEBUG handleApproveUnlock] Step 2: Find lead/order:", { effectiveLeadId, effectiveOrderId, lead, order });

      if (!effectiveLeadId && !effectiveOrderId) {
        throw new Error("Target Lead or Order record could not be found.");
      }

      // Execute unlock_requests update, lead unlock (via context updateLead), and notification insert in parallel (eliminates duplicate leads write)
      const unlockOps: Promise<any>[] = [];
      if (supabaseClient) {
        let reqQuery = supabaseClient.from('unlock_requests').update({ 
           request_status: 'Approved',
           status: 'Approved',
           approved_at: new Date().toISOString(),
           approved_by: currentUserName || 'Business Owner'
        });

        if (request.request_id) {
          reqQuery = reqQuery.eq('request_id', request.request_id);
        } else if ((request as any).id) {
          reqQuery = reqQuery.eq('id', (request as any).id);
        } else if (effectiveOrderId && effectiveLeadId) {
          reqQuery = reqQuery.or(`order_id.eq.${effectiveOrderId},lead_id.eq.${effectiveLeadId}`);
        } else if (effectiveLeadId) {
          reqQuery = reqQuery.eq('lead_id', effectiveLeadId);
        } else if (effectiveOrderId) {
          reqQuery = reqQuery.eq('order_id', effectiveOrderId);
        }

        unlockOps.push((async () => {
          const { error: updErr } = await reqQuery;
          if (updErr) {
            console.error("[DEBUG handleApproveUnlock] unlock_requests update error:", updErr);
            throw new Error(`Failed to update unlock request status: ${updErr.message}`);
          }
        })());

        unlockOps.push((async () => {
          const res = await upsertSanitizedNotifications(
            supabaseClient,
            [
              {
                notification_id: `NTF-${Math.floor(Math.random() * 100000)}`,
                title: "Quotation Unlocked",
                message: `Your request to unlock quotation for ${request.customer_name || 'lead'} (${effectiveLeadId}) has been approved.`,
                notification_type: 'Alert',
                is_read: false,
                recipient_role: 'Sales Team',
                recipient_user_id: request.sales_staff_id || request.requested_by_user_id || null,
                project_id: effectiveOrderId || effectiveLeadId,
              },
            ],
            { currentUser, ignoreDuplicates: false }
          );
          if (res.error) {
            console.warn("[DEBUG handleApproveUnlock] notification upsert warning:", res.error);
          }
        })());
      }

      if (effectiveLeadId) {
        if (typeof updateLead === 'function') {
          unlockOps.push(
            updateLead(effectiveLeadId, { quotation_locked: false } as any).catch((leadErr: any) => {
              console.warn("[DEBUG handleApproveUnlock] updateLead quotation_locked=false warning:", leadErr?.message || leadErr);
            })
          );
        } else if (supabaseClient) {
          unlockOps.push((async () => {
            const { error: leadErr } = await supabaseClient
              .from('leads')
              .update({ quotation_locked: false, updated_at: new Date().toISOString() })
              .eq('lead_id', effectiveLeadId);
            if (leadErr) console.warn("[DEBUG handleApproveUnlock] leads table quotation_locked=false update warning:", leadErr.message);
          })());
        }
      }

      await Promise.all(unlockOps);

      // 4. Log activity
      if (typeof logActivity === 'function') {
        try {
          logActivity(
            'Approved Quotation Unlock',
            'Business Owner',
            effectiveOrderId || effectiveLeadId || 'N/A',
            `Approved unlock for Lead ${effectiveLeadId} / Order ${effectiveOrderId}`
          );
        } catch (logErr: any) {
          console.warn("[DEBUG handleApproveUnlock] logActivity warning:", logErr?.message || logErr);
        }
      }

      // 6. Refresh UI
      setUnlockRequests(prev => Array.isArray(prev) ? prev.filter(r => r.request_id !== request.request_id && r.order_id !== effectiveOrderId && r.lead_id !== effectiveLeadId) : []);
      if (typeof refreshData === 'function') {
        refreshData().catch(() => {});
      }
      setUnlockRequestModal(null);
      setApprovalFeedback(`Quotation for ${request.customer_name || 'lead'} has been successfully unlocked.`);
      setTimeout(() => setApprovalFeedback(null), 5000);
    } catch (err: any) {
      console.error("[DEBUG handleApproveUnlock ERROR]:", err);
      if (err && err.stack) {
        console.error("Stack trace:", err.stack);
      }
      alert(err.message || String(err) || "Failed to approve unlock");
    } finally {
      const reqKey = request?.request_id || request?.order_id || request?.lead_id || 'unlock';
      inFlightUnlockRef.current.delete(reqKey);
    }
  };

  const handleRejectUnlock = async (request: any) => {
    if (!request) return;
    const reqKey = request.request_id || request.order_id || request.lead_id || 'unlock';
    if (inFlightUnlockRef.current.has(reqKey)) return;
    inFlightUnlockRef.current.add(reqKey);

    try {
      const targetLeadId = request.lead_id || request.order_id;
      const targetOrderId = request.order_id || request.lead_id;

      if (supabaseClient) {
        let reqQuery = supabaseClient.from('unlock_requests').update({ 
          request_status: 'Rejected',
          rejected_at: new Date().toISOString(),
          rejected_by: currentUserName || 'Business Owner'
        });

        if (request.request_id) {
          reqQuery = reqQuery.eq('request_id', request.request_id);
        } else if (targetOrderId && targetLeadId) {
          reqQuery = reqQuery.or(`order_id.eq.${targetOrderId},lead_id.eq.${targetLeadId}`);
        } else if (targetLeadId) {
          reqQuery = reqQuery.eq('lead_id', targetLeadId);
        } else if (targetOrderId) {
          reqQuery = reqQuery.eq('order_id', targetOrderId);
        }

        const [updRes] = await Promise.all([
          reqQuery,
          upsertSanitizedNotifications(
            supabaseClient,
            [
              {
                notification_id: `NTF-${Math.floor(Math.random() * 100000)}`,
                title: "Quotation Unlock Rejected",
                message: `Your request to unlock quotation for ${request.customer_name || 'lead'} (${targetLeadId}) was rejected.`,
                notification_type: 'Alert',
                is_read: false,
                recipient_role: 'Sales Team',
                recipient_user_id: request.sales_staff_id || request.requested_by_user_id || null,
                project_id: targetOrderId || targetLeadId,
              },
            ],
            { currentUser, ignoreDuplicates: false }
          )
        ]);
        if (updRes?.error) throw new Error(`Supabase error rejecting unlock request: ${updRes.error.message}`);
      }
        
      if (typeof logActivity === 'function') {
        try {
          logActivity(
            'Rejected Quotation Unlock',
            'Business Owner',
            targetOrderId || targetLeadId || 'N/A',
            `Rejected unlock for Lead ${targetLeadId} / Order ${targetOrderId}`
          );
        } catch (logErr: any) {
          console.warn("logActivity warning:", logErr?.message || logErr);
        }
      }

      setUnlockRequests(prev => prev.filter(r => r.request_id !== request.request_id && r.order_id !== targetOrderId && r.lead_id !== targetLeadId));
      setUnlockRequestModal(null);
      alert("Quotation unlock request has been rejected.");
    } catch (err: any) {
      console.error(err);
      alert(err.message || "Failed to reject unlock");
    } finally {
      inFlightUnlockRef.current.delete(reqKey);
    }
  };

  // Handle Approve & Close Order Action
  const handleApproveAndCloseOrder = async (order: Order) => {
    if (currentRole !== 'Business Owner') {
      alert("Only the Business Owner role can close orders.");
      return;
    }
    if (!order || !order.order_id) return;
    if (inFlightClosingOrderRef.current.has(order.order_id)) {
      console.log(`[handleApproveAndCloseOrder] Order ${order.order_id} is already being closed.`);
      return;
    }
    inFlightClosingOrderRef.current.add(order.order_id);

    try {
      const lead = leads.find(l => l.lead_id === order.lead_id || l.lead_id === order.order_id);
      const prod = production.find(p => 
        p.tracking_id === order.lead_id || 
        p.order_id === order.lead_id || 
        p.tracking_id === order.order_id ||
        p.order_id === order.order_id ||
        p.production_id === order.order_id ||
        p.production_id === order.lead_id ||
        p.lead_id === order.lead_id ||
        p.production_id === `PRD-${order.lead_id}` ||
        p.production_id === `PRD-${order.order_id}`
      );

      const targetProdId = prod ? prod.production_id : (`PRD-${order.lead_id || order.order_id}`);

      // Execute order/lead closure, production closure, and editor assignment completion in parallel (eliminates redundant triple-writes)
      const closeTasks: Promise<any>[] = [];
      if (updateOrderStage) {
        closeTasks.push(updateOrderStage(order.order_id, 'Order Closed'));
      } else if (supabaseClient) {
        const timestamp = new Date().toISOString();
        const userName = currentUserName || 'Business Owner';
        closeTasks.push((async () => {
          const { error: errOrd } = await supabaseClient
            .from('orders')
            .update({ current_stage: 'Order Closed', updated_by: userName, updated_at: timestamp })
            .eq('order_id', order.order_id);
          if (errOrd) throw new Error("Orders update error: " + errOrd.message);
        })());
        const targetLeadId = order.lead_id || order.order_id;
        if (targetLeadId) {
          closeTasks.push((async () => {
            const { error: errLead } = await supabaseClient
              .from('leads')
              .update({ status: 'Order Closed', current_status: 'Order Closed', updated_by: userName, updated_at: timestamp })
              .eq('lead_id', targetLeadId);
            if (errLead) throw new Error("Leads update error: " + errLead.message);
          })());
        }
      }

      if (updateProduction) {
        closeTasks.push(
          updateProduction(targetProdId, {
            editing_status: 'Order Closed',
            production_status: 'Order Closed',
            current_status: 'Order Closed',
            remarks: `Final Approval granted & Order Closed by Business Owner (${currentUserName || 'Business Owner'}) on ${formatDateDDMMYY(new Date())}`
          } as any)
        );
      } else if (supabaseClient) {
        closeTasks.push((async () => {
          const { error: errProd } = await supabaseClient
            .from('production')
            .update({ editing_status: 'Order Closed', production_status: 'Order Closed', current_status: 'Order Closed' })
            .eq('production_id', targetProdId);
          if (errProd) console.warn("[handleApproveAndCloseOrder] production update warning:", errProd);
        })());
      }

      if (supabaseClient) {
        closeTasks.push((async () => {
          const { error: errEa } = await supabaseClient
            .from('editor_assignments')
            .update({ status: 'Completed' })
            .eq('production_id', targetProdId);
          if (errEa) console.warn("[handleApproveAndCloseOrder] editor_assignments update warning:", errEa);
        })());
      }

      await Promise.all(closeTasks);

      if (logActivity) {
        logActivity(
          `Order ${order.order_id} approved & closed by Business Owner (${currentUserName || 'Business Owner'}). Status updated to Order Closed.`,
          'Business Owner',
          order.order_id,
          'Business Owner Review',
          'Order Closed'
        );
      }

      setApprovalFeedback(`Order ${order.order_id} (${order.customer_name}) has been successfully approved and closed.`);
      setReviewModalOrder(null);
      setCalendarEventModal(null);
      setTimeout(() => setApprovalFeedback(null), 5000);

      // Trigger background sync without keeping modal or button waiting
      if (refreshData) {
        refreshData().catch(e => console.warn('[handleApproveAndCloseOrder] Background refresh error:', e));
      }
    } catch (err: any) {
      console.error("[handleApproveAndCloseOrder] Error approving order:", err);
      throw err;
    } finally {
      inFlightClosingOrderRef.current.delete(order.order_id);
    }
  };

  // Handle Reject Back to Production
  const handleRejectBackToProduction = async (order: Order) => {
    if (!order || !order.order_id) return;
    if (inFlightClosingOrderRef.current.has(order.order_id)) return;
    inFlightClosingOrderRef.current.add(order.order_id);

    try {
      const prod = production.find(p => p.tracking_id === order.lead_id || p.order_id === order.lead_id || p.tracking_id === order.order_id || p.order_id === order.order_id);
      const rejectTasks: Promise<any>[] = [];

      if (updateOrderStage) {
        rejectTasks.push(updateOrderStage(order.order_id, 'Production' as any));
      }
      if (prod && updateProduction) {
        rejectTasks.push(updateProduction(prod.production_id, {
          editing_status: 'Assigned Editor' as any,
          production_status: 'In Progress' as any,
          remarks: `Rejected back to Production by Business Owner (${currentUserName || 'Business Owner'}) on ${formatDateDDMMYY(new Date())}`
        }));
      }
      if (prod && supabaseClient) {
        rejectTasks.push(
          supabaseClient
            .from('editor_assignments')
            .update({ status: 'Assigned' })
            .eq('production_id', prod.production_id) as unknown as Promise<any>
        );
      }

      if (rejectTasks.length > 0) {
        await Promise.all(rejectTasks);
      }

      if (logActivity) {
        logActivity(
          `Order ${order.order_id} rejected and sent back to production by Business Owner.`,
          'Business Owner',
          order.order_id,
          'Business Owner Review',
          'Production'
        );
      }

      setApprovalFeedback(`Order ${order.order_id} has been rejected back to production.`);
      setReviewModalOrder(null);
      setCalendarEventModal(null);
      setTimeout(() => setApprovalFeedback(null), 5000);
    } finally {
      inFlightClosingOrderRef.current.delete(order.order_id);
    }
  };

  return (
    <div className="space-y-6 text-zinc-100 font-sans pb-12">
      
      {/* Toast / Notification Banner */}
      {approvalFeedback && (
        <div className="bg-emerald-950/80 border border-emerald-500/40 text-emerald-300 px-4 py-2.5 rounded-xl text-xs font-medium flex items-center gap-2 shadow-lg animate-in fade-in duration-300 mb-4">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
          <span>{approvalFeedback}</span>
        </div>
      )}

      {/* Business Owner Dashboard Header / User Info */}
      <div className="border-b border-zinc-900 pb-5">
        <DashboardGreetingHeader
          dashboardTitle="Business Owner Dashboard"
          userName={businessOwnerName}
          userMobile={loggedInBusinessOwnerMobile}
        />
      </div>

      {/* SECTION 1: BUSINESS OVERVIEW */}
      {currentSection === 'overview' && (
        <div className="space-y-6 animate-in fade-in duration-200">


          {/* Section Header & Date Filter */}
          <div className="bg-zinc-950/80 border border-zinc-850 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-xl">
            <div>
              <h2 className="text-sm font-black uppercase tracking-wider text-amber-400 font-mono flex items-center gap-2">
                <LayoutDashboard className="w-4 h-4" />
                <span>BUSINESS OVERVIEW</span>
              </h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                Key Performance Indicators across revenue, active projects, and pending approvals.
              </p>
            </div>

            {/* Active Filter Badge + Filter Toggle + Reset */}
            <div className="flex flex-wrap items-center gap-2">
              {hasActiveOverviewDateFilter && (
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs font-mono">
                  <CalendarIcon className="w-3.5 h-3.5 text-amber-400" />
                  <span>
                    {datePreset === 'this_month'
                      ? 'This Month'
                      : datePreset === 'last_month'
                      ? 'Last Month'
                      : datePreset === 'last_3_months'
                      ? 'Last 3 Months'
                      : datePreset === 'this_year'
                      ? 'This Year'
                      : datePreset === 'today'
                      ? 'Today'
                      : 'Custom'}:{' '}
                    {overviewNormalizedBounds.start ? formatDateDDMMYY(overviewNormalizedBounds.start) : 'Any'} –{' '}
                    {overviewNormalizedBounds.end ? formatDateDDMMYY(overviewNormalizedBounds.end) : 'Any'}
                  </span>
                  <button
                    type="button"
                    onClick={() => handlePresetChange('all')}
                    className="ml-0.5 hover:text-white cursor-pointer"
                    title="Clear date filter"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {hasActiveOverviewDateFilter && (
                <button
                  type="button"
                  onClick={() => handlePresetChange('all')}
                  className="flex items-center gap-1 px-2.5 py-1.5 bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 rounded-xl text-xs font-mono font-bold text-amber-400 hover:text-amber-300 transition-all cursor-pointer"
                  title="Reset Overview Date Filter"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
              )}

              <button
                onClick={() => setShowFilters(!showFilters)}
                className={`flex items-center gap-1.5 px-3 py-1.5 bg-zinc-900 hover:bg-zinc-850 border rounded-xl text-xs font-bold transition-all cursor-pointer ${
                  showFilters || hasActiveOverviewDateFilter ? 'border-amber-500/40 text-amber-400 bg-amber-500/5' : 'border-zinc-800 text-zinc-400'
                }`}
              >
                <Filter className="w-3.5 h-3.5" />
                <span>Filter</span>
              </button>
            </div>
          </div>

          {/* Collapsible Date Filter Bar */}
          {showFilters && (
            <div className="bg-zinc-950/40 border border-zinc-900 p-4 rounded-2xl flex flex-wrap items-center justify-between gap-3 animate-fade-in shadow-inner">
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex flex-wrap bg-zinc-900 p-1 rounded-xl border border-zinc-800 text-xs font-mono">
                  <button
                    onClick={() => handlePresetChange('this_month')}
                    className={`px-2.5 py-1 rounded-lg transition-all cursor-pointer ${datePreset === 'this_month' ? 'bg-amber-500 text-black font-bold' : 'text-zinc-400 hover:text-white'}`}
                  >
                    This Month
                  </button>
                  <button
                    onClick={() => handlePresetChange('last_month')}
                    className={`px-2.5 py-1 rounded-lg transition-all cursor-pointer ${datePreset === 'last_month' ? 'bg-amber-500 text-black font-bold' : 'text-zinc-400 hover:text-white'}`}
                  >
                    Last Month
                  </button>
                  <button
                    onClick={() => handlePresetChange('last_3_months')}
                    className={`px-2.5 py-1 rounded-lg transition-all cursor-pointer ${datePreset === 'last_3_months' ? 'bg-amber-500 text-black font-bold' : 'text-zinc-400 hover:text-white'}`}
                  >
                    Last 3 Months
                  </button>
                  <button
                    onClick={() => handlePresetChange('this_year')}
                    className={`px-2.5 py-1 rounded-lg transition-all cursor-pointer ${datePreset === 'this_year' ? 'bg-amber-500 text-black font-bold' : 'text-zinc-400 hover:text-white'}`}
                  >
                    This Year
                  </button>
                  <button
                    onClick={() => handlePresetChange('all')}
                    className={`px-2.5 py-1 rounded-lg transition-all cursor-pointer ${datePreset === 'all' ? 'bg-amber-500 text-black font-bold' : 'text-zinc-400 hover:text-white'}`}
                  >
                    All Time
                  </button>
                  <button
                    onClick={() => setDatePreset('custom')}
                    className={`px-2.5 py-1 rounded-lg transition-all cursor-pointer ${datePreset === 'custom' ? 'bg-amber-500 text-black font-bold' : 'text-zinc-400 hover:text-white'}`}
                  >
                    Custom
                  </button>
                </div>

                {datePreset === 'custom' && (
                  <div className="flex items-center gap-1.5 text-xs font-mono">
                    <div className="w-32">
                      <DateFilterInput
                        value={startDate}
                        onChange={(val) => {
                          setStartDate(val);
                          setDatePreset('custom');
                        }}
                        className="bg-zinc-900 border border-zinc-800 rounded-lg px-2.5 py-1 text-zinc-200 text-xs"
                      />
                    </div>
                    <span className="text-zinc-600">to</span>
                    <div className="w-32">
                      <DateFilterInput
                        value={endDate}
                        onChange={(val) => {
                          setEndDate(val);
                          setDatePreset('custom');
                        }}
                        className="bg-zinc-900 border border-zinc-800 rounded-lg px-2.5 py-1 text-zinc-200 text-xs"
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Active Date Range Display */}
              <div className="flex items-center gap-2">
                <div className="flex items-center gap-1.5 text-xs font-mono text-zinc-400 bg-zinc-900/60 border border-zinc-800/80 px-3 py-1.5 rounded-xl">
                  <CalendarIcon className="w-3.5 h-3.5 text-amber-400" />
                  <span className="text-zinc-500 font-bold uppercase text-[10px]">Active Range:</span>
                  <span className="text-zinc-200 font-bold">
                    {!hasActiveOverviewDateFilter
                      ? 'All Time'
                      : `${overviewNormalizedBounds.start ? formatDateDDMMYY(overviewNormalizedBounds.start) : 'Any'} – ${overviewNormalizedBounds.end ? formatDateDDMMYY(overviewNormalizedBounds.end) : 'Any'}`}
                  </span>
                </div>
                {hasActiveOverviewDateFilter && (
                  <button
                    type="button"
                    onClick={() => handlePresetChange('all')}
                    className="px-2.5 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-mono font-bold text-rose-400 hover:text-rose-300 cursor-pointer"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>
          )}

          {/* BUSINESS OVERVIEW 12 CARDS SECTION */}
          <div className="space-y-6">
            
            {/* SALES PERFORMANCE */}
            <div className="space-y-3">
              <h3 className="text-xs font-black font-mono tracking-wider text-amber-400 uppercase">Sales Performance</h3>
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                <CameraLensStatsCard
                  label="Total Leads"
                  val={boCardsData.salesTotalLeads.length}
                  theme="amber"
                  trendText="All Inquiries"
                  lensLabel="PRIME 24mm"
                  chartPoints={[10, 18, 14, 22, 19, 28, 25]}
                  onClick={() => setSelectedCard('sales_total_leads')}
                />
                <CameraLensStatsCard
                  label="Total Converted"
                  val={boCardsData.salesConverted.length}
                  theme="green"
                  trendText="Confirmed Deals"
                  lensLabel="PRIME 35mm"
                  chartPoints={[8, 12, 15, 20, 24, 30, 32]}
                  onClick={() => setSelectedCard('sales_total_converted')}
                />
                <CameraLensStatsCard
                  label="Total Leads Lost"
                  val={boCardsData.salesLost.length}
                  theme="red"
                  trendText="Closed / Lost"
                  lensLabel="TELE 85mm"
                  chartPoints={[5, 4, 6, 3, 5, 2, 4]}
                  onClick={() => setSelectedCard('sales_total_lost')}
                />
                <CameraLensStatsCard
                  label="Total Quotation Follow-up"
                  val={boCardsData.salesFollowup.length}
                  theme="gold"
                  trendText="In Negotiation"
                  lensLabel="CINE 50mm"
                  chartPoints={[12, 15, 11, 18, 14, 20, 17]}
                  onClick={() => setSelectedCard('sales_quotation_followup')}
                />
              </div>
            </div>

            {/* OPERATIONS PERFORMANCE */}
            <div className="space-y-3">
              <h3 className="text-xs font-black font-mono tracking-wider text-blue-400 uppercase">Operations Performance</h3>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
                <CameraLensStatsCard
                  label="New Project Arrived"
                  val={boCardsData.opsNewProjectArrived.length}
                  theme="cyan"
                  trendText="New"
                  subText="OPS MONITOR"
                  lensLabel="NEW PROJECT ARRIVED"
                  chartPoints={[5, 12, 8, 15, 10, 20, boCardsData.opsNewProjectArrived.length || 5]}
                  onClick={() => setSelectedCard('ops_new_project')}
                />
                <CameraLensStatsCard
                  label="Assigned Crew"
                  val={boCardsData.opsAssignedCrew.length}
                  theme="purple"
                  trendText="Rostered"
                  subText="OPS MONITOR"
                  lensLabel="ASSIGNED CREW"
                  chartPoints={[10, 18, 14, 25, 20, 31, boCardsData.opsAssignedCrew.length || 5]}
                  onClick={() => setSelectedCard('ops_assigned_crew')}
                />
                <CameraLensStatsCard
                  label="Event Started"
                  val={boCardsData.opsEventStarted.length}
                  theme="cyan"
                  trendText="Live On-Site"
                  subText="OPS MONITOR"
                  lensLabel="EVENT STARTED"
                  chartPoints={[5, 9, 7, 14, 11, 16, boCardsData.opsEventStarted.length || 5]}
                  onClick={() => setSelectedCard('ops_event_started')}
                />
                <CameraLensStatsCard
                  label="Event Ended"
                  val={boCardsData.opsEventEnded.length}
                  theme="purple"
                  trendText="Wrapped"
                  subText="OPS MONITOR"
                  lensLabel="EVENT ENDED"
                  chartPoints={[8, 15, 12, 20, 16, 25, boCardsData.opsEventEnded.length || 5]}
                  onClick={() => setSelectedCard('ops_event_ended')}
                />
                <CameraLensStatsCard
                  label="Footage Handover"
                  val={boCardsData.opsFootageHandover.length}
                  theme="red"
                  trendText="Drive Upload"
                  subText="OPS MONITOR"
                  lensLabel="FOOTAGE HANDOVER"
                  chartPoints={[2, 4, 1, 5, 3, 6, boCardsData.opsFootageHandover.length || 2]}
                  onClick={() => setSelectedCard('ops_footage_handover')}
                />
              </div>
            </div>

            {/* PRODUCTION OVERVIEW */}
            <div className="space-y-3">
              <h3 className="text-xs font-black font-mono tracking-wider text-pink-400 uppercase">Production Overview</h3>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
                <CameraLensStatsCard
                  label="New Project Received"
                  val={boCardsData.prodNewProjectReceived.length}
                  theme="blue"
                  trendText="Ready Ingest"
                  subText="AF focus"
                  lensLabel="AF-BLUE 50"
                  chartPoints={[4, 12, 8, 16, 12, 22, boCardsData.prodNewProjectReceived.length || 5]}
                  onClick={() => setSelectedCard('prod_new_project_received')}
                />
                <CameraLensStatsCard
                  label="Editing Started"
                  val={boCardsData.prodEditingStarted.length}
                  theme="purple"
                  trendText="Active Cutting"
                  subText="AF focus"
                  lensLabel="V-EDIT 35"
                  chartPoints={[15, 10, 19, 14, 22, 18, boCardsData.prodEditingStarted.length || 5]}
                  onClick={() => setSelectedCard('prod_editing_started')}
                />
                <CameraLensStatsCard
                  label="Customer Review"
                  val={boCardsData.prodCustomerReview.length}
                  theme="gold"
                  trendText="Client Feedback"
                  subText="AF focus"
                  lensLabel="QC-GOLD 24"
                  chartPoints={[5, 9, 7, 14, 11, 16, boCardsData.prodCustomerReview.length || 5]}
                  onClick={() => setSelectedCard('prod_customer_review')}
                />
                <CameraLensStatsCard
                  label="Editing Completed"
                  val={boCardsData.prodEditingCompleted.length}
                  theme="green"
                  trendText="Master Cuts"
                  subText="AF focus"
                  lensLabel="M-GREEN 85"
                  chartPoints={[8, 15, 12, 20, 16, 25, boCardsData.prodEditingCompleted.length || 5]}
                  onClick={() => setSelectedCard('prod_editing_completed')}
                />
                <CameraLensStatsCard
                  label="Project Overdue"
                  val={boCardsData.prodProjectOverdue.length}
                  theme="red"
                  trendText="Delayed Editing"
                  subText="AF focus"
                  lensLabel="OVERDUE"
                  chartPoints={[2, 4, 3, 6, 5, 8, boCardsData.prodProjectOverdue.length]}
                  onClick={() => setSelectedCard('prod_project_overdue')}
                />
              </div>
            </div>

          </div>

          {/* Quick Overview Summary Banner */}
          <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <h3 className="text-xs font-bold font-mono text-zinc-300 uppercase tracking-wider flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-amber-400" />
                <span>Executive Operations Status</span>
              </h3>
              <p className="text-xs text-zinc-400">
                {waitingApprovalOrders.length > 0 
                  ? `There are currently ${waitingApprovalOrders.length} projects waiting for your review and final closure.`
                  : 'All client-accepted projects have been reviewed and closed! No pending approvals at this time.'}
              </p>
            </div>

            {waitingApprovalOrders.length > 0 && (
              <button
                onClick={() => handleSectionSwitch('approval')}
                className="px-4 py-2 rounded-xl bg-amber-500 text-black font-black text-xs hover:bg-amber-400 transition-all flex items-center gap-2 shadow-lg cursor-pointer whitespace-nowrap"
              >
                <ShieldCheck className="w-4 h-4" />
                <span>Review Pending Orders ({waitingApprovalOrders.length})</span>
              </button>
            )}
          </div>

        </div>
      )}

      {/* SECTION 2: EVENT CALENDAR */}
      {currentSection === 'calendar' && (
        <div className="space-y-6 animate-in fade-in duration-200">
          
          {/* Calendar Component Wrapper */}
          <BusinessOwnerCalendarView 
            orders={orders}
            production={production}
            leads={leads}
            onSelectEvent={(eventData) => setCalendarEventModal(eventData)}
          />

        </div>
      )}

      {/* SECTION 3: ORDERS AWAITING FINAL APPROVAL / UNLOCK REQUESTS */}
      {currentSection === 'approval' && (
        <div className="space-y-6 animate-in fade-in duration-200">

          {/* QUOTATION UNLOCK REQUESTS */}
          {unlockRequests.length > 0 && (
            <div className="space-y-4 mb-8">
              <div className="bg-zinc-950/80 border border-zinc-850 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-xl">
                <div>
                  <h2 className="text-sm font-black uppercase tracking-wider text-amber-400 font-mono flex items-center gap-2">
                    <Ban className="w-4 h-4" />
                    <span>QUOTATION UNLOCK REQUESTS</span>
                  </h2>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    Sales staff requests to unlock quotations for editing.
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-xs font-mono text-zinc-400">Total Pending:</span>
                  <span className="px-2.5 py-1 rounded-lg bg-amber-500/20 text-amber-400 border border-amber-500/30 text-xs font-mono font-bold">
                    {unlockRequests.length} Requests
                  </span>
                </div>
              </div>

              <div className="bg-zinc-950 border border-zinc-850 rounded-2xl overflow-hidden shadow-2xl">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse min-w-max">
                    <thead>
                      <tr className="bg-zinc-900/80 border-b border-zinc-800 text-[11px] font-mono uppercase tracking-wider text-zinc-400">
                        <th className="py-3 px-4">Order ID</th>
                        <th className="py-3 px-4">Lead ID</th>
                        <th className="py-3 px-4">Customer Name</th>
                        <th className="py-3 px-4">Sales Staff</th>
                        <th className="py-3 px-4">Reason</th>
                        <th className="py-3 px-4">Request Date</th>
                        <th className="py-3 px-4">Status</th>
                        <th className="py-3 px-4 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-850">
                      {[...unlockRequests].sort((a, b) => compareRecordsByDate(a, b, 'latest')).map(request => {
                        const orderDetails = orders.find(o => o.order_id === request.order_id || o.lead_id === request.lead_id);
                        const leadDetails = leads.find(l => l.lead_id === request.lead_id || (request.order_id && l.lead_id === request.order_id));

                        const customerName = 
                          request.customer_name || 
                          leadDetails?.customer_name || 
                          orderDetails?.customer_name || 
                          (request.action_url ? (() => { try { return JSON.parse(request.action_url).customer_name; } catch(e) { return null; } })() : null) || 
                          '-';

                        const orderId = request.order_id || orderDetails?.order_id || '-';
                        const leadId = request.lead_id || leadDetails?.lead_id || '-';

                        const staffName = 
                          request.sales_staff_name || 
                          request.requested_by_name || 
                          leadDetails?.sales_person || 
                          orderDetails?.sales_person || 
                          (request.action_url ? (() => { try { return JSON.parse(request.action_url).sales_staff_name; } catch(e) { return null; } })() : null) || 
                          'Sales Staff';

                        const staffMobile = 
                          request.sales_staff_mobile || 
                          leadDetails?.sales_staff_mobile || 
                          leadDetails?.mobile || 
                          (request.action_url ? (() => { try { return JSON.parse(request.action_url).sales_staff_mobile; } catch(e) { return null; } })() : null) || 
                          '-';

                        const reqReason = request.reason || request.request_reason || request.title || 'Quotation unlock requested';
                        const reqStatus = request.status || request.request_status || 'Pending';
                        const reqDate = (request.requested_at || request.created_at) ? formatDateDDMMYY(request.requested_at || request.created_at) : '-';

                        return (
                          <tr key={request.request_id || request.order_id} className="hover:bg-zinc-900/50 transition-colors">
                            <td className="py-3 px-4 font-mono font-bold text-amber-400">{orderId}</td>
                            <td className="py-3 px-4 font-mono text-xs text-indigo-400 font-semibold">{leadId}</td>
                            <td className="py-3 px-4 text-zinc-100 font-bold text-sm">{customerName}</td>
                            <td className="py-3 px-4 text-zinc-300">
                              <div className="font-semibold text-zinc-200">{staffName}</div>
                              <div className="text-[10px] text-zinc-400 font-mono mt-0.5">{staffMobile}</div>
                            </td>
                            <td className="py-3 px-4 text-zinc-300">
                              <div className="font-medium text-amber-200/90">{reqReason}</div>
                              {request.custom_reason && <div className="text-[10px] text-zinc-400 mt-0.5">{request.custom_reason}</div>}
                            </td>
                            <td className="py-3 px-4 text-zinc-400 font-mono text-xs">{reqDate}</td>
                            <td className="py-3 px-4">
                              <span className="px-2 py-0.5 rounded text-[10px] font-mono uppercase bg-amber-500/10 text-amber-400 border border-amber-500/20 font-bold">
                                {reqStatus}
                              </span>
                            </td>
                            <td className="py-3 px-4 text-right">
                              <div className="flex items-center justify-end gap-1.5 flex-wrap">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setNoteModalOrder({
                                      lead_id: leadId !== '-' ? leadId : orderId,
                                      order_id: orderId !== '-' ? orderId : undefined,
                                      customer_name: customerName
                                    });
                                  }}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 border border-amber-500/30 text-xs font-mono font-bold transition-all cursor-pointer shadow-sm"
                                  title="View Notes & Add Note"
                                >
                                  <FileText className="w-3.5 h-3.5" />
                                  <span>View / Add Note</span>
                                </button>
                                <button
                                  onClick={() => setUnlockRequestModal({
                                    ...request,
                                    customer_name: customerName,
                                    lead_id: leadId,
                                    order_id: orderId,
                                    sales_staff_name: staffName,
                                    sales_staff_mobile: staffMobile,
                                    reason: reqReason
                                  })}
                                  className="px-3 py-1.5 bg-amber-600 hover:bg-amber-500 text-white rounded shadow text-xs font-bold transition-colors cursor-pointer"
                                >
                                  Review
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
          
          {/* SECTION 3: ORDERS AWAITING FINAL APPROVAL */}
          {waitingApprovalOrders.length > 0 && (
            <div className="space-y-4">
              <div className="bg-zinc-950/80 border border-zinc-850 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-xl">
                <div>
                  <h2 className="text-sm font-black uppercase tracking-wider text-emerald-400 font-mono flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4" />
                    <span>ORDERS AWAITING FINAL APPROVAL</span>
                  </h2>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    Projects with Client Acceptance status waiting for final Business Owner approval and closure.
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-xs font-mono text-zinc-400">Total Pending:</span>
                  <span className="px-2.5 py-1 rounded-lg bg-amber-500/20 text-amber-400 border border-amber-500/30 text-xs font-mono font-bold">
                    {waitingApprovalOrders.length} Projects
                  </span>
                </div>
              </div>

              {/* Waiting Approval Table */}
              <div className="bg-zinc-950 border border-zinc-850 rounded-2xl overflow-hidden shadow-2xl">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse min-w-max">
                    <thead>
                      <tr className="bg-zinc-900/80 border-b border-zinc-800 text-[11px] font-mono uppercase tracking-wider text-zinc-400">
                        <th className="py-3 px-4">Order ID</th>
                        <th className="py-3 px-4">Customer Name</th>
                        <th className="py-3 px-4">Event Name</th>
                        <th className="py-3 px-4">Assigned Staff</th>
                        <th className="py-3 px-4">Payment Status</th>
                        <th className="py-3 px-4">Outstanding Balance</th>
                        <th className="py-3 px-4">Status</th>
                        <th className="py-3 px-4">Final Image</th>
                        <th className="py-3 px-4 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-850">
                      {waitingApprovalOrders.map(order => {
                        const prod = production.find(p => p.tracking_id === order.lead_id || p.order_id === order.lead_id || p.tracking_id === order.order_id || p.order_id === order.order_id || p.production_id === order.order_id || p.production_id === order.lead_id);
                        const pay = payments.find(p => p.order_id === order.order_id || p.lead_id === order.lead_id);
                        const lead = leads.find(l => l.lead_id === order.lead_id || l.lead_id === order.order_id);
                        
                        const { finalQuotation: totalQuotation, remaining: balanceDue, payStatus } = getOrderRemainingPendingAmount(
                          order,
                          orders,
                          leads,
                          payments,
                          paymentHistory
                        );
                        const customerMobile = order.customer_phone || order.mobile || lead?.phone || lead?.mobile || pay?.customer_phone || 'N/A';
                        const finalImgMeta = resolveFinalImageForProject(order, prod, lead);

                        return (
                          <tr key={order.order_id} className="hover:bg-zinc-900/50 transition-colors">
                            <td className="py-3.5 px-4 font-mono font-bold text-amber-400">
                              {order.order_id}
                            </td>
                            <td className="py-3.5 px-4 font-bold text-zinc-200">
                              <div>{order.customer_name}</div>
                              {customerMobile !== 'N/A' && (
                                <div className="text-[10px] text-zinc-400 font-mono font-normal">{customerMobile}</div>
                              )}
                            </td>
                            <td className="py-3.5 px-4 text-zinc-300">
                              <div className="font-semibold text-zinc-200">{order.custom_event_name || order.event_type || 'Photography & Videography'}</div>
                              {order.event_date && (
                                <div className="text-[10px] text-zinc-400 font-mono">{formatDateDDMMYY(order.event_date)}</div>
                              )}
                            </td>
                            <td className="py-3.5 px-4 font-sans">
                              <AssignedStaffDropdown orderId={order.order_id} leadId={order.lead_id} order={order} lead={lead} productionItem={prod} />
                            </td>
                            <td className="py-3.5 px-4">
                              <span className={`px-2 py-0.5 rounded-md text-[10px] font-mono font-bold border ${
                                payStatus === 'Fully Paid'
                                  ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                                  : payStatus === 'Partially Paid'
                                  ? 'bg-amber-500/10 text-amber-400 border-amber-500/30'
                                  : 'bg-rose-500/10 text-rose-400 border-rose-500/30'
                              }`}>
                                {payStatus}
                              </span>
                            </td>
                            <td className="py-3.5 px-4 font-mono font-bold text-zinc-200">
                              <div className={balanceDue <= 0 ? 'text-emerald-400' : 'text-rose-400'}>{formatINR(balanceDue)}</div>
                              <div className="text-[10px] text-zinc-400 font-mono">Quotation: {formatINR(totalQuotation)}</div>
                            </td>
                            <td className="py-3.5 px-4">
                              <span className="px-2.5 py-1 rounded-lg bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-mono text-[10px] font-bold">
                                {prod?.editing_status || order.current_stage || 'Client Acceptance'}
                              </span>
                            </td>
                            <td className="py-3.5 px-4">
                              {finalImgMeta.url ? (
                                <button
                                  type="button"
                                  onClick={() => setFinalImageLightbox({
                                    url: finalImgMeta.url!,
                                    customerName: finalImgMeta.customerName,
                                    projectId: finalImgMeta.projectId,
                                    eventName: finalImgMeta.eventName,
                                    fileName: finalImgMeta.fileName,
                                    uploadedAt: finalImgMeta.uploadedAt
                                  })}
                                  className="inline-flex items-center gap-2 p-1 pr-2.5 rounded-xl bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 transition-all cursor-pointer group"
                                  title="Click to view Final Image clearly"
                                >
                                  <img
                                    src={finalImgMeta.url}
                                    alt={`Final Image - ${order.customer_name}`}
                                    referrerPolicy="no-referrer"
                                    className="w-11 h-8 rounded-lg object-cover border border-zinc-800 shrink-0 group-hover:scale-105 transition-transform"
                                  />
                                  <span className="text-[11px] font-mono font-bold text-emerald-300 flex items-center gap-1">
                                    <Eye className="w-3.5 h-3.5" />
                                    <span>View</span>
                                  </span>
                                </button>
                              ) : (
                                <span className="inline-flex items-center px-2.5 py-1 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-400 font-mono text-[10px] font-semibold">
                                  Not Uploaded
                                </span>
                              )}
                            </td>
                            <td className="py-3.5 px-4 text-right">
                              <div className="flex items-center justify-end gap-2 flex-wrap">
                                <button
                                  type="button"
                                  onClick={() => setSelectedHistoryOrder(order)}
                                  className="px-3 py-1.5 rounded-xl bg-blue-500/10 hover:bg-blue-500/20 text-blue-400 border border-blue-500/30 text-xs font-mono font-bold transition-all cursor-pointer flex items-center gap-1.5"
                                  title="View Project History & Timeline"
                                >
                                  <History className="w-3.5 h-3.5" />
                                  <span>History</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setNoteModalOrder({
                                      lead_id: order.lead_id || order.order_id,
                                      order_id: order.order_id,
                                      customer_name: order.customer_name || 'Customer'
                                    });
                                  }}
                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 border border-amber-500/30 text-xs font-mono font-bold transition-all cursor-pointer shadow-sm"
                                  title="View Notes & Add Note"
                                >
                                  <FileText className="w-3.5 h-3.5" />
                                  <span>View / Add Note</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setReviewModalOrder(order)}
                                  className="px-3.5 py-1.5 rounded-xl bg-amber-500 text-black font-black hover:bg-amber-400 transition-all cursor-pointer text-xs flex items-center gap-1.5 shadow-md"
                                >
                                  <ShieldCheck className="w-3.5 h-3.5" />
                                  <span>Review</span>
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* Fallback empty state when both unlock requests and waiting approval orders are 0 */}
          {unlockRequests.length === 0 && waitingApprovalOrders.length === 0 && (
            <div className="bg-zinc-950 border border-zinc-850 rounded-2xl p-12 text-center space-y-3 shadow-xl">
              <div className="w-12 h-12 rounded-full bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-6 h-6" />
              </div>
              <h3 className="text-sm font-bold text-white">No Pending Approvals or Requests</h3>
              <p className="text-xs text-zinc-400 max-w-md mx-auto">
                There are currently no quotation unlock requests from sales staff or orders awaiting final Business Owner approval.
              </p>
            </div>
          )}

        </div>
      )}

      {/* SECTION 4: REVENUE & PAYMENT SUMMARY */}
      {currentSection === 'summary' && (
        <RevenuePaymentSummarySection 
          orders={orders}
          payments={payments}
          leads={leads}
          production={production}
        />
      )}

      {/* SECTION 5: STAFF PERFORMANCE */}
      {currentSection === 'staff_performance' && (
        <OwnerStaffPerformanceReport />
      )}

      {/* SECTION: LEADS REPORT */}
      {currentSection === 'leads_report' && (
        <LeadsReportSection leads={leads} onOpenNoteModal={setNoteModalOrder} />
      )}

      {/* SECTION 6: PASSWORD RESET */}
      {currentSection === 'password_reset' && (
        <OwnerPasswordResetModule />
      )}

      {/* CARD DETAIL POPUP/MODAL */}
      <BusinessOwnerCardDetailModal
        isOpen={selectedCard !== null}
        onClose={() => setSelectedCard(null)}
        title={modalTitleAndMeta.title}
        subtitle={startDate && endDate ? `${formatReportDate(startDate)} – ${formatReportDate(endDate)}` : ''}
        accentColor={modalTitleAndMeta.accentColor}
        data={modalData}
        columns={modalColumns}
        totalLabel={modalTitleAndMeta.totalLabel}
        totalValue={modalTitleAndMeta.totalValue}
        filterDescription={modalTitleAndMeta.filterDescription}
        cardType={selectedCard || undefined}
      />

      {/* REVIEW & CLOSE MODAL */}
      {reviewModalOrder && (
        <ReviewAndCloseModal 
          order={reviewModalOrder}
          leads={leads}
          production={production}
          payments={payments}
          currentRole={currentRole}
          onClose={() => setReviewModalOrder(null)}
          onApprove={() => handleApproveAndCloseOrder(reviewModalOrder)}
          onReject={() => handleRejectBackToProduction(reviewModalOrder)}
        />
      )}

      {/* UNLOCK REQUEST REVIEW MODAL */}
      {unlockRequestModal && (
        <UnlockRequestReviewModal 
          unlockRequestModal={unlockRequestModal}
          onClose={() => setUnlockRequestModal(null)}
          onReject={(item) => handleRejectUnlock(item)}
          onApprove={(item) => handleApproveUnlock(item)}
        />
      )}

      {/* CALENDAR EVENT DETAIL MODAL */}
      {calendarEventModal && (
        <CalendarEventDetailModal 
          event={calendarEventModal}
          onClose={() => setCalendarEventModal(null)}
          onReviewAndClose={(orderObj) => {
            setCalendarEventModal(null);
            setReviewModalOrder(orderObj);
          }}
        />
      )}

      {/* UNIFIED ORDER HISTORY & TIMELINE AUDIT MODAL */}
      <OrderHistoryModal
        isOpen={selectedHistoryOrder !== null}
        onClose={() => setSelectedHistoryOrder(null)}
        order={selectedHistoryOrder}
      />

      {/* VIEW / ADD NOTE MODAL */}
      {noteModalOrder && (
        <AddNoteModal
          isOpen={noteModalOrder !== null}
          onClose={() => setNoteModalOrder(null)}
          leadId={noteModalOrder.lead_id || noteModalOrder.order_id}
          orderId={noteModalOrder.order_id}
          customerName={noteModalOrder.customer_name || 'Customer'}
        />
      )}

      {/* FINAL IMAGE FULLSCREEN LIGHTBOX MODAL */}
      {finalImageLightbox && typeof document !== 'undefined' && createPortal(
        <div
          className="fixed inset-0 bg-black/95 backdrop-blur-md z-[350] flex flex-col items-center justify-center p-3 sm:p-6"
          onClick={() => setFinalImageLightbox(null)}
        >
          <div
            className="w-full max-w-4xl bg-zinc-950 border border-zinc-800 rounded-2xl overflow-hidden shadow-2xl flex flex-col max-h-[92vh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-zinc-800 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-mono font-bold uppercase tracking-wider text-emerald-400 flex items-center gap-1.5">
                  <ImageIcon className="w-3.5 h-3.5 shrink-0" />
                  <span>Final Delivered Image — Visual Proof</span>
                </div>
                <div className="text-[11px] text-zinc-400 font-mono truncate mt-0.5">
                  {finalImageLightbox.customerName} • {finalImageLightbox.projectId} • {finalImageLightbox.eventName}
                  {finalImageLightbox.fileName ? ` • ${finalImageLightbox.fileName}` : ''}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <a
                  href={finalImageLightbox.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-100 text-xs font-mono flex items-center gap-1.5"
                >
                  <ExternalLink className="w-3.5 h-3.5 text-sky-400" />
                  <span className="hidden sm:inline">Open Original</span>
                </a>
                <button
                  type="button"
                  onClick={() => setFinalImageLightbox(null)}
                  className="p-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-400 hover:text-white cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-auto p-3 sm:p-4 bg-black flex items-center justify-center">
              <img
                src={finalImageLightbox.url}
                alt={`Final Delivered Image - ${finalImageLightbox.customerName}`}
                referrerPolicy="no-referrer"
                className="max-w-full max-h-[75vh] object-contain rounded-lg"
              />
            </div>
          </div>
        </div>,
        document.body
      )}

    </div>
  );
};

/* ============================================================================
   CALENDAR COMPONENT FOR SECTION 2
   ============================================================================ */
interface BusinessOwnerCalendarViewProps {
  orders: Order[];
  production: Production[];
  leads: any[];
  onSelectEvent: (eventData: any) => void;
}

const BusinessOwnerCalendarView: React.FC<BusinessOwnerCalendarViewProps> = ({
  orders,
  production,
  leads,
  onSelectEvent
}) => {
  const { globalDateRange } = useRole();
  const [currentDate, setCurrentDate] = useState<Date>(new Date());

  // Helper to normalize any date input format to standard YYYY-MM-DD without timezone shifts
  const normalizeToYYYYMMDD = useCallback((dateVal: any): string | null => {
    if (!dateVal) return null;
    if (dateVal instanceof Date) {
      if (isNaN(dateVal.getTime())) return null;
      const y = dateVal.getFullYear();
      const m = String(dateVal.getMonth() + 1).padStart(2, '0');
      const d = String(dateVal.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
    
    let str = String(dateVal).trim();
    if (!str || str === 'undefined' || str === 'null' || str === '—' || str === 'N/A' || str === 'TBD') return null;

    if (str.includes('T')) {
      str = str.split('T')[0];
    }
    str = str.split(/\s+/)[0];

    // Standardize separators (/ and . to -)
    str = str.replace(/[\/\.]/g, '-');

    if (str.includes('-')) {
      const parts = str.split('-');
      if (parts.length === 3) {
        if (parts[0].length === 4) {
          // YYYY-MM-DD
          return `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
        } else if (parts[2].length === 4) {
          // DD-MM-YYYY
          return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
        }
      }
    }
    try {
      const dObj = new Date(str);
      if (!isNaN(dObj.getTime())) {
        const y = dObj.getFullYear();
        const m = String(dObj.getMonth() + 1).padStart(2, '0');
        const d = String(dObj.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
      }
    } catch (e) {}
    return null;
  }, []);

  // Filter state (Hidden by default)
  const [isFilterOpen, setIsFilterOpen] = useState(false);
  const [activeFilters, setActiveFilters] = useState({
    eventDates: true,
    deliveryDates: true,
    clientAcceptance: true,
    waitingApproval: true,
  });
  const [draftFilters, setDraftFilters] = useState({
    eventDates: true,
    deliveryDates: true,
    clientAcceptance: true,
    waitingApproval: true,
  });

  const filterDropdownRef = useRef<HTMLDivElement>(null);

  // Close filter dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Node && filterDropdownRef.current && !filterDropdownRef.current.contains(target)) {
        setIsFilterOpen(false);
      }
    };
    if (isFilterOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isFilterOpen]);

  const [selectedYear, setSelectedYear] = useState<number>(new Date().getFullYear());
  const [selectedMonth, setSelectedMonth] = useState<number>(new Date().getMonth());

  const year = selectedYear;
  const month = selectedMonth;

  const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];

  // Navigate Months
  const prevMonth = () => {
    if (month === 0) {
      setSelectedYear(year - 1);
      setSelectedMonth(11);
    } else {
      setSelectedMonth(month - 1);
    }
  };
  const nextMonth = () => {
    if (month === 11) {
      setSelectedYear(year + 1);
      setSelectedMonth(0);
    } else {
      setSelectedMonth(month + 1);
    }
  };
  const todayMonth = () => {
    setSelectedYear(new Date().getFullYear());
    setSelectedMonth(new Date().getMonth());
  };

  // Filter actions
  const handleApplyFilters = () => {
    setActiveFilters(draftFilters);
    setIsFilterOpen(false);
  };

  const handleResetFilters = () => {
    const allEnabled = {
      eventDates: true,
      deliveryDates: true,
      clientAcceptance: true,
      waitingApproval: true,
    };
    setDraftFilters(allEnabled);
    setActiveFilters(allEnabled);
  };

  // Generate Days Grid
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const firstDayIndex = new Date(year, month, 1).getDay();

  // Combine events from orders & production filtered by activeFilters
  const eventsByDate = useMemo(() => {
    const map: Record<string, any[]> = {};

    // Build unified collection of orders and leads
    const combinedMap = new Map<string, { order?: Order; lead?: any }>();
    (leads || []).forEach(l => {
      if (!l) return;
      const key = l.lead_id || (l as any).order_id;
      if (key) combinedMap.set(key, { lead: l });
    });
    (orders || []).forEach(o => {
      if (!o) return;
      const key = o.lead_id || o.order_id;
      if (key && combinedMap.has(key)) {
        combinedMap.get(key)!.order = o;
      } else if (o.order_id && combinedMap.has(o.order_id)) {
        combinedMap.get(o.order_id)!.order = o;
      } else {
        combinedMap.set(o.order_id || o.lead_id, { order: o });
      }
    });

    combinedMap.forEach(({ order, lead: matchedLead }) => {
      const lead = matchedLead || (leads ? leads.find(l => (order && (l.lead_id === order.lead_id || l.lead_id === order.order_id || (l.order_id && l.order_id === order.order_id)))) : undefined);
      const orderId = order?.order_id || lead?.order_id || lead?.lead_id;
      const leadId = lead?.lead_id || order?.lead_id || orderId;

      const prod = production?.find(p => 
        p.tracking_id === leadId || 
        p.order_id === leadId || 
        p.tracking_id === orderId || 
        (p as any).order_id === orderId ||
        (p.production_id && (p.production_id === lead?.production_id || p.production_id === (lead as any)?.prod_id))
      );

      const rawLeadEvents = lead?.events && Array.isArray(lead.events) && lead.events.length > 0 ? lead.events : [];
      const deserialized = (!rawLeadEvents || rawLeadEvents.length === 0) && (lead?.notes_special_customizations || order?.notes_special_customizations)
        ? deserializeLeadEvents(lead?.notes_special_customizations || order?.notes_special_customizations).events
        : [];
      const combinedEvents = rawLeadEvents.length > 0 ? rawLeadEvents : (deserialized.length > 0 ? deserialized : []);
      const eventsToMap = combinedEvents.length > 0 ? combinedEvents : [{
        id: `event-${orderId}`,
        event_date: order?.event_date || lead?.event_date || '',
        event_name: order?.custom_event_name || order?.event_type || lead?.custom_event_name || lead?.event_type || 'Event Shoot',
        event_type: order?.event_type || lead?.event_type || 'Shoot',
        event_location: order?.event_location || lead?.event_location || 'Studio',
        target_delivery_date: (order as any)?.target_delivery_date || lead?.delivery_target_date || ''
      }];

      const currentStage = (order?.current_stage || prod?.editing_status || prod?.production_status || lead?.status || lead?.current_status || 'Event Scheduled').trim();

      const isWaitingApproval = [
        'Client Acceptance',
        'Business Owner Review',
        'Customer Review',
        'Editing Complete',
        'Final Approval'
      ].some(st => st.toLowerCase() === currentStage.toLowerCase());

      const isClientAcceptance = [
        'Client Acceptance',
        'Final Approval',
        'Approved'
      ].some(st => st.toLowerCase() === currentStage.toLowerCase());

      const baseTargetedDate = normalizeToYYYYMMDD(
        prod?.target_delivery_date ||
        prod?.expected_delivery_date ||
        prod?.delivery_date ||
        order?.delivery_target_date ||
        (order as any)?.target_delivery_date ||
        (order as any)?.expected_delivery_date ||
        lead?.delivery_target_date ||
        (lead as any)?.target_delivery_date ||
        (lead as any)?.expected_delivery_date ||
        ''
      );

      eventsToMap.forEach((ev: any, idx: number) => {
        const evTargetedDate = normalizeToYYYYMMDD(
          ev.target_delivery_date ||
          ev.targeted_date ||
          ev.delivery_target_date ||
          ev.target_date ||
          baseTargetedDate
        );

        const evSavedEventDate = normalizeToYYYYMMDD(
          ev.event_date ||
          ev.event_start_date ||
          order?.event_date ||
          lead?.event_date ||
          ''
        );

        const customerName = order?.customer_name || lead?.customer_name || 'Customer';
        const eventName = ev.event_name || ev.event_type || order?.custom_event_name || order?.event_type || lead?.custom_event_name || lead?.event_type || 'Event';
        const location = ev.event_location || order?.event_location || lead?.event_location || 'Studio';

        // 1. Placement on exact saved Event Date
        if (evSavedEventDate) {
          let evTypeCategory = 'event_date';
          let evBadgeColor = 'bg-blue-500/20 text-blue-300 border-blue-500/30';
          if (isWaitingApproval) {
            evTypeCategory = 'waiting_approval';
            evBadgeColor = 'bg-amber-500/20 text-amber-300 border-amber-500/40 animate-pulse';
          } else if (isClientAcceptance) {
            evTypeCategory = 'client_acceptance';
            evBadgeColor = 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30';
          }

          const shouldShowEventDate =
            (evTypeCategory === 'event_date' && activeFilters.eventDates) ||
            (evTypeCategory === 'client_acceptance' && activeFilters.clientAcceptance) ||
            (evTypeCategory === 'waiting_approval' && activeFilters.waitingApproval);

          if (shouldShowEventDate) {
            if (!map[evSavedEventDate]) map[evSavedEventDate] = [];
            map[evSavedEventDate].push({
              id: `event-${orderId}-${ev.id || idx}`,
              type: evTypeCategory,
              badgeColor: evBadgeColor,
              title: `${customerName} - ${eventName}`,
              customerName,
              orderId,
              eventName,
              currentStatus: currentStage,
              eventDate: evSavedEventDate,
              targetDeliveryDate: evTargetedDate || '',
              location,
              rawOrder: order || lead,
              rawProd: prod,
              rawLead: lead
            });
          }
        }

        // 2. Placement on exact Targeted Date (Delivery Date)
        if (evTargetedDate && activeFilters.deliveryDates) {
          if (!map[evTargetedDate]) map[evTargetedDate] = [];
          map[evTargetedDate].push({
            id: `target-delivery-${orderId}-${ev.id || idx}`,
            type: 'delivery_date',
            badgeColor: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30',
            title: `Target Delivery: ${customerName} - ${eventName}`,
            customerName,
            orderId,
            eventName: `Target Delivery: ${eventName}`,
            currentStatus: currentStage,
            eventDate: evSavedEventDate || evTargetedDate,
            targetDeliveryDate: evTargetedDate,
            location,
            rawOrder: order || lead,
            rawProd: prod,
            rawLead: lead
          });
        }
      });
    });

    return map;
  }, [orders, leads, production, activeFilters, normalizeToYYYYMMDD]);

  return (
    <div className="bg-zinc-950 border border-zinc-850 rounded-2xl p-4 sm:p-5 shadow-2xl space-y-4">
      
      {/* Calendar Header Navigation & Filters */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-4 pb-3 border-b border-zinc-850">
        <div className="flex items-center gap-2">
          <select
            value={month}
            onChange={(e) => setSelectedMonth(Number(e.target.value))}
            className="bg-zinc-900 border border-zinc-800 text-white text-xs font-mono rounded-lg px-2 py-1 focus:outline-none focus:border-purple-500"
          >
            {monthNames.map((name, index) => (
              <option key={name} value={index}>
                {name}
              </option>
            ))}
          </select>
          <select
            value={year}
            onChange={(e) => setSelectedYear(Number(e.target.value))}
            className="bg-zinc-900 border border-zinc-800 text-white text-xs font-mono rounded-lg px-2 py-1 focus:outline-none focus:border-purple-500"
          >
            {Array.from({ length: 5 }, (_, i) => year - 2 + i).map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
          <button
            onClick={todayMonth}
            className="px-2.5 py-1 rounded-lg bg-zinc-900 border border-zinc-800 text-xs text-zinc-300 font-mono hover:bg-zinc-850 cursor-pointer transition-colors"
          >
            Today
          </button>
        </div>

        <div className="flex items-center gap-2">
          {/* Calendar Filter Dropdown Container */}
          <div className="relative" ref={filterDropdownRef}>
            <button
              onClick={() => setIsFilterOpen(!isFilterOpen)}
              className={`flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-mono font-bold transition-all cursor-pointer ${
                isFilterOpen
                  ? 'bg-purple-500/20 text-purple-300 border-purple-500/50 shadow-lg'
                  : 'bg-zinc-900 border-zinc-800 text-zinc-300 hover:bg-zinc-850 hover:border-zinc-700'
              }`}
            >
              <Filter className="w-3.5 h-3.5 text-purple-400" />
              <span>Filters</span>
              {isFilterOpen ? (
                <ChevronUp className="w-3.5 h-3.5 text-purple-400" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5 text-zinc-400" />
              )}
            </button>

            {/* Filter Panel Dropdown */}
            {isFilterOpen && (
              <div className="absolute top-full right-0 mt-2 w-64 max-w-[calc(100vw-2rem)] bg-zinc-950 border border-zinc-800 rounded-xl shadow-2xl p-4 z-50 font-mono text-xs space-y-3.5 animate-in fade-in zoom-in-95 duration-150">
                <div className="flex items-center justify-between pb-2 border-b border-zinc-850">
                  <span className="font-bold text-zinc-200 uppercase text-[11px] tracking-wider flex items-center gap-1.5">
                    <Filter className="w-3 h-3 text-purple-400" />
                    Filter Options
                  </span>
                  {(!draftFilters.eventDates || !draftFilters.deliveryDates || !draftFilters.clientAcceptance || !draftFilters.waitingApproval) && (
                    <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 font-bold">
                      Modified
                    </span>
                  )}
                </div>

                <div className="space-y-2">
                  <label className="flex items-center gap-2.5 text-zinc-300 hover:text-white cursor-pointer select-none py-1.5 px-2 rounded-lg hover:bg-zinc-900 transition-colors">
                    <input
                      type="checkbox"
                      checked={draftFilters.eventDates}
                      onChange={(e) => setDraftFilters(prev => ({ ...prev, eventDates: e.target.checked }))}
                      className="w-4 h-4 rounded border-zinc-700 bg-zinc-900 text-blue-500 focus:ring-0 focus:ring-offset-0 cursor-pointer accent-blue-500"
                    />
                    <span className="w-2.5 h-2.5 rounded-full bg-blue-500 shrink-0" />
                    <span className="text-xs font-medium">Event Dates</span>
                  </label>

                  <label className="flex items-center gap-2.5 text-zinc-300 hover:text-white cursor-pointer select-none py-1.5 px-2 rounded-lg hover:bg-zinc-900 transition-colors">
                    <input
                      type="checkbox"
                      checked={draftFilters.deliveryDates}
                      onChange={(e) => setDraftFilters(prev => ({ ...prev, deliveryDates: e.target.checked }))}
                      className="w-4 h-4 rounded border-zinc-700 bg-zinc-900 text-indigo-500 focus:ring-0 focus:ring-offset-0 cursor-pointer accent-indigo-500"
                    />
                    <span className="w-2.5 h-2.5 rounded-full bg-indigo-500 shrink-0" />
                    <span className="text-xs font-medium">Delivery Dates</span>
                  </label>

                  <label className="flex items-center gap-2.5 text-zinc-300 hover:text-white cursor-pointer select-none py-1.5 px-2 rounded-lg hover:bg-zinc-900 transition-colors">
                    <input
                      type="checkbox"
                      checked={draftFilters.clientAcceptance}
                      onChange={(e) => setDraftFilters(prev => ({ ...prev, clientAcceptance: e.target.checked }))}
                      className="w-4 h-4 rounded border-zinc-700 bg-zinc-900 text-emerald-500 focus:ring-0 focus:ring-offset-0 cursor-pointer accent-emerald-500"
                    />
                    <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 shrink-0" />
                    <span className="text-xs font-medium">Client Acceptance</span>
                  </label>

                  <label className="flex items-center gap-2.5 text-zinc-300 hover:text-white cursor-pointer select-none py-1.5 px-2 rounded-lg hover:bg-zinc-900 transition-colors">
                    <input
                      type="checkbox"
                      checked={draftFilters.waitingApproval}
                      onChange={(e) => setDraftFilters(prev => ({ ...prev, waitingApproval: e.target.checked }))}
                      className="w-4 h-4 rounded border-zinc-700 bg-zinc-900 text-amber-500 focus:ring-0 focus:ring-offset-0 cursor-pointer accent-amber-500"
                    />
                    <span className="w-2.5 h-2.5 rounded-full bg-amber-500 shrink-0" />
                    <span className="text-xs font-medium">Waiting Approval</span>
                  </label>
                </div>

                <div className="flex items-center justify-between gap-2 pt-2.5 border-t border-zinc-850">
                  <button
                    onClick={handleResetFilters}
                    className="px-2.5 py-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-white hover:bg-zinc-850 text-xs font-mono cursor-pointer transition-colors"
                  >
                    Reset
                  </button>
                  <button
                    onClick={handleApplyFilters}
                    className="px-3.5 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-xs font-mono font-bold cursor-pointer transition-colors shadow-sm"
                  >
                    Apply Filters
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Weekday Labels */}
      <div className="grid grid-cols-7 gap-1 text-center font-mono text-[11px] font-bold text-zinc-400 uppercase py-1">
        <div>Sun</div>
        <div>Mon</div>
        <div>Tue</div>
        <div>Wed</div>
        <div>Thu</div>
        <div>Fri</div>
        <div>Sat</div>
      </div>

      {/* Calendar Days Grid */}
      <div className="grid grid-cols-7 gap-1 sm:gap-2">
        {/* Empty Leading Days */}
        {Array.from({ length: firstDayIndex }).map((_, i) => (
          <div key={`empty-${i}`} className="h-[88px] sm:h-[108px] min-h-[88px] sm:min-h-[108px] max-h-[88px] sm:max-h-[108px] p-1 bg-zinc-900/20 rounded-xl border border-zinc-900/50 opacity-30" />
        ))}

        {/* Days of Month */}
        {Array.from({ length: daysInMonth }).map((_, i) => {
          const dayNum = i + 1;
          const monthStr = String(month + 1).padStart(2, '0');
          const dayStr = String(dayNum).padStart(2, '0');
          const fullDateStr = `${year}-${monthStr}-${dayStr}`;

          const isToday = fullDateStr === new Date().toISOString().split('T')[0];
          const dayEvents = eventsByDate[fullDateStr] || [];

          return (
            <div
              key={fullDateStr}
              onClick={() => {
                if (dayEvents.length > 0) {
                  onSelectEvent({ date: fullDateStr, events: dayEvents });
                }
              }}
              className={`h-[88px] sm:h-[108px] min-h-[88px] sm:min-h-[108px] max-h-[88px] sm:max-h-[108px] p-1 sm:p-1.5 rounded-xl border flex flex-col justify-start transition-all overflow-hidden relative ${
                dayEvents.length > 0 ? 'cursor-pointer hover:border-zinc-700' : ''
              } ${
                isToday
                  ? 'bg-amber-500/10 border-amber-500/50 shadow-md'
                  : 'bg-zinc-900/40 border-zinc-850 hover:bg-zinc-900/80'
              }`}
            >
              <div className="w-full flex items-center justify-between shrink-0">
                <span className={`text-xs font-mono font-bold ${isToday ? 'text-amber-400 font-black' : 'text-zinc-400'}`}>
                  {dayNum}
                </span>
                {dayEvents.length > 1 && (
                  <span className="text-[8px] font-mono font-bold px-1 rounded bg-zinc-800 text-zinc-400 hidden sm:inline-block">
                    {dayEvents.length}
                  </span>
                )}
              </div>

              {/* Event Cards inside the Day Cell - Scrollable with max 4 directly visible before scroll */}
              {dayEvents.length > 0 && (
                <div 
                  className="w-full flex-1 flex flex-col justify-start gap-0.5 overflow-y-auto overflow-x-hidden mt-0.5 min-h-0 pr-0.5 text-left"
                  onClick={(e) => {
                    // Allow clicking anywhere in the scrollable container to trigger selection modal as well
                  }}
                >
                  {dayEvents.map((ev, eIdx) => {
                    const displayName = ev.customerName || ev.rawOrder?.customer_name || ev.rawLead?.customer_name || ev.raw?.customer_name || ev.raw?.client_name || 'Client';
                    return (
                      <div
                        key={ev.id || eIdx}
                        className="w-full truncate shrink-0 text-[8px] sm:text-[9.5px] leading-tight px-1 py-0.5 rounded bg-zinc-900/95 text-zinc-300 border border-zinc-800/80 font-medium text-left hover:text-white hover:border-zinc-700 cursor-pointer"
                        title={displayName}
                      >
                        {displayName}
                      </div>
                    );
                  })}
                  {dayEvents.length > 4 && (
                    <div className="text-[8px] sm:text-[9px] font-mono text-amber-400/90 px-1 py-0.2 font-bold shrink-0 text-left">
                      +{dayEvents.length - 4} more
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

    </div>
  );
};

/* ============================================================================
   LEADS REPORT SECTION
   ============================================================================ */
interface LeadsReportSectionProps {
  leads: Lead[];
  onOpenNoteModal?: (orderData: any) => void;
}

const LeadsReportSection: React.FC<LeadsReportSectionProps> = ({ leads, onOpenNoteModal }) => {
  const [localNoteModalOrder, setLocalNoteModalOrder] = useState<any | null>(null);
  const [leadsStartDate, setLeadsStartDate] = useState(() => {
    const d = new Date();
    d.setMonth(d.getMonth() - 6);
    return getLocalTodayYMD(d);
  });
  const [leadsEndDate, setLeadsEndDate] = useState(() => getLocalTodayYMD());
  const [selectedLeadStages, setSelectedLeadStages] = useState<string[]>([]);
  const [hasInitializedStages, setHasInitializedStages] = useState(false);
  const [selectedLeadEventType, setSelectedLeadEventType] = useState<string>('all');
  const [leadSearchTerm, setLeadSearchTerm] = useState('');
  const [showStageFilterDropdown, setShowStageFilterDropdown] = useState(false);
  const stageFilterDropdownRef = useRef<HTMLDivElement>(null);
  const stageFilterBtnRef = useRef<HTMLButtonElement>(null);

  // Auto-close stage filter dropdown on outside click, Escape, or another dropdown opening
  useEffect(() => {
    if (!showStageFilterDropdown) return;

    const handleCloseOthers = (e: Event) => {
      const customEv = e as CustomEvent<{ id: string }>;
      if (customEv.detail?.id && customEv.detail.id !== 'bo-stage-filter') {
        setShowStageFilterDropdown(false);
      }
    };

    const handleOutsideClick = (e: MouseEvent | TouchEvent) => {
      const target = e.target;
      if (!target || !(target instanceof Node)) return;
      if (stageFilterBtnRef.current?.contains(target)) return;
      if (stageFilterDropdownRef.current?.contains(target)) return;
      setShowStageFilterDropdown(false);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Esc') {
        e.stopPropagation();
        setShowStageFilterDropdown(false);
      }
    };

    window.addEventListener('app:dropdown-open', handleCloseOthers);
    window.addEventListener('close-all-event-dropdowns', handleCloseOthers);
    document.addEventListener('mousedown', handleOutsideClick, true);
    document.addEventListener('touchstart', handleOutsideClick, { passive: true, capture: true });
    window.addEventListener('keydown', handleKeyDown, true);

    return () => {
      window.removeEventListener('app:dropdown-open', handleCloseOthers);
      window.removeEventListener('close-all-event-dropdowns', handleCloseOthers);
      document.removeEventListener('mousedown', handleOutsideClick, true);
      document.removeEventListener('touchstart', handleOutsideClick, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [showStageFilterDropdown]);

  const allLeadStages = useMemo(() => {
    const s = new Set<string>();
    leads.forEach(l => {
      const st = l.status || l.current_status || 'New';
      if (st) s.add(st);
    });
    return Array.from(s);
  }, [leads]);

  useEffect(() => {
    if (allLeadStages.length > 0 && !hasInitializedStages) {
      setSelectedLeadStages(allLeadStages);
      setHasInitializedStages(true);
    }
  }, [allLeadStages, hasInitializedStages]);

  const allLeadEventTypes = useMemo(() => {
    const et = new Set<string>();
    leads.forEach(l => {
      if (l.event_type) et.add(l.event_type);
    });
    return Array.from(et);
  }, [leads]);

  const leadsNormalizedBounds = useMemo(
    () => normalizeDateRangeBounds(leadsStartDate, leadsEndDate),
    [leadsStartDate, leadsEndDate]
  );

  const isStageSubsetActive = allLeadStages.length > 0 && selectedLeadStages.length < allLeadStages.length;
  const hasActiveLeadsReportFilters = Boolean(
    leadsNormalizedBounds.start ||
    leadsNormalizedBounds.end ||
    selectedLeadEventType !== 'all' ||
    isStageSubsetActive ||
    leadSearchTerm.trim()
  );

  const handleResetLeadsReportFilters = () => {
    setLeadsStartDate('');
    setLeadsEndDate('');
    setSelectedLeadEventType('all');
    setSelectedLeadStages(allLeadStages);
    setLeadSearchTerm('');
  };

  const filteredLeadsReport = useMemo(() => {
    const todayYMD = getLocalTodayYMD();
    return leads
      .filter(l => {
        if (leadsNormalizedBounds.start || leadsNormalizedBounds.end) {
          if (!isWithinInclusiveDateRange(l.created_date || l.created_at, leadsNormalizedBounds.start, leadsNormalizedBounds.end)) {
            return false;
          }
        }

        const stage = l.status || l.current_status || 'New';
        if (hasInitializedStages && !selectedLeadStages.includes(stage)) {
          return false;
        }

        if (selectedLeadEventType !== 'all' && l.event_type !== selectedLeadEventType) {
          return false;
        }

        if (leadSearchTerm.trim()) {
          const term = leadSearchTerm.trim().toLowerCase();
          const nameMatch = (l.customer_name || '').toLowerCase().includes(term);
          const mobileMatch = (l.mobile || '').toLowerCase().includes(term);
          const idMatch = (l.lead_id || '').toLowerCase().includes(term);
          if (!nameMatch && !mobileMatch && !idMatch) return false;
        }

        return true;
      })
      .sort((a, b) => compareByUpcomingEventDate(a, b, { todayYMD }));
  }, [leads, leadsNormalizedBounds, hasInitializedStages, selectedLeadStages, selectedLeadEventType, leadSearchTerm]);

  const handleDownloadCSV = () => {
    if (filteredLeadsReport.length === 0) {
      alert("No leads data available to export.");
      return;
    }

    const headers = [
      'Lead ID',
      'Created Date',
      'Customer Name',
      'Mobile',
      'Email',
      'WhatsApp',
      'Status',
      'Event Type',
      'Event Date',
      'Event Location',
      'Assigned Staff'
    ];

    const rows = filteredLeadsReport.map(l => {
      const createdDate = formatToDDMMYYYY(l.created_date || l.created_at);
      const eventDate = formatToDDMMYYYY(l.event_date);
      const stage = l.status || l.current_status || 'New';
      const staffName = l.sales_person || l.sales_staff_name || '-';

      return [
        `"${String(l.lead_id || '-').replace(/"/g, '""')}"`,
        `"${String(createdDate).replace(/"/g, '""')}"`,
        `"${String(l.customer_name || '-').replace(/"/g, '""')}"`,
        `"${String(l.mobile || '-').replace(/"/g, '""')}"`,
        `"${String(l.email || '-').replace(/"/g, '""')}"`,
        `"${String(l.whatsapp_number || '-').replace(/"/g, '""')}"`,
        `"${String(stage).replace(/"/g, '""')}"`,
        `"${String(l.event_type || '-').replace(/"/g, '""')}"`,
        `"${String(eventDate).replace(/"/g, '""')}"`,
        `"${String(l.event_location || '-').replace(/"/g, '""')}"`,
        `"${String(staffName).replace(/"/g, '""')}"`
      ];
    });

    const csvContent = "\uFEFF" + [headers.join(','), ...rows.map(r => r.join(','))].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `Leads_Report_${leadsStartDate ? formatToDDMMYYYY(leadsStartDate) : 'all'}_to_${leadsEndDate ? formatToDDMMYYYY(leadsEndDate) : 'all'}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleDownloadPDF = () => {
    if (filteredLeadsReport.length === 0) {
      alert("No leads data available to export.");
      return;
    }

    const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();

    const printHeader = (pageNum: number) => {
      // Header Banner
      doc.setFillColor(24, 24, 27);
      doc.rect(10, 8, pageWidth - 20, 24, 'F');

      doc.setTextColor(255, 255, 255);
      doc.setFontSize(14);
      doc.setFont('helvetica', 'bold');
      doc.text("COMPREHENSIVE LEADS REPORT", 14, 18);

      doc.setFontSize(8.5);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(161, 161, 170);
      const dateRangeStr = `Date Range: ${leadsStartDate ? formatToDDMMYYYY(leadsStartDate) : 'All'} to ${leadsEndDate ? formatToDDMMYYYY(leadsEndDate) : 'All'}`;
      const generatedStr = `Generated: ${formatToDDMMYYYY(new Date())}`;
      const countStr = `Total Records: ${filteredLeadsReport.length}`;
      doc.text(`${dateRangeStr}  |  ${generatedStr}  |  ${countStr}`, 14, 26);

      // Table Header
      const yHeader = 38;
      doc.setFillColor(39, 39, 42);
      doc.rect(10, yHeader - 5, pageWidth - 20, 8, 'F');

      doc.setFontSize(8);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(228, 228, 231);

      doc.text('LEAD ID', 14, yHeader);
      doc.text('CREATED', 40, yHeader);
      doc.text('CUSTOMER NAME', 64, yHeader);
      doc.text('CONTACT', 114, yHeader);
      doc.text('STATUS', 154, yHeader);
      doc.text('EVENT TYPE', 188, yHeader);
      doc.text('EVENT DATE', 222, yHeader);
      doc.text('ASSIGNED STAFF', 250, yHeader);

      doc.setDrawColor(63, 63, 70);
      doc.setLineWidth(0.3);
      doc.line(10, yHeader + 3, pageWidth - 10, yHeader + 3);
    };

    printHeader(1);

    let y = 46;
    const rowHeight = 7;
    const maxY = pageHeight - 16;

    filteredLeadsReport.forEach((l, index) => {
      if (y > maxY) {
        doc.addPage();
        printHeader(doc.internal.getNumberOfPages());
        y = 46;
      }

      if (index % 2 === 1) {
        doc.setFillColor(244, 244, 245);
        doc.rect(10, y - 4.5, pageWidth - 20, rowHeight, 'F');
      }

      doc.setFontSize(7.5);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(39, 39, 42);

      const createdDate = formatToDDMMYYYY(l.created_date || l.created_at);
      const eventDate = formatToDDMMYYYY(l.event_date);
      const stage = l.status || l.current_status || 'New';
      const staffName = l.sales_person || l.sales_staff_name || '-';
      const contactStr = l.mobile ? (l.whatsapp_number && l.whatsapp_number !== l.mobile ? `${l.mobile} / WA:${l.whatsapp_number}` : l.mobile) : '-';

      doc.setFont('helvetica', 'bold');
      doc.text(String(l.lead_id || '-').substring(0, 14), 14, y);

      doc.setFont('helvetica', 'normal');
      doc.text(String(createdDate), 40, y);
      doc.text(String(l.customer_name || 'Unnamed').substring(0, 26), 64, y);
      doc.text(String(contactStr).substring(0, 22), 114, y);
      doc.text(String(stage).substring(0, 18), 154, y);
      doc.text(String(l.event_type || 'General').substring(0, 18), 188, y);
      doc.text(String(eventDate), 222, y);
      doc.text(String(staffName).substring(0, 22), 250, y);

      y += rowHeight;
    });

    const totalPages = doc.internal.getNumberOfPages();
    for (let i = 1; i <= totalPages; i++) {
      doc.setPage(i);
      doc.setFontSize(7.5);
      doc.setTextColor(113, 113, 122);
      doc.text(`Page ${i} of ${totalPages}`, pageWidth - 25, pageHeight - 6);
      doc.text("Business Owner Dashboard — Leads Report", 14, pageHeight - 6);
    }

    doc.save(`Leads_Report_${leadsStartDate ? formatToDDMMYYYY(leadsStartDate) : 'all'}_to_${leadsEndDate ? formatToDDMMYYYY(leadsEndDate) : 'all'}.pdf`);
  };

  const handleDownloadLeadsReport = () => {
    if (filteredLeadsReport.length === 0) {
      alert("No leads data available to export.");
      return;
    }

    const excelData = filteredLeadsReport.map(l => ({
      'Lead ID': l.lead_id || '-',
      'Customer Name': l.customer_name || '-',
      'Mobile': l.mobile || '-',
      'Email': l.email || '-',
      'WhatsApp': l.whatsapp_number || '-',
      'Lead Stage': l.status || l.current_status || 'New',
      'Event Type': l.event_type || '-',
      'Event Date': formatToDDMMYYYY(l.event_date),
      'Event Location': l.event_location || '-',
      'Salesperson': l.sales_person || l.sales_staff_name || '-',
      'Created Date': formatToDDMMYYYY(l.created_date || l.created_at)
    }));

    const worksheet = XLSX.utils.json_to_sheet(excelData);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Leads Report');
    XLSX.writeFile(workbook, `Leads_Report_${leadsStartDate ? formatToDDMMYYYY(leadsStartDate) : 'all'}_to_${leadsEndDate ? formatToDDMMYYYY(leadsEndDate) : 'all'}.xlsx`);
  };

  return (
    <div className="space-y-6 animate-in fade-in duration-200">
      
      {/* Header & Controls Bar */}
      <div className="bg-zinc-900/90 border border-zinc-800 rounded-2xl p-5 shadow-xl space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-black text-white tracking-wide flex items-center gap-2">
              <FileText className="w-5 h-5 text-cyan-400" />
              <span>Comprehensive Leads Report</span>
            </h2>
            <p className="text-xs text-zinc-400 mt-0.5">
              Analyze and export all system leads filtered by date range, stages, and event types.
            </p>
          </div>

          {/* Download Options */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[10px] font-mono font-bold text-zinc-400 uppercase tracking-wider mr-1">Download:</span>
            <button
              type="button"
              onClick={handleDownloadPDF}
              className="px-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-700 hover:border-rose-500/50 text-white font-bold text-xs hover:bg-zinc-850 transition-all flex items-center justify-center gap-1.5 shadow-sm cursor-pointer"
              title="Download PDF Report"
            >
              <Download className="w-3.5 h-3.5 text-rose-400" />
              <span>Download PDF</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadCSV}
              className="px-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-700 hover:border-cyan-500/50 text-white font-bold text-xs hover:bg-zinc-850 transition-all flex items-center justify-center gap-1.5 shadow-sm cursor-pointer"
              title="Download CSV Report"
            >
              <Download className="w-3.5 h-3.5 text-cyan-400" />
              <span>Download CSV</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadLeadsReport}
              className="px-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-700 hover:border-emerald-500/50 text-white font-bold text-xs hover:bg-zinc-850 transition-all flex items-center justify-center gap-1.5 shadow-sm cursor-pointer"
              title="Download Excel (.xlsx) Report"
            >
              <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-400" />
              <span>Excel (.xlsx)</span>
            </button>
          </div>
        </div>

        {/* Filters Row */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-3 border-t border-zinc-800">
          
          {/* Date From */}
          <div className="space-y-1">
            <label className="text-[10px] font-mono font-bold uppercase text-zinc-400">From Date</label>
            <DateFilterInput
              value={leadsStartDate}
              onChange={setLeadsStartDate}
              className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-2 text-xs text-zinc-200 focus:outline-none focus:border-cyan-500"
            />
          </div>

          {/* Date To */}
          <div className="space-y-1">
            <label className="text-[10px] font-mono font-bold uppercase text-zinc-400">To Date</label>
            <DateFilterInput
              value={leadsEndDate}
              onChange={setLeadsEndDate}
              className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-2 text-xs text-zinc-200 focus:outline-none focus:border-cyan-500"
            />
          </div>

          {/* Event Type Filter */}
          <div className="space-y-1">
            <label className="text-[10px] font-mono font-bold uppercase text-zinc-400">Event Type</label>
            <select
              value={selectedLeadEventType}
              onChange={(e) => setSelectedLeadEventType(e.target.value)}
              className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-2 text-xs text-zinc-200 focus:outline-none focus:border-cyan-500 cursor-pointer"
            >
              <option value="all">All Event Types ({allLeadEventTypes.length})</option>
              {allLeadEventTypes.map(et => (
                <option key={et} value={et}>{et}</option>
              ))}
            </select>
          </div>

          {/* Stage Filter Multi-Select Dropdown */}
          <div className="space-y-1 relative">
            <label className="text-[10px] font-mono font-bold uppercase text-zinc-400">Lead Stages ({selectedLeadStages.length} / {allLeadStages.length})</label>
            <button
              ref={stageFilterBtnRef}
              type="button"
              onClick={() => {
                setShowStageFilterDropdown((prev) => {
                  const next = !prev;
                  if (next) broadcastDropdownOpen('bo-stage-filter');
                  return next;
                });
              }}
              className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-2 text-xs text-zinc-200 flex items-center justify-between hover:border-cyan-500 transition-colors cursor-pointer text-left select-none"
            >
              <span className="truncate">
                {selectedLeadStages.length === allLeadStages.length
                  ? 'All Stages Selected'
                  : selectedLeadStages.length === 0
                  ? 'No Stages Selected'
                  : `${selectedLeadStages.length} Stages Selected`}
              </span>
              <ChevronDown className={`w-3.5 h-3.5 text-zinc-400 flex-shrink-0 ml-1 transition-transform ${showStageFilterDropdown ? 'rotate-180 text-cyan-400' : ''}`} />
            </button>

            {showStageFilterDropdown && (
              <div
                ref={stageFilterDropdownRef}
                className="absolute top-full left-0 right-0 mt-1 bg-zinc-950 border border-zinc-800 rounded-xl p-3 shadow-2xl z-50 space-y-2 max-h-64 overflow-y-auto flex flex-col font-sans"
              >
                <div className="flex items-center justify-between pb-2 border-b border-zinc-800 text-[10px] font-mono">
                  <button
                    type="button"
                    onClick={() => setSelectedLeadStages(allLeadStages)}
                    className="text-cyan-400 hover:underline cursor-pointer"
                  >
                    Select All
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedLeadStages([])}
                    className="text-zinc-400 hover:underline cursor-pointer"
                  >
                    Clear All
                  </button>
                </div>
                <div className="space-y-1 overflow-y-auto flex-1">
                  {allLeadStages.map(stage => {
                    const isChecked = selectedLeadStages.includes(stage);
                    return (
                      <label key={stage} className="flex items-center gap-2 text-xs text-zinc-300 hover:text-white cursor-pointer py-1 select-none">
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setSelectedLeadStages([...selectedLeadStages, stage]);
                            } else {
                              setSelectedLeadStages(selectedLeadStages.filter(s => s !== stage));
                            }
                          }}
                          className="rounded border-zinc-700 bg-zinc-900 text-cyan-500 focus:ring-0 cursor-pointer"
                        />
                        <span className="truncate">{stage}</span>
                      </label>
                    );
                  })}
                </div>
                <div className="pt-2 border-t border-zinc-800 flex justify-end">
                  <button
                    type="button"
                    onClick={() => setShowStageFilterDropdown(false)}
                    className="px-2.5 py-1 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs rounded-lg font-bold transition-colors cursor-pointer"
                  >
                    Done
                  </button>
                </div>
              </div>
            )}
          </div>

        </div>

        {/* Search Bar & Quick Count */}
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-2">
          <div className="w-full sm:w-72">
            <div className="relative">
              <Search className="absolute left-3 top-2.5 w-3.5 h-3.5 text-zinc-400" />
              <input
                type="text"
                placeholder="Search by name, mobile, lead ID..."
                value={leadSearchTerm}
                onChange={(e) => setLeadSearchTerm(e.target.value)}
                className="w-full bg-zinc-950 border border-zinc-800 rounded-xl pl-9 pr-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-cyan-500"
              />
            </div>
          </div>
          <div className="text-xs font-mono text-zinc-400">
            Showing <span className="text-cyan-400 font-bold">{filteredLeadsReport.length}</span> of <span className="text-white font-bold">{leads.length}</span> total leads
          </div>
        </div>

        {/* Active Filter Badges & Reset Button */}
        {hasActiveLeadsReportFilters && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-zinc-800/80">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-zinc-400 flex items-center gap-1 mr-1">
                <Filter className="w-3 h-3 text-cyan-400" />
                <span>Active Filters:</span>
              </span>

              {(leadsNormalizedBounds.start || leadsNormalizedBounds.end) && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[11px] font-mono">
                  <span>
                    Date: {leadsNormalizedBounds.start ? formatDateDDMMYY(leadsNormalizedBounds.start) : 'Any'} – {leadsNormalizedBounds.end ? formatDateDDMMYY(leadsNormalizedBounds.end) : 'Any'}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setLeadsStartDate('');
                      setLeadsEndDate('');
                    }}
                    className="hover:text-white cursor-pointer"
                    title="Clear date filter"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}

              {selectedLeadEventType !== 'all' && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-cyan-500/10 border border-cyan-500/30 text-cyan-300 text-[11px] font-mono">
                  <span>Event: {selectedLeadEventType}</span>
                  <button
                    type="button"
                    onClick={() => setSelectedLeadEventType('all')}
                    className="hover:text-white cursor-pointer"
                    title="Clear event type filter"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}

              {isStageSubsetActive && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-indigo-500/10 border border-indigo-500/30 text-indigo-300 text-[11px] font-mono">
                  <span>Stages: {selectedLeadStages.length}/{allLeadStages.length}</span>
                  <button
                    type="button"
                    onClick={() => setSelectedLeadStages(allLeadStages)}
                    className="hover:text-white cursor-pointer"
                    title="Select all lead stages"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}

              {leadSearchTerm.trim() && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-[11px] font-mono">
                  <span>Search: &ldquo;{leadSearchTerm.trim()}&rdquo;</span>
                  <button
                    type="button"
                    onClick={() => setLeadSearchTerm('')}
                    className="hover:text-white cursor-pointer"
                    title="Clear search"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={handleResetLeadsReportFilters}
              className="inline-flex items-center gap-1 text-xs font-mono font-bold text-amber-400 hover:text-amber-300 underline cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              <span>Reset Filters</span>
            </button>
          </div>
        )}

      </div>

      {/* Leads Table Card */}
      <div className="bg-zinc-900/80 border border-zinc-800 rounded-2xl overflow-hidden shadow-2xl">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-zinc-950/80 border-b border-zinc-800 text-[10px] font-mono text-zinc-400 uppercase tracking-wider">
                <th className="py-3 px-4 font-bold">Lead ID / Date</th>
                <th className="py-3 px-4 font-bold">Customer Name</th>
                <th className="py-3 px-4 font-bold">Contact Details</th>
                <th className="py-3 px-4 font-bold">Status</th>
                <th className="py-3 px-4 font-bold">Event Type</th>
                <th className="py-3 px-4 font-bold">Event Date</th>
                <th className="py-3 px-4 font-bold">Assigned Sales / Staff</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/60">
              {filteredLeadsReport.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-zinc-500 font-mono text-xs">
                    No leads found matching the selected filters.
                  </td>
                </tr>
              ) : (
                filteredLeadsReport.map((l) => {
                  const createdDateStr = (l.created_date || l.created_at || '').split('T')[0];
                  const stage = l.status || l.current_status || 'New';

                  return (
                    <tr key={l.lead_id} className="hover:bg-zinc-850/50 transition-colors">
                      <td className="py-3 px-4 whitespace-nowrap">
                        <div className="font-mono font-bold text-zinc-200">{l.lead_id}</div>
                        <div className="text-[10px] text-zinc-400 font-mono">{createdDateStr || 'N/A'}</div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-bold text-white">{l.customer_name || 'Unnamed'}</div>
                        {l.email && <div className="text-[11px] text-zinc-400">{l.email}</div>}
                      </td>
                      <td className="py-3 px-4">
                        <div className="text-zinc-200 font-mono">{l.mobile || '-'}</div>
                      </td>
                      <td className="py-3 px-4">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold font-mono ${
                          stage === 'Booked' || stage === 'Order Closed' || stage === 'Project Completed'
                            ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/30'
                            : stage === 'Lost' || stage === 'Cancelled'
                            ? 'bg-rose-500/10 text-rose-400 border border-rose-500/30'
                            : 'bg-cyan-500/10 text-cyan-400 border border-cyan-500/30'
                        }`}>
                          {stage}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        <span className="text-zinc-200 font-medium">{l.event_type || '—'}</span>
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <div className="text-zinc-200 font-mono">{l.event_date ? formatDateDDMMYY(l.event_date) : '—'}</div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="text-zinc-200">{l.sales_person || l.sales_staff_name || 'Unassigned'}</div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* VIEW / ADD NOTE MODAL FOR LEADS REPORT */}
      {localNoteModalOrder && (
        <AddNoteModal
          isOpen={localNoteModalOrder !== null}
          onClose={() => setLocalNoteModalOrder(null)}
          leadId={localNoteModalOrder.lead_id || localNoteModalOrder.order_id}
          orderId={localNoteModalOrder.order_id}
          customerName={localNoteModalOrder.customer_name || 'Customer'}
        />
      )}

    </div>
  );
};

/* ============================================================================
   REVENUE & PAYMENT SUMMARY SECTION 4
   ============================================================================ */
interface RevenuePaymentSummarySectionProps {
  orders: Order[];
  payments: Payment[];
  leads: Lead[];
  production: Production[];
}

const normalizeEventDateToYYYYMMDD = (dateVal: any): string | null => {
  return normalizeToYMD(dateVal);
};

const isDateInRange = (dateStr: string | null, start: string | null, end: string | null): boolean => {
  return isWithinInclusiveDateRange(dateStr, start, end);
};

type RevenueSummaryPeriod = 'this_month' | 'last_month' | 'last_3_months' | 'this_year' | 'all' | 'custom';

const getPeriodDates = (period: RevenueSummaryPeriod) => {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();

  const formatDate = (d: Date) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  if (period === 'all') {
    return { startDate: '', endDate: '' };
  }
  if (period === 'this_year') {
    return {
      startDate: `${year}-01-01`,
      endDate: `${year}-12-31`,
    };
  }

  let startYear = year;
  let startMonth = month;
  let endYear = year;
  let endMonth = month;

  if (period === 'this_month') {
    startYear = year;
    startMonth = month;
    endYear = year;
    endMonth = month;
  } else if (period === 'last_month') {
    startMonth = month - 1;
    if (startMonth < 0) {
      startMonth = 11;
      startYear = year - 1;
    }
    endYear = startYear;
    endMonth = startMonth;
  } else if (period === 'last_3_months') {
    startMonth = month - 2;
    startYear = year;
    if (startMonth < 0) {
      startMonth += 12;
      startYear = year - 1;
    }
    endYear = year;
    endMonth = month;
  }

  const startDateObj = new Date(startYear, startMonth, 1);
  const endDateObj = new Date(endYear, endMonth + 1, 0);

  return {
    startDate: formatDate(startDateObj),
    endDate: formatDate(endDateObj)
  };
};

const getPeriodLabel = (period: string) => {
  const now = new Date();
  const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  if (period === 'this_month') {
    return `THIS MONTH — ${monthNames[now.getMonth()].toUpperCase()} ${now.getFullYear()}`;
  } else if (period === 'last_month') {
    const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    return `LAST MONTH — ${monthNames[prevMonth.getMonth()].toUpperCase()} ${prevMonth.getFullYear()}`;
  } else if (period === 'last_3_months') {
    const m2 = new Date(now.getFullYear(), now.getMonth() - 2, 1);
    const m1 = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    return `LAST 3 MONTHS — ${monthNames[m2.getMonth()].toUpperCase()} + ${monthNames[m1.getMonth()].toUpperCase()} + ${monthNames[now.getMonth()].toUpperCase()} ${now.getFullYear()}`;
  } else if (period === 'this_year') {
    return `THIS YEAR — ${now.getFullYear()}`;
  } else if (period === 'all') {
    return 'ALL TIME';
  }
  return 'CUSTOM DATE RANGE';
};

const RevenuePaymentSummarySection: React.FC<RevenuePaymentSummarySectionProps> = ({
  orders,
  payments,
  leads,
  production
}) => {
  const { paymentHistory } = useRole();
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedPeriod, setSelectedPeriod] = useState<RevenueSummaryPeriod>('this_month');
  const [startDate, setStartDate] = useState(() => getPeriodDates('this_month').startDate);
  const [endDate, setEndDate] = useState(() => getPeriodDates('this_month').endDate);

  useEffect(() => {
    if (selectedPeriod === 'custom') return;
    const { startDate: s, endDate: e } = getPeriodDates(selectedPeriod);
    setStartDate(s);
    setEndDate(e);
  }, [selectedPeriod]);

  // Clickable summary card state
  const [selectedCard, setSelectedCard] = useState<string | null>(null);
  const [selectedPaymentHistoryOrder, setSelectedPaymentHistoryOrder] = useState<any | null>(null);
  const [selectedHistoryOrder, setSelectedHistoryOrder] = useState<any | null>(null);
  const [noteModalOrder, setNoteModalOrder] = useState<any | null>(null);
  const [selectedNotesModal, setSelectedNotesModal] = useState<{ customerName: string; notes: NoteRecord[] } | null>(null);
  const [showFilters, setShowFilters] = useState(false);
  const [paymentTab, setPaymentTab] = useState<'all' | 'pending' | 'history'>('all');

  // Combined detailed records powered by calculateAllPendingRecords (single source of truth for financial & payment calculations)
  const records = useMemo(() => {
    const pendingRecs = calculateAllPendingRecords(orders, leads, payments, paymentHistory);
    return pendingRecs.map(r => {
      const prod = production.find(p => p.tracking_id === r.leadId || p.order_id === r.leadId || p.tracking_id === r.orderId || p.order_id === r.orderId);
      const isCompleted = ['Event Completed', 'Client Acceptance', 'Delivered', 'Project Delivered', 'Completed'].includes(r.order?.current_stage || r.lead?.current_status) || prod?.editing_status === 'Client Acceptance';
      const isClosed = r.order?.current_stage === 'Order Closed' || r.order?.current_stage === 'Closed' || prod?.editing_status === 'Order Closed';

      const pay = r.payment;
      const paymentDate = pay?.payment_date || '-';
      const paymentType = pay?.payment_type || pay?.Payment_type || (pay?.final_payment_received ? 'Final Payment' : pay?.advance_received ? 'Advance Payment' : 'Event Date Payment');
      const transactionId = pay?.transaction_id || '-';

      return {
        orderId: r.orderId,
        leadId: r.leadId,
        customerName: r.customerName,
        eventName: r.eventType,
        eventDate: r.eventDate,
        events: r.events,
        paymentDate,
        paymentType,
        transactionId,
        totalRevenue: r.finalPackageAmount,
        paymentReceived: r.totalPaidAmount,
        outstanding: r.remainingAmount,
        paymentStatus: r.paymentStatus,
        hasPendingApproval: r.hasPendingApproval,
        currentStage: isClosed ? 'Order Closed' : (prod?.editing_status || r.order?.current_stage || r.lead?.current_status || 'Confirmed'),
        isCompleted,
        isClosed,
        created_at: r.order?.created_at || r.lead?.created_at || (pay as any)?.created_at,
        updated_at: r.order?.updated_at || r.lead?.updated_at || (pay as any)?.updated_at,
        order: r.order,
        lead: r.lead,
        payment: pay
      };
    });
  }, [orders, leads, payments, paymentHistory, production]);

  const revenueNormalizedBounds = useMemo(
    () => (selectedPeriod === 'all' ? { start: null, end: null } : normalizeDateRangeBounds(startDate, endDate)),
    [selectedPeriod, startDate, endDate]
  );

  const hasActiveRevenueFilters = Boolean(
    revenueNormalizedBounds.start ||
    revenueNormalizedBounds.end ||
    searchTerm.trim() ||
    selectedCard ||
    paymentTab !== 'all'
  );

  const handleResetRevenueFilters = () => {
    setSearchTerm('');
    setSelectedCard(null);
    setPaymentTab('all');
    setSelectedPeriod('all');
    setStartDate('');
    setEndDate('');
  };

  // Base filtered by Search & inclusive Event Date & Payment Tab (used for KPI card totals)
  const baseFiltered = useMemo(() => {
    const startNorm = revenueNormalizedBounds.start;
    const endNorm = revenueNormalizedBounds.end;
    const todayYMD = getLocalTodayYMD();

    const matched = records.map(r => {
      // 1. Search text match
      const matchSearch = 
        !searchTerm.trim() ||
        r.orderId.toLowerCase().includes(searchTerm.toLowerCase()) ||
        r.customerName.toLowerCase().includes(searchTerm.toLowerCase()) ||
        r.eventName.toLowerCase().includes(searchTerm.toLowerCase()) ||
        (r.events && r.events.some((ev: any) => (ev.event_name || ev.event_type || '').toLowerCase().includes(searchTerm.toLowerCase())));

      // 2. Inclusive Event Date filter (supports both old & new date ranges)
      let matchDate = true;
      let matchingEvents: any[] = r.events || [];

      if (startNorm || endNorm) {
        matchingEvents = (r.events || []).filter((ev: any) => {
          const evDate = ev.event_date || ev.event_start_date || ev.reporting_date;
          return isWithinInclusiveDateRange(evDate, startNorm, endNorm);
        });

        // If events array had no dates, fallback to top-level eventDate
        if (matchingEvents.length === 0 && (!r.events || r.events.length === 0 || !r.events[0]?.event_date)) {
          const topLevelMatch = isWithinInclusiveDateRange(r.eventDate, startNorm, endNorm);
          if (topLevelMatch) {
            matchingEvents = r.events || [];
            matchDate = true;
          } else {
            matchDate = false;
          }
        } else {
          matchDate = matchingEvents.length > 0;
        }

        // CRITICAL: Any record with payments waiting for approval MUST ALWAYS be visible for Business Owner approval
        if (r.hasPendingApproval) {
          matchDate = true;
          if (matchingEvents.length === 0) {
            matchingEvents = r.events || [];
          }
        }
      }

      // 3. Tab filter
      let matchTab = true;
      if (paymentTab === 'pending') {
        matchTab = r.outstanding > 0 || r.paymentStatus === 'Pending' || r.paymentStatus === 'Partially Paid' || r.hasPendingApproval;
      } else if (paymentTab === 'history') {
        matchTab = r.paymentReceived > 0 || r.paymentStatus === 'Fully Paid';
      }

      if (!matchSearch || !matchDate || !matchTab) {
        return null;
      }

      return {
        ...r,
        matchingEvents
      };
    }).filter(Boolean) as (typeof records[0] & { matchingEvents: any[] })[];

    // Sort Order rows so earliest upcoming event date appears at top and null/empty event dates at bottom
    return matched.sort((a, b) => compareByUpcomingEventDate(a, b, { todayYMD }));
  }, [records, searchTerm, revenueNormalizedBounds, paymentTab]);

  // Totals for summary header
  const totalRevSum = useMemo(() => baseFiltered.reduce((s, r) => s + r.totalRevenue, 0), [baseFiltered]);
  const totalRecSum = useMemo(() => baseFiltered.reduce((s, r) => s + r.paymentReceived, 0), [baseFiltered]);
  const totalOutSum = useMemo(() => baseFiltered.reduce((s, r) => s + r.outstanding, 0), [baseFiltered]);
  const completedCount = useMemo(() => baseFiltered.filter(r => r.isCompleted || r.isClosed).length, [baseFiltered]);
  const closedCount = useMemo(() => baseFiltered.filter(r => r.isClosed).length, [baseFiltered]);

  // Filtered by selected analytics card for Revenue table and reports
  const filtered = useMemo(() => {
    if (!selectedCard) return baseFiltered;
    if (selectedCard === 'summary_revenue') {
      return baseFiltered;
    }
    if (selectedCard === 'summary_payment') {
      return baseFiltered.filter(r => r.paymentReceived > 0 || r.hasPendingApproval);
    }
    if (selectedCard === 'summary_outstanding') {
      return baseFiltered.filter(r => r.outstanding > 0 || r.hasPendingApproval);
    }
    if (selectedCard === 'summary_completed') {
      return baseFiltered.filter(r => r.isCompleted || r.isClosed);
    }
    if (selectedCard === 'summary_closed') {
      return baseFiltered.filter(r => r.isClosed);
    }
    return baseFiltered;
  }, [baseFiltered, selectedCard]);

  // Configs for Summary Card details
  const modalData = useMemo(() => {
    if (!selectedCard) return [];
    if (selectedCard === 'summary_revenue') {
      return baseFiltered;
    }
    if (selectedCard === 'summary_payment') {
      return baseFiltered.filter(r => r.paymentReceived > 0);
    }
    if (selectedCard === 'summary_outstanding') {
      return baseFiltered.filter(r => r.outstanding > 0);
    }
    if (selectedCard === 'summary_completed') {
      return baseFiltered.filter(r => r.isCompleted || r.isClosed);
    }
    if (selectedCard === 'summary_closed') {
      return baseFiltered.filter(r => r.isClosed);
    }
    return [];
  }, [selectedCard, baseFiltered]);

  const modalColumns = useMemo(() => {
    const actionCol = { 
      key: 'actions', 
      label: 'Action', 
      render: (item: any) => (
        <button
          type="button"
          onClick={() => {
            const fullOrder = orders.find(o => o.order_id === item.orderId || o.lead_id === item.leadId) || item;
            setSelectedPaymentHistoryOrder(fullOrder);
          }}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 text-xs font-mono font-bold transition-all cursor-pointer shadow-sm"
          title="View Payment History"
        >
          <History className="w-3.5 h-3.5" />
          <span>Payment History</span>
        </button>
      )
    };

    const baseCols = [
      { key: 'orderId', label: 'Order ID', render: (item: any) => <span className="font-mono font-bold text-amber-400">{item.orderId}</span> },
      { key: 'customerName', label: 'Customer Name', render: (item: any) => <span className="font-bold text-white">{item.customerName}</span> },
      { key: 'eventName', label: 'Event Name', render: (item: any) => <span>{item.eventName}</span> },
      { key: 'assignedStaff', label: 'Assigned Staff', render: (item: any) => <AssignedStaffDropdown orderId={item.orderId} leadId={item.leadId} /> },
      { key: 'eventDate', label: 'Event Date', render: (item: any) => <span className="font-mono text-zinc-400">{item.eventDate ? formatDateDDMMYY(item.eventDate) : 'N/A'}</span> }
    ];

    if (selectedCard === 'summary_revenue') {
      return [
        ...baseCols,
        { key: 'totalRevenue', label: 'Total Revenue', render: (item: any) => <span className="font-mono text-emerald-400 font-bold">{formatINR(item.totalRevenue)}</span> },
        { key: 'paymentReceived', label: 'Received', render: (item: any) => <span className="font-mono text-zinc-300">{formatINR(item.paymentReceived)}</span> },
        { key: 'outstanding', label: 'Outstanding', render: (item: any) => <span className="font-mono text-rose-400">{formatINR(item.outstanding)}</span> },
        { key: 'paymentStatus', label: 'Payment Status', render: (item: any) => (
          <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
            item.paymentStatus === 'Fully Paid'
              ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
              : item.paymentStatus === 'Partially Paid'
              ? 'bg-amber-500/10 text-amber-400 border-amber-500/20'
              : 'bg-rose-500/10 text-rose-400 border-rose-500/20'
          }`}>
            {item.paymentStatus}
          </span>
        )},
        actionCol
      ];
    }
    if (selectedCard === 'summary_payment') {
      return [
        { key: 'orderId', label: 'Order ID', render: (item: any) => <span className="font-mono font-bold text-amber-400">{item.orderId}</span> },
        { key: 'customerName', label: 'Customer Name', render: (item: any) => <span className="font-bold text-white">{item.customerName}</span> },
        { key: 'eventName', label: 'Event Name', render: (item: any) => <span>{item.eventName}</span> },
        { key: 'assignedStaff', label: 'Assigned Staff', render: (item: any) => <AssignedStaffDropdown orderId={item.orderId} leadId={item.leadId} /> },
        { key: 'paymentDate', label: 'Payment Date', render: (item: any) => <span className="font-mono text-zinc-300">{item.paymentDate ? item.paymentDate.split('T')[0] : 'N/A'}</span> },
        { key: 'paymentType', label: 'Payment Type', render: (item: any) => <span className="px-2 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-zinc-300 text-[10px] font-mono">{item.paymentType || 'Standard'}</span> },
        { key: 'paymentReceived', label: 'Payment Received', render: (item: any) => <span className="font-mono text-emerald-400 font-bold">{formatINR(item.paymentReceived)}</span> },
        { key: 'transactionId', label: 'Transaction / Ref', render: (item: any) => <span className="font-mono text-zinc-400 text-[10px]">{item.transactionId || '-'}</span> },
        { key: 'paymentStatus', label: 'Payment Status', render: (item: any) => (
          <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
            item.paymentStatus === 'Fully Paid'
              ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
              : item.paymentStatus === 'Partially Paid'
              ? 'bg-amber-500/10 text-amber-400 border-amber-500/20'
              : 'bg-rose-500/10 text-rose-400 border-rose-500/20'
          }`}>
            {item.paymentStatus}
          </span>
        )},
        actionCol
      ];
    }
    if (selectedCard === 'summary_outstanding') {
      return [
        ...baseCols,
        { key: 'totalRevenue', label: 'Total Revenue', render: (item: any) => <span className="font-mono text-zinc-400">{formatINR(item.totalRevenue)}</span> },
        { key: 'paymentReceived', label: 'Received', render: (item: any) => <span className="font-mono text-emerald-400">{formatINR(item.paymentReceived)}</span> },
        { key: 'outstanding', label: 'Outstanding Balance', render: (item: any) => <span className="font-mono text-rose-400 font-bold">{formatINR(item.outstanding)}</span> },
        { key: 'paymentStatus', label: 'Payment Status', render: (item: any) => (
          <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
            item.paymentStatus === 'Fully Paid'
              ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
              : item.paymentStatus === 'Partially Paid'
              ? 'bg-amber-500/10 text-amber-400 border-amber-500/20'
              : 'bg-rose-500/10 text-rose-400 border-rose-500/20'
          }`}>
            {item.paymentStatus}
          </span>
        )},
        actionCol
      ];
    }
    if (selectedCard === 'summary_completed' || selectedCard === 'summary_closed') {
      return [
        ...baseCols,
        { key: 'totalRevenue', label: 'Total Revenue', render: (item: any) => <span className="font-mono text-emerald-400">{formatINR(item.totalRevenue)}</span> },
        { key: 'paymentReceived', label: 'Received', render: (item: any) => <span className="font-mono text-zinc-300">{formatINR(item.paymentReceived)}</span> },
        { key: 'currentStage', label: 'Current Stage', render: (item: any) => <span className="px-2.5 py-1 rounded-lg bg-zinc-900 border border-zinc-850 font-bold font-mono text-[10px] text-zinc-300">{item.currentStage || 'Completed'}</span> },
        actionCol
      ];
    }
    return [];
  }, [selectedCard, orders]);

  const modalTitleAndMeta = useMemo(() => {
    switch (selectedCard) {
      case 'summary_revenue':
        return {
          title: 'Summary: Total Revenue',
          totalLabel: 'Total Revenue Sum',
          totalValue: formatINR(totalRevSum),
          accentColor: 'blue' as const,
          filterDescription: 'This list displays all summary orders active within the selected parameters, contributing to the Total Revenue.'
        };
      case 'summary_payment':
        return {
          title: 'Summary: Payment Received & Collections',
          totalLabel: 'Total Received Sum',
          totalValue: formatINR(totalRecSum),
          accentColor: 'emerald' as const,
          filterDescription: 'This list displays all payments received, transaction collections, and deposits for active orders.'
        };
      case 'summary_outstanding':
        return {
          title: 'Summary: Outstanding Balances',
          totalLabel: 'Total Outstanding Balance',
          totalValue: formatINR(totalOutSum),
          accentColor: 'rose' as const,
          filterDescription: 'This list displays all summary orders that currently have a positive outstanding balance.'
        };
      case 'summary_completed':
        return {
          title: 'Summary: Completed Orders',
          totalLabel: 'Completed Projects Count',
          totalValue: `${completedCount} Projects`,
          accentColor: 'amber' as const,
          filterDescription: 'This list displays all projects that have been successfully completed, delivered, or accepted by clients.'
        };
      case 'summary_closed':
        return {
          title: 'Summary: Closed Orders',
          totalLabel: 'Closed Projects Count',
          totalValue: `${closedCount} Projects`,
          accentColor: 'blue' as const,
          filterDescription: 'This list displays all projects that have been fully closed and archived.'
        };
      default:
        return {
          title: 'Detail View',
          totalLabel: 'Total',
          totalValue: '0',
          accentColor: 'amber' as const,
          filterDescription: ''
        };
    }
  }, [selectedCard, totalRevSum, totalRecSum, totalOutSum, completedCount, closedCount]);

  // Export CSV
  const downloadCSV = () => {
    const dataToExport = filtered;
    if (dataToExport.length === 0) {
      alert("No data available to export.");
      return;
    }

    const cardTitle = selectedCard === 'summary_revenue' ? 'Total_Revenue'
      : selectedCard === 'summary_payment' ? 'Payment_Received'
      : selectedCard === 'summary_outstanding' ? 'Outstanding'
      : selectedCard === 'summary_completed' ? 'Completed'
      : selectedCard === 'summary_closed' ? 'Closed_Orders'
      : 'Revenue_Summary';

    const headers = ['Order ID', 'Customer Name', 'Event Name', 'Event Date', 'Total Revenue (INR)', 'Payment Received (INR)', 'Outstanding (INR)', 'Payment Status', 'Current Status'];
    const rows = dataToExport.map(r => {
      const displayEvName = (r.matchingEvents && r.matchingEvents.length > 0)
        ? r.matchingEvents.map(e => e.event_name || e.event_type || 'Event').join(' | ')
        : (r.eventName || '-');
      const displayEvDate = (r.matchingEvents && r.matchingEvents.length > 0)
        ? r.matchingEvents.map(e => formatToDDMMYYYY(e.event_date || e.event_start_date)).join(' | ')
        : (r.eventDate ? formatToDDMMYYYY(r.eventDate) : '-');

      return [
        `"${String(r.orderId || '-').replace(/"/g, '""')}"`,
        `"${String(r.customerName || '-').replace(/"/g, '""')}"`,
        `"${String(displayEvName).replace(/"/g, '""')}"`,
        `"${String(displayEvDate).replace(/"/g, '""')}"`,
        r.totalRevenue || 0,
        r.paymentReceived || 0,
        r.outstanding || 0,
        `"${String(r.paymentStatus || '-').replace(/"/g, '""')}"`,
        `"${String(r.currentStage || '-').replace(/"/g, '""')}"`
      ];
    });

    const csvContent = "\uFEFF" + [headers.join(','), ...rows.map(e => e.join(','))].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `${cardTitle}_Report_${startDate ? formatToDDMMYYYY(startDate) : 'all'}_to_${endDate ? formatToDDMMYYYY(endDate) : 'all'}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  // Export Excel (.xlsx)
  const downloadExcel = () => {
    const dataToExport = filtered;
    if (dataToExport.length === 0) {
      alert("No data available to export.");
      return;
    }
    const cardTitle = selectedCard === 'summary_revenue' ? 'Total_Revenue'
      : selectedCard === 'summary_payment' ? 'Payment_Received'
      : selectedCard === 'summary_outstanding' ? 'Outstanding'
      : selectedCard === 'summary_completed' ? 'Completed'
      : selectedCard === 'summary_closed' ? 'Closed_Orders'
      : 'Revenue_Summary';

    const excelData = dataToExport.map(r => {
      const displayEvName = (r.matchingEvents && r.matchingEvents.length > 0)
        ? r.matchingEvents.map(e => e.event_name || e.event_type || 'Event').join(' | ')
        : (r.eventName || '-');
      const displayEvDate = (r.matchingEvents && r.matchingEvents.length > 0)
        ? r.matchingEvents.map(e => formatToDDMMYYYY(e.event_date || e.event_start_date)).join(' | ')
        : (r.eventDate ? formatToDDMMYYYY(r.eventDate) : '-');

      return {
        'Order ID': r.orderId || '-',
        'Customer Name': r.customerName || '-',
        'Event Name': displayEvName,
        'Event Date': displayEvDate,
        'Total Revenue (₹)': r.totalRevenue || 0,
        'Payment Received (₹)': r.paymentReceived || 0,
        'Outstanding Balance (₹)': r.outstanding || 0,
        'Payment Status': r.paymentStatus || '-',
        'Current Status': r.currentStage || '-'
      };
    });

    const worksheet = XLSX.utils.json_to_sheet(excelData);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Report');
    XLSX.writeFile(workbook, `${cardTitle}_Report_${startDate ? formatToDDMMYYYY(startDate) : 'all'}_to_${endDate ? formatToDDMMYYYY(endDate) : 'all'}.xlsx`);
  };

  // Export PDF
  const downloadPDF = () => {
    const dataToExport = filtered;
    if (dataToExport.length === 0) {
      alert("No data available to export.");
      return;
    }
    const cardLabel = selectedCard === 'summary_revenue' ? 'Total Revenue'
      : selectedCard === 'summary_payment' ? 'Payment Received'
      : selectedCard === 'summary_outstanding' ? 'Outstanding'
      : selectedCard === 'summary_completed' ? 'Completed'
      : selectedCard === 'summary_closed' ? 'Closed Orders'
      : 'Revenue & Payment Summary';

    const cardTitle = selectedCard === 'summary_revenue' ? 'Total_Revenue'
      : selectedCard === 'summary_payment' ? 'Payment_Received'
      : selectedCard === 'summary_outstanding' ? 'Outstanding'
      : selectedCard === 'summary_completed' ? 'Completed'
      : selectedCard === 'summary_closed' ? 'Closed_Orders'
      : 'Revenue_Summary';

    const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();

    doc.setFontSize(15);
    doc.setFont('helvetica', 'bold');
    doc.text(`${cardLabel} Report`, 14, 15);
    doc.setFontSize(9);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(100, 100, 100);
    doc.text(`Generated on: ${formatToDDMMYYYY(new Date())} | Date Range: ${startDate ? formatToDDMMYYYY(startDate) : 'All'} to ${endDate ? formatToDDMMYYYY(endDate) : 'All'} | Total Records: ${dataToExport.length}`, 14, 22);

    const subTotalRev = dataToExport.reduce((s, r) => s + (r.totalRevenue || 0), 0);
    const subTotalRec = dataToExport.reduce((s, r) => s + (r.paymentReceived || 0), 0);
    const subTotalOut = dataToExport.reduce((s, r) => s + (r.outstanding || 0), 0);

    doc.setFontSize(9.5);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(24, 24, 27);
    doc.text(`Total Revenue: Rs.${subTotalRev.toLocaleString('en-IN')} | Received: Rs.${subTotalRec.toLocaleString('en-IN')} | Outstanding: Rs.${subTotalOut.toLocaleString('en-IN')}`, 14, 29);

    const printHeaderRow = (yPos: number) => {
      doc.setFillColor(39, 39, 42);
      doc.rect(10, yPos - 4.5, pageWidth - 20, 7.5, 'F');
      doc.setFontSize(8);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(255, 255, 255);
      doc.text('Order ID', 14, yPos);
      doc.text('Customer Name', 42, yPos);
      doc.text('Event Name', 84, yPos);
      doc.text('Event Date', 130, yPos);
      doc.text('Revenue (INR)', 160, yPos);
      doc.text('Received (INR)', 192, yPos);
      doc.text('Balance (INR)', 224, yPos);
      doc.text('Status', 256, yPos);
      doc.setDrawColor(63, 63, 70);
      doc.setLineWidth(0.3);
      doc.line(10, yPos + 3, pageWidth - 10, yPos + 3);
    };

    let y = 39;
    printHeaderRow(y);
    y += 7;

    dataToExport.forEach((r, idx) => {
      if (y > pageHeight - 16) {
        doc.addPage();
        y = 18;
        printHeaderRow(y);
        y += 7;
      }

      if (idx % 2 === 1) {
        doc.setFillColor(244, 244, 245);
        doc.rect(10, y - 4, pageWidth - 20, 6.5, 'F');
      }

      doc.setFontSize(7.5);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(39, 39, 42);

      const displayEvName = (r.matchingEvents && r.matchingEvents.length > 0)
        ? r.matchingEvents.map(e => e.event_name || e.event_type || 'Event').join(' | ')
        : (r.eventName || '-');
      const displayEvDate = (r.matchingEvents && r.matchingEvents.length > 0)
        ? r.matchingEvents.map(e => formatToDDMMYYYY(e.event_date || e.event_start_date)).join(' | ')
        : (r.eventDate ? formatToDDMMYYYY(r.eventDate) : '-');

      doc.text(String(r.orderId || '-').substring(0, 14), 14, y);
      doc.text(String(r.customerName || '-').substring(0, 20), 42, y);
      doc.text(String(displayEvName).substring(0, 22), 84, y);
      doc.text(String(displayEvDate).substring(0, 16), 130, y);
      doc.text(`Rs.${(r.totalRevenue || 0).toLocaleString('en-IN')}`, 160, y);
      doc.text(`Rs.${(r.paymentReceived || 0).toLocaleString('en-IN')}`, 192, y);
      doc.text(`Rs.${(r.outstanding || 0).toLocaleString('en-IN')}`, 224, y);
      doc.text(String(r.currentStage || r.paymentStatus || '-').substring(0, 16), 256, y);
      y += 6.5;
    });

    const totalPages = doc.internal.getNumberOfPages();
    for (let i = 1; i <= totalPages; i++) {
      doc.setPage(i);
      doc.setFontSize(7.5);
      doc.setTextColor(113, 113, 122);
      doc.text(`Page ${i} of ${totalPages}`, pageWidth - 25, pageHeight - 6);
      doc.text("Business Owner Dashboard — Financial Report", 14, pageHeight - 6);
    }

    doc.save(`${cardTitle}_Report_${startDate ? formatToDDMMYYYY(startDate) : 'all'}_to_${endDate ? formatToDDMMYYYY(endDate) : 'all'}.pdf`);
  };

  return (
    <div className="space-y-6 animate-in fade-in duration-200">
      
      {/* Header Banner */}
      <div className="bg-zinc-950/80 border border-zinc-850 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-xl">
        <div>
          <h2 className="text-sm font-black uppercase tracking-wider text-blue-400 font-mono flex items-center gap-2">
            <FileText className="w-4 h-4" />
            <span>REVENUE & PAYMENT SUMMARY</span>
          </h2>
          <p className="text-xs text-zinc-400 mt-0.5">
            Summary financial breakdown, search records, and downloadable executive reports.
          </p>
        </div>

        {/* Period Filter & Filter / Download Button */}
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedPeriod}
            onChange={(e) => setSelectedPeriod(e.target.value as RevenueSummaryPeriod)}
            className="bg-zinc-900 border border-zinc-800 text-amber-400 font-mono text-xs font-bold rounded-xl px-3 py-1.5 focus:outline-none focus:border-amber-500 cursor-pointer"
          >
            <option value="this_month">THIS MONTH</option>
            <option value="last_month">LAST MONTH</option>
            <option value="last_3_months">LAST 3 MONTHS</option>
            <option value="this_year">THIS YEAR</option>
            <option value="all">ALL TIME</option>
            <option value="custom">CUSTOM RANGE</option>
          </select>

          {hasActiveRevenueFilters && (
            <button
              type="button"
              onClick={handleResetRevenueFilters}
              className="flex items-center gap-1 px-2.5 py-1.5 bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 rounded-xl text-xs font-mono font-bold text-amber-400 hover:text-amber-300 transition-all cursor-pointer"
              title="Reset all Revenue & Payment Summary filters"
            >
              <RefreshCw className="w-3 h-3" />
              <span>Reset</span>
            </button>
          )}

          <button
            onClick={() => setShowFilters(!showFilters)}
            className={`flex items-center gap-1.5 px-3 py-1.5 bg-zinc-900 hover:bg-zinc-850 border rounded-xl text-xs font-bold transition-all cursor-pointer ${
              showFilters || hasActiveRevenueFilters ? 'border-amber-500/40 text-amber-400 bg-amber-500/5' : 'border-zinc-800 text-zinc-400'
            }`}
          >
            <Filter className="w-3.5 h-3.5" />
            <span>Filter / Download</span>
          </button>
        </div>
      </div>

      {/* Active Filter Badges Bar for Revenue & Payment Summary */}
      {hasActiveRevenueFilters && (
        <div className="bg-zinc-950/70 border border-zinc-850 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-zinc-400 flex items-center gap-1 mr-1">
              <Filter className="w-3 h-3 text-amber-400" />
              <span>Active Filters:</span>
            </span>

            {(revenueNormalizedBounds.start || revenueNormalizedBounds.end) && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[11px] font-mono">
                <span>
                  {selectedPeriod === 'this_month'
                    ? 'This Month'
                    : selectedPeriod === 'last_month'
                    ? 'Last Month'
                    : selectedPeriod === 'last_3_months'
                    ? 'Last 3 Months'
                    : selectedPeriod === 'this_year'
                    ? 'This Year'
                    : 'Custom Range'}:{' '}
                  {revenueNormalizedBounds.start ? formatDateDDMMYY(revenueNormalizedBounds.start) : 'Any'} –{' '}
                  {revenueNormalizedBounds.end ? formatDateDDMMYY(revenueNormalizedBounds.end) : 'Any'}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedPeriod('all');
                    setStartDate('');
                    setEndDate('');
                  }}
                  className="hover:text-white cursor-pointer"
                  title="Clear date range filter"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            )}

            {searchTerm.trim() && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-[11px] font-mono">
                <span>Search: &ldquo;{searchTerm.trim()}&rdquo;</span>
                <button
                  type="button"
                  onClick={() => setSearchTerm('')}
                  className="hover:text-white cursor-pointer"
                  title="Clear search filter"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            )}

            {selectedCard && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-blue-500/10 border border-blue-500/30 text-blue-300 text-[11px] font-mono">
                <span>
                  Card:{' '}
                  {selectedCard === 'summary_revenue'
                    ? 'Total Revenue'
                    : selectedCard === 'summary_payment'
                    ? 'Payment Received'
                    : selectedCard === 'summary_outstanding'
                    ? 'Outstanding'
                    : selectedCard === 'summary_completed'
                    ? 'Completed'
                    : 'Closed Orders'}
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedCard(null)}
                  className="hover:text-white cursor-pointer"
                  title="Clear selected card filter"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={handleResetRevenueFilters}
            className="text-xs font-mono font-bold text-rose-400 hover:text-rose-300 underline cursor-pointer"
          >
            Clear All
          </button>
        </div>
      )}

      {/* Revenue & Payment Summary Filter & Export Panel (scoped strictly to this Revenue section) */}
      {showFilters && (
        <div className="bg-zinc-950 border border-zinc-800 rounded-2xl p-4 space-y-4 animate-in fade-in duration-200 shadow-xl">
          <div className="flex items-center justify-between border-b border-zinc-850 pb-2.5">
            <div className="flex items-center gap-2">
              <Filter className="w-3.5 h-3.5 text-amber-400" />
              <span className="text-xs font-mono font-bold uppercase tracking-wider text-amber-400">
                Revenue & Payment Summary Filters
              </span>
              <span className="text-[10px] font-mono text-zinc-500 bg-zinc-900 px-2 py-0.5 rounded border border-zinc-800">
                Revenue Section Only
              </span>
            </div>
            <button
              type="button"
              onClick={() => setShowFilters(false)}
              className="text-zinc-500 hover:text-white p-1 rounded-lg hover:bg-zinc-850 transition-colors cursor-pointer"
              title="Close filter panel"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
            {/* Subtab Selector hidden visually per user requirement */}
            <div className="hidden">
              <button type="button" onClick={() => setPaymentTab('all')}>All Records</button>
              <button type="button" onClick={() => setPaymentTab('pending')}>Pending Payments</button>
              <button type="button" onClick={() => setPaymentTab('history')}>Payment History</button>
            </div>

            {/* Search */}
            <div className="relative w-full sm:w-72">
              <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-2.5" />
              <input
                type="text"
                placeholder="Search Order ID, Customer..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full bg-zinc-900 border border-zinc-800 rounded-xl pl-9 pr-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-amber-500 font-mono"
              />
            </div>

            {/* Dates */}
            <div className="flex items-center gap-2 text-xs font-mono w-full sm:w-auto">
              <span className="text-zinc-500 uppercase text-[10px] font-bold">Dates:</span>
              <div className="w-32">
                <DateFilterInput
                  value={startDate}
                  onChange={(val) => {
                    setStartDate(val);
                    if (val || endDate) {
                      setSelectedPeriod('custom');
                    } else {
                      setSelectedPeriod('all');
                    }
                  }}
                  className="bg-zinc-900 border border-zinc-800 rounded-xl px-2.5 py-1 text-zinc-200 text-xs"
                />
              </div>
              <span className="text-zinc-600">to</span>
              <div className="w-32">
                <DateFilterInput
                  value={endDate}
                  onChange={(val) => {
                    setEndDate(val);
                    if (val || startDate) {
                      setSelectedPeriod('custom');
                    } else {
                      setSelectedPeriod('all');
                    }
                  }}
                  className="bg-zinc-900 border border-zinc-800 rounded-xl px-2.5 py-1 text-zinc-200 text-xs"
                />
              </div>
            </div>
          </div>

          {/* Download Buttons Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-zinc-900">
            <span className="text-[11px] font-mono text-zinc-400">
              Active Records in Revenue: <span className="text-amber-400 font-bold">{filtered.length}</span>
            </span>
            <div className="flex items-center gap-2">
              <span className="text-[10px] font-mono font-bold text-zinc-500 uppercase tracking-wider mr-1">Download:</span>
              <button
                onClick={downloadPDF}
                className="px-3 py-1.5 rounded-xl bg-zinc-900 border border-zinc-700 text-zinc-200 hover:bg-zinc-800 text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-rose-400" />
                <span>PDF</span>
              </button>
              <button
                onClick={downloadExcel}
                className="px-3 py-1.5 rounded-xl bg-zinc-900 border border-zinc-700 text-zinc-200 hover:bg-zinc-800 text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-400" />
                <span>Excel (.xlsx)</span>
              </button>
              <button
                onClick={downloadCSV}
                className="px-3 py-1.5 rounded-xl bg-zinc-900 border border-zinc-700 text-zinc-200 hover:bg-zinc-800 text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-blue-400" />
                <span>CSV</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Monthly Revenue & Payment Summary Box (3 summary cards hidden per requirement) */}
      <div className="hidden bg-zinc-950 border border-zinc-850 rounded-2xl p-5 shadow-xl">
        <div className="flex items-center justify-between mb-4 pb-3 border-b border-zinc-900">
          <div className="text-xs font-mono font-bold text-amber-400 tracking-wider uppercase">
            {getPeriodLabel(selectedPeriod)}
          </div>
          <div className="text-[11px] font-mono text-zinc-400">
            Active Range: <span className="text-zinc-200">{formatDateDDMMYY(startDate)}</span> – <span className="text-zinc-200">{formatDateDDMMYY(endDate)}</span>
          </div>
        </div>

        <div className="hidden grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="hidden bg-zinc-900/90 border border-zinc-800 rounded-xl p-4 flex flex-col justify-between">
            <span className="text-[10px] font-mono font-bold uppercase tracking-widest text-zinc-400">TOTAL SALES</span>
            <div className="text-2xl font-black text-white font-mono mt-2">{formatINR(totalRevSum)}</div>
            <span className="text-[10px] font-mono text-blue-400 mt-1">Total order/sale value for selected period</span>
          </div>

          <div className="hidden bg-zinc-900/90 border border-zinc-800 rounded-xl p-4 flex flex-col justify-between">
            <span className="text-[10px] font-mono font-bold uppercase tracking-widest text-zinc-400">ADVANCE / PAYMENT RECEIVED</span>
            <div className="text-2xl font-black text-emerald-400 font-mono mt-2">{formatINR(totalRecSum)}</div>
            <span className="text-[10px] font-mono text-emerald-500/80 mt-1">Approved collections (Excl. Waiting Approval)</span>
          </div>

          <div className="hidden bg-zinc-900/90 border border-zinc-800 rounded-xl p-4 flex flex-col justify-between">
            <span className="text-[10px] font-mono font-bold uppercase tracking-widest text-zinc-400">BALANCE / PENDING</span>
            <div className="text-2xl font-black text-rose-400 font-mono mt-2">{formatINR(totalOutSum)}</div>
            <span className="text-[10px] font-mono text-rose-400/80 mt-1">Amount still pending / due</span>
          </div>
        </div>
      </div>

      {/* Summary KPI Highlights Row */}
      <div className="grid grid-cols-1 xs:grid-cols-2 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3.5 sm:gap-4">
        <CameraLensStatsCard
          label="Total Revenue"
          val={totalRevSum}
          isCurrency={true}
          currencyFormatter={formatINR}
          theme="blue"
          trendText="Gross Value"
          lensLabel="PRIME 50mm"
          chartPoints={[25, 35, 30, 45, 40, 55, 60]}
          onClick={() => setSelectedCard('summary_revenue')}
        />
        <CameraLensStatsCard
          label="Payment Received"
          val={totalRecSum}
          isCurrency={true}
          currencyFormatter={formatINR}
          theme="emerald"
          trendText="Collections"
          lensLabel="CINE 35mm"
          chartPoints={[20, 28, 25, 38, 35, 48, 52]}
          onClick={() => setSelectedCard('summary_payment')}
        />
        <CameraLensStatsCard
          label="Outstanding"
          val={totalOutSum}
          isCurrency={true}
          currencyFormatter={formatINR}
          theme="red"
          trendText="Balance Due"
          lensLabel="TELE 85mm"
          chartPoints={[15, 12, 18, 14, 10, 12, 8]}
          onClick={() => setSelectedCard('summary_outstanding')}
        />
        <CameraLensStatsCard
          label="Completed"
          val={completedCount}
          theme="amber"
          trendText="Projects Wrapped"
          lensLabel="PRIME 24mm"
          chartPoints={[10, 15, 12, 20, 18, 25, 28]}
          onClick={() => setSelectedCard('summary_completed')}
        />
        <CameraLensStatsCard
          label="Closed Orders"
          val={closedCount}
          theme="indigo"
          trendText="Settled Orders"
          lensLabel="TELE 135mm"
          chartPoints={[8, 12, 10, 16, 15, 22, 24]}
          onClick={() => setSelectedCard('summary_closed')}
        />
      </div>

      {/* Table */}
      <div className="bg-zinc-950 border border-zinc-850 rounded-2xl overflow-hidden shadow-2xl">
        {/* Filtered Table Top Bar with Title & Download Report options */}
        <div className="p-4 bg-zinc-900/70 border-b border-zinc-850 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 flex-wrap">
            <div className={`w-2.5 h-2.5 rounded-full ${
              selectedCard === 'summary_revenue' ? 'bg-blue-400'
              : selectedCard === 'summary_payment' ? 'bg-emerald-400'
              : selectedCard === 'summary_outstanding' ? 'bg-rose-400'
              : selectedCard === 'summary_completed' ? 'bg-amber-400'
              : selectedCard === 'summary_closed' ? 'bg-indigo-400'
              : 'bg-amber-400'
            }`} />
            <span className="text-xs font-mono font-bold uppercase tracking-wider text-zinc-200">
              {selectedCard === 'summary_revenue' && 'Total Revenue Records'}
              {selectedCard === 'summary_payment' && 'Payment Received Records'}
              {selectedCard === 'summary_outstanding' && 'Outstanding / Pending Records'}
              {selectedCard === 'summary_completed' && 'Completed Projects Records'}
              {selectedCard === 'summary_closed' && 'Closed Orders Records'}
              {!selectedCard && 'All Revenue & Payment Records'}
            </span>
            <span className="text-[10px] font-mono font-bold text-amber-400 bg-amber-500/10 px-2 py-0.5 rounded border border-amber-500/20">
              {filtered.length} {filtered.length === 1 ? 'Record' : 'Records'}
            </span>
            {startDate && endDate && (
              <span className="text-[10px] font-mono text-zinc-400 bg-zinc-900 px-2 py-0.5 rounded border border-zinc-800">
                {formatDateDDMMYY(startDate)} – {formatDateDDMMYY(endDate)}
              </span>
            )}
            {selectedCard && (
              <button
                type="button"
                onClick={() => setSelectedCard(null)}
                className="text-[10px] font-mono text-zinc-400 hover:text-white bg-zinc-800 hover:bg-zinc-750 px-2 py-0.5 rounded border border-zinc-700 transition-colors cursor-pointer ml-1"
                title="Reset card filter and show all"
              >
                Clear Filter
              </button>
            )}
          </div>

          {/* Download Report options for displayed/filtered data */}
          <div className="flex items-center gap-2">
            <span className="text-[10px] font-mono font-bold text-zinc-400 uppercase tracking-wider mr-1">Download Report:</span>
            <button
              type="button"
              onClick={downloadPDF}
              className="px-3 py-1.5 rounded-xl bg-zinc-900 border border-zinc-700 text-zinc-200 hover:bg-zinc-800 text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer shadow-sm transition-all"
              title="Download PDF"
            >
              <Download className="w-3.5 h-3.5 text-rose-400" />
              <span>PDF</span>
            </button>
            <button
              type="button"
              onClick={downloadExcel}
              className="px-3 py-1.5 rounded-xl bg-zinc-900 border border-zinc-700 text-zinc-200 hover:bg-zinc-800 text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer shadow-sm transition-all"
              title="Download Excel (.xlsx)"
            >
              <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-400" />
              <span>Excel (.xlsx)</span>
            </button>
            <button
              type="button"
              onClick={downloadCSV}
              className="px-3 py-1.5 rounded-xl bg-zinc-900 border border-zinc-700 text-zinc-200 hover:bg-zinc-800 text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer shadow-sm transition-all"
              title="Download CSV"
            >
              <Download className="w-3.5 h-3.5 text-blue-400" />
              <span>CSV</span>
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse min-w-max">
            <thead>
              <tr className="bg-zinc-900/80 border-b border-zinc-800 text-[11px] font-mono uppercase tracking-wider text-zinc-400">
                <th className="py-3 px-4">Order ID</th>
                <th className="py-3 px-4">Customer Name</th>
                <th className="py-3 px-4">Event Name & Date</th>
                <th className="py-3 px-4">Assigned Staff</th>
                <th className="py-3 px-4">Total Revenue</th>
                <th className="py-3 px-4">Payment Received</th>
                <th className="py-3 px-4">Outstanding</th>
                <th className="py-3 px-4">Payment Status</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-center">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-850 font-mono">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={10} className="py-8 text-center text-zinc-500">
                    No matching revenue records found for selected query and date range.
                  </td>
                </tr>
              ) : (
                filtered.map(r => (
                  <tr key={r.orderId} className={`hover:bg-zinc-900/50 transition-colors ${r.hasPendingApproval ? 'animate-row-blink bg-amber-500/10 border border-amber-500/30' : ''}`}>
                    <td className="py-3.5 px-4 font-bold text-amber-400">{r.orderId}</td>
                    <td className="py-3.5 px-4 font-sans font-bold text-zinc-200">{r.customerName}</td>
                    <td className="py-3.5 px-4 font-sans text-zinc-300">
                      {r.matchingEvents && r.matchingEvents.length > 1 ? (
                        <div className="space-y-1.5">
                          {r.matchingEvents.map((ev: any, idx: number) => (
                            <div key={idx} className={idx > 0 ? "pt-1 border-t border-zinc-800/60" : ""}>
                              <div className="font-semibold text-zinc-200">{ev.event_name || ev.event_type || `Event ${idx + 1}`}</div>
                              <div className="text-[10px] font-mono text-zinc-500">{formatDateDDMMYY(ev.event_date || ev.event_start_date)}</div>
                            </div>
                          ))}
                        </div>
                      ) : r.matchingEvents && r.matchingEvents.length === 1 ? (
                        <div>
                          <div className="font-semibold text-zinc-200">{r.matchingEvents[0].event_name || r.matchingEvents[0].event_type || r.eventName}</div>
                          <div className="text-[10px] font-mono text-zinc-500">{formatDateDDMMYY(r.matchingEvents[0].event_date || r.eventDate)}</div>
                        </div>
                      ) : (
                        <div>
                          <div>{r.eventName}</div>
                          <div className="text-[10px] font-mono text-zinc-500">{formatDateDDMMYY(r.eventDate)}</div>
                        </div>
                      )}
                    </td>
                    <td className="py-3.5 px-4 font-sans">
                      <AssignedStaffDropdown orderId={r.orderId} leadId={r.leadId} />
                    </td>
                    <td className="py-3.5 px-4 font-bold text-white">{formatINR(r.totalRevenue)}</td>
                    <td className="py-3.5 px-4">
                      <button
                        onClick={() => setSelectedPaymentHistoryOrder(r)}
                        className="text-emerald-400 font-bold hover:text-emerald-300 hover:underline transition-colors focus:outline-none"
                      >
                        {formatINR(r.paymentReceived)}
                      </button>
                    </td>
                    <td className="py-3.5 px-4 text-rose-400 font-bold">{formatINR(r.outstanding)}</td>
                    <td className="py-3.5 px-4">
                      <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                        r.paymentStatus === 'Fully Paid'
                          ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                          : r.paymentStatus === 'Waiting for Approval'
                          ? 'bg-amber-500/20 text-amber-300 border-amber-500/40 animate-pulse'
                          : r.paymentStatus === 'Partially Paid'
                          ? 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                          : 'bg-rose-500/10 text-rose-400 border-rose-500/20'
                      }`}>
                        {r.paymentStatus}
                      </span>
                    </td>
                    <td className="py-3.5 px-4">
                      <span className="px-2.5 py-1 rounded bg-zinc-900 border border-zinc-800 text-zinc-300 text-[10px]">
                        {r.currentStage}
                      </span>
                    </td>
                    <td className="py-3.5 px-4 text-center">
                      <div className="flex items-center justify-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            const fullOrder = orders.find(o => o.order_id === r.orderId || o.lead_id === r.leadId) || r;
                            setSelectedPaymentHistoryOrder(fullOrder);
                          }}
                          className="hidden items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 text-xs font-mono font-bold transition-all cursor-pointer shadow-sm"
                          title="View Payment Details & Approval"
                        >
                          <History className="w-3.5 h-3.5" />
                          <span>View/Details</span>
                        </button>
                        <select
                          onChange={(e) => {
                            const val = e.target.value;
                            const fullOrder = orders.find(o => o.order_id === r.orderId || o.lead_id === r.leadId) || r;
                            if (val === 'payment_history') {
                              setSelectedPaymentHistoryOrder(fullOrder);
                            } else if (val === 'add_note') {
                              setNoteModalOrder(fullOrder);
                            }
                            e.target.value = "";
                          }}
                          defaultValue=""
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-mono font-bold transition-all cursor-pointer shadow-sm focus:outline-none bg-zinc-900 border border-zinc-800 text-zinc-300 hover:bg-zinc-800"
                          title="More Actions"
                        >
                          <option value="" disabled>More ▾</option>
                          <option value="payment_history">Payment Details</option>
                          <option value="add_note">VIEW/ADD NOTE</option>
                        </select>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* CARD DETAIL POPUP/MODAL */}
      <BusinessOwnerCardDetailModal
        isOpen={selectedCard !== null && selectedCard.startsWith('summary_')}
        onClose={() => setSelectedCard(null)}
        title={modalTitleAndMeta.title}
        subtitle={startDate && endDate ? `${formatReportDate(startDate)} – ${formatReportDate(endDate)}` : ''}
        accentColor={modalTitleAndMeta.accentColor}
        data={modalData}
        columns={modalColumns}
        totalLabel={modalTitleAndMeta.totalLabel}
        totalValue={modalTitleAndMeta.totalValue}
        filterDescription={modalTitleAndMeta.filterDescription}
        onDownloadPDF={downloadPDF}
        onDownloadExcel={downloadExcel}
        onDownloadCSV={downloadCSV}
        cardType={selectedCard || undefined}
      />

      {/* PAYMENT HISTORY MODAL */}
      <PaymentHistoryModal
        isOpen={selectedPaymentHistoryOrder !== null}
        onClose={() => setSelectedPaymentHistoryOrder(null)}
        order={selectedPaymentHistoryOrder}
        payments={payments}
        orders={orders}
        leads={leads}
      />

      {/* ORDER HISTORY & TIMELINE AUDIT MODAL */}
      <OrderHistoryModal
        isOpen={selectedHistoryOrder !== null}
        onClose={() => setSelectedHistoryOrder(null)}
        order={selectedHistoryOrder}
      />

      {/* ADD NOTE MODAL */}
      {noteModalOrder && (
        <AddNoteModal
          isOpen={noteModalOrder !== null}
          onClose={() => setNoteModalOrder(null)}
          leadId={noteModalOrder.lead_id || noteModalOrder.order_id}
          orderId={noteModalOrder.order_id}
          customerName={noteModalOrder.customer_name || 'Customer'}
        />
      )}

      {/* NOTES HISTORY MODAL */}
      {selectedNotesModal && (
        <div 
          className="fixed inset-0 bg-black/85 backdrop-blur-md z-[2000200] flex items-center justify-center p-3 sm:p-6 animate-in fade-in duration-150"
          onClick={() => setSelectedNotesModal(null)}
        >
          <div 
            className="bg-zinc-950 border border-zinc-800 rounded-2xl w-full max-w-xl shadow-2xl flex flex-col max-h-[85vh] overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-zinc-800 bg-zinc-900/90 flex items-center justify-between gap-3 shrink-0">
              <div>
                <h4 className="text-base font-bold text-white font-sans flex items-center gap-2">
                  <FileText className="w-4 h-4 text-amber-400" />
                  <span>Notes History — {selectedNotesModal.customerName}</span>
                </h4>
                <p className="text-xs text-zinc-400 font-mono mt-0.5">
                  Complete chronological history of notes entered by Sales, Operations, and Production staff.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedNotesModal(null)}
                className="p-1.5 rounded-xl text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors cursor-pointer border-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto flex-1 custom-scrollbar space-y-3">
              {selectedNotesModal.notes.map((n, idx) => (
                <div key={n.id || idx} className="p-3.5 rounded-xl bg-zinc-900/60 border border-zinc-800 space-y-2">
                  <div className="flex items-center justify-between text-xs font-mono">
                    <span className="text-amber-400 font-bold">{n.staff}</span>
                    <span className="text-zinc-500 text-[11px]">{n.formattedDate}</span>
                  </div>
                  <p className="text-xs text-zinc-200 font-sans leading-relaxed whitespace-pre-wrap">
                    {n.text}
                  </p>
                </div>
              ))}
            </div>

            <div className="px-5 py-3 border-t border-zinc-800 bg-zinc-900/60 flex items-center justify-end shrink-0">
              <button
                type="button"
                onClick={() => setSelectedNotesModal(null)}
                className="px-4 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-750 text-white font-medium text-xs cursor-pointer transition-colors border-0"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};

/* ============================================================================
   REVIEW & CLOSE MODAL
   ============================================================================ */
interface ReviewAndCloseModalProps {
  order: Order;
  leads: Lead[];
  production: Production[];
  payments: Payment[];
  currentRole?: UserRole;
  onClose: () => void;
  onApprove: () => Promise<void> | void;
  onReject?: () => void;
}

function formatDeliverableDisplay(item: any): string {
  if (item === null || item === undefined) return '';
  if (typeof item === 'string') return item;
  if (typeof item === 'number') return String(item);
  if (typeof item === 'object') {
    const name = item.name || item.text || item.deliverable || item.title || item.label || '';
    const qty = item.qty || item.quantity || item.count || 1;
    if (name) {
      return Number(qty) > 1 ? `${qty} × ${name}` : String(name);
    }
    return '';
  }
  return String(item);
}

const ReviewAndCloseModal: React.FC<ReviewAndCloseModalProps> = ({
  order,
  leads = [],
  production = [],
  payments = [],
  currentRole = 'Business Owner',
  onClose,
  onApprove,
  onReject
}) => {
  const { editorAssignments = [], quotations = [], clientAcceptanceVerifications = [] } = useRole();
  const isApprovingRef = useRef(false);
  const [isApproving, setIsApproving] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);
  const [showFinalImageLightbox, setShowFinalImageLightbox] = useState(false);

  const handleApproveSubmit = async () => {
    if (isApprovingRef.current || isApproving) return;
    isApprovingRef.current = true;
    setIsApproving(true);
    setApproveError(null);
    try {
      await onApprove();
      // Auto-close is handled by parent resetting the modal order state
    } catch (err: any) {
      setApproveError(err.message || "Database update failed");
      setIsApproving(false);
      isApprovingRef.current = false;
    }
  };

  // Background scroll lock is managed centrally by modalViewportHandler

  const lead = (leads || []).find(l => l && (order && (l.lead_id === order.lead_id || l.lead_id === order.order_id)));
  const prod = (production || []).find(p => p && (order && (p.tracking_id === order.lead_id || p.order_id === order.lead_id || p.tracking_id === order.order_id || p.order_id === order.order_id)));
  const pay = (payments || []).find(p => p && (order && (p.order_id === order.order_id || p.lead_id === order.lead_id || p.order_id === order.lead_id)));

  const customerMobile = order?.customer_phone || order?.mobile || lead?.phone || lead?.mobile || pay?.customer_phone || 'N/A';
  const isBusinessOwner = currentRole === 'Business Owner';

  // Extract ALL events separately for this order
  const resolvedEvents = useMemo(() => {
    try {
      const rawLeadEvents = lead?.events && Array.isArray(lead.events) && lead.events.length > 0 ? lead.events : [];
      const deserialized = (!rawLeadEvents || rawLeadEvents.length === 0) && (lead?.notes_special_customizations || order?.notes_special_customizations)
        ? deserializeLeadEvents(lead?.notes_special_customizations || order?.notes_special_customizations).events
        : [];

      const combined = rawLeadEvents.length > 0 ? rawLeadEvents : (deserialized.length > 0 ? deserialized : []);

      if (combined && combined.length > 0) {
        const eventsList = combined.map((ev: any, idx: number) => {
          if (!ev) return {
            id: `ev_${idx + 1}`,
            eventName: `Event ${idx + 1}`,
            eventType: 'Photography & Videography',
            eventDate: order?.event_date || 'N/A',
            eventTime: order?.event_time || 'N/A',
            eventLocation: order?.location || 'N/A',
            googleMapsLink: null,
            deliverables: ['Full Coverage'],
            assignments: []
          };

          const rawEType = ev.event_type || lead?.event_type || order?.event_type || 'N/A';
          const eType = rawEType === 'Other' ? (ev.custom_event_type || 'Other') : rawEType;

          let eName = 'N/A';
          if (ev.event_name === 'Other') {
            eName = ev.custom_event_name || 'Other';
          } else if (ev.custom_event_name && ev.custom_event_name.trim() !== '') {
            eName = ev.custom_event_name;
          } else if (ev.event_name && ev.event_name.trim() !== '') {
            eName = ev.event_name;
          } else if (eType && eType !== 'N/A') {
            eName = eType;
          } else {
            eName = `Event ${idx + 1}`;
          }

          const eDate = ev.event_date || order?.event_date || lead?.event_date || 'N/A';
          const eTime = ev.event_start_time || ev.event_time || order?.event_time || lead?.event_time || 'N/A';
          const eLocation = ev.venue || ev.location || order?.venue || order?.location || lead?.venue || lead?.location || 'N/A';
          const eMapsLink = ev.google_maps_link || order?.google_maps_link || lead?.google_maps_link || null;

          // Deliverables assigned for this event
          const matchedAssignments = (editorAssignments || []).filter((a: any) =>
            a && (a.event_id === ev.event_id || a.event_id === ev.id || a.event_id === `ev_${idx + 1}`)
          );

          let deliverablesList: string[] = [];
          if (ev.deliverables && Array.isArray(ev.deliverables) && ev.deliverables.length > 0) {
            deliverablesList = ev.deliverables.map(formatDeliverableDisplay).filter(Boolean);
          } else if (ev.assigned_deliverables && Array.isArray(ev.assigned_deliverables) && ev.assigned_deliverables.length > 0) {
            deliverablesList = ev.assigned_deliverables.map(formatDeliverableDisplay).filter(Boolean);
          } else if (matchedAssignments.length > 0) {
            deliverablesList = matchedAssignments.map((a: any) => `${a.speciality || 'Deliverable'} (${a.staff_name || 'Editor'})`);
          } else {
            deliverablesList = order?.deliverables && Array.isArray(order.deliverables) && order.deliverables.length > 0
              ? order.deliverables.map(formatDeliverableDisplay).filter(Boolean)
              : [order?.custom_event_name || order?.event_type || 'Full Coverage'];
          }

          return {
            id: ev.event_id || ev.id || `ev_${idx + 1}`,
            eventName: eName,
            eventType: eType,
            eventDate: eDate,
            eventTime: eTime,
            eventLocation: eLocation,
            googleMapsLink: eMapsLink,
            deliverables: deliverablesList,
            assignments: matchedAssignments,
            createdAt: new Date(ev?.created_at || ev?.createdAt || 0).getTime() || 0
          };
        });

        eventsList.sort((a, b) => {
          const tA = a.eventDate && a.eventDate !== 'N/A' ? new Date(a.eventDate).getTime() : 0;
          const tB = b.eventDate && b.eventDate !== 'N/A' ? new Date(b.eventDate).getTime() : 0;
          if (tA && tB && tA !== tB) return tB - tA;
          if (tA && !tB) return -1;
          if (!tA && tB) return 1;
          if (a.createdAt && b.createdAt && a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
          return String(b.id || '').localeCompare(String(a.id || ''));
        });

        return eventsList;
      }

      // Fallback single event if no event array exists
      const eName = order?.custom_event_name || order?.event_name || order?.event_type || lead?.custom_event_name || lead?.event_type || 'Photography & Videography';
      const eType = order?.event_type || lead?.event_type || 'N/A';
      const eDate = order?.event_date || lead?.event_date || 'N/A';
      const eTime = order?.event_time || lead?.event_time || 'N/A';
      const eLocation = order?.venue || order?.location || lead?.venue || lead?.location || 'N/A';
      const eMapsLink = order?.google_maps_link || lead?.google_maps_link || null;

      const orderAssignments = (editorAssignments || []).filter((a: any) =>
        a && (
          a.production_id === prod?.production_id ||
          a.order_id === order?.order_id ||
          a.order_id === order?.lead_id ||
          a.order_id === prod?.tracking_id
        )
      );

      let delivs = order?.deliverables && Array.isArray(order.deliverables) && order.deliverables.length > 0
        ? order.deliverables.map(formatDeliverableDisplay).filter(Boolean)
        : prod?.deliverables && Array.isArray(prod.deliverables)
        ? prod.deliverables.map(formatDeliverableDisplay).filter(Boolean)
        : [];

      if (delivs.length === 0 && orderAssignments.length > 0) {
        delivs = orderAssignments.map((a: any) => `${a.speciality || 'Deliverable'} (${a.staff_name || 'Editor'})`);
      }
      if (delivs.length === 0) {
        delivs = ['Full Coverage'];
      }

      return [{
        id: order?.event_id || 'ev_1',
        eventName: eName,
        eventType: eType,
        eventDate: eDate,
        eventTime: eTime,
        eventLocation: eLocation,
        googleMapsLink: eMapsLink,
        deliverables: delivs,
        assignments: orderAssignments
      }];
    } catch (e) {
      console.warn("Error resolving events for Review modal:", e);
      return [{
        id: 'ev_fallback',
        eventName: order?.custom_event_name || order?.event_type || 'Photography & Videography',
        eventType: order?.event_type || 'Standard Event',
        eventDate: order?.event_date || 'N/A',
        eventTime: order?.event_time || 'N/A',
        eventLocation: order?.location || 'N/A',
        googleMapsLink: null,
        deliverables: ['Full Coverage'],
        assignments: []
      }];
    }
  }, [order, lead, prod, editorAssignments]);

  if (!order || typeof document === 'undefined') return null;

  return createPortal(
    <div 
      className="fixed inset-0 bg-black/85 backdrop-blur-md z-[200] flex items-center justify-center p-4 overflow-y-auto"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div 
        className="bg-zinc-950 border border-zinc-800 rounded-2xl w-full max-w-3xl 2xl:max-w-5xl min-[1920px]:max-w-[1200px] min-[2560px]:max-w-[1600px] min-[3840px]:max-w-[2000px] shadow-2xl relative animate-in fade-in zoom-in-95 duration-200 flex flex-col max-h-[90vh] my-auto"
        onClick={(e) => e.stopPropagation()}
      >
        
        {/* Modal Header */}
        <div className="flex items-start justify-between p-6 pb-4 border-b border-zinc-850 shrink-0">
          <div>
            <div className="flex items-center gap-2 mb-1">
              <span className="px-2.5 py-0.5 rounded-full bg-amber-500/10 text-amber-400 border border-amber-500/30 text-[10px] font-mono font-bold uppercase tracking-wider">
                Business Owner Review
              </span>
              <span className="text-xs font-mono text-zinc-500 truncate">Order ID: {order?.order_id || 'N/A'}</span>
            </div>
            <h2 className="text-xl font-black text-white">
              Final Approval & Order Review
            </h2>
            <p className="text-xs text-zinc-400 mt-0.5 hidden sm:block">
              Review completed workflow and client acceptance before closing this order.
            </p>
          </div>

          <button
            onClick={onClose}
            className="p-2 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-white hover:bg-zinc-800 cursor-pointer transition-colors shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Modal Content */}
        <div className="p-6 space-y-4 overflow-y-auto flex-1">
          
          {/* Section 1: Customer Details */}
          <div className="bg-zinc-900/60 border border-zinc-800 rounded-xl p-4">
            <h3 className="text-xs font-mono font-bold uppercase tracking-wider text-amber-400 flex items-center gap-1.5 mb-3">
              <User className="w-3.5 h-3.5" />
              <span>Customer Details</span>
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div>
                <span className="text-[10px] font-mono uppercase text-zinc-500 block font-bold">Customer Name</span>
                <span className="text-zinc-100 font-bold">{order?.customer_name || 'N/A'}</span>
              </div>
              <div>
                <span className="text-[10px] font-mono uppercase text-zinc-500 block font-bold">Mobile Number</span>
                <span className="text-zinc-200 font-mono">{customerMobile}</span>
              </div>
              <div>
                <span className="text-[10px] font-mono uppercase text-zinc-500 block font-bold">Order ID</span>
                <span className="text-amber-400 font-mono font-bold">{order?.order_id || 'N/A'}</span>
              </div>
            </div>
          </div>

          {/* Section 2: ALL Events (MULTIPLE EVENTS SEPARATELY) */}
          <div className="bg-zinc-900/60 border border-zinc-800 rounded-xl p-4 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-mono font-bold uppercase tracking-wider text-purple-400 flex items-center gap-1.5">
                <CalendarIcon className="w-3.5 h-3.5" />
                <span>Event Details ({resolvedEvents.length})</span>
              </h3>
              <span className="text-[10px] font-mono text-zinc-500 uppercase hidden sm:block">
                {resolvedEvents.length} Event{resolvedEvents.length > 1 ? 's' : ''} in Order
              </span>
            </div>

            <div className="space-y-3">
              {resolvedEvents.map((ev, idx) => (
                <div key={ev.id || idx} className="bg-zinc-950/80 border border-zinc-800/80 rounded-lg p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between pb-2 border-b border-zinc-850">
                    <span className="px-2 py-0.5 rounded bg-purple-500/10 text-purple-300 border border-purple-500/30 text-[10px] font-mono font-bold uppercase tracking-wider">
                      EVENT {idx + 1}
                    </span>
                    <span className="text-xs font-bold text-zinc-200">{ev.eventName}</span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                    <div className="sm:col-span-2 md:col-span-1">
                      <span className="text-[10px] font-mono uppercase text-zinc-500 block font-bold">Event Name</span>
                      <span className="text-zinc-100 font-bold">{ev.eventName}</span>
                    </div>
                    <div>
                      <span className="text-[10px] font-mono uppercase text-zinc-500 block font-bold">Event Type</span>
                      <span className="text-zinc-200 font-mono">{ev.eventType}</span>
                    </div>
                    <div>
                      <span className="text-[10px] font-mono uppercase text-zinc-500 block font-bold">Event Date</span>
                      <span className="text-zinc-200 font-mono">{formatDateDDMMYY(ev.eventDate) || ev.eventDate}</span>
                    </div>
                    <div>
                      <span className="text-[10px] font-mono uppercase text-zinc-500 block font-bold">Event Time</span>
                      <span className="text-zinc-200 font-mono">{formatTime12Hour(ev.eventTime) || ev.eventTime || 'N/A'}</span>
                    </div>
                    <div className="sm:col-span-2 md:col-span-3">
                      <span className="text-[10px] font-mono uppercase text-zinc-500 block font-bold mb-1">Event Location / Google Maps Link</span>
                      {ev.googleMapsLink ? (
                        <a 
                          href={ev.googleMapsLink} 
                          target="_blank" 
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-500/10 hover:bg-blue-500/20 border border-blue-500/30 text-blue-400 text-[11px] font-mono font-bold transition-colors cursor-pointer"
                        >
                          <ExternalLink className="w-3 h-3" />
                          <span className="truncate max-w-[200px] sm:max-w-xs">Open Google Maps</span>
                        </a>
                      ) : (
                        <span className="text-zinc-200 font-mono truncate block" title={ev.eventLocation}>
                          {ev.eventLocation && ev.eventLocation !== 'N/A' ? ev.eventLocation : 'N/A'}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Assigned Deliverables */}
                  <div className="pt-2 border-t border-zinc-900/80">
                    <span className="text-[10px] font-mono uppercase text-zinc-500 block font-bold mb-1">Assigned Deliverables</span>
                    <div className="flex flex-wrap gap-1.5">
                      {Array.isArray(ev.deliverables) && ev.deliverables.length > 0 ? (
                        ev.deliverables.map((deliv: any, dIdx: number) => (
                          <span key={dIdx} className="px-2 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-zinc-300 text-[11px] font-mono">
                            {formatDeliverableDisplay(deliv)}
                          </span>
                        ))
                      ) : (
                        <span className="text-zinc-500 italic text-xs font-mono">No specific deliverables listed</span>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Section 3: Final Image (Visual Proof of Final Delivery) */}
          {(() => {
            const valUploads = (prod?.validated_server_uploads && typeof prod.validated_server_uploads === 'object')
              ? prod.validated_server_uploads
              : {};
            const matchIds = [
              order?.order_id,
              order?.lead_id,
              (prod as any)?.order_id,
              prod?.tracking_id,
              prod?.production_id
            ].filter(Boolean).map(v => String(v).trim().toLowerCase());
            const matchingVerifs = (clientAcceptanceVerifications || []).filter((v: any) => {
              if (!v.final_image_url) return false;
              const vOrd = String(v.order_id || '').trim().toLowerCase();
              const vProd = String(v.final_image_production_id || '').trim().toLowerCase();
              return (vProd && matchIds.includes(vProd)) || (vOrd && matchIds.includes(vOrd));
            });
            const prodIdLower = String(prod?.production_id || '').trim().toLowerCase();
            const matchingVerif =
              matchingVerifs.find((v: any) => prodIdLower && String(v.final_image_production_id || '').trim().toLowerCase() === prodIdLower) ||
              matchingVerifs[0];
            const rawFinalUrl =
              (valUploads as any).final_image_url ||
              (prod as any)?.final_image_url ||
              matchingVerif?.final_image_url ||
              '';
            const resolvedFinalUrl = resolveStorageUrl(rawFinalUrl) || (rawFinalUrl ? String(rawFinalUrl).trim() : null);
            const finalFileName =
              (valUploads as any).final_image_name ||
              (prod as any)?.final_image_name ||
              matchingVerif?.final_image_name ||
              '';
            const finalUploadedAt =
              (valUploads as any).final_image_uploaded_at ||
              (prod as any)?.final_image_uploaded_at ||
              matchingVerif?.final_image_uploaded_at ||
              matchingVerif?.updated_at ||
              '';
            const finalEventName =
              (valUploads as any).final_image_event_name ||
              (prod as any)?.final_image_event_name ||
              matchingVerif?.final_image_event_name ||
              resolvedEvents[0]?.eventName ||
              order?.custom_event_name ||
              order?.event_type ||
              'Main Event';
            const finalProjectId =
              (valUploads as any).final_image_production_id ||
              prod?.production_id ||
              order?.order_id ||
              'N/A';

            return (
              <div className="bg-zinc-900/60 border border-zinc-800 rounded-xl p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-mono font-bold uppercase tracking-wider text-emerald-400 flex items-center gap-1.5">
                    <ImageIcon className="w-3.5 h-3.5" />
                    <span>Final Image (Final Delivery Proof)</span>
                  </h3>
                  <span className={`px-2 py-0.5 rounded-md text-[10px] font-mono font-bold border ${
                    resolvedFinalUrl
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                      : 'bg-zinc-900 text-zinc-400 border-zinc-700'
                  }`}>
                    {resolvedFinalUrl ? 'Uploaded' : 'Not Uploaded'}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-[11px] font-mono bg-zinc-950/70 border border-zinc-800/80 rounded-lg p-2.5">
                  <div className="min-w-0">
                    <span className="text-[10px] uppercase text-zinc-500 block font-bold">Customer</span>
                    <span className="text-zinc-200 font-bold truncate block">{order?.customer_name || 'N/A'}</span>
                  </div>
                  <div className="min-w-0">
                    <span className="text-[10px] uppercase text-zinc-500 block font-bold">Project ID</span>
                    <span className="text-amber-400 font-bold truncate block">{finalProjectId}</span>
                  </div>
                  <div className="min-w-0">
                    <span className="text-[10px] uppercase text-zinc-500 block font-bold">Event</span>
                    <span className="text-zinc-200 font-bold truncate block">{finalEventName}</span>
                  </div>
                </div>

                {resolvedFinalUrl ? (
                  <div className="space-y-3">
                    <div
                      onClick={() => setShowFinalImageLightbox(true)}
                      className="relative group cursor-pointer rounded-xl overflow-hidden border border-emerald-500/30 bg-zinc-950"
                    >
                      <SafeProofImage
                        url={resolvedFinalUrl}
                        alt={`Final Delivery Image - ${order?.customer_name || 'Order'}`}
                        containerClassName="relative overflow-hidden h-52 sm:h-64 bg-zinc-950 flex items-center justify-center"
                        className="w-full h-full object-contain"
                        onClick={() => setShowFinalImageLightbox(true)}
                        showExternalLink={false}
                      />
                      <div className="absolute top-2.5 right-2.5 px-2.5 py-1 rounded-lg bg-black/75 border border-zinc-700 text-white text-[10px] font-mono flex items-center gap-1.5">
                        <Maximize2 className="w-3 h-3 text-emerald-400" />
                        <span>Click to Enlarge</span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <div className="font-mono text-zinc-200 font-semibold truncate">{finalFileName || 'Final Delivered Image'}</div>
                        {finalUploadedAt && (
                          <div className="text-[10px] font-mono text-zinc-400">
                            Uploaded: {formatDateDDMMYY(finalUploadedAt)}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => setShowFinalImageLightbox(true)}
                          className="px-3 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>View Full Image</span>
                        </button>
                        <a
                          href={resolvedFinalUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 text-xs font-mono font-bold flex items-center gap-1.5 transition-colors"
                        >
                          <ExternalLink className="w-3.5 h-3.5 text-sky-400" />
                          <span>Open Original</span>
                        </a>
                      </div>
                    </div>

                    {showFinalImageLightbox && (
                      <div
                        className="fixed inset-0 bg-black/95 backdrop-blur-md z-[360] flex flex-col items-center justify-center p-3 sm:p-6"
                        onClick={() => setShowFinalImageLightbox(false)}
                      >
                        <div
                          className="w-full max-w-4xl bg-zinc-950 border border-zinc-800 rounded-2xl overflow-hidden shadow-2xl flex flex-col max-h-[92vh]"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="px-4 py-3 border-b border-zinc-800 flex items-center justify-between gap-3">
                            <div className="min-w-0">
                              <div className="text-xs font-mono font-bold uppercase tracking-wider text-emerald-400">
                                Final Image — {order?.customer_name || 'Customer'}
                              </div>
                              <div className="text-[11px] text-zinc-400 font-mono truncate">
                                {finalProjectId} • {finalEventName} {finalFileName ? `• ${finalFileName}` : ''}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => setShowFinalImageLightbox(false)}
                              className="p-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-400 hover:text-white cursor-pointer"
                            >
                              <X className="w-5 h-5" />
                            </button>
                          </div>
                          <div className="flex-1 overflow-auto p-3 sm:p-4 bg-black flex items-center justify-center">
                            <img
                              src={resolvedFinalUrl}
                              alt={`Final Delivery Image - ${order?.customer_name || 'Order'}`}
                              referrerPolicy="no-referrer"
                              className="max-w-full max-h-[75vh] object-contain rounded-lg"
                            />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="bg-zinc-950/70 border border-dashed border-zinc-800 rounded-xl p-5 text-center space-y-1">
                    <div className="text-xs font-mono font-bold text-zinc-300">Not Uploaded</div>
                    <p className="text-[11px] text-zinc-500 font-sans">
                      No Final Image has been uploaded in Production Dashboard → Client Approval for this project yet.
                    </p>
                  </div>
                )}
              </div>
            );
          })()}
        </div>

        {/* Modal Action Bar */}
        <div className="p-4 sm:p-6 pt-4 border-t border-zinc-850 flex flex-col sm:flex-row items-center justify-between gap-4 shrink-0 bg-zinc-950 rounded-b-2xl">
          <p className="text-xs text-zinc-500 text-center sm:text-left">
            {isBusinessOwner ? (
              <>Confirms final verification. The order status will automatically update to <strong className="text-emerald-400">Order Closed</strong>.</>
            ) : (
              <span className="text-amber-400 font-bold">Only the Business Owner role can close orders.</span>
            )}
          </p>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 w-full sm:w-auto relative">
            {approveError && (
              <div className="absolute bottom-[calc(100%+24px)] right-0 p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-400 text-xs font-mono font-bold text-center flex items-center justify-center gap-2 z-10 w-full sm:w-max max-w-sm whitespace-normal shadow-xl">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>ORDER CLOSE FAILED: {approveError}</span>
              </div>
            )}
            <button
              onClick={onClose}
              disabled={isApproving}
              className="px-4 py-2.5 rounded-xl bg-zinc-900 border border-zinc-800 text-xs font-bold text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors cursor-pointer text-center disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Cancel
            </button>

            {/* Reject button hidden as per user request */}

            {isBusinessOwner && (
              <button
                onClick={handleApproveSubmit}
                disabled={isApproving}
                className="px-5 py-2.5 rounded-xl bg-amber-500 text-black font-black text-xs hover:bg-amber-400 transition-all cursor-pointer shadow-lg flex justify-center items-center gap-2 disabled:opacity-75 disabled:cursor-not-allowed"
              >
                {isApproving ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    <span>Approving & Closing...</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="w-4 h-4" />
                    <span>Approve & Close Order</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>

      </div>
    </div>,
    document.body
  );
};

/* ============================================================================
   UNLOCK REQUEST REVIEW MODAL
   ============================================================================ */
interface UnlockRequestReviewModalProps {
  unlockRequestModal: any;
  onClose: () => void;
  onReject: (item: any) => Promise<void> | void;
  onApprove: (item: any) => Promise<void> | void;
}

const UnlockRequestReviewModal: React.FC<UnlockRequestReviewModalProps> = ({
  unlockRequestModal,
  onClose,
  onReject,
  onApprove
}) => {
  const [isApproving, setIsApproving] = useState(false);
  const [isRejecting, setIsRejecting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const isBusyRef = useRef(false);

  // Background scroll lock is managed centrally by modalViewportHandler

  const handleApproveClick = async () => {
    if (isBusyRef.current || isApproving || isRejecting) return;
    isBusyRef.current = true;
    setIsApproving(true);
    setErrorMsg(null);
    try {
      await onApprove(unlockRequestModal);
    } catch (err: any) {
      console.error("[UnlockRequestReviewModal] Error approving unlock:", err);
      setErrorMsg(err.message || 'Failed to approve unlock request. Please try again.');
      setIsApproving(false);
      isBusyRef.current = false;
    }
  };

  const handleRejectClick = async () => {
    if (isBusyRef.current || isApproving || isRejecting) return;
    isBusyRef.current = true;
    setIsRejecting(true);
    setErrorMsg(null);
    try {
      await onReject(unlockRequestModal);
    } catch (err: any) {
      console.error("[UnlockRequestReviewModal] Error rejecting unlock:", err);
      setErrorMsg(err.message || 'Failed to reject unlock request. Please try again.');
      setIsRejecting(false);
      isBusyRef.current = false;
    }
  };

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div 
      className="fixed inset-0 bg-black/85 z-[200] flex items-center justify-center p-4 backdrop-blur-md"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isApproving && !isRejecting) onClose();
      }}
    >
      <div 
        className="bg-slate-850 border border-slate-750 rounded-xl overflow-hidden max-w-md w-full shadow-2xl p-5 space-y-4 animate-in fade-in zoom-in-95 duration-200"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <h4 className="font-bold text-slate-100 text-sm flex items-center gap-1.5 font-sans">
            <Ban className="w-4 h-4 text-amber-500" /> Review Quotation Unlock
          </h4>
          <button 
            onClick={onClose}
            disabled={isApproving || isRejecting}
            className="text-slate-500 hover:text-slate-350 cursor-pointer animate-none border-0 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        
        {errorMsg && (
          <div className="bg-rose-500/10 border border-rose-500/30 text-rose-300 p-3 rounded-lg text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
            <span>{errorMsg}</span>
          </div>
        )}

        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <div>
              <div className="text-slate-400 font-medium mb-1">Order ID / Lead ID</div>
              <div className="text-amber-400 font-mono font-bold">{unlockRequestModal.order_id || unlockRequestModal.project_id || '-'}</div>
              <div className="text-indigo-400 font-mono text-[10px]">{unlockRequestModal.lead_id || '-'}</div>
            </div>
            <div>
              <div className="text-slate-400 font-medium mb-1">Customer Name</div>
              <div className="text-white font-bold text-sm">{unlockRequestModal.customer_name || '-'}</div>
            </div>
            <div>
              <div className="text-slate-400 font-medium mb-1">Sales Staff</div>
              <div className="text-white font-medium">{unlockRequestModal.sales_staff_name || '-'}</div>
              <div className="text-slate-400 text-[10px] font-mono">{unlockRequestModal.sales_staff_mobile || '-'}</div>
            </div>
            <div>
              <div className="text-slate-400 font-medium mb-1">Request Date</div>
              <div className="text-slate-300 font-mono">{(unlockRequestModal.requested_at || unlockRequestModal.created_at) ? formatDateDDMMYY(unlockRequestModal.requested_at || unlockRequestModal.created_at) : '-'}</div>
            </div>
          </div>
          
          <div className="bg-slate-900 border border-slate-750 p-3 rounded-lg text-xs">
            <div className="text-slate-400 font-medium mb-1 border-b border-slate-800 pb-1">Reason</div>
            <div className="text-amber-300 font-bold mt-1.5">{unlockRequestModal.reason || unlockRequestModal.request_reason || unlockRequestModal.title || 'Quotation unlock requested'}</div>
            {unlockRequestModal.custom_reason && (
              <div className="text-slate-300 mt-2 bg-slate-950 p-2 rounded border border-slate-800">
                <span className="text-slate-500 text-[10px] block mb-1">Custom Reason:</span>
                {unlockRequestModal.custom_reason}
              </div>
            )}
          </div>
          
          <div className="bg-amber-500/10 border border-amber-500/20 p-3 rounded-lg text-[11px] text-amber-200/80">
            Approving this request will move the project back to the <strong className="text-amber-400">Negotiation</strong> stage, allowing the sales staff to modify the quotation.
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t border-slate-800 pt-4">
          <button
            onClick={onClose}
            disabled={isApproving || isRejecting}
            className="px-3 py-2 bg-slate-800 hover:bg-slate-750 text-slate-300 rounded-xl cursor-pointer text-xs font-bold transition-colors border-0 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Cancel
          </button>
          <button
            onClick={handleRejectClick}
            disabled={isApproving || isRejecting}
            className="px-3 py-2 bg-rose-950 hover:bg-rose-900 text-rose-400 border border-rose-900/50 rounded-xl cursor-pointer text-xs font-bold transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5"
          >
            {isRejecting ? (
              <>
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                <span>Rejecting...</span>
              </>
            ) : (
              <span>Reject</span>
            )}
          </button>
          <button
            onClick={handleApproveClick}
            disabled={isApproving || isRejecting}
            className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl cursor-pointer text-xs font-bold shadow-lg transition-colors border-0 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5"
          >
            {isApproving ? (
              <>
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                <span>Approving...</span>
              </>
            ) : (
              <span>Approve Unlock</span>
            )}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};

/* ============================================================================
   CALENDAR EVENT DETAIL MODAL (READ-ONLY TABLE)
   ============================================================================ */
interface CalendarEventDetailModalProps {
  event: any;
  onClose: () => void;
  onReviewAndClose: (orderObj: Order) => void;
}

const CalendarEventDetailModal: React.FC<CalendarEventDetailModalProps> = ({
  event,
  onClose
}) => {
  const { leads, staffAssignments } = useRole();
  const [selectedIdx, setSelectedIdx] = useState(0);

  // Background scroll lock is managed centrally by modalViewportHandler

  if (typeof document === 'undefined') return null;

  const eventList: any[] = event?.events ? event.events : [event];
  const dateStr = event?.date || eventList[0]?.eventDate || '';

  const formatReportingDate = (dateVal: string | null | undefined): string => {
    if (!dateVal || dateVal === '—' || dateVal === 'null' || dateVal === 'undefined') return '—';
    return formatDateDDMMYY(dateVal) || String(dateVal);
  };

  const getReportingDate = (ev: any): string => {
    let rawDate: string | null = null;
    if (ev?.rawEvent?.Reporting_date && String(ev.rawEvent.Reporting_date).trim() && ev.rawEvent.Reporting_date !== 'null') {
      rawDate = String(ev.rawEvent.Reporting_date).trim();
    } else if (ev?.rawEvent?.reporting_date && String(ev.rawEvent.reporting_date).trim() && ev.rawEvent.reporting_date !== 'null') {
      rawDate = String(ev.rawEvent.reporting_date).trim();
    } else if (ev?.rawLead?.Reporting_date && String(ev.rawLead.Reporting_date).trim() && ev.rawLead.Reporting_date !== 'null') {
      rawDate = String(ev.rawLead.Reporting_date).trim();
    } else if (ev?.rawLead?.reporting_date && String(ev.rawLead.reporting_date).trim() && ev.rawLead.reporting_date !== 'null') {
      rawDate = String(ev.rawLead.reporting_date).trim();
    }

    if (!rawDate) {
      const effLeadId = ev.rawLead?.lead_id || ev.rawOrder?.lead_id || ev.orderId;
      const lObj = leads?.find(l => (effLeadId && (l.lead_id === effLeadId || l.order_id === effLeadId)));
      if (lObj?.events && Array.isArray(lObj.events)) {
        const match = lObj.events.find((e: any) =>
          (ev?.id && (e.id === ev.id || e.event_id === ev.id)) ||
          (ev?.eventName && (e.event_name === ev.eventName || e.custom_event_name === ev.eventName))
        );
        if (match?.Reporting_date && String(match.Reporting_date).trim() && match.Reporting_date !== 'null') {
          rawDate = String(match.Reporting_date).trim();
        } else if (match?.reporting_date && String(match.reporting_date).trim() && match.reporting_date !== 'null') {
          rawDate = String(match.reporting_date).trim();
        }
      }
      if (!rawDate && lObj) {
        if (lObj.Reporting_date && String(lObj.Reporting_date).trim() && lObj.Reporting_date !== 'null') {
          rawDate = String(lObj.Reporting_date).trim();
        } else if (lObj.reporting_date && String(lObj.reporting_date).trim() && lObj.reporting_date !== 'null') {
          rawDate = String(lObj.reporting_date).trim();
        }
      }
    }

    if (!rawDate) return '—';
    return formatReportingDate(rawDate);
  };

  const getReportingTime = (ev: any): string => {
    let rawTime: string | null = null;
    if (ev?.rawEvent?.reporting_time && String(ev.rawEvent.reporting_time).trim() && ev.rawEvent.reporting_time !== 'null') {
      rawTime = String(ev.rawEvent.reporting_time).trim();
    } else if (ev?.rawEvent?.Reporting_time && String(ev.rawEvent.Reporting_time).trim() && ev.rawEvent.Reporting_time !== 'null') {
      rawTime = String(ev.rawEvent.Reporting_time).trim();
    } else if (ev?.rawLead?.reporting_time && String(ev.rawLead.reporting_time).trim() && ev.rawLead.reporting_time !== 'null') {
      rawTime = String(ev.rawLead.reporting_time).trim();
    }

    if (!rawTime) {
      const effLeadId = ev.rawLead?.lead_id || ev.rawOrder?.lead_id || ev.orderId;
      const lObj = leads?.find(l => (effLeadId && (l.lead_id === effLeadId || l.order_id === effLeadId)));
      if (lObj?.events && Array.isArray(lObj.events)) {
        const match = lObj.events.find((e: any) =>
          (ev?.id && (e.id === ev.id || e.event_id === ev.id)) ||
          (ev?.eventName && (e.event_name === ev.eventName || e.custom_event_name === ev.eventName))
        );
        if (match?.reporting_time && String(match.reporting_time).trim() && match.reporting_time !== 'null') {
          rawTime = String(match.reporting_time).trim();
        }
      }
      if (!rawTime && lObj?.reporting_time && String(lObj.reporting_time).trim() && lObj.reporting_time !== 'null') {
        rawTime = String(lObj.reporting_time).trim();
      }
    }

    if (!rawTime || rawTime === '—' || rawTime === 'N/A') return '—';
    return formatTime12Hour(rawTime);
  };

  const getLocation = (ev: any): string => {
    if (ev.location && ev.location !== '—' && ev.location !== 'N/A') return ev.location;
    if (ev.rawEvent?.location && ev.rawEvent.location !== '—' && ev.rawEvent.location !== 'N/A') return ev.rawEvent.location;
    if (ev.rawEvent?.venue && ev.rawEvent.venue !== '—' && ev.rawEvent.venue !== 'N/A') return ev.rawEvent.venue;
    if (ev.rawEvent?.event_location && ev.rawEvent.event_location !== '—' && ev.rawEvent.event_location !== 'N/A') return ev.rawEvent.event_location;
    if (ev.rawOrder?.event_location && ev.rawOrder.event_location !== '—' && ev.rawOrder.event_location !== 'N/A') return ev.rawOrder.event_location;
    if (ev.rawLead?.event_location && ev.rawLead.event_location !== '—' && ev.rawLead.event_location !== 'N/A') return ev.rawLead.event_location;
    if (ev.venue && ev.venue !== '—' && ev.venue !== 'N/A') return ev.venue;
    return '—';
  };

  const getAssignedRole = (ev: any): string => {
    const effOrderId = ev.orderId || ev.rawOrder?.order_id;
    const effLeadId = ev.rawLead?.lead_id || ev.rawOrder?.lead_id || effOrderId;
    const roles: string[] = [];

    const matchingSAs = (staffAssignments || []).filter(sa => {
      if (sa.assignment_status === 'Cancelled' || sa.assignment_status === 'Rejected') return false;
      return (effOrderId && (sa.order_id === effOrderId || sa.lead_id === effOrderId)) ||
             (effLeadId && (sa.lead_id === effLeadId || sa.order_id === effLeadId));
    });

    matchingSAs.forEach(sa => {
      const r = (sa.staff_role || (sa as any).role || '').trim();
      if (r && !roles.includes(r)) roles.push(r);
    });

    return roles.length > 0 ? roles.join(', ') : 'Not assigned';
  };

  const getEquipmentDetails = (ev: any): string[] => {
    const effOrderId = ev.orderId || ev.rawOrder?.order_id;
    const effLeadId = ev.rawLead?.lead_id || ev.rawOrder?.lead_id || effOrderId;
    const eqSet = new Set<string>();

    const extractEq = (rawEq: any) => {
      if (!rawEq) return;
      if (Array.isArray(rawEq)) {
        rawEq.forEach((item: any) => {
          if (typeof item === 'string' && item.trim()) {
            const clean = item.trim();
            if (clean.toLowerCase() !== 'none' && clean.toLowerCase() !== 'not assigned' && clean.toLowerCase() !== 'null' && clean.toLowerCase() !== 'undefined') {
              eqSet.add(clean);
            }
          } else if (item && typeof item === 'object' && (item.name || item.equipment_name)) {
            const clean = (item.name || item.equipment_name).trim();
            if (clean) eqSet.add(clean);
          }
        });
      } else if (typeof rawEq === 'string') {
        const trimmed = rawEq.trim();
        if (trimmed && trimmed.toLowerCase() !== 'none' && trimmed.toLowerCase() !== 'not assigned' && trimmed.toLowerCase() !== 'null' && trimmed.toLowerCase() !== 'undefined') {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
              parsed.forEach((p: any) => {
                if (typeof p === 'string' && p.trim()) eqSet.add(p.trim());
                else if (p && typeof p === 'object' && (p.name || p.equipment_name)) eqSet.add((p.name || p.equipment_name).trim());
              });
              return;
            }
          } catch (_) {}
          trimmed.split(',').forEach((s: string) => {
            const c = s.trim();
            if (c && c.toLowerCase() !== 'none' && c.toLowerCase() !== 'not assigned') eqSet.add(c);
          });
        }
      }
    };

    const matchingSAs = (staffAssignments || []).filter(sa => {
      if (sa.assignment_status === 'Cancelled' || sa.assignment_status === 'Rejected') return false;
      return (effOrderId && (sa.order_id === effOrderId || sa.lead_id === effOrderId)) ||
             (effLeadId && (sa.lead_id === effLeadId || sa.order_id === effLeadId));
    });

    matchingSAs.forEach(sa => {
      extractEq(sa.equipment);
      extractEq(sa.assigned_equipment);
      extractEq(sa.equipment_details);
    });

    extractEq(ev.rawEvent?.assigned_equipment);
    extractEq(ev.rawEvent?.equipment);

    return Array.from(eqSet);
  };

  const activeEv = eventList[selectedIdx] || eventList[0];
  const orderDisplayId = activeEv?.orderId || activeEv?.rawOrder?.order_id || activeEv?.rawLead?.lead_id || '—';
  const custName = activeEv?.customerName || activeEv?.rawOrder?.customer_name || activeEv?.rawLead?.customer_name || '—';
  const evType = activeEv?.rawEvent?.event_type || activeEv?.rawOrder?.event_type || activeEv?.eventName || 'Event';
  const repDate = getReportingDate(activeEv);
  const repTime = getReportingTime(activeEv);
  const assignedRole = getAssignedRole(activeEv);
  const eqList = getEquipmentDetails(activeEv);
  const status = activeEv?.currentStatus || activeEv?.rawOrder?.current_stage || activeEv?.rawLead?.status || 'Confirmed';

  return createPortal(
    <div 
      className="fixed inset-0 bg-black/80 backdrop-blur-sm z-[200] flex items-center justify-center p-4 overflow-y-auto"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div 
        className="bg-zinc-950 border border-zinc-800 rounded-2xl w-full max-w-6xl xl:max-w-7xl 2xl:max-w-[1600px] p-4 sm:p-6 space-y-4 shadow-2xl relative animate-in fade-in zoom-in duration-200 overflow-hidden flex flex-col max-h-[90vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between pb-3 border-b border-zinc-850 shrink-0">
          <div>
            <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-amber-500 block">
              EVENT DETAILS
            </span>
            <h3 className="text-base sm:text-lg font-black text-white mt-0.5 font-mono flex items-center gap-2">
              <CalendarIcon className="w-5 h-5 text-amber-500 shrink-0" />
              <span>{formatDateDDMMYY(dateStr) || dateStr || 'Event Details'}</span>
            </h3>
          </div>
          <div className="flex items-center gap-3">
            <span className="text-xs font-mono font-bold px-2.5 py-1 bg-amber-500/10 text-amber-400 border border-amber-500/20 rounded-lg select-none">
              {eventList.length} {eventList.length === 1 ? 'EVENT' : 'EVENTS'}
            </span>
            <button
              onClick={onClose}
              className="p-2 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-white cursor-pointer transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Content Body: Genuine Horizontal Scrollable Table on all screen sizes */}
        <div className="overflow-y-auto flex-1 max-h-[calc(90vh-80px)] space-y-4">
          <div className="overflow-x-auto w-full border border-zinc-800 rounded-xl bg-zinc-900/40 shadow-inner">
            <table className="w-full text-left border-collapse min-w-[950px]">
              <thead>
                <tr className="border-b border-zinc-800 bg-zinc-950/90 text-zinc-400 font-mono text-[11px] uppercase tracking-wider font-bold">
                  <th className="p-3.5 pl-4 text-left whitespace-nowrap min-w-[120px]">Order ID</th>
                  <th className="p-3.5 text-left whitespace-nowrap min-w-[170px]">Customer Name</th>
                  <th className="p-3.5 text-left whitespace-nowrap min-w-[150px]">Event Type</th>
                  <th className="p-3.5 text-left whitespace-nowrap min-w-[130px]">Reporting Date</th>
                  <th className="p-3.5 text-left whitespace-nowrap min-w-[120px]">Reporting Time</th>
                  <th className="p-3.5 text-left whitespace-nowrap min-w-[170px]">Location</th>
                  <th className="p-3.5 text-left whitespace-nowrap min-w-[150px]">Assigned Role</th>
                  <th className="p-3.5 text-left whitespace-nowrap min-w-[180px]">Equipment Details</th>
                  <th className="p-3.5 text-left whitespace-nowrap min-w-[160px]">Status</th>
                  <th className="p-3.5 pr-4 text-center whitespace-nowrap min-w-[130px]">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-850/60 text-xs font-sans">
                {eventList.map((ev, idx) => {
                  const orderDisplayId = ev.orderId || ev.rawOrder?.order_id || ev.rawLead?.lead_id || '—';
                  const custName = ev.customerName || ev.rawOrder?.customer_name || ev.rawLead?.customer_name || '—';
                  const evType = ev.rawEvent?.event_type || ev.rawOrder?.event_type || ev.eventName || 'Event';
                  const repDate = getReportingDate(ev);
                  const repTime = getReportingTime(ev);
                  const locationVal = getLocation(ev);
                  const assignedRole = getAssignedRole(ev);
                  const eqList = getEquipmentDetails(ev);
                  const status = ev.currentStatus || ev.rawOrder?.current_stage || ev.rawLead?.status || 'Confirmed';

                  return (
                    <tr key={`dt_${ev.id || idx}`} className="bg-zinc-950/20 hover:bg-zinc-900/30 transition-colors select-text">
                      {/* 1. Order ID */}
                      <td className="p-3.5 pl-4 align-middle min-w-[120px]">
                        <span className="font-mono text-amber-400 font-bold text-xs whitespace-nowrap inline-block">
                          {orderDisplayId}
                        </span>
                      </td>

                      {/* 2. Customer Name */}
                      <td className="p-3.5 align-middle min-w-[170px]">
                        <div className="font-bold text-white text-xs leading-snug break-words max-w-[220px]">
                          {custName}
                        </div>
                      </td>

                      {/* 3. Event Type */}
                      <td className="p-3.5 align-middle min-w-[150px]">
                        <div className="text-zinc-200 text-xs leading-snug">
                          {evType}
                        </div>
                      </td>

                      {/* 4. Reporting Date */}
                      <td className="p-3.5 align-middle whitespace-nowrap min-w-[130px]">
                        <span className="font-mono text-zinc-200 text-xs font-medium">
                          {repDate}
                        </span>
                      </td>

                      {/* 5. Reporting Time */}
                      <td className="p-3.5 align-middle whitespace-nowrap min-w-[120px]">
                        <span className="font-mono text-zinc-200 text-xs font-medium">
                          {repTime}
                        </span>
                      </td>

                      {/* 6. Location */}
                      <td className="p-3.5 align-middle min-w-[170px]">
                        <div className="text-zinc-200 text-xs leading-snug break-words max-w-[220px]">
                          {locationVal}
                        </div>
                      </td>

                      {/* 7. Assigned Role */}
                      <td className="p-3.5 align-middle min-w-[150px]">
                        <div className="text-zinc-200 text-xs leading-snug">
                          {assignedRole}
                        </div>
                      </td>

                      {/* 8. Equipment Details */}
                      <td className="p-3.5 align-middle min-w-[180px]">
                        {eqList.length > 0 ? (
                          <div className="space-y-0.5 text-xs text-zinc-200 font-medium">
                            {eqList.map((eq, i) => (
                              <div key={i} className="break-words">{eq}</div>
                            ))}
                          </div>
                        ) : (
                          <span className="text-zinc-500 italic text-xs">No equipment assigned</span>
                        )}
                      </td>

                      {/* 9. Status */}
                      <td className="p-3.5 align-middle text-left whitespace-nowrap min-w-[160px]">
                        <span className="inline-flex items-center justify-center px-3 py-1 rounded-full text-[10px] font-bold font-mono uppercase tracking-wide bg-zinc-850 text-amber-300 border border-zinc-700 leading-none whitespace-nowrap shadow-sm">
                          {status}
                        </span>
                      </td>

                      {/* 10. Actions */}
                      <td className="p-3.5 pr-4 align-middle text-center whitespace-nowrap min-w-[130px]">
                        <div className="flex items-center justify-center gap-1.5 flex-nowrap">
                          <AssignedStaffDropdown 
                            orderId={ev.rawOrder?.order_id || ev.orderId || ev.rawLead?.lead_id || ev.leadId} 
                            leadId={ev.rawLead?.lead_id || ev.leadId || ev.rawOrder?.lead_id} 
                            order={ev.rawOrder} 
                            lead={ev.rawLead} 
                            productionItem={ev.rawProd} 
                          />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        {/* Modal Footer */}
        <div className="pt-2 flex items-center justify-end shrink-0 border-t border-zinc-850">
          <button
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-xs font-bold text-zinc-300 hover:text-white cursor-pointer transition-colors"
          >
            Close
          </button>
        </div>

      </div>
    </div>,
    document.body
  );
};


