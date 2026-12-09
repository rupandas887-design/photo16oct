import React, { createContext, useContext, useState, useEffect, useMemo, useRef } from 'react';
import { GlobalToastPortal } from './ui/GlobalToastPortal';
import { User, Lead, LeadPackage, Order, Operation, RawFootage, Production, Payment, ActivityLog, UserRole, CurrentStage, EditingStatus, Staff, Notification, Equipment, Package, StaffAssignment, LeadStaffAssignmentHistory, LeadEquipmentHistory, ProductionSpeciality, EditorAssignment, PaymentStatus, EquipmentHandover, UnlockOverride, DEPARTMENT_STAGES, ROLE_DEPARTMENT_MAP, Department, LeadEvent, CalendarMemo, ClientAcceptanceVerification, TaskAssignmentDetail } from '../types';
import { INITIAL_USERS, INITIAL_LEADS, INITIAL_ORDERS, INITIAL_OPERATIONS, INITIAL_RAW_FOOTAGE, INITIAL_PRODUCTION, INITIAL_PAYMENTS, INITIAL_LOGS, INITIAL_EQUIPMENT } from '../data';
import { INITIAL_PACKAGES } from '../data/initialPackages';
export { INITIAL_PACKAGES };

import { supabaseClient, updateDiagnosticMetric } from '../supabaseClient';
import { serializeLeadEvents, deserializeLeadEvents, cleanPhone, cleanEmail, parseDeliverablesWithQty, parseTeamMembers, checkGlobalMobileUnique, checkGlobalStaffUniqueness, normalizeMobileNumber, saveCustomCategoryToStorage, getStoredCustomCategories, getAllMatchingOrderIds, isPasswordHashOrToken, isValidPlaintextPassword } from '../utils';
import { performBusinessOwnerReview } from '../utils/businessOwnerReview';
import { executeSaveStaffAssignments } from '../services/operationsAssignmentService';
import { fetchWithTimeout, fetchWriteWithRetry, withTimeout } from '../utils/asyncTimeout';
import { getErpAuthHeaders, getInMemoryAccessToken, refreshErpAuthSession, setInMemoryAccessToken } from '../utils/authHeaders';
import { LOCAL_CACHE_TTL_MS, cleanupRealtimeChannel, purgeExpiredLocalCaches } from '../utils/runtimeResilience';
import { buildEventSortLookupContext, getCurrentMonthRangeYMD, normalizeDateRangeBounds, sortRecordsByUpcomingEventDate } from '../utils/dateSortingAndFiltering';
import {
  clearNotificationSignatureCache,
  extractLogicalNotificationId,
  registerLoadedNotificationsInSignatureCache,
  shouldSkipNotificationWrites,
  toDeterministicNotificationUuid,
  upsertSanitizedNotifications,
} from '../utils/notificationDbHelper';
import { isSystemHealthAdminUser } from '../utils/systemHealthLogger';
import { SHARED_LOOKUP_TABLES, invalidateSharedLookupCache } from '../utils/sharedLookupCache';

export const generateUUID = (): string => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    try {
      return crypto.randomUUID();
    } catch (_) {}
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
};

export const getStatusRank = (status: string | undefined | null): number => {
  if (!status) return 0;
  const s = status.trim();
  if (['Lost Lead', 'Lead Lost'].includes(s)) return 99;
  if ([
    'Confirm Order', 'Order Confirmed', 'New Order Received', 'Operations Assigned', 
    'Assigned Crew', 'Staff Assigned', 'Event Scheduled', 'Event Started', 'Event Start', 
    'Event Ended', 'Event End', 'Event Completed', 'Event Complete', 'Footage Handover', 
    'Equipment Handover', 'Verified Footage', 'Footage Handover Verified', 'Raw Footage Received', 
    'Event Cancelled', 'Assigned Editor', 'Editor Assigned', 'Editing Started', 
    'Editing In Progress', 'Internal QC Review', 'Customer Review', 'Client Review Sent', 
    'Internal Review', 'Client Review', 'Revision Required', 'Revision In Progress', 
    'Revision', 'Client Acceptance', 'Final Approval', 'Approved', 'Ready for Delivery', 
    'Delivered', 'Completed', 'Closed', 'Project Closed', 'Project Delivered'
  ].includes(s)) {
    return 4;
  }
  if (['Quote Follow-up', 'Follow Up', 'Follow-up', 'Negotiation'].includes(s)) {
    return 3;
  }
  if (['Quote Sent', 'Quotation Sent'].includes(s)) {
    return 2;
  }
  if (['Create Quote', 'Created Quotation', 'New Lead', 'Contacted'].includes(s)) {
    return 1;
  }
  return 0;
};

export const isFollowUpDateTimeReached = (lead: Lead): boolean => {
  const rawStatus = lead.current_status || lead.status || '';
  if (['Confirm Order', 'Order Confirmed', 'Lost Lead', 'Lead Lost'].includes(rawStatus)) {
    return false;
  }

  const followUpDate = lead.next_follow_up_date || (lead as any).follow_up_date || '';
  if (!followUpDate) return false;

  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const todayStr = `${year}-${month}-${day}`;

  if (followUpDate < todayStr) return true;
  if (followUpDate > todayStr) return false;

  let followUpTime = (lead as any).next_follow_up_time || '';
  if (!followUpTime && (lead.follow_up_notes || lead.remarks)) {
    const match = (lead.follow_up_notes || lead.remarks || '').match(/\[Time:\s*([0-9]{1,2}:[0-9]{2}(?:\s*[AP]M)?)\]/i);
    if (match) followUpTime = match[1];
  }

  if (!followUpTime) return true;

  const currentHours = String(now.getHours()).padStart(2, '0');
  const currentMins = String(now.getMinutes()).padStart(2, '0');
  const currentTimeStr = `${currentHours}:${currentMins}`;

  let targetTime24 = followUpTime.trim();
  if (/AM|PM/i.test(targetTime24)) {
    const timeMatch = targetTime24.match(/([0-9]{1,2}):([0-9]{2})\s*([AP]M)/i);
    if (timeMatch) {
      let h = parseInt(timeMatch[1], 10);
      const m = timeMatch[2];
      const ampm = timeMatch[3].toUpperCase();
      if (ampm === 'PM' && h < 12) h += 12;
      if (ampm === 'AM' && h === 12) h = 0;
      targetTime24 = `${String(h).padStart(2, '0')}:${m}`;
    }
  }

  return currentTimeStr >= targetTime24;
};

interface RoleContextType {
  currentUser: User | null;
  currentRole: UserRole;
  currentUserName: string;
  setCurrentRole: (role: UserRole) => void;
  setCurrentUserName: (name: string) => void;
  isDataLoading: boolean;
  editorAssignments: EditorAssignment[];
  login: (emailOrUsername: string, password: string) => Promise<{ success: boolean; error?: string }>;
  logout: () => void;
  users: User[];
  leads: Lead[];
  allLeads?: Lead[];
  orders: Order[];
  allOrders?: Order[];
  operations: Operation[];
  rawFootage: RawFootage[];
  production: Production[];
  payments: Payment[];
  paymentHistory: any[];
  approvePayment: (historyId: string, orderId: string) => Promise<void>;
  rejectPayment: (historyId: string, orderId: string) => Promise<void>;
  logs: ActivityLog[];
  staff: Staff[];
  addStaff: (member: Omit<Staff, 'staff_id'>) => Promise<any>;
  updateStaff: (staffId: string, updates: Partial<Staff>) => Promise<any>;
  deleteStaff: (staffId: string) => Promise<any>;
  productionStaff: Staff[];
  addProductionStaff: (member: Omit<Staff, 'staff_id'>) => Promise<any>;
  updateProductionStaff: (staffId: string, updates: Partial<Staff>) => Promise<any>;
  deleteProductionStaff: (staffId: string) => Promise<any>;
  equipment: Equipment[];
  addEquipment: (equip: Omit<Equipment, 'equipment_id'>) => Promise<any>;
  updateEquipment: (equipmentId: string, updates: Partial<Equipment>) => Promise<any>;
  deleteEquipment: (equipmentId: string) => Promise<any>;
  notifications: Notification[];
  addNotification: (payload: Omit<Notification, 'notification_id' | 'created_at' | 'read_status'> & { notification_id?: string; read_status?: boolean }) => Promise<void>;
  markNotificationRead: (notificationId: string) => Promise<void>;
  markAllNotificationsRead: () => Promise<void>;
  deleteNotification: (notificationId: string) => Promise<void>;
  deleteAllReadNotifications: () => Promise<void>;
  archiveNotification: (notificationId: string, archiveStatus?: boolean) => Promise<void>;
  
  leadPackages: LeadPackage[];
  packages: Package[];
  addPackage: (pkg: Omit<Package, 'package_id'>) => Promise<string>;
  updatePackage: (packageId: string, updates: Partial<Package>) => Promise<void>;
  deletePackage: (packageId: string) => Promise<void>;

  quotations: any[];
  addQuotation: (quotation: any) => Promise<string>;
  updateQuotation: (quotationId: string, updates: Partial<any>) => Promise<void>;
  updateLead: (leadId: string, updates: Partial<Lead>) => Promise<any>;
  saveLeadPackages: (leadId: string, packagesSelected: Omit<LeadPackage, 'lead_package_id' | 'lead_id'>[]) => Promise<void>;

  // Master flow operations
  addLead: (
    lead: Omit<Lead, 'lead_id' | 'status' | 'created_by' | 'sales_person' | 'created_date'>,
    packages?: Omit<LeadPackage, 'lead_package_id' | 'lead_id'>[]
  ) => Promise<string>;
  updateLeadFollowUp: (
    leadId: string, 
    status: CurrentStage, 
    callNotes: string, 
    nextFollowUpDate: string, 
    quotationAmount?: number, 
    negotiationNotes?: string
  ) => Promise<void>;
  confirmOrder: (
    leadId: string, 
    packageName: string, 
    quotationAmount: number, 
    advanceReceived: number,
    eventDate?: string,
    eventTime?: string,
    paymentMode?: string,
    notes?: string,
    reportingTime?: string,
    transactionId?: string
  ) => Promise<string>;
  assignOperations: (
    orderId: string, 
    opData: {
      photographer_assigned: string;
      videographer_assigned: string;
      drone_operator_assigned: string;
      assistant_assigned: string;
      equipment_kit: string;
      reporting_time: string;
      remarks?: string;
      current_stage?: CurrentStage;
      event_date?: string;
      event_time?: string;
      event_status?: string;
    }
  ) => Promise<void>;
  markEventCompleted: (orderId: string, serverPath: string) => Promise<void>;
  confirmRawFootageReceived: (
    orderId: string,
    footageLink?: string,
    storageType?: string,
    uploadNotes?: string,
    paymentCollectionStatus?: string,
    additionalReceived?: number,
    transactionId?: string
  ) => Promise<void>;
  updateOrderStage: (orderId: string, stage: CurrentStage) => Promise<void>;
  acceptRawFootage: (trackingId: string) => Promise<void>;
  updateProduction: (
    productionId: string, 
    updates: Partial<Omit<Production, 'production_id' | 'tracking_id'>>
  ) => Promise<void>;
  markDelivered: (trackingId: string, remarks?: string) => Promise<void>;
  recordPayment: (
    orderId: string, 
    amountReceived: number, 
    paymentDate: string, 
    proofUrl?: string,
    transactionId?: string,
    paymentMode?: string,
    paymentNotes?: string,
    paymentType?: string
  ) => Promise<void>;
  resetAllData: () => void | Promise<void>;
  refreshData: (force?: boolean) => Promise<void>;
  pushInsert: (table: string, record: any) => Promise<{ success: boolean; error?: string; localFallback?: boolean }>;
  pushUpsert: (table: string, record: any) => Promise<{ success: boolean; error?: string }>;
  pushUpdate: (table: string, matchColumn: string, matchValue: any, updates: any) => Promise<{ success: boolean; error?: string; localFallback?: boolean }>;
  pushDelete: (table: string, matchColumn: string, matchValue: any) => Promise<{ success: boolean; error?: string }>;
  statusHistory: any[];
  syncStatusHistoryEntries: (entries: any[]) => void;
  getLeadCurrentStatus: (lead: Lead) => string;
  getLeadCurrentStage: (lead: Lead) => 'Sales' | 'Operations' | 'Production' | 'Completed';
  
  // User Management Admin features
  addUser: (name: string, email: string, mobile: string, role: UserRole, active: boolean, password?: string, employee_id?: string) => Promise<void>;
  signUpUser: (name: string, username: string, email: string, mobile: string, role: UserRole, password: string) => Promise<any>;
  editUser: (id: string, updates: { name: string, email?: string, mobile?: string, role?: UserRole, active: boolean, employee_id?: string, password?: string }) => Promise<void>;
  deleteUser: (id: string) => Promise<void>;
  toggleUserStatus: (id: string) => Promise<void>;
  resetUserPassword: (id: string, newPassword: string) => Promise<void>;
  staffAssignments: StaffAssignment[];
  leadStaffAssignmentHistory: LeadStaffAssignmentHistory[];
  leadEquipmentHistory: LeadEquipmentHistory[];
  addLeadEquipmentHistory: (history: Omit<LeadEquipmentHistory, 'id'>) => Promise<void>;
  saveStaffAssignments: (
    orderId: string, 
    assignments: {
      assignment_id?: string;
      staff_role: string;
      staff_id: string;
      staff_name: string;
      mobile?: string;
      staff_type?: string;
      equipment?: string[];
      event_id?: string;
      event_name?: string;
      task_status?: string;
      assignment_status?: string;
    }[],
    targetStage?: CurrentStage,
    metaPayload?: {
      updatedEvents?: any[];
      equipmentKit?: string;
      reportingTime?: string;
      eventDate?: string;
      eventTime?: string;
      remarks?: string;
      equipmentUpdates?: { equipmentId: string; status: string }[];
      equipmentHistoryInserts?: any[];
      preFetchedDbAssignments?: any[];
    }
  ) => Promise<void>;

  specialities: ProductionSpeciality[];
  addSpeciality: (name: string) => Promise<void>;
  updateSpeciality: (id: string, name: string) => Promise<void>;
  deactivateSpeciality: (id: string, active: boolean) => Promise<void>;
  deleteSpeciality: (id: string) => Promise<void>;
  
  assignEditorToProject: (assignment: Omit<EditorAssignment, 'assignment_id' | 'status' | 'assigned_date'>) => Promise<void>;
  updateEditorAssignmentStatus: (assignmentId: string, status: EditorAssignment['status'], extraUpdates?: Partial<Omit<EditorAssignment, 'assignment_id'>>, options?: { skipProductionSync?: boolean }) => Promise<{ success: boolean; error?: string; data?: any } | void>;
  updateEditorAssignment: (assignmentId: string, updates: Partial<Omit<EditorAssignment, 'assignment_id'>>) => Promise<void>;
  deleteEditorAssignment: (assignmentId: string) => Promise<void>;
  globalDateRange: { start: string; end: string };
  setGlobalDateRange: (range: { start: string; end: string }) => void;
  resetGlobalDateRange: () => void;
  equipmentHandovers: EquipmentHandover[];
  addEquipmentHandover: (handover: Omit<EquipmentHandover, 'handover_id'>) => Promise<void>;
  addEquipmentHandovers: (handovers: Omit<EquipmentHandover, 'handover_id'>[]) => Promise<void>;
  
  unlockedRecords: UnlockOverride[];
  getDepartmentForStage: (stage: CurrentStage) => Department | undefined;
  isDepartmentAllowedToEdit: (role: UserRole, stage: CurrentStage) => boolean;
  unlockRecord: (recordId: string, module: 'Sales' | 'Operations' | 'Production', reason: string) => void;
  lockRecord: (recordId: string, module: 'Sales' | 'Operations' | 'Production') => void;
  isRecordLocked: (recordId: string, module: 'Sales' | 'Operations' | 'Production') => boolean;
  deleteLead: (leadId: string) => Promise<boolean>;
  deleteOrder: (orderId: string) => Promise<boolean>;
  deleteFollowUp: (followUpId: string) => Promise<boolean>;
  deleteQuotation: (quotationId: string) => Promise<boolean>;
  deletePayment: (paymentId: string) => Promise<boolean>;
  deleteOperation: (operationId: string) => Promise<boolean>;
  deleteProduction: (productionId: string) => Promise<boolean>;
  deleteStaffAssignment: (assignmentId: string) => Promise<boolean>;
  deleteRawFootage: (trackingId: string) => Promise<boolean>;
  
  calendarMemos: CalendarMemo[];
  addCalendarMemo: (memo: Omit<CalendarMemo, 'id' | 'created_at' | 'updated_at'>) => Promise<void>;
  updateCalendarMemo: (id: string, updates: Partial<CalendarMemo>) => Promise<void>;
  deleteCalendarMemo: (id: string) => Promise<void>;

  clientAcceptanceVerifications: ClientAcceptanceVerification[];
  saveClientAcceptanceVerification: (verification: ClientAcceptanceVerification) => Promise<ClientAcceptanceVerification>;
  isProductionDashboardActive?: boolean;
  setIsProductionDashboardActive?: (val: boolean) => void;
  getStaffCurrentPassword: (member: any) => string;
  fetchStaffCurrentPassword: (member: any, staffType?: 'production' | 'operations') => Promise<string>;
  fetchStaffPasswordStatus: (member: any, staffType?: 'production' | 'operations') => Promise<{ password: string | null; requiresReset: boolean; error?: string }>;
}

const RoleContext = createContext<RoleContextType | undefined>(undefined);

// Stable UUID translator mapping helpers because Supabase 'public.users' id is UUID
export const mapToDbUserId = (id: string): string => {
  if (!id) return `00000000-0000-0000-0000-000000000000`;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return id;
  }
  if (id.startsWith('U-') && /^\d+$/.test(id.substring(2))) {
    const num = id.substring(2).padStart(12, '0');
    return `00000000-0000-0000-0000-${num}`;
  }
  // Deterministic hex hash conversion into 32 hex chars for UUID v4 style
  let hash1 = 0, hash2 = 0;
  for (let i = 0; i < id.length; i++) {
    const ch = id.charCodeAt(i);
    hash1 = ((hash1 << 5) - hash1) + ch;
    hash1 |= 0;
    hash2 = ((hash2 << 7) - hash2) + ch;
    hash2 |= 0;
  }
  const hex1 = Math.abs(hash1).toString(16).padStart(8, '0');
  const hex2 = Math.abs(hash2).toString(16).padStart(8, '0');
  const hex3 = Math.abs(hash1 ^ hash2).toString(16).padStart(4, '0');
  const hex4 = Math.abs(hash1 + hash2).toString(16).padStart(12, '0');
  return `${hex1}-${hex2.substring(0,4)}-4${hex3.substring(1,4)}-a${hex2.substring(4,7)}-${hex4.substring(0,12)}`;
};

export const mapFromDbUserId = (uuid: string): string => {
  if (uuid.startsWith('00000000-0000-0000-0000-')) {
    const suffix = uuid.replace('00000000-0000-0000-0000-', '');
    if (suffix === '999999999999') return 'U-temp';
    const num = parseInt(suffix, 10);
    return `U-${String(num).padStart(3, '0')}`;
  }
  return uuid;
};

// Stable UUID translator mapping helpers because Supabase 'public.operations_staff' staff_id is UUID
export const mapToDbStaffId = (id: string): string => {
  if (id && id.startsWith('STF-')) {
    const num = id.substring(4).padStart(12, '0');
    return `55555555-5555-5555-5555-${num}`;
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return id;
  }
  return `55555555-5555-5555-5555-999999999999`;
};

export const mapFromDbStaffId = (uuid: string): string => {
  if (uuid && uuid.startsWith('55555555-5555-5555-5555-')) {
    const suffix = uuid.replace('55555555-5555-5555-5555-', '');
    if (suffix === '999999999999') return 'STF-temp';
    const num = parseInt(suffix, 10);
    return `STF-${String(num).padStart(3, '0')}`;
  }
  return uuid;
};

// Stable UUID translator mapping helpers because Supabase 'public.equipment' equipment_id is UUID
export const mapToDbEquipmentId = (id: string): string => {
  if (id && id.startsWith('EQ-')) {
    const num = id.substring(3).padStart(12, '0');
    return `66666666-6666-6666-6666-${num}`;
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return id;
  }
  return `66666666-6666-6666-6666-999999999999`;
};

export const mapFromDbEquipmentId = (uuid: string): string => {
  if (uuid && uuid.startsWith('66666666-6666-6666-6666-')) {
    const suffix = uuid.replace('66666666-6666-6666-6666-', '');
    if (suffix === '999999999999') return 'EQ-temp';
    const num = parseInt(suffix, 10);
    return `EQ-${num}`;
  }
  return uuid;
};

const isSystemDivisionAccount = (userRecord: any): boolean => {
  if (!userRecord) return false;
  const email = String(userRecord.email ?? '').trim().toLowerCase();
  const userId = String(userRecord.id ?? '').trim();
  const mappedUserId = userId ? mapFromDbUserId(userId) : '';
  const systemEmails = new Set([
    'system@admin.com',
    'owner@photocrew.com',
    'founder@photocrew.com',
    'sales@photocrew.com',
    'sale@photocrew.com',
    'operation@photocrew.com',
    'operations@photocrew.com',
    'production@photocrew.com'
  ]);
  const systemIds = new Set([
    '00000000-0000-0000-0000-000000000001',
    '00000000-0000-0000-0000-000000000002',
    '00000000-0000-0000-0000-000000000003',
    '00000000-0000-0000-0000-000000000004',
    'U-001',
    'U-002',
    'U-003',
    'U-004',
    'df6765f5-eb55-4ba4-9efe-9676684d08f5',
    'f58de2d0-aba7-4ecf-9b11-89933ce7b545',
    '6eb78be8-6e79-40bc-8567-231c3c98cb45'
  ]);
  return systemEmails.has(email) || systemIds.has(userId) || systemIds.has(mappedUserId);
};

const isStaffAccountRole = (role?: string, userRecord?: any): boolean => {
  if (userRecord && isSystemDivisionAccount(userRecord)) return false;
  const r = String(role || '').trim().toLowerCase();
  return (
    r === 'operation staff' ||
    r === 'operations staff' ||
    r === 'production staff'
  );
};

const extractAuthUserIdFromNotes = (notesVal: any): string | undefined => {
  if (!notesVal) return undefined;
  try {
    let parsed = typeof notesVal === 'string' ? JSON.parse(notesVal) : notesVal;
    if (typeof parsed === 'string') parsed = JSON.parse(parsed);
    if (parsed && typeof parsed === 'object') {
      if (parsed.auth_user_id) return String(parsed.auth_user_id).trim();
      if (parsed.notes && typeof parsed.notes === 'string') {
        try {
          const nested = JSON.parse(parsed.notes);
          if (nested?.auth_user_id) return String(nested.auth_user_id).trim();
        } catch (_) {}
      }
    }
  } catch (_) {}
  return undefined;
};

export const mapUserFieldsFromDb = (u: any): any => {
  if (!u) return u;
  const mobileStr = u.mobile !== undefined && u.mobile !== null ? String(u.mobile) : (u.phone !== undefined && u.phone !== null ? String(u.phone) : '');
  const phoneStr = u.phone !== undefined && u.phone !== null ? String(u.phone) : mobileStr;
  const mapped: any = {
    ...u,
    id: mapFromDbUserId(String(u.id ?? '')),
    name: String(u.name ?? u.full_name ?? ''),
    full_name: String(u.full_name ?? u.name ?? ''),
    email: u.email !== undefined && u.email !== null ? String(u.email) : '',
    username: u.username !== undefined && u.username !== null ? String(u.username) : '',
    mobile: mobileStr,
    phone: phoneStr
  };
  if (isStaffAccountRole(u.role, u)) {
    delete mapped.password;
    delete mapped.Password;
  }
  return mapped;
};

export const resolveAuthoritativeRole = (
  userRecord: any,
  opStaffList: any[] = [],
  prodStaffList: any[] = []
): UserRole => {
  if (!userRecord) return 'Business Owner';

  const rawRole = String(userRecord.role ?? '').trim();
  const email = String(userRecord.email ?? '').trim().toLowerCase();
  const username = String(userRecord.username ?? '').trim().toLowerCase();
  const rawMobile = String(userRecord.mobile ?? userRecord.phone ?? '').replace(/\D/g, '');
  const mobileLast10 = rawMobile.length >= 10 ? rawMobile.slice(-10) : rawMobile;
  const isValidMobile = rawMobile.length >= 7 && !/^0+$/.test(rawMobile);
  const userId = userRecord.id ? String(userRecord.id).trim() : '';
  const mappedUserId = mapFromDbUserId(userId);
  const dbUserId = mapToDbUserId(userId);

  // 1. Dedicated System Accounts always map to their specific roles
  if (
    email === 'system@admin.com' ||
    email === 'owner@photocrew.com' ||
    email === 'founder@photocrew.com' ||
    userId === '00000000-0000-0000-0000-000000000001' ||
    mappedUserId === '00000000-0000-0000-0000-000000000001' ||
    userId === 'df6765f5-eb55-4ba4-9efe-9676684d08f5'
  ) {
    return 'Business Owner';
  }

  if (
    email === 'sales@photocrew.com' ||
    email === 'sale@photocrew.com' ||
    userId === '00000000-0000-0000-0000-000000000002' ||
    mappedUserId === '00000000-0000-0000-0000-000000000002'
  ) {
    return 'Sales Team';
  }

  if (
    email === 'operation@photocrew.com' ||
    email === 'operations@photocrew.com' ||
    userId === '00000000-0000-0000-0000-000000000003' ||
    mappedUserId === '00000000-0000-0000-0000-000000000003' ||
    userId === 'f58de2d0-aba7-4ecf-9b11-89933ce7b545'
  ) {
    return 'Operations Team';
  }

  if (
    email === 'production@photocrew.com' ||
    userId === '00000000-0000-0000-0000-000000000004' ||
    mappedUserId === '00000000-0000-0000-0000-000000000004' ||
    userId === '6eb78be8-6e79-40bc-8567-231c3c98cb45'
  ) {
    return 'Production Team';
  }

  // 2. Direct checks in operations_staff and production_staff
  const checkStaffMatch = (staffMember: any) => {
    if (!staffMember) return false;
    const sStaffId = staffMember.staff_id ? String(staffMember.staff_id).trim() : '';
    const sId = staffMember.id ? String(staffMember.id).trim() : '';
    const sAuthId = staffMember.auth_user_id || extractAuthUserIdFromNotes(staffMember.notes) || '';
    const sEmail = String(staffMember.email ?? '').trim().toLowerCase();
    const sMobile = String(staffMember.mobile ?? '').replace(/\D/g, '');
    const sMobileLast10 = sMobile.length >= 10 ? sMobile.slice(-10) : sMobile;
    const isValidStaffMobile = sMobile.length >= 7 && !/^0+$/.test(sMobile);

    if (userId && (sStaffId === userId || sId === userId || sAuthId === userId || sStaffId === mappedUserId || sStaffId === dbUserId || sAuthId === dbUserId)) return true;
    if (email && sEmail && (sEmail === email || sEmail === username)) return true;
    if (isValidMobile && isValidStaffMobile && mobileLast10 && mobileLast10.length >= 7 && (sMobile === rawMobile || (sMobileLast10 && sMobileLast10 === mobileLast10))) return true;
    return false;
  };

  const inOpStaff = Array.isArray(opStaffList) && opStaffList.some(checkStaffMatch);
  const inProdStaff = Array.isArray(prodStaffList) && prodStaffList.some(checkStaffMatch);

  // 3. Disambiguation if user matches both staff tables (prioritize auth/staff_id & exact email before role hint)
  const lowerRole = rawRole.toLowerCase();
  if (inOpStaff && inProdStaff) {
    const opAuthMatch = userId ? opStaffList.some(os => (os.auth_user_id || extractAuthUserIdFromNotes(os.notes)) === userId || os.staff_id === userId) : false;
    const prodAuthMatch = userId ? prodStaffList.some(ps => (ps.auth_user_id || extractAuthUserIdFromNotes(ps.notes)) === userId || ps.staff_id === userId) : false;
    if (opAuthMatch && !prodAuthMatch) return 'Operation Staff';
    if (prodAuthMatch && !opAuthMatch) return 'Production Staff';

    const opEmailMatch = email ? opStaffList.some(os => os.email && String(os.email).trim().toLowerCase() === email) : false;
    const prodEmailMatch = email ? prodStaffList.some(ps => ps.email && String(ps.email).trim().toLowerCase() === email) : false;
    if (opEmailMatch && !prodEmailMatch) return 'Operation Staff';
    if (prodEmailMatch && !opEmailMatch) return 'Production Staff';

    if (lowerRole.includes('op') || rawRole === 'Operation Staff' || rawRole === 'Operations Staff') {
      return 'Operation Staff';
    }
    if (lowerRole.includes('prod') || rawRole === 'Production Staff' || lowerRole.includes('editor')) {
      return 'Production Staff';
    }

    return (rawRole as UserRole) || 'Operation Staff';
  }

  // 4. If matched in operations_staff only
  if (inOpStaff) {
    return 'Operation Staff';
  }

  // 5. If matched in production_staff only
  if (inProdStaff) {
    return 'Production Staff';
  }

  // 6. Explicit string values from userRecord.role
  if (rawRole === 'Production Staff' || lowerRole === 'production staff' || lowerRole === 'editor' || lowerRole.includes('editor')) {
    return 'Production Staff';
  }
  if (rawRole === 'Operation Staff' || rawRole === 'Operations Staff' || lowerRole === 'operation staff' || lowerRole === 'operations staff' || lowerRole.includes('photographer') || lowerRole.includes('drone') || lowerRole.includes('cinematographer')) {
    return 'Operation Staff';
  }

  // 7. Normalization for manager / owner / sales roles
  if (lowerRole.includes('owner') || lowerRole.includes('business')) return 'Business Owner';
  if (lowerRole.includes('sales')) return 'Sales Team';
  if (lowerRole.includes('production') || lowerRole.includes('prod')) return 'Production Team';
  if (lowerRole.includes('operation') || lowerRole.includes('op')) return 'Operations Team';

  return (rawRole as UserRole) || 'Business Owner';
};

const getAuthRequestHeaders = async (): Promise<Record<string, string>> => {
  return getErpAuthHeaders({ 'Content-Type': 'application/json' });
};

export const getStaffCurrentPassword = (
  _member: any,
  _usersList: any[] = []
): string => {
  return '';
};

export const fetchStaffPasswordStatus = async (
  member: any,
  _usersList: any[] | 'production' | 'operations' = [],
  staffTypeHint?: 'production' | 'operations'
): Promise<{ password: string | null; requiresReset: boolean; error?: string }> => {
  if (!member) return { password: null, requiresReset: true };
  try {
    const explicitType =
      staffTypeHint ||
      (_usersList === 'production' || _usersList === 'operations' ? _usersList : undefined);
    const inferredType: 'production' | 'operations' | undefined = explicitType || (
      String(member.staff_id || '').startsWith('STF-') ||
      String(member.department || '').toLowerCase().includes('post') ||
      String(member.department || '').toLowerCase().includes('prod') ||
      String(member.role || '').toLowerCase().includes('editor')
        ? 'production'
        : 'operations'
    );
    const headers = await getAuthRequestHeaders();
    const res = await fetchWithTimeout('/api/auth/get-staff-password', {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify({
        staff_id: member.staff_id || member.id || undefined,
        staff_type: inferredType,
        auth_id: member.auth_user_id || extractAuthUserIdFromNotes(member.notes) || undefined,
        email: member.email || undefined,
        mobile: member.mobile || undefined
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      return { password: null, requiresReset: false, error: data.error || 'Unable to retrieve password' };
    }
    if (
      typeof data.password === 'string' &&
      data.password.trim().length > 0 &&
      !isPasswordHashOrToken(data.password) &&
      !data.password.trim().startsWith('enc:v1:')
    ) {
      return { password: data.password, requiresReset: false };
    }
    return { password: null, requiresReset: Boolean(data.requiresReset ?? true) };
  } catch (err: any) {
    return { password: null, requiresReset: false, error: err?.message || 'Network error' };
  }
};

export const fetchStaffCurrentPassword = async (
  member: any,
  usersList: any[] = [],
  staffTypeHint?: 'production' | 'operations'
): Promise<string> => {
  const status = await fetchStaffPasswordStatus(member, usersList, staffTypeHint);
  return status.password || '';
};

const mapNotificationFromDb = (notif: any): Notification => {
  let user_id = notif.user_id;
  let project_id = notif.project_id;
  let task_id = notif.task_id;
  let notification_type = notif.notification_type || 'System Notification';
  let read_status = notif.read_status !== undefined ? notif.read_status : notif.is_read;
  const logical_id = extractLogicalNotificationId(notif);

  if (notif.action_url && notif.action_url.startsWith('extra:')) {
    try {
      const extraData = JSON.parse(notif.action_url.substring(6));
      user_id = extraData.user_id || user_id;
      project_id = extraData.project_id || project_id;
      task_id = extraData.task_id || task_id;
      notification_type = extraData.notification_type || notification_type;
      if (extraData.read_status !== undefined) {
        read_status = extraData.read_status;
      }
    } catch (e) {
      console.error("Failed to parse extra notification info:", e);
    }
  }

  const mapped: any = {
    notification_id: notif.notification_id,
    user_id,
    project_id,
    task_id,
    notification_type,
    title: notif.title,
    message: notif.message,
    read_status: !!read_status,
    is_read: !!read_status,
    read: !!read_status,
    created_at: notif.created_at,
    recipient_role: notif.recipient_role,
    priority: notif.priority,
    recipient_user_id: notif.recipient_user_id,
    recipient_email: notif.recipient_email,
    sender_user_id: notif.sender_user_id,
    sender_name: notif.sender_name,
    related_table: notif.related_table,
    related_record_id: notif.related_record_id,
    action_url: notif.action_url,
    is_archived: !!notif.is_archived,
    read_at: notif.read_at,
    expires_at: notif.expires_at,
  };
  if (logical_id) {
    mapped.logical_id = logical_id;
  }
  return mapped as Notification;
};

const saveNotificationToSupabase = async (
  notif: Notification,
  opts?: { currentUser?: any; hasStaffProfile?: boolean }
) => {
  if (!supabaseClient) return;
  const rawRecord: Record<string, any> = {
    ...notif,
    notification_id: (notif as any).logical_id || notif.notification_id,
  };
  const res = await upsertSanitizedNotifications(supabaseClient, [rawRecord], {
    currentUser: opts?.currentUser,
    hasStaffProfile: opts?.hasStaffProfile,
    ignoreDuplicates: false,
  });
  if (res.error) {
    console.warn('[Notifications] Upsert notification warning:', res.error);
  }
};

// INITIAL_PACKAGES imported from ../data/initialPackages

export const mapPackageToDbPayload = (pkg: Partial<Package> & { package_id: string; package_name: string; price: number }) => {
  const extraData = {
    category: pkg.category || 'Weddings',
    deliverables: pkg.deliverables || '',
    team_members: pkg.team_members || '',
    seasonal_offer: pkg.seasonal_offer || '',
    terms_conditions: pkg.terms_conditions || '',
    event_type: pkg.event_type || '',
    duration: pkg.duration || '',
    package_includes: pkg.package_includes || ''
  };

  return {
    package_id: pkg.package_id,
    name: pkg.package_name,
    description: JSON.stringify(extraData),
    price: pkg.price,
    status: pkg.status || 'Active',
    created_at: pkg.created_at || new Date().toISOString()
  };
};

export const mapDbRecordToPackage = (record: any): Package => {
  let category = 'Weddings'; // Default fallback
  let deliverables = record.description || '';
  let team_members = '';
  let seasonal_offer = '';
  let terms_conditions = '';
  let event_type = '';
  let duration = '';
  let package_includes = '';

  if (record.description && typeof record.description === 'string' && record.description.trim().startsWith('{') && record.description.trim().endsWith('}')) {
    try {
      const parsed = JSON.parse(record.description);
      category = parsed.category || category;
      deliverables = parsed.deliverables || '';
      team_members = parsed.team_members || '';
      seasonal_offer = parsed.seasonal_offer || '';
      terms_conditions = parsed.terms_conditions || '';
      event_type = parsed.event_type || parsed.category || category;
      duration = parsed.duration || '';
      package_includes = parsed.package_includes || '';
    } catch (e) {
      console.warn('Failed to parse JSON description for package:', record.package_id);
    }
  }

  const finalCategory = record.category || category;
  const finalEventType = event_type || finalCategory;

  return {
    package_id: record.package_id,
    package_name: record.name || record.package_name || '',
    category: finalCategory,
    price: record.price !== undefined && record.price !== null ? Number(record.price) : 0,
    status: record.status || 'Active',
    deliverables,
    team_members,
    seasonal_offer,
    terms_conditions,
    event_type: finalEventType,
    duration,
    package_includes,
    created_at: record.created_at
  };
};

let packagesSchemaValidated = false;

export const validatePackagesDatabase = async (operation: 'SELECT' | 'INSERT' | 'UPDATE', payload?: any) => {
  if (!supabaseClient) {
    throw new Error('Supabase client is not initialized.');
  }

  if (!packagesSchemaValidated) {
    // 1. Verify if the table exists (cached once per session)
    const { error: tableError } = await supabaseClient.from('packages').select('package_id').limit(0);
    if (tableError) {
      if (tableError.code === '42P01' || tableError.message?.toLowerCase().includes('relation "packages" does not exist')) {
        const errorMsg = `Database Error — Table: packages does not exist in Supabase.`;
        throw new Error(errorMsg);
      }
    }

    // 2. Verify if every required column exists (single combined select)
    const requiredCols = ['package_id', 'name', 'description', 'price', 'status', 'created_at'];
    const { error: colError } = await supabaseClient.from('packages').select(requiredCols.join(',')).limit(0);
    if (colError) {
      if (colError.code === '42703' || colError.message?.toLowerCase().includes('column') || colError.message?.toLowerCase().includes('does not exist')) {
        const errorMsg = `Database Error — Missing required column in packages table: ${colError.message}`;
        throw new Error(errorMsg);
      }
    }
    packagesSchemaValidated = true;
  }

  // 3. For INSERT/UPDATE operations, check the payload
  if (operation === 'INSERT' || operation === 'UPDATE') {
    if (!payload) {
      throw new Error('Mapping Error — Payload is missing.');
    }

    if (operation === 'INSERT' && !payload.package_id) {
      throw new Error('Mapping Error — package_id is required.');
    }
    if (!payload.name) {
      throw new Error('Mapping Error — Package Name (name) is required.');
    }
    if (payload.price === undefined || payload.price === null) {
      throw new Error('Mapping Error — Price is required.');
    }
    if (!payload.status) {
      throw new Error('Mapping Error — Status is required.');
    }
    if (payload.description === undefined || payload.description === null) {
      throw new Error('Mapping Error — Description is required.');
    }
  }
};

let cachedProdStaffColumns: string[] | null = null;

export const getProductionStaffColumns = async (): Promise<string[]> => {
  if (cachedProdStaffColumns) return cachedProdStaffColumns;
  try {
    const res = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/rest/v1/`, {
      headers: {
        'apikey': import.meta.env.VITE_SUPABASE_ANON_KEY
      }
    });
    if (res.ok) {
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const spec = await res.json().catch(() => null);
        const props = spec?.definitions?.production_staff?.properties;
        if (props) {
          cachedProdStaffColumns = Object.keys(props);
          console.log('[RoleContext] Detected live production_staff columns:', cachedProdStaffColumns);
          return cachedProdStaffColumns;
        }
      }
    }
  } catch (err) {
    // Non-fatal, fallback to default columns
  }
  return ['staff_id', 'name', 'mobile', 'email', 'role', 'department', 'status', 'joining_date', 'notes', 'created_at', "'production_role_speciality", 'Staff_Type', 'staff_type', 'whatsapp_number', 'production_role_speciality', 'Skill', 'skill', 'city', 'experience', 'employee_id', 'Password', 'password'];
};

export const mapProductionStaffFromDb = (item: any): Staff => {
  let extra: any = {};
  if (item.notes && typeof item.notes === 'string' && item.notes.trim().startsWith('{') && item.notes.trim().endsWith('}')) {
    try { extra = JSON.parse(item.notes); } catch (e) {}
  }
  
  let nestedExtra: any = {};
  if (extra.notes && typeof extra.notes === 'string' && extra.notes.trim().startsWith('{') && extra.notes.trim().endsWith('}')) {
    try { nestedExtra = JSON.parse(extra.notes); } catch (e) {}
  }
  
  const name = String(item.staff_name ?? item.name ?? '');
  const rawMobile = item.mobile_number ?? item.mobile ?? '';
  const mobile = rawMobile !== null && rawMobile !== undefined ? String(rawMobile).trim() : '';
  const rawWhatsapp = item.whatsapp_number ?? nestedExtra.whatsapp_number ?? extra.whatsapp_number ?? item.mobile_number ?? item.mobile ?? '';
  const whatsapp_number = rawWhatsapp !== null && rawWhatsapp !== undefined ? String(rawWhatsapp).trim() : '';
  
  let production_role_speciality = item.production_role_speciality || item["'production_role_speciality"] || extra.production_role_speciality || '';
  if (typeof production_role_speciality === 'string' && production_role_speciality.startsWith('[') && production_role_speciality.endsWith(']')) {
    try {
      const parsed = JSON.parse(production_role_speciality);
      if (Array.isArray(parsed)) {
        production_role_speciality = parsed.join(', ');
      }
    } catch (e) {}
  }
  
  // Prioritize explicit Freelancer over default In-House if both exist in different formats, or fallback to any specified type
  const candidates = [
    item.staff_type,
    extra.staff_type,
    nestedExtra.staff_type,
    item.Staff_Type,
    extra.Staff_Type,
    nestedExtra.Staff_Type
  ].filter(val => val === 'In-House' || val === 'Freelancer');
  const resolvedStaffType = candidates.includes('Freelancer') ? 'Freelancer' : 'In-House';

  const resolvedAuthUserId = extra.auth_user_id || nestedExtra.auth_user_id || item.auth_user_id || undefined;
  const { current_password: _cp, password: _p, Password: _P, ...cleanExtra } = extra;
  const isJsonNotes = Boolean(item.notes && typeof item.notes === 'string' && item.notes.trim().startsWith('{') && item.notes.trim().endsWith('}'));
  const cleanNotes = isJsonNotes ? (nestedExtra.notes ?? cleanExtra.notes ?? '') : (item.notes || '');
  const explicitEmail = item.email !== undefined && item.email !== null ? String(item.email).trim() : '';

  const mappedProdStaff: any = {
    ...item,
    ...cleanExtra,
    staff_id: item.staff_id,
    name,
    mobile,
    whatsapp_number,
    production_role_speciality,
    staff_type: resolvedStaffType,
    email: explicitEmail || `${name.toLowerCase().replace(/\s+/g, '')}@photocrew.com`,
    role: item.role || 'Editor',
    department: item.department || 'Post-Production',
    status: item.status || 'Active',
    joining_date: item.joining_date || new Date().toISOString().split('T')[0],
    Skill: Array.isArray(item.Skill) ? item.Skill : (typeof item.Skill === 'string' ? item.Skill.split(',').map((s: any) => s.trim()).filter(Boolean) : (Array.isArray(extra.Skill) ? extra.Skill : [])),
    auth_user_id: resolvedAuthUserId,
    notes: typeof cleanNotes === 'string' ? cleanNotes : ''
  };
  delete mappedProdStaff.password;
  delete mappedProdStaff.Password;
  delete mappedProdStaff.current_password;
  return mappedProdStaff;
};

export const mapProductionStaffToDb = async (member: Staff | Partial<Staff>) => {
  const cols = await getProductionStaffColumns();
  const dbRecord: any = {};
  const extra: any = {};

  if (member.staff_id) dbRecord.staff_id = member.staff_id;

  if (member.name !== undefined) {
    if (cols.includes('staff_name')) {
      dbRecord.staff_name = member.name;
    }
    if (cols.includes('name')) {
      dbRecord.name = member.name;
    }
  }

  if (member.mobile !== undefined) {
    if (cols.includes('mobile_number')) {
      dbRecord.mobile_number = member.mobile;
    }
    if (cols.includes('mobile')) {
      dbRecord.mobile = member.mobile;
    }
  }

  if (member.whatsapp_number !== undefined) {
    if (cols.includes('whatsapp_number')) {
      dbRecord.whatsapp_number = member.whatsapp_number;
    } else {
      extra.whatsapp_number = member.whatsapp_number;
    }
  }

  if (member.staff_type !== undefined) {
    if (cols.includes('Staff_Type')) {
      dbRecord.Staff_Type = member.staff_type;
    }
    if (cols.includes('staff_type')) {
      dbRecord.staff_type = member.staff_type;
    }
    if (!cols.includes('Staff_Type') && !cols.includes('staff_type')) {
      extra.Staff_Type = member.staff_type;
    }
  }

  if ((member as any).Staff_Type !== undefined) {
    if (cols.includes('Staff_Type')) {
      dbRecord.Staff_Type = (member as any).Staff_Type;
    }
    if (cols.includes('staff_type')) {
      dbRecord.staff_type = (member as any).Staff_Type;
    }
    if (!cols.includes('Staff_Type') && !cols.includes('staff_type')) {
      extra.Staff_Type = (member as any).Staff_Type;
    }
  }

  if (member.production_role_speciality !== undefined) {
    const skillsVal = member.production_role_speciality;
    if (cols.includes('production_role_speciality')) {
      dbRecord.production_role_speciality = skillsVal;
    } else if (cols.includes("'production_role_speciality")) {
      dbRecord["'production_role_speciality"] = skillsVal;
    } else {
      extra.production_role_speciality = skillsVal;
    }
  }

  if (member.Skill !== undefined) {
    if (cols.includes('Skill')) {
      dbRecord.Skill = member.Skill;
    } else {
      extra.Skill = member.Skill;
    }
  }

  // Store exact plain-text Password in production_staff.Password when explicitly supplied (never hash/encrypt or leak into notes)
  const rawProdPwd = (member as any).Password !== undefined ? (member as any).Password : (member as any).password;
  if (
    typeof rawProdPwd === 'string' &&
    rawProdPwd.trim() !== '' &&
    !isPasswordHashOrToken(rawProdPwd) &&
    !rawProdPwd.trim().startsWith('enc:v1:') &&
    cols.includes('Password')
  ) {
    (dbRecord as any).Password = rawProdPwd;
  } else {
    delete (dbRecord as any).Password;
  }
  delete (dbRecord as any).password;
  delete (dbRecord as any).current_password;

  const standardFields = ['email', 'role', 'department', 'status', 'joining_date', 'profile_photo', 'auth_user_id'];
  for (const field of standardFields) {
    if ((member as any)[field] !== undefined) {
      if (cols.includes(field)) {
        dbRecord[field] = (member as any)[field];
      } else {
        extra[field] = (member as any)[field];
      }
    }
  }

  if (!member.staff_id) {
    if (cols.includes('email') && !dbRecord.email) {
      dbRecord.email = `${(member.name || '').toLowerCase().replace(/\s+/g, '') || 'staff'}@photocrew.com`;
    }
    if (cols.includes('role') && !dbRecord.role) {
      dbRecord.role = member.role || 'Editor';
    }
    if (cols.includes('department') && !dbRecord.department) {
      dbRecord.department = member.department || 'Post-Production';
    }
    if (cols.includes('status') && !dbRecord.status) {
      dbRecord.status = member.status || 'Active';
    }
    if (cols.includes('joining_date') && !dbRecord.joining_date) {
      dbRecord.joining_date = member.joining_date || new Date().toISOString().split('T')[0];
    }
  }

  if (member.notes !== undefined) {
    extra.notes = member.notes;
  }
  if (Object.keys(extra).length > 0) {
    dbRecord.notes = JSON.stringify(extra);
  }

  return dbRecord;
};

export const RoleProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [globalModalAlert, setGlobalModalAlert] = useState<{ message: string; title: string } | null>(null);

  useEffect(() => {
    // Beautiful, non-blocking window.alert override for sandboxed frames
    window.alert = (message: string) => {
      let title = "Notification";
      const lower = message.toLowerCase();
      if (message.startsWith("🎉") || lower.includes("success") || lower.includes("successfully") || lower.includes("completed") || lower.includes("congrat")) {
        title = "Operation Successful";
      } else if (lower.includes("fail") || lower.includes("error") || lower.includes("invalid") || lower.includes("required") || lower.includes("mandatory") || lower.includes("not allow")) {
        title = "Action Required";
      } else if (lower.includes("warn") || lower.includes("caution") || lower.includes("attention")) {
        title = "System Warning";
      }
      setGlobalModalAlert({ title, message });
    };
  }, []);

  const [globalDateRange, setGlobalDateRangeState] = useState<{ start: string; end: string }>(() => {
    const currentMonth = getCurrentMonthRangeYMD();
    const savedStart = sessionStorage.getItem('erp_global_start_date');
    const savedEnd = sessionStorage.getItem('erp_global_end_date');
    // Clear legacy hardcoded June 2026 placeholder if current month is no longer June 2026
    const isLegacyJunePlaceholder =
      savedStart === '2026-06-01' &&
      savedEnd === '2026-06-30' &&
      currentMonth.start !== '2026-06-01';
    if (isLegacyJunePlaceholder) {
      sessionStorage.removeItem('erp_global_start_date');
      sessionStorage.removeItem('erp_global_end_date');
      return currentMonth;
    }
    const normalized = normalizeDateRangeBounds(
      savedStart || currentMonth.start,
      savedEnd || currentMonth.end
    );
    return {
      start: normalized.start || currentMonth.start,
      end: normalized.end || currentMonth.end
    };
  });

  const setGlobalDateRange = (range: { start: string; end: string }) => {
    const normalized = normalizeDateRangeBounds(range.start, range.end);
    const nextRange = {
      start: normalized.start ?? range.start ?? '',
      end: normalized.end ?? range.end ?? ''
    };
    sessionStorage.setItem('erp_global_start_date', nextRange.start);
    sessionStorage.setItem('erp_global_end_date', nextRange.end);
    setGlobalDateRangeState(nextRange);
  };

  const resetGlobalDateRange = () => {
    const currentMonth = getCurrentMonthRangeYMD();
    sessionStorage.removeItem('erp_global_start_date');
    sessionStorage.removeItem('erp_global_end_date');
    setGlobalDateRangeState(currentMonth);
  };

  // Initialize state arrays as empty so data is always loaded directly from Supabase (the single source of truth) without relying on cached or stale demo data
  const [users, setUsers] = useState<User[]>([]);
  const [isDataLoading, setIsDataLoading] = useState<boolean>(() => {
    try {
      return localStorage.getItem('erp_current_user') !== null;
    } catch (_) {
      return false;
    }
  });

  const [currentUser, setCurrentUser] = useState<User | null>(() => {
    try {
      const saved = localStorage.getItem('erp_current_user');
      return saved ? JSON.parse(saved) : null;
    } catch (_) {
      return null;
    }
  });

  const currentUserRef = useRef<User | null>(null);
  const isLoggingInRef = useRef<boolean>(false);
  const lastFastLoginAtRef = useRef<number>(0);
  const isFetchingRef = useRef<boolean>(false);
  const fetchPendingRef = useRef<boolean>(false);
  const lastFetchTimeRef = useRef<number>(0);
  const activeFetchPromiseRef = useRef<Promise<void> | null>(null);
  const sessionEpochRef = useRef<number>(0);
  const activeFetchEpochRef = useRef<number>(-1);
  const fetchSeqRef = useRef<number>(0);
  const appliedFetchSeqRef = useRef<number>(0);
  const hasHydratedSessionDataRef = useRef<boolean>(false);
  const selfHealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isCheckingRemindersRef = useRef<boolean>(false);
  const inFlightPaymentActionsRef = useRef<Set<string>>(new Set());
  const inFlightOrderConfirmRef = useRef<Set<string>>(new Set());
  const inFlightRecordPaymentRef = useRef<Set<string>>(new Set());
  const mutationVersionRef = useRef<number>(0);

  useEffect(() => {
    currentUserRef.current = currentUser;
  }, [currentUser]);

  const [currentRole, setCurrentRoleState] = useState<UserRole>(() => {
    try {
      const savedUser = localStorage.getItem('erp_current_user');
      if (savedUser) {
        const u = JSON.parse(savedUser);
        if (u && u.role) return u.role as UserRole;
      }
    } catch (_) {}
    return (localStorage.getItem('erp_role') as UserRole) || 'Business Owner';
  });

  const [currentUserName, setCurrentUserNameState] = useState<string>(() => {
    return localStorage.getItem('erp_user_name') || 'Rupand Das';
  });

  const [leads, setLeads] = useState<Lead[]>([]);
  const [statusHistory, setStatusHistory] = useState<any[]>([]);
  const [quotations, setQuotations] = useState<any[]>([]);
  const [leadPackages, setLeadPackages] = useState<LeadPackage[]>([]);
  const [packages, setPackages] = useState<Package[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [operations, setOperations] = useState<Operation[]>([]);
  const [rawFootage, setRawFootage] = useState<RawFootage[]>([]);
  const [production, setProduction] = useState<Production[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [paymentHistory, setPaymentHistory] = useState<any[]>([]);
  const [logs, setLogs] = useState<ActivityLog[]>([]);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [calendarMemos, setCalendarMemos] = useState<CalendarMemo[]>([]);
  const [staff, setStaff] = useState<Staff[]>([]);
  const [productionStaff, setProductionStaff] = useState<Staff[]>([]);

  const [equipment, setEquipment] = useState<Equipment[]>(() => {
    try {
      const saved = localStorage.getItem('erp_equipment');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch (_) {}
    return INITIAL_EQUIPMENT;
  });

  const [staffAssignments, setStaffAssignments] = useState<StaffAssignment[]>([]);

  const [leadStaffAssignmentHistory, setLeadStaffAssignmentHistory] = useState<LeadStaffAssignmentHistory[]>([]);
  const [leadEquipmentHistory, setLeadEquipmentHistory] = useState<LeadEquipmentHistory[]>([]);
  const [taskAssignmentDetails, setTaskAssignmentDetails] = useState<TaskAssignmentDetail[]>([]);

  const [specialities, setSpecialities] = useState<ProductionSpeciality[]>([
    { speciality_id: 'SPC-001', name: 'Wedding Video Editor', active: true },
    { speciality_id: 'SPC-002', name: 'Reel Editor', active: true },
    { speciality_id: 'SPC-003', name: 'Album Designer', active: true },
    { speciality_id: 'SPC-004', name: 'Photo Editor', active: true },
    { speciality_id: 'SPC-005', name: 'Wedding Photo Editor', active: true },
    { speciality_id: 'SPC-006', name: 'Cinematic Video Editor', active: true },
    { speciality_id: 'SPC-007', name: 'Color Grading Specialist', active: true },
    { speciality_id: 'SPC-008', name: 'Thumbnail Designer', active: true },
    { speciality_id: 'SPC-009', name: 'Motion Graphics Editor', active: true },
    { speciality_id: 'SPC-010', name: 'Short Film Editor', active: true },
    { speciality_id: 'SPC-011', name: 'Senior Editor', active: true },
    { speciality_id: 'SPC-012', name: 'QC Reviewer', active: true }
  ]);

  const [editorAssignments, setEditorAssignments] = useState<EditorAssignment[]>(() => {
    try {
      const saved = localStorage.getItem('erp_editor_assignments');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (_) {}
    return [];
  });

  const [equipmentHandovers, setEquipmentHandovers] = useState<EquipmentHandover[]>([]);

  const [clientAcceptanceVerifications, setClientAcceptanceVerifications] = useState<ClientAcceptanceVerification[]>([]);
  const [isProductionDashboardActive, setIsProductionDashboardActive] = useState(false);















  // Track session/auth state in localStorage to keep developer/user logged-in across refreshes
  useEffect(() => {
    if (currentUser) {
      localStorage.setItem('erp_current_user', JSON.stringify(currentUser));
    } else {
      localStorage.removeItem('erp_current_user');
    }
  }, [currentUser]);

  useEffect(() => {
    localStorage.setItem('erp_role', currentRole);
    localStorage.setItem('erp_user_name', currentUserName);
    console.log("[CACHE SYNC EVENT] Stored current role and username");
  }, [currentRole, currentUserName]);

  const syncStatusHistoryEntries = (entries: any[]) => {
    if (!Array.isArray(entries) || entries.length === 0) return;
    const valid = entries.filter(Boolean);
    if (valid.length === 0) return;
    mutationVersionRef.current += 1;
    setStatusHistory((prev) => {
      const base = Array.isArray(prev) ? prev : [];
      const incomingRealKeys = new Set<string>();
      for (const item of valid) {
        const idStr = String(item.id || item.history_id || '');
        if (idStr && !idStr.startsWith('local-hist-') && !idStr.startsWith('local-note-')) {
          incomingRealKeys.add(`${item.order_id || ''}|${item.lead_id || ''}|${item.new_status || ''}|${item.old_status || ''}`);
        }
      }
      const byId = new Map<string, any>();
      const withoutId: any[] = [];
      for (const existing of base) {
        if (!existing) continue;
        const idStr = String(existing.id || existing.history_id || '');
        if (idStr.startsWith('local-hist-') || idStr.startsWith('local-note-')) {
          const composite = `${existing.order_id || ''}|${existing.lead_id || ''}|${existing.new_status || ''}|${existing.old_status || ''}`;
          if (incomingRealKeys.has(composite)) continue;
        }
        if (idStr) {
          byId.set(idStr, existing);
        } else {
          withoutId.push(existing);
        }
      }
      for (const item of valid) {
        const idStr = String(item.id || item.history_id || '');
        if (idStr) {
          byId.set(idStr, { ...(byId.get(idStr) || {}), ...item });
        } else {
          withoutId.push(item);
        }
      }
      const merged = [...Array.from(byId.values()), ...withoutId].sort((a, b) => {
        const ta = a?.created_at ? new Date(a.created_at).getTime() : 0;
        const tb = b?.created_at ? new Date(b.created_at).getTime() : 0;
        return (isNaN(ta) ? 0 : ta) - (isNaN(tb) ? 0 : tb);
      });
      try {
        localStorage.setItem('erp_status_history', JSON.stringify(merged));
      } catch (_) {}
      return merged;
    });
  };

  // Pre-indexed O(1) lookup map for the latest status history record per order_id / lead_id
  const latestHistoryMap = useMemo(() => {
    const map = new Map<string, { newStatus: string; oldStatus: string; createdAt: string; _t: number; _id: string }>();
    if (!statusHistory || !Array.isArray(statusHistory) || statusHistory.length === 0) return map;

    const isLater = (
      candT: number,
      candId: string,
      existing: { _t: number; _id: string } | undefined
    ) => {
      if (!existing) return true;
      if (candT !== existing._t) return candT > existing._t;
      return candId.localeCompare(existing._id) >= 0;
    };

    for (let i = 0; i < statusHistory.length; i++) {
      const h = statusHistory[i];
      if (!h || !h.new_status || h.old_status === 'NOTE' || h.new_status === 'NOTE') continue;
      const hNew = String(h.new_status).trim();
      if (!hNew) continue;

      const hOrd = h.order_id ? String(h.order_id).trim() : '';
      const hLead = h.lead_id ? String(h.lead_id).trim() : '';
      if (!hOrd && !hLead) continue;

      const t = h.created_at ? new Date(h.created_at).getTime() : 0;
      const idStr = String(h.id || '');
      const entry = {
        newStatus: hNew,
        oldStatus: String(h.old_status || '').trim(),
        createdAt: h.created_at || '',
        _t: isNaN(t) ? 0 : t,
        _id: idStr
      };

      if (hOrd && isLater(entry._t, entry._id, map.get(hOrd))) {
        map.set(hOrd, entry);
      }
      if (hLead && isLater(entry._t, entry._id, map.get(hLead))) {
        map.set(hLead, entry);
      }
    }
    return map;
  }, [statusHistory]);

  // Helper to extract the latest status history record for a specific project
  const getLatestHistoryStatus = (orderId?: string | null, leadId?: string | null, trackingId?: string | null): { newStatus: string; oldStatus: string; createdAt: string } | null => {
    if (latestHistoryMap.size === 0) return null;

    const ordStr = orderId ? String(orderId).trim() : '';
    const leadStr = leadId ? String(leadId).trim() : '';
    const trkStr = trackingId ? String(trackingId).trim() : '';

    let best: { newStatus: string; oldStatus: string; createdAt: string; _t: number; _id: string } | null = null;
    const consider = (key: string) => {
      if (!key) return;
      const cand = latestHistoryMap.get(key);
      if (!cand) return;
      if (!best || (cand._t !== best._t ? cand._t > best._t : cand._id.localeCompare(best._id) >= 0)) {
        best = cand;
      }
    };

    consider(ordStr);
    consider(leadStr);
    consider(trkStr);

    if (!best) return null;
    return {
      newStatus: (best as any).newStatus,
      oldStatus: (best as any).oldStatus,
      createdAt: (best as any).createdAt
    };
  };

  // Authoritative status normalizer for production table workflow
  const normalizeProductionStatus = (
    editingStatus?: string, 
    currentStatus?: string, 
    productionStatus?: string,
    historyNewStatus?: string | null
  ) => {
    const norm = (s?: string | null) => String(s || '').trim();
    const lower = (s?: string | null) => norm(s).toLowerCase();

    const isClosed = (s?: string | null) => {
      const l = lower(s);
      return l === 'order closed' || l === 'order close' || l === 'closed' || l === 'close' || l === 'project closed' || l === 'completed' || l === 'project completed';
    };

    const isClientAcceptance = (s?: string | null) => {
      const l = lower(s);
      return l === 'client acceptance' || l === 'client accepted';
    };

    const isEditingCompleted = (s?: string | null) => {
      const l = lower(s);
      return l === 'editing completed' || l === 'editing complete';
    };

    // 1. Order Closed has highest priority
    if (isClosed(historyNewStatus) || isClosed(currentStatus) || isClosed(editingStatus) || isClosed(productionStatus)) {
      const closeLabel = (historyNewStatus && lower(historyNewStatus) === 'order close') || (currentStatus && lower(currentStatus) === 'order close') ? 'Order Close' : 'Order Closed';
      return {
        editing_status: 'Order Closed' as EditingStatus,
        current_status: closeLabel,
        production_status: 'Order Closed',
        is_closed: true
      };
    }

    // 2. Client Acceptance (NEVER allow Editing Completed to override Client Acceptance)
    if (isClientAcceptance(historyNewStatus) || isClientAcceptance(currentStatus) || isClientAcceptance(editingStatus) || isClientAcceptance(productionStatus)) {
      return {
        editing_status: 'Client Acceptance' as EditingStatus,
        current_status: 'Client Acceptance',
        production_status: 'Client Acceptance',
        is_closed: false
      };
    }

    // 3. Editing Completed
    if (isEditingCompleted(historyNewStatus) || isEditingCompleted(currentStatus) || isEditingCompleted(editingStatus) || isEditingCompleted(productionStatus)) {
      return {
        editing_status: 'Editing Completed' as EditingStatus,
        current_status: 'Editing Completed',
        production_status: 'Editing Completed',
        is_closed: false
      };
    }

    // 4. Follow latest history status if present and not Pending
    if (historyNewStatus && norm(historyNewStatus) !== '' && norm(historyNewStatus) !== 'Pending') {
      const s = norm(historyNewStatus);
      return {
        editing_status: s as EditingStatus,
        current_status: s,
        production_status: s,
        is_closed: false
      };
    }

    // 5. Follow current_status if present and not Pending
    if (currentStatus && norm(currentStatus) !== '' && norm(currentStatus) !== 'Pending') {
      const s = norm(currentStatus);
      return {
        editing_status: s as EditingStatus,
        current_status: s,
        production_status: s,
        is_closed: false
      };
    }

    // 6. Follow editing_status if present and not Pending
    if (editingStatus && norm(editingStatus) !== '' && norm(editingStatus) !== 'Pending') {
      const s = norm(editingStatus);
      return {
        editing_status: s as EditingStatus,
        current_status: s,
        production_status: s,
        is_closed: false
      };
    }

    // 7. Follow production_status if present and not Pending
    if (productionStatus && norm(productionStatus) !== '' && norm(productionStatus) !== 'Pending') {
      const s = norm(productionStatus);
      return {
        editing_status: s as EditingStatus,
        current_status: s,
        production_status: s,
        is_closed: false
      };
    }

    return {
      editing_status: 'Pending' as EditingStatus,
      current_status: 'Pending',
      production_status: 'Pending',
      is_closed: false
    };
  };

  const augmentedOrders = useMemo(() => {
    // Post-sales stages that should produce active orders
    const postSalesStages = [
      'New Order Received', 'Confirm Order', 'Order Confirmed', 'Operations Assigned', 'Assigned Crew', 'Staff Assigned', 'Event Scheduled',
      'Event Started', 'Event Start', 'Event Ended', 'Event End', 'Event Completed', 'Event Complete',
      'Footage Handover', 'Equipment Handover', 'Footage Handover Verified', 'Verified Footage', 'Raw Footage Received',
      'Editor Assigned', 'Assigned Editor', 'Editing Started', 'Editing In Progress', 'Internal QC Review', 'Client Review Sent', 'Internal Review', 'Client Review', 'Revision Required', 'Revision In Progress', 'Revision', 'Final Approval', 'Project Delivered', 'Project Closed',
      'Customer Review', 'Approved', 'Delivered', 'Payment Pending', 'Closed', 'Business Owner Review', 'Order Closed', 'Client Acceptance', 'Editing Completed'
    ];
    
    // Start with existing booked/restored orders from DB
    const list = [...orders];
    
    // For every lead, ensure a mapped order exists if the lead is confirmed
    leads.forEach(ld => {
      if (postSalesStages.includes(ld.status)) {
        const orderExists = list.some(o => o.lead_id === ld.lead_id || o.order_id === ld.lead_id);
        if (!orderExists) {
          const isNewFormat = ld.lead_id.match(/^(?:LD|LD-)?(\d+)$/i);
          const ordId = isNewFormat ? `OR${isNewFormat[1].padStart(3, '0')}` : `ORD-${ld.lead_id.replace(/\D/g, '') || ld.lead_id}`;
          list.push({
            order_id: ordId,
            lead_id: ld.lead_id,
            customer_name: ld.customer_name,
            mobile: ld.mobile,
            event_type: ld.event_type,
            event_date: ld.event_date,
            event_time: ld.event_time,
            reporting_time: ld.reporting_time || '08:00',
            event_location: ld.event_location,
            package_name: 'Custom Shoot Package',
            quotation_amount: ld.budget || 0,
            advance_received: 0,
            balance_amount: ld.budget || 0,
            order_status: 'Confirmed',
            current_stage: ld.status,
            sales_person: ld.sales_person || ld.created_by || 'Sales Team',
            events: ld.events,
            notes_special_customizations: ld.notes_special_customizations,
            deliverables_description: ld.deliverables_description,
            custom_event_name: ld.custom_event_name,
            created_at: ld.updated_at || new Date().toISOString()
          });
        }
      }
    });

    // Pre-index lookup Maps for O(1) resolution instead of O(N²) nested scans
    const leadByLeadId = new Map<string, Lead>();
    for (let i = 0; i < leads.length; i++) {
      const l = leads[i];
      if (l?.lead_id) leadByLeadId.set(l.lead_id, l);
    }

    const prodsByKey = new Map<string, Production[]>();
    const pushProdKey = (k: string | undefined | null, p: Production) => {
      if (!k) return;
      const arr = prodsByKey.get(k);
      if (arr) {
        if (!arr.includes(p)) arr.push(p);
      } else {
        prodsByKey.set(k, [p]);
      }
    };
    for (let i = 0; i < production.length; i++) {
      const p = production[i];
      pushProdKey((p as any).order_id, p);
      pushProdKey(p.tracking_id, p);
      pushProdKey((p as any).lead_id, p);
    }

    const assignsByKey = new Map<string, EditorAssignment[]>();
    const pushAssignKey = (k: string | undefined | null, a: EditorAssignment) => {
      if (!k) return;
      const arr = assignsByKey.get(k);
      if (arr) {
        if (!arr.includes(a)) arr.push(a);
      } else {
        assignsByKey.set(k, [a]);
      }
    };
    for (let i = 0; i < (editorAssignments || []).length; i++) {
      const a = editorAssignments[i];
      pushAssignKey(a.order_id, a);
      pushAssignKey(a.production_id, a);
    }

    const getWorkflowProgressionRank = (stage?: string | null): number => {
      const s = String(stage || '').trim();
      if (!s || s === 'Pending') return 0;
      if (['Order Closed', 'Delivered', 'Closed', 'Project Closed', 'Project Delivered'].includes(s)) return 110;
      if (['Client Acceptance', 'Client Accepted'].includes(s)) return 100;
      if (['Editing Completed', 'Editing Complete', 'Final Approval', 'Ready for Delivery'].includes(s)) return 90;
      if ([
        'Editing Started', 'Editing Start', 'Editing In Progress',
        'Internal QC Review', 'Internal Review', 'Customer Review',
        'Client Review', 'Client Review Sent', 'Revision Required',
        'Revision In Progress', 'Revision'
      ].includes(s)) return 80;
      if (['Editor Assigned', 'Assigned Editor'].includes(s)) return 70;
      if (['Verified Footage', 'Footage Handover Verified', 'Raw Footage Received'].includes(s)) return 60;
      if (['Footage Handover', 'Equipment Handover'].includes(s)) return 50;
      if (['Event Completed', 'Event Ended', 'Completed'].includes(s)) return 40;
      if (['Event Started'].includes(s)) return 30;
      if (['Assigned Crew', 'Operations Assigned', 'Assigned', 'Staff Assigned', 'Crew Assigned', 'Event Scheduled'].includes(s)) return 20;
      if (['Order Confirmed', 'Confirm Order', 'Confirmed Order', 'Confirmed', 'New Order Received'].includes(s)) return 10;
      return 0;
    };

    // Make sure we override fields so that leads/orders stay monotonic across Operations -> Production
    // without stale pre-assignment history rows reverting 'Assigned Crew' back to 'Order Confirmed'
    return list.map(o => {
      const parentLead = leadByLeadId.get(o.lead_id);
      const stageCandidates = [
        parentLead?.current_status,
        parentLead?.status,
        o.current_stage
      ].filter((st): st is string => Boolean(st && String(st).trim()));

      let effectiveStage: any = parentLead?.status || o.current_stage;
      let highestCandidateRank = -1;
      for (const cand of stageCandidates) {
        const r = getWorkflowProgressionRank(cand);
        if (r > highestCandidateRank) {
          highestCandidateRank = r;
          effectiveStage = cand;
        }
      }
      if (o.current_stage === 'Verified Footage' || parentLead?.status === 'Verified Footage' || parentLead?.current_status === 'Verified Footage') {
        if (highestCandidateRank <= 60) {
          effectiveStage = 'Verified Footage';
          highestCandidateRank = 60;
        }
      }

      const matchingProdsSet = new Set<Production>([
        ...(prodsByKey.get(o.order_id) || []),
        ...(o.lead_id ? (prodsByKey.get(o.lead_id) || []) : [])
      ]);
      const matchingProds = Array.from(matchingProdsSet);
      const latestHist = getLatestHistoryStatus(o.order_id, o.lead_id);
      const matchingAssignsSet = new Set<EditorAssignment>([
        ...(o.order_id ? (assignsByKey.get(o.order_id) || []) : []),
        ...(o.lead_id ? (assignsByKey.get(o.lead_id) || []) : [])
      ]);
      const matchingAssigns = Array.from(matchingAssignsSet);

      // Only allow status history to drive Production stage normalization when it represents a Production-level transition (>= 60)
      // and never downgrades the order's current Operations/Production stage
      const effectiveRank = getWorkflowProgressionRank(effectiveStage);
      const histRank = getWorkflowProgressionRank(latestHist?.newStatus);
      const safeHistForProd = (latestHist?.newStatus && histRank >= Math.max(60, effectiveRank))
        ? latestHist.newStatus
        : undefined;

      if (matchingProds.length > 0 || safeHistForProd || matchingAssigns.length > 0) {
        let bestNorm = normalizeProductionStatus(
          matchingProds[0]?.editing_status,
          matchingProds[0]?.current_status,
          matchingProds[0]?.production_status,
          safeHistForProd
        );

        for (const mp of matchingProds) {
          const candidateNorm = normalizeProductionStatus(
            mp.editing_status,
            mp.current_status,
            mp.production_status,
            safeHistForProd
          );
          if (candidateNorm.editing_status === 'Order Closed') {
            bestNorm = candidateNorm;
            break;
          } else if (candidateNorm.editing_status === 'Client Acceptance' && bestNorm.editing_status !== 'Order Closed') {
            bestNorm = candidateNorm;
          } else if (candidateNorm.editing_status === 'Editing Completed' && bestNorm.editing_status !== 'Order Closed' && bestNorm.editing_status !== 'Client Acceptance') {
            bestNorm = candidateNorm;
          }
        }

        if (matchingAssigns.length > 0 && bestNorm.editing_status !== 'Order Closed' && bestNorm.editing_status !== 'Client Acceptance') {
          const getTaskStageRank = (st: string, driveLink?: string) => {
            const s = st || '';
            if (['Client Accepted', 'Client Acceptance'].includes(s)) return 5;
            if (['Completed', 'Editing Completed', 'Editing Complete'].includes(s)) return 4;
            if (['Customer Review', 'Client Review', 'Client Review Sent'].includes(s) || (driveLink && driveLink.trim() !== '')) return 3;
            if (['Editing Started', 'Editing Start', 'In Progress', 'Editing In Progress'].includes(s)) return 2;
            if (['Assigned Editor', 'Editor Assigned', 'Assigned'].includes(s)) return 1;
            return 0;
          };
          const ranks = matchingAssigns.map(a => getTaskStageRank(a.status, (a as any).edited_drive_link));
          const minRank = Math.min(...ranks);
          if (minRank >= 5) {
            bestNorm = {
              editing_status: 'Client Acceptance' as EditingStatus,
              current_status: 'Client Acceptance',
              production_status: 'Client Acceptance',
              is_closed: false
            };
          } else if (minRank >= 4) {
            bestNorm = {
              editing_status: 'Editing Completed' as EditingStatus,
              current_status: 'Editing Completed',
              production_status: 'Editing Completed',
              is_closed: false
            };
          }
        }

        const normRank = getWorkflowProgressionRank(bestNorm.editing_status);
        if (
          bestNorm.editing_status &&
          String(bestNorm.editing_status) !== 'Pending' &&
          normRank >= Math.max(60, effectiveRank)
        ) {
          effectiveStage = bestNorm.editing_status as any;
        }
      }

      if (parentLead) {
        return {
          ...o,
          current_stage: effectiveStage,
          customer_name: parentLead.customer_name,
          mobile: parentLead.mobile,
          event_type: parentLead.event_type,
          event_date: parentLead.event_date,
          event_time: parentLead.event_time,
          reporting_time: parentLead.reporting_time || o.reporting_time,
          event_location: parentLead.event_location,
          quotation_amount: o.quotation_amount || parentLead.budget || 0,
          events: parentLead.events || o.events,
          notes_special_customizations: parentLead.notes_special_customizations || o.notes_special_customizations,
          deliverables_description: parentLead.deliverables_description || o.deliverables_description,
          custom_event_name: parentLead.custom_event_name || o.custom_event_name
        };
      }
      return {
        ...o,
        current_stage: effectiveStage
      };
    }).filter(o => {
      // STOLID FIX: Ensure ONLY confirmed bookings with valid post-sales stages stay in the orders list
      const parentLead = leadByLeadId.get(o.lead_id);
      if (!parentLead) return true; // Keep orphaned orders just in case
      const isBookingConfirmed = parentLead.booking_status === 'Confirmed' || o.order_status === 'Confirmed' || o.order_status === 'Completed' || o.order_status === 'Delivered' || o.order_status === 'Closed';
      return postSalesStages.includes(parentLead.status) && isBookingConfirmed;
    });
  }, [orders, leads, production, statusHistory, editorAssignments, latestHistoryMap]);

  const augmentedOperations = useMemo(() => {
    const list = [...operations];
    augmentedOrders.forEach(o => {
      const opExists = list.some(op => op.order_id === o.order_id);
      if (!opExists) {
        list.push({
          operation_id: `OP-${o.order_id}`,
          order_id: o.order_id,
          photographer_assigned: 'Unassigned',
          videographer_assigned: 'Unassigned',
          drone_operator_assigned: 'Unassigned',
          assistant_assigned: 'Unassigned',
          equipment_kit: '',
          reporting_time: o.reporting_time || '08:00',
          event_status: o.current_stage,
          updated_by: 'System',
          consolidated_drive_link: (o as any).consolidated_drive_link || o.raw_footage_link || '',
          Consolidated_Drive_Link: (o as any).consolidated_drive_link || o.raw_footage_link || '',
          raw_footage_drive_link: o.raw_footage_link || ''
        });
      }
    });
    return list.map(op => {
      const ord = augmentedOrders.find(o => o.order_id === op.order_id);
      const rf = rawFootage.find(f => f.order_id === op.order_id || f.tracking_id === op.order_id);
      const linkFallback = (ord as any)?.consolidated_drive_link || ord?.raw_footage_link || rf?.server_path || '';
      const finalConsolidatedLink = op.consolidated_drive_link || op.Consolidated_Drive_Link || linkFallback || '';
      if (ord) {
        return {
          ...op,
          event_status: ord.current_stage,
          reporting_time: ord.reporting_time || op.reporting_time,
          consolidated_drive_link: finalConsolidatedLink,
          Consolidated_Drive_Link: finalConsolidatedLink
        };
      }
      return {
        ...op,
        consolidated_drive_link: finalConsolidatedLink,
        Consolidated_Drive_Link: finalConsolidatedLink
      };
    });
  }, [operations, augmentedOrders, rawFootage]);

  const augmentedProduction = useMemo(() => {
    // Pre-index lookup Maps for O(1) resolution across augmentedProduction
    const ordById = new Map<string, Order>();
    for (let i = 0; i < augmentedOrders.length; i++) {
      const o = augmentedOrders[i];
      if (o.order_id && !ordById.has(o.order_id)) ordById.set(o.order_id, o);
      if (o.lead_id && !ordById.has(o.lead_id)) ordById.set(o.lead_id, o);
    }
    const leadById = new Map<string, Lead>();
    for (let i = 0; i < leads.length; i++) {
      const l = leads[i];
      if (l?.lead_id) leadById.set(l.lead_id, l);
    }
    const opByOrdId = new Map<string, Operation>();
    for (let i = 0; i < operations.length; i++) {
      const op = operations[i];
      if (op?.order_id) opByOrdId.set(op.order_id, op);
    }
    const rfByKey = new Map<string, RawFootage>();
    for (let i = 0; i < rawFootage.length; i++) {
      const rf = rawFootage[i];
      if (rf?.order_id && !rfByKey.has(rf.order_id)) rfByKey.set(rf.order_id, rf);
      if (rf?.tracking_id && !rfByKey.has(rf.tracking_id)) rfByKey.set(rf.tracking_id, rf);
    }
    const caByKey = new Map<string, ClientAcceptanceVerification[]>();
    const pushCa = (k: string | undefined | null, v: ClientAcceptanceVerification) => {
      const clean = String(k || '').trim().toLowerCase();
      if (!clean) return;
      const arr = caByKey.get(clean);
      if (arr) {
        if (!arr.includes(v)) arr.push(v);
      } else {
        caByKey.set(clean, [v]);
      }
    };
    for (let i = 0; i < (clientAcceptanceVerifications || []).length; i++) {
      const v = clientAcceptanceVerifications[i];
      pushCa(v.final_image_production_id, v);
      pushCa(v.order_id, v);
    }
    const eaByKey = new Map<string, EditorAssignment[]>();
    const pushEa = (k: string | undefined | null, a: EditorAssignment) => {
      if (!k) return;
      const arr = eaByKey.get(k);
      if (arr) {
        if (!arr.includes(a)) arr.push(a);
      } else {
        eaByKey.set(k, [a]);
      }
    };
    for (let i = 0; i < (editorAssignments || []).length; i++) {
      const a = editorAssignments[i];
      pushEa(a.production_id, a);
      pushEa(a.order_id, a);
    }

    // 1. Map existing production records to ensure order_id and lead_id are resolved
    const rawList: Production[] = production.map(p => {
      let order_id = (p as any).order_id;
      let lead_id = (p as any).lead_id;

      if (!order_id) {
        const matchingOrd = ordById.get(p.tracking_id);
        if (matchingOrd) {
          order_id = matchingOrd.order_id;
          lead_id = lead_id || matchingOrd.lead_id;
        }
      }
      if (!lead_id && order_id) {
        const matchingOrd = ordById.get(order_id);
        if (matchingOrd) {
          lead_id = matchingOrd.lead_id;
        }
      }

      // Resolve delivery method from validated_server_uploads, direct fields, or clientAcceptanceVerifications
      const valUploads = (p as any).validated_server_uploads && typeof (p as any).validated_server_uploads === 'object'
        ? (p as any).validated_server_uploads
        : {};
      const effOrderId = order_id || (p as any).order_id || p.tracking_id;
      const effEventId = String(p.event_id || '').trim().toLowerCase();
      const orderCaSet = new Set<ClientAcceptanceVerification>([
        ...(p.production_id ? (caByKey.get(String(p.production_id).trim().toLowerCase()) || []) : []),
        ...(effOrderId ? (caByKey.get(String(effOrderId).trim().toLowerCase()) || []) : []),
        ...(p.tracking_id ? (caByKey.get(String(p.tracking_id).trim().toLowerCase()) || []) : [])
      ]);
      const orderCaVerifs = Array.from(orderCaSet);
      const matchingCaVerif =
        orderCaVerifs.find(v => v.final_image_production_id && p.production_id && String(v.final_image_production_id).trim().toLowerCase() === String(p.production_id).trim().toLowerCase()) ||
        orderCaVerifs.find(v => effEventId && effEventId !== 'multiple' && (String(v.final_image_event_id || v.event_id || '').trim().toLowerCase() === effEventId)) ||
        orderCaVerifs[0];
      const matchingFinalCaVerif =
        orderCaVerifs.find(v => Boolean(v.final_image_url) && v.final_image_production_id && p.production_id && String(v.final_image_production_id).trim().toLowerCase() === String(p.production_id).trim().toLowerCase()) ||
        orderCaVerifs.find(v => Boolean(v.final_image_url) && effEventId && effEventId !== 'multiple' && (String(v.final_image_event_id || v.event_id || '').trim().toLowerCase() === effEventId)) ||
        orderCaVerifs.find(v => Boolean(v.final_image_url));
      const delivery_method = p.delivery_method || valUploads.delivery_method || matchingCaVerif?.delivery_method || (p.delivery_link ? 'server_link' : undefined);
      const server_link = p.server_link || valUploads.server_link || matchingCaVerif?.server_link || (delivery_method === 'server_link' ? (p.delivery_link || matchingCaVerif?.final_edited_footage_link || matchingCaVerif?.upload_link_path || '') : '');
      const physical_drive_details = p.physical_drive_details || valUploads.physical_drive_details || matchingCaVerif?.physical_drive_details || (delivery_method === 'physical_drive' ? (matchingCaVerif?.folder_name || '') : '');
      const final_image_url = p.final_image_url || valUploads.final_image_url || matchingFinalCaVerif?.final_image_url || '';
      const final_image_name = p.final_image_name || valUploads.final_image_name || matchingFinalCaVerif?.final_image_name || '';
      const final_image_uploaded_at = p.final_image_uploaded_at || valUploads.final_image_uploaded_at || matchingFinalCaVerif?.final_image_uploaded_at || '';
      const final_image_event_id = p.final_image_event_id || valUploads.final_image_event_id || matchingFinalCaVerif?.final_image_event_id || '';
      const final_image_event_name = p.final_image_event_name || valUploads.final_image_event_name || matchingFinalCaVerif?.final_image_event_name || '';

      return {
        ...p,
        order_id: order_id || (p as any).order_id,
        lead_id: lead_id || (p as any).lead_id,
        delivery_method: delivery_method as any,
        server_link: server_link,
        physical_drive_details: physical_drive_details,
        final_image_url,
        final_image_name,
        final_image_uploaded_at,
        final_image_event_id,
        final_image_event_name
      };
    });

    // 2. Synthesize missing production records ONLY for orders that have genuinely reached the production workflow
    const productionWorkflowStages = [
      'Verified Footage', 'Footage Handover Verified', 'Raw Footage Received', 'Raw Footage Uploaded',
      'Assigned Editor', 'Editor Assigned', 'Assigned',
      'Editing Started', 'Editing In Progress', 'Editing', 'Internal QC Review',
      'Customer Review', 'Client Review Sent', 'Ready For Review', 'Revision Required', 'Revision In Progress',
      'Editing Completed', 'Editing Complete', 'Final Approval',
      'Client Acceptance', 'Client Accepted', 'Order Closed', 'Closed', 'Completed', 'Project Closed', 'Approved', 'Payment Pending'
    ];

    const existingProdKeys = new Set<string>();
    const existingProdIds: string[] = [];
    for (let i = 0; i < rawList.length; i++) {
      const p = rawList[i];
      if (p.tracking_id) existingProdKeys.add(p.tracking_id);
      if ((p as any).order_id) existingProdKeys.add((p as any).order_id);
      if ((p as any).lead_id) existingProdKeys.add((p as any).lead_id);
      if (p.production_id) {
        existingProdKeys.add(p.production_id);
        existingProdIds.push(p.production_id);
      }
    }

    augmentedOrders.forEach(o => {
      const prodExists =
        existingProdKeys.has(o.order_id) ||
        (o.lead_id ? existingProdKeys.has(o.lead_id) : false) ||
        existingProdKeys.has(`PRD-${o.lead_id}`) ||
        existingProdKeys.has(`PRD-${o.order_id}`) ||
        existingProdIds.some(pid => pid.includes(o.order_id) || (o.lead_id && pid.includes(o.lead_id)));
      if (!prodExists) {
        const parentLeadForO = leadById.get(o.lead_id);
        const stageNorm = (o.current_stage || parentLeadForO?.status || (parentLeadForO as any)?.current_status || '').trim();
        const rfForO = rfByKey.get(o.order_id);
        const hasVerifiedRf = !!rfForO && (rfForO.raw_received === true || rfForO.status === 'Received');
        const hasEditorAssignments = (eaByKey.get(o.order_id)?.length || 0) > 0 || (o.lead_id ? (eaByKey.get(o.lead_id)?.length || 0) > 0 : false);
        const isPostVerifiedStage = productionWorkflowStages.includes(stageNorm);

        // Critical: Do NOT synthesize production records for leads still in Sales or Operations stages
        if (!isPostVerifiedStage && !hasVerifiedRf && !hasEditorAssignments) {
          return;
        }

        const defaultTargetDate = parentLeadForO?.delivery_target_date || '';
        const opForO = opByOrdId.get(o.order_id);
        
        const extractVerifiedFromText = (text?: string | null): string => {
          if (!text || typeof text !== 'string') return '';
          const m = text.match(/Verified\s+Footage\s+with\s+Consolidated\s+Link:\s*(https?:\/\/[^\s\n\r"']+)/i) ||
                    text.match(/Consolidated\s+(?:Drive\s+)?Link:\s*(https?:\/\/[^\s\n\r"']+)/i);
          return m ? m[1].trim() : '';
        };

        const link = opForO?.consolidated_drive_link || 
                     opForO?.Consolidated_Drive_Link || 
                     extractVerifiedFromText(opForO?.remarks) || 
                     extractVerifiedFromText(opForO?.upload_notes_remarks) || 
                     extractVerifiedFromText(rfForO?.upload_notes) || 
                     (o as any).consolidated_drive_link || 
                     opForO?.raw_footage_drive_link || 
                     rfForO?.server_path || 
                     o.raw_footage_link || '';

        rawList.push({
          production_id: `PRD-${o.lead_id}`,
          tracking_id: o.order_id,
          order_id: o.order_id,
          lead_id: o.lead_id,
          editor_assigned: parentLeadForO?.assigned_editor || 'Unassigned',
          raw_footage_location: link,
          final_consolidated_drive_link: link,
          consolidated_drive_link: link,
          editing_status: (parentLeadForO?.current_status || parentLeadForO?.status || o.current_stage || 'Pending') as any,
          current_status: (parentLeadForO?.current_status || parentLeadForO?.status || o.current_stage || 'Pending') as any,
          production_status: (parentLeadForO?.current_status || parentLeadForO?.status || o.current_stage || 'Pending') as any,
          remarks: '',
          project_priority: 'Medium',
          target_delivery_date: defaultTargetDate,
          expected_delivery_date: defaultTargetDate
        } as any);
      }
    });

    // 3. Index rawList by order/lead/tracking keys for O(1) lookup, then synchronize project status
    const rawProdsByKey = new Map<string, Production[]>();
    const pushRawProdKey = (k: string | undefined | null, p: Production) => {
      if (!k) return;
      const arr = rawProdsByKey.get(k);
      if (arr) {
        if (!arr.includes(p)) arr.push(p);
      } else {
        rawProdsByKey.set(k, [p]);
      }
    };
    for (let i = 0; i < rawList.length; i++) {
      const p = rawList[i];
      pushRawProdKey((p as any).order_id, p);
      pushRawProdKey((p as any).lead_id, p);
      pushRawProdKey(p.tracking_id, p);
    }

    const projectStatusMap = new Map<string, { editing_status: EditingStatus; current_status: string; production_status: string; is_closed: boolean }>();

    rawList.forEach(p => {
      const orderId = (p as any).order_id || (p.tracking_id?.startsWith('OR') ? p.tracking_id : undefined);
      const leadId = (p as any).lead_id || (p.tracking_id?.startsWith('LD') ? p.tracking_id : undefined);
      const trackingId = p.tracking_id;

      const matchingProdsSet = new Set<Production>([
        ...(orderId ? (rawProdsByKey.get(orderId) || []) : []),
        ...(leadId ? (rawProdsByKey.get(leadId) || []) : []),
        ...(trackingId ? (rawProdsByKey.get(trackingId) || []) : [])
      ]);
      const matchingProds = Array.from(matchingProdsSet);

      const latestHist = getLatestHistoryStatus(orderId, leadId, trackingId);

      let bestNorm = normalizeProductionStatus(
        p.editing_status,
        p.current_status,
        p.production_status,
        latestHist?.newStatus
      );

      for (const mp of matchingProds) {
        const candidateNorm = normalizeProductionStatus(
          mp.editing_status,
          mp.current_status,
          mp.production_status,
          latestHist?.newStatus
        );
        if (candidateNorm.editing_status === 'Order Closed') {
          bestNorm = candidateNorm;
          break;
        } else if (candidateNorm.editing_status === 'Client Acceptance' && bestNorm.editing_status !== 'Order Closed') {
          bestNorm = candidateNorm;
        } else if (candidateNorm.editing_status === 'Editing Completed' && bestNorm.editing_status !== 'Order Closed' && bestNorm.editing_status !== 'Client Acceptance') {
          bestNorm = candidateNorm;
        }
      }

      // Also check editor assignments for this project/order
      const matchingAssignsSet = new Set<EditorAssignment>([
        ...(p.production_id ? (eaByKey.get(p.production_id) || []) : []),
        ...(orderId ? (eaByKey.get(orderId) || []) : []),
        ...(leadId ? (eaByKey.get(leadId) || []) : []),
        ...(trackingId ? (eaByKey.get(trackingId) || []) : [])
      ]);
      const matchingAssigns = Array.from(matchingAssignsSet);

      if (matchingAssigns.length > 0 && bestNorm.editing_status !== 'Order Closed' && bestNorm.editing_status !== 'Client Acceptance') {
        const getTaskStageRank = (st: string, driveLink?: string) => {
          const s = st || '';
          if (['Client Accepted', 'Client Acceptance'].includes(s)) return 5;
          if (['Completed', 'Editing Completed', 'Editing Complete'].includes(s)) return 4;
          if (['Customer Review', 'Client Review', 'Client Review Sent'].includes(s) || (driveLink && driveLink.trim() !== '')) return 3;
          if (['Editing Started', 'Editing Start', 'In Progress', 'Editing In Progress'].includes(s)) return 2;
          if (['Assigned Editor', 'Editor Assigned', 'Assigned'].includes(s)) return 1;
          return 0;
        };

        const ranks = matchingAssigns.map(a => getTaskStageRank(a.status, (a as any).edited_drive_link));
        const minRank = Math.min(...ranks);

        if (minRank >= 5) {
          bestNorm = {
            editing_status: 'Client Acceptance' as EditingStatus,
            current_status: 'Client Acceptance',
            production_status: 'Client Acceptance',
            is_closed: false
          };
        } else if (minRank >= 4) {
          bestNorm = {
            editing_status: 'Editing Completed' as EditingStatus,
            current_status: 'Editing Completed',
            production_status: 'Editing Completed',
            is_closed: false
          };
        } else if (minRank >= 3 && (bestNorm.editing_status === 'Assigned Editor' || bestNorm.editing_status === 'Editing Started' || bestNorm.editing_status === 'Verified Footage')) {
          bestNorm = {
            editing_status: 'Customer Review' as EditingStatus,
            current_status: 'Customer Review',
            production_status: 'Customer Review',
            is_closed: false
          };
        }
      }

      if (orderId) projectStatusMap.set(orderId, bestNorm);
      if (leadId) projectStatusMap.set(leadId, bestNorm);
      if (trackingId) projectStatusMap.set(trackingId, bestNorm);
      if (p.production_id) projectStatusMap.set(p.production_id, bestNorm);
    });

    // Consolidate duplicate records in rawList for the same project/order
    const deduplicatedRawList: Production[] = [];
    const seenOrderRecords = new Map<string, Production>();

    for (const p of rawList) {
      const orderId = (p as any).order_id || (p.tracking_id?.startsWith('OR') ? p.tracking_id : undefined);
      const leadId = (p as any).lead_id || (p.tracking_id?.startsWith('LD') ? p.tracking_id : undefined);
      const key = orderId || leadId || p.tracking_id || p.production_id;

      const existing = seenOrderRecords.get(key);
      if (!existing) {
        seenOrderRecords.set(key, p);
        deduplicatedRawList.push(p);
      } else {
        // Merge attributes into existing canonical production record
        if (p.editor_assigned && p.editor_assigned !== 'Unassigned' && (!existing.editor_assigned || existing.editor_assigned === 'Unassigned')) {
          existing.editor_assigned = p.editor_assigned;
        }
        if (p.assigned_staff) {
          const staffA = (existing.assigned_staff || '').split(', ').map(s => s.trim()).filter(Boolean);
          const staffB = (p.assigned_staff || '').split(', ').map(s => s.trim()).filter(Boolean);
          existing.assigned_staff = Array.from(new Set([...staffA, ...staffB])).join(', ');
        }
        if (p.raw_footage_location && !existing.raw_footage_location) existing.raw_footage_location = p.raw_footage_location;
        if ((p as any).final_consolidated_drive_link && !(existing as any).final_consolidated_drive_link) {
          (existing as any).final_consolidated_drive_link = (p as any).final_consolidated_drive_link;
        }
        if ((p as any).delivery_method && !(existing as any).delivery_method) (existing as any).delivery_method = (p as any).delivery_method;
        if ((p as any).server_link && !(existing as any).server_link) (existing as any).server_link = (p as any).server_link;
        if ((p as any).physical_drive_details && !(existing as any).physical_drive_details) (existing as any).physical_drive_details = (p as any).physical_drive_details;
        if ((p as any).final_image_url && !(existing as any).final_image_url) {
          (existing as any).final_image_url = (p as any).final_image_url;
          (existing as any).final_image_name = (p as any).final_image_name;
          (existing as any).final_image_uploaded_at = (p as any).final_image_uploaded_at;
          (existing as any).final_image_event_id = (p as any).final_image_event_id;
          (existing as any).final_image_event_name = (p as any).final_image_event_name;
        }
        if (existing.event_id && p.event_id && existing.event_id !== p.event_id) {
          existing.event_id = 'MULTIPLE';
        }
      }
    }

    return deduplicatedRawList.map(p => {
      const orderId = (p as any).order_id || (p.tracking_id?.startsWith('OR') ? p.tracking_id : undefined);
      const leadId = (p as any).lead_id || (p.tracking_id?.startsWith('LD') ? p.tracking_id : undefined);
      const trackingId = p.tracking_id;

      const syncedStatus = 
        (orderId && projectStatusMap.get(orderId)) ||
        (leadId && projectStatusMap.get(leadId)) ||
        (trackingId && projectStatusMap.get(trackingId)) ||
        (p.production_id && projectStatusMap.get(p.production_id));

      const finalStatus = syncedStatus || normalizeProductionStatus(
        p.editing_status, 
        p.current_status, 
        p.production_status, 
        getLatestHistoryStatus(orderId, leadId, trackingId)?.newStatus
      );

      const ord = ordById.get(p.tracking_id) || (orderId ? ordById.get(orderId) : undefined) || (leadId ? ordById.get(leadId) : undefined);
      const parentLead = leadById.get(p.tracking_id) || (ord ? leadById.get(ord.lead_id) : undefined) || (leadId ? leadById.get(leadId) : undefined);
      const op = (ord ? opByOrdId.get(ord.order_id) : undefined) || opByOrdId.get(p.tracking_id) || (orderId ? opByOrdId.get(orderId) : undefined);
      const rf = (ord ? rfByKey.get(ord.order_id) : undefined) || rfByKey.get(p.tracking_id);
      
      const leadEditor = parentLead?.assigned_editor;
      const leadEditors = parentLead?.assigned_editors;
      const leadTargetDate = parentLead?.delivery_target_date;

      let updatedP = { 
        ...p,
        order_id: (p as any).order_id || ord?.order_id,
        lead_id: (p as any).lead_id || ord?.lead_id || parentLead?.lead_id,
        events: (p as any).events || ord?.events || parentLead?.events,
        notes_special_customizations: (p as any).notes_special_customizations || ord?.notes_special_customizations || parentLead?.notes_special_customizations,
        deliverables_description: (p as any).deliverables_description || ord?.deliverables_description || parentLead?.deliverables_description,
        custom_event_name: (p as any).custom_event_name || ord?.custom_event_name || parentLead?.custom_event_name,
        editing_status: finalStatus.editing_status,
        current_status: finalStatus.current_status,
        production_status: finalStatus.production_status,
        status: finalStatus.editing_status as any
      };

      const extractVerifiedFromText = (text?: string | null): string => {
        if (!text || typeof text !== 'string') return '';
        const m = text.match(/Verified\s+Footage\s+with\s+Consolidated\s+Link:\s*(https?:\/\/[^\s\n\r"']+)/i) ||
                  text.match(/Consolidated\s+(?:Drive\s+)?Link:\s*(https?:\/\/[^\s\n\r"']+)/i);
        return m ? m[1].trim() : '';
      };

      const verifiedFromNotes = extractVerifiedFromText(p.project_notes) || 
                                extractVerifiedFromText(p.remarks) || 
                                extractVerifiedFromText(op?.remarks) || 
                                extractVerifiedFromText(op?.upload_notes_remarks) || 
                                extractVerifiedFromText(rf?.upload_notes);

      const resolvedLink = verifiedFromNotes ||
                           op?.consolidated_drive_link || 
                           op?.Consolidated_Drive_Link || 
                           (p as any).final_consolidated_drive_link || 
                           (p as any).consolidated_drive_link || 
                           (ord as any)?.consolidated_drive_link ||
                           p.raw_footage_location || 
                           op?.raw_footage_drive_link || 
                           rf?.server_path || 
                           ord?.raw_footage_link || '';

      if (resolvedLink) {
        (updatedP as any).final_consolidated_drive_link = resolvedLink;
        (updatedP as any).consolidated_drive_link = resolvedLink;
        updatedP.raw_footage_location = resolvedLink;
      }

      if (leadEditor && leadEditor !== 'Unassigned') {
        updatedP.editor_assigned = leadEditor;
      }
      if (leadEditors) {
        updatedP.assigned_staff = leadEditors;
      }
      if (leadTargetDate) {
        updatedP.target_delivery_date = leadTargetDate;
        updatedP.expected_delivery_date = leadTargetDate;
      }

      return updatedP;
    });
  }, [production, augmentedOrders, leads, operations, rawFootage, statusHistory, editorAssignments, clientAcceptanceVerifications, latestHistoryMap]);

  const augmentedEditorAssignments = useMemo(() => {
    return (editorAssignments || []).map(a => {
      let rawStatus = a.status || 'Assigned Editor';
      if (rawStatus === 'Editing Complete') rawStatus = 'Editing Completed';
      return {
        ...a,
        status: rawStatus
      };
    });
  }, [editorAssignments]);

  const augmentedPayments = useMemo(() => {
    const list = [...payments];
    augmentedOrders.forEach(o => {
      const payExists = list.some(p => p.order_id === o.order_id);
      if (!payExists) {
        list.push({
          payment_id: `PAY-${o.order_id}`,
          order_id: o.order_id,
          quotation_amount: o.quotation_amount,
          advance_received: o.advance_received || 0,
          final_payment_received: 0,
          balance_due: o.balance_amount || o.quotation_amount,
          payment_status: 'Pending'
        });
      }
    });
    return list.map(p => {
      const ord = augmentedOrders.find(o => o.order_id === p.order_id);
      if (ord) {
        const adv = ord.advance_received || 0;
        const totalPaid = adv + (p.final_payment_received || 0);
        const bal = ord.quotation_amount - totalPaid;
        return {
          ...p,
          quotation_amount: ord.quotation_amount,
          advance_received: adv,
          balance_due: bal >= 0 ? bal : 0,
          payment_status: totalPaid >= ord.quotation_amount ? 'Fully Paid' : (totalPaid > 0 ? 'Partially Paid' : 'Pending') as any
        };
      }
      return p;
    });
  }, [payments, augmentedOrders]);

  // Helper to strip non-database properties like customer_id before saving to Supabase
  const stripClientOnlyFields = (table: string, record: any) => {
    if (!record || typeof record !== 'object') return record;
    
    let cloned = { ...record };
    delete cloned.customer_id;

    if (table === 'leads') {
      delete cloned.Specify_Custom_Lead_Source_Name;
      if (cloned.lost_reason !== undefined && cloned.Lost_Reason === undefined) {
        cloned.Lost_Reason = cloned.lost_reason;
      }
      delete cloned.lost_reason;
      if (cloned.lost_notes !== undefined && cloned.Lost_Notes === undefined) {
        cloned.Lost_Notes = cloned.lost_notes;
      }
      delete cloned.lost_notes;
    }

    if (table === 'raw_footage') {
      delete cloned.storage_type;
      delete cloned.upload_notes;
    }

    if (table === 'payment_history') {
      delete cloned.payment_history_id;
      delete cloned.lead_id;
    }

    if (table === 'users') {
      cloned.full_name = cloned.full_name || cloned.name;
      cloned.name = cloned.name || cloned.full_name;
      cloned.phone = cloned.phone || cloned.mobile;
      cloned.mobile = cloned.mobile || cloned.phone;
      delete cloned.employee_id;
    }

    if (table === 'operations_staff') {
      const existing = staff.find(s => s.staff_id === record.staff_id);
      const merged = existing ? { ...existing, ...cloned } : cloned;
      
      const extra: any = {};
      const localKeys = ['whatsapp_number', 'production_role_speciality', 'custom_role_specialty', 'experience', 'employee_id', 'address', 'city', 'phone', 'commission_rate', 'rating', 'bio', 'Skill', 'Staff_Type'];
      for (const k of localKeys) {
        if (k in merged) {
          extra[k] = merged[k];
        }
      }

      if (merged.role) {
        extra.role = merged.role;
      }
      extra.notes = (merged.notes && !merged.notes.trim().startsWith('{')) ? merged.notes : (extra.notes || merged.notes || '');

      const mapToDbStaffRole = (role: string): string => {
        const r = (role || '').trim().toLowerCase();
        if (r.includes('photographer')) return 'Photographer';
        if (r.includes('videographer')) return 'Videographer';
        if (r.includes('drone') || r.includes('aerial')) return 'Drone Operator';
        if (r.includes('editor')) return 'Coordinator';
        if (r.includes('assistant')) return 'Assistant';
        if (r.includes('coordinator')) return 'Coordinator';
        if (r.includes('manager')) return 'Manager';
        return 'Photographer';
      };

      const dbRole = mapToDbStaffRole(merged.role || 'Production Assistant');
      
      cloned = {
        staff_id: merged.staff_id,
        name: merged.name,
        mobile: merged.mobile,
        email: merged.email,
        role: dbRole,
        department: merged.department || 'Operations',
        status: merged.status || 'Active',
        joining_date: merged.joining_date || new Date().toISOString().split('T')[0],
        profile_photo: merged.profile_photo || '',
        notes: JSON.stringify(extra),
        created_at: merged.created_at || new Date().toISOString(),
        Skill: Array.isArray(merged.Skill) ? merged.Skill : (typeof merged.Skill === 'string' ? merged.Skill.split(',').map(s => s.trim()).filter(Boolean) : []),
        Staff_Type: merged.Staff_Type || merged.staff_type || 'In-House'
      } as any;

      // Only add extra fields if they are explicitly in the record and we want to try saving them as columns
      // But based on user request, let's stick to the 11 core fields and put the rest in notes if needed.
      // However, the DB might have these columns, so we can keep them if they are in allowedColumns.
      for (const k of localKeys) {
        if (k in merged) {
          cloned[k] = merged[k];
        }
      }
    }

    if (table === 'production') {
      if (cloned.delivery_method || cloned.server_link || cloned.physical_drive_details) {
        const valUploads = (cloned.validated_server_uploads && typeof cloned.validated_server_uploads === 'object') ? { ...cloned.validated_server_uploads } : {};
        if (cloned.delivery_method === 'server_link') {
          delete (valUploads as any).physical_drive_details;
          valUploads.delivery_method = 'server_link';
          if (cloned.server_link) {
            valUploads.server_link = cloned.server_link;
          }
        } else if (cloned.delivery_method === 'physical_drive') {
          delete (valUploads as any).server_link;
          valUploads.delivery_method = 'physical_drive';
          if (cloned.physical_drive_details) {
            valUploads.physical_drive_details = cloned.physical_drive_details;
          }
        } else {
          if (cloned.delivery_method) valUploads.delivery_method = cloned.delivery_method;
          if (cloned.server_link) valUploads.server_link = cloned.server_link;
          if (cloned.physical_drive_details) valUploads.physical_drive_details = cloned.physical_drive_details;
        }
        cloned.validated_server_uploads = valUploads;
        if (cloned.delivery_method === 'server_link' && cloned.server_link) {
          cloned.delivery_link = cloned.server_link;
          cloned.upload_link_path = cloned.server_link;
          cloned.final_edited_footage_link = cloned.server_link;
        } else if (cloned.delivery_method === 'physical_drive') {
          cloned.delivery_link = '';
          cloned.upload_link_path = '';
          cloned.final_edited_footage_link = '';
          if (cloned.physical_drive_details && !cloned.folder_name) {
            cloned.folder_name = cloned.physical_drive_details;
          }
        }
        delete cloned.delivery_method;
        delete cloned.server_link;
        delete cloned.physical_drive_details;
      }
    }

    if (table === 'equipment') {
      if ('equipment_type' in cloned || 'Equipment_Category' in cloned || 'category' in cloned) {
        const eqType = String(cloned.equipment_type || cloned.Equipment_Category || cloned.category || 'Camera').trim() || 'Camera';
        cloned.equipment_type = eqType;
        cloned.Equipment_Category = eqType;
      }
      if ('status' in cloned || 'Equipment_Status' in cloned) {
        const eqStatus = String(cloned.status || cloned.Equipment_Status || 'Active').trim() || 'Active';
        cloned.status = eqStatus;
        cloned.Equipment_Status = eqStatus;
      }
      if (cloned.purchase_date === '') {
        delete cloned.purchase_date;
      }
    }

    if (table === 'leads') {
      if (cloned.selected_package_id && !cloned.Select_Package_Option) {
        cloned.Select_Package_Option = cloned.selected_package_id;
      }
      delete cloned.selected_package_id;
    }

    const allowedColumns: Record<string, string[]> = {
      users: ['id', 'email', 'role', 'name', 'full_name', 'mobile', 'phone', 'active', 'created_at', 'password', 'username', 'status'],
      leads: [
        'lead_id', 'created_date', 'lead_source', 'customer_name', 'mobile', 'alternate_mobile', 
        'email', 'event_type', 'custom_event_type', 'custom_event_name', 'shoot_type', 'event_shoot_type', 'event_date', 'Event_End_Date', 'event_time', 'event_start_time', 'event_end_time', 'event_location', 'google_maps_link', 'guest_pax', 'staff_pax', 'budget', 
        'sales_person', 'status', 'remarks', 'created_by', 'updated_by', 'updated_at', 
        'assigned_editor', 'assigned_editors', 'production_role', 'delivery_target_date', 'current_status',
        'whatsapp_number', 'address', 'client_residence_address', 'city', 'state', 'pincode', 'desired_event_shoot_type', 'Select_Package_Option',
        'total_pax', 'reference_source', 
        'lead_value', 'lead_score', 'booking_status', 'reporting_time', 'Reporting_date', 'package_price', 'deliverables_description', 
        'Team_member', 'Team_Members', 'team_members', 'Team_members', 'team_member',
        'notes_special_customizations', 'quotation_discount', 'additional_services_cost', 'Quotation_Discount', 'Additional_Services_Cost', 'Specify_Custom_Lead_Source_Name', 'Final_Quotation_Amount', 'Final_Package_Amount', 'final_package_amount', 'advance_collected', 'booking_date', 'booking_time', 'payment_mode', 'transaction_id', 'contract_notes', 'quotation_locked', 'package_name', 'sales_staff_name', 'sales_staff_mobile',
        'Next_Follow_up_Date', 'Follow-up Notes', 'Lost_Reason', 'Lost_Notes'
      ],
      orders: [
        'order_id', 'lead_id', 'customer_name', 'mobile', 'event_type', 'custom_event_type', 'custom_event_name', 'shoot_type', 'event_date',
        'event_time', 'event_location', 'package_name', 'quotation_amount', 'advance_received',
        'balance_amount', 'order_status', 'current_stage', 'sales_person', 'created_at',
        'updated_by', 'updated_at', 'whatsapp_number', 'client_residence_address', 'city', 'state', 'pincode',
        'desired_event_shoot_type', 'reporting_time', 'Reporting_date', 'package_price', 'deliverables_description',
        'notes_special_customizations', 'quotation_discount', 'additional_services_cost',
        'Final_Package_Amount', 'Advance_Collected', 'Transaction_ID', 'Payment_Mode',
        'Lost_Reason', 'Lost_Notes', 'client_communication_proof', 'customer_communication_proof', 'proof_url'
      ],
      operations: [
        'operation_id', 'order_id', 'photographer_assigned', 'videographer_assigned', 
        'drone_operator_assigned', 'assistant_assigned', 'equipment_kit', 'equipment_allocated', 'reporting_time', 
        'event_status', 'remarks', 'updated_by', 'Upload_Notes_Remarks', 'upload_notes_remarks',
        'Raw_Footage_Drive_Link', 'raw_footage_drive_link'
      ],
      quotations: [
        'quotation_id', 'lead_id', 'quotation_number', 'quotation_amount', 'discount_amount', 
        'tax_amount', 'final_amount', 'quotation_status', 'valid_until', 'terms_conditions', 
        'package_name', 'package_price', 'deliverables_description', 
        'notes_special_customizations', 'additional_services_cost', 
        'whatsapp_number', 'shoot_type', 'client_residence_address', 'city', 'state', 'pincode', 'desired_event_shoot_type', 'Select_Package_Option',
        'quotation_discount', 'total_pax', 'reference_source', 'lead_value', 'lead_score', 'booking_status',
        'created_at', 'created_by', 'updated_at'
      ],
      lead_packages: [
        'lead_package_id', 'lead_id', 'package_id', 'package_name', 'package_cost', 'quantity', 
        'total_amount', 'discount', 'final_amount', 'deliverables_description', 
        'notes_special_customizations', 'additional_services_cost', 'team_members', 'deliverables', 'editable_inclusions', 'editable_deliverables', 'created_at'
      ],
      raw_footage: [
        'tracking_id', 'order_id', 'event_completed_date', 'raw_received', 'server_path', 'drive_link',
        'uploaded_by', 'uploaded_date', 'status', 'assignment_id', 'event_id', 'event_name'
      ],
      production: [
        'production_id', 'tracking_id', 'editor_assigned', 'raw_footage_location', 
        'editing_start_date', 'expected_delivery_date', 'editing_status', 
        'customer_review_status', 'delivery_date', 'remarks', 'project_priority',
        'target_delivery_date', 'actual_delivery_date', 'assigned_staff', 'project_notes',
        'internal_comments', 'raw_footage_status', 'production_status', 'approval_status',
        'editing_progress', 'order_id', 'lead_id', 'customer_name',
        'event_id', 'assigned_team', 'final_consolidated_drive_link', 'current_status', 'created_at',
        'client_communication_proof', 'customer_communication_proof', 'confirmation_proof',
        'proof_url', 'proof_image', 'uploaded_proof',
        'server_upload_confirmed', 'server_upload_event_date', 'server_upload_folder_name', 'server_path',
        'edited_drive_link', 'server_upload_confirmed_at', 'server_upload_confirmed_by',
        'checklist_customer_acceptance', 'checklist_content_usage', 'checklist_footage_deleted_7_days',
        'checklist_payment_from_sales', 'checklist_edited_files_uploaded',
        'server_upload_validated', 'validated_server_uploads', 'customer_review_image',
        'delivery_link', 'client_communication_proof_name', 'proof_name', 'upload_name',
        'checklist_client_communication_proof', 'edited_folder_uploaded_to_server', 'status',
        'folder_name', 'final_edited_footage_link', 'upload_link_path', 'client_approval_date',
        'client_communication_consent_proof', 'proof_file_name', 'updated_at',
        'delivery_method', 'server_link', 'physical_drive_details',
        'final_image_url', 'final_image_name', 'final_image_uploaded_at',
        'final_image_event_id', 'final_image_event_name', 'final_image_customer_name'
      ],
      client_acceptance_verifications: [
        'id', 'order_id', 'event_id', 'task_id', 'assignment_id',
        'delivery_method', 'server_link', 'physical_drive_details',
        'client_communication_consent_proof',
        'folder_name', 'upload_link_path', 'final_edited_footage_link', 'edited_folder_uploaded_to_server',
        'proof_file_name', 'proof_storage_path', 'consent_proof_verified',
        'final_image_url', 'final_image_name', 'final_image_uploaded_at',
        'final_image_event_id', 'final_image_event_name', 'final_image_customer_name', 'final_image_production_id',
        'created_at', 'updated_at'
      ],
      payments: [
        'payment_id', 'order_id', 'quotation_amount', 'advance_received', 'balance_due', 
        'final_payment_received', 'payment_date', 'payment_proof_url', 'payment_status',
        'transaction_id', 'payment_type', 'payment_collection_status', 'additional_received'
      ],
      activity_logs: [
        'log_id', 'user_name', 'role', 'action', 'module', 'record_id', 'timestamp', 
        'previous_stage', 'new_stage'
      ],
      staff_assignments: [
        'assignment_id', 'order_id', 'lead_id', 'task_id', 'slot_number', 'staff_role', 'staff_id', 'staff_name',
        'assignment_date', 'assignment_status', 'task_status', 'raw_footage_link',
        'event_id', 'event_name', 'event_date', 'reporting_time',
        'equipment', 'assigned_equipment', 'equipment_details', 'mobile', 'staff_type',
        'updated_at', 'updated_by', 'equipment_received_photo', 'equipment_handover_photo',
        'equipment_handover_notes', 'equipment_handover_to', 'event_start_photo', 'event_start_time',
        'event_end_photo', 'event_end_time', 'proofs', 'notes', 'remarks', 'created_at'
      ],
      staff_task_submissions: [
        'id', 'assignment_id', 'order_id', 'lead_id', 'event_id', 'event_name',
        'staff_id', 'staff_name', 'staff_role', 'submission_type', 'task_status',
        'photo_url', 'proof_photos', 'raw_footage_link', 'handover_to',
        'handover_notes', 'equipment_name', 'asset_id', 'remarks', 'created_at'
      ],
      lead_status_history: [
        'id', 'lead_id', 'order_id', 'old_status', 'new_status', 'changed_by', 'changed_by_role', 'remarks', 'created_at'
      ],
      lead_staff_assignment_history: [
        'history_id', 'lead_id', 'order_id', 'assigned_role', 'assigned_staff', 'assigned_by', 'assigned_at'
      ],
      lead_equipment_history: [
        'id', 'lead_id', 'order_id', 'assignment_id', 'equipment_name', 'equipment_serial', 'equipment_status', 'assigned_to_name', 'assigned_to_id', 'assigned_at', 'returned_by', 'returned_at', 'condition_on_return', 'remarks', 'photo_url', 'asset_id', 'event_id', 'event_name', 'proof_type', 'created_at', 'updated_at'
      ],
      equipment_handovers: [
        'handover_id', 'order_id', 'equipment_name', 'return_status', 'return_date', 'returned_by', 'notes', 'created_at'
      ],
      notifications: [
        'notification_id', 'title', 'message', 'sender_name', 'sender_role', 'timestamp', 
        'is_read', 'recipient_role'
      ],
      equipment: [
        'equipment_id', 'equipment_name', 'equipment_type', 'brand', 'model', 'serial_number',
        'quantity', 'available_quantity', 'status', 'purchase_date', 'purchase_price',
        'storage_location', 'notes', 'created_by', 'updated_by', 'created_at', 'updated_at',
        'Equipment_Category', 'Equipment_Status'
      ],
      editor_assignments: [
        'assignment_id', 'production_id', 'staff_id', 'staff_name', 'speciality', 
        'assigned_date', 'target_finish_date', 'status', 'created_at', 'event_id', 
        'order_id', 'deliverable_id', 'Edited_Drive_Link', 'edited_drive_link',
        'confirmation_proof', 'customer_communication_proof', 'client_communication_proof',
        'customer_review_image', 'proof_url', 'proof_image', 'uploaded_proof',
        'customer_proof', 'client_proof', 'remarks', 'notes',
        'server_upload_confirmed', 'server_upload_event_date', 'server_upload_folder_name',
        'server_upload_confirmed_at', 'server_upload_confirmed_by',
        'edited_folder_uploaded_to_server', 'server_upload_validated',
        'server_upload_validated_at', 'server_upload_validated_by',
        'server_file_link', 'upload_link', 'folder_name', 'upload_link_path'
      ],
      operations_staff: [
        'staff_id', 'name', 'mobile', 'whatsapp_number', 'email', 'role', 'department', 'status', 'joining_date', 
        'profile_photo', 'notes', 'production_role_speciality', 'experience', 'employee_id', 'city', 'Skill', 'Staff_Type',
        'created_by', 'updated_by', 'created_at', 'updated_at'
      ],
      lead_events: [
        'id', 'lead_id', 'event_type', 'event_name', 'event_shoot_type', 'event_date', 
        'event_end_date', 'event_start_time', 'event_end_time', 'event_location', 
        'google_maps_link', 'guest_pax', 'staff_pax', 'assigned_staff_names', 
        'assigned_staff_mobiles', 'assigned_equipment', 'reporting_date', 'reporting_time',
        'proof_type', 'team_members', 'deliverables',
        'created_at', 'updated_at'
      ]
    };

    if (table === 'lead_events' && cloned) {
      if (cloned.event_event_shoot_type !== undefined && cloned.event_shoot_type === undefined) {
        cloned.event_shoot_type = cloned.event_event_shoot_type;
      }
      if (cloned.Event_End_Date !== undefined && cloned.event_end_date === undefined) {
        cloned.event_end_date = cloned.Event_End_Date;
      }
      if (cloned.Reporting_date && !cloned.reporting_date) {
        cloned.reporting_date = cloned.Reporting_date;
      }
      const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if ('id' in cloned && (!cloned.id || !uuidPattern.test(String(cloned.id)))) {
        delete cloned.id;
      }
      delete cloned.Reporting_date;
      delete cloned.Event_End_Date;
    }

    if (table === 'payments' && cloned) {
      if (!cloned.payment_type && (cloned.Payment_type || cloned['Payment_type'] || cloned['Payment Type'])) {
        cloned.payment_type = cloned.payment_type || cloned.Payment_type || cloned['Payment_type'] || cloned['Payment Type'];
      }
      if (!cloned.transaction_id && (cloned['Transaction ID'] || cloned['Transaction_ID'] || cloned.transactionId)) {
        cloned.transaction_id = cloned.transaction_id || cloned['Transaction ID'] || cloned['Transaction_ID'] || cloned.transactionId;
      }
    }

    if (table === 'staff_assignments' && cloned) {
      if (Array.isArray(cloned.equipment)) {
        cloned.equipment = cloned.equipment.length > 0 ? cloned.equipment : null;
      } else if (typeof cloned.equipment === 'string') {
        const trimmed = cloned.equipment.trim();
        cloned.equipment = trimmed ? trimmed.split(',').map((s: string) => s.trim()).filter(Boolean) : null;
      }
      if (Array.isArray(cloned.assigned_equipment)) {
        cloned.assigned_equipment = cloned.assigned_equipment.length > 0 ? cloned.assigned_equipment : null;
      } else if (typeof cloned.assigned_equipment === 'string') {
        const trimmed = cloned.assigned_equipment.trim();
        cloned.assigned_equipment = trimmed ? trimmed.split(',').map((s: string) => s.trim()).filter(Boolean) : null;
      }
      const varchar50Cols = ['assignment_id', 'task_id', 'order_id', 'lead_id', 'staff_id', 'assignment_status', 'task_status', 'reporting_time', 'staff_type', 'event_id', 'updated_by'];
      for (const vCol of varchar50Cols) {
        if (typeof cloned[vCol] === 'string' && cloned[vCol].length > 50) {
          cloned[vCol] = cloned[vCol].substring(0, 50);
        }
      }

      if (cloned.assignment_status !== undefined && cloned.assignment_status !== null) {
        const rawAssignStatus = String(cloned.assignment_status).trim();
        const lowerAssignStatus = rawAssignStatus.toLowerCase();
        const completedSet = new Set([
          'completed', 'footage handover', 'footage handover completed',
          'equipment handover', 'equipment handover completed',
          'verified footage', 'footage handover verified', 'raw footage received',
          'project completed', 'delivered', 'project delivered', 'project closed',
          'closed', 'order closed'
        ]);
        const cancelledSet = new Set(['cancelled', 'canceled', 'rejected']);
        if (rawAssignStatus === 'Assigned' || rawAssignStatus === 'Completed' || rawAssignStatus === 'Cancelled') {
          cloned.assignment_status = rawAssignStatus;
        } else if (cancelledSet.has(lowerAssignStatus)) {
          cloned.assignment_status = 'Cancelled';
        } else if (completedSet.has(lowerAssignStatus)) {
          cloned.assignment_status = 'Completed';
        } else {
          cloned.assignment_status = 'Assigned';
        }
      }
    }

    const validCols = allowedColumns[table];
    if (validCols) {
      const sanitized: any = {};
      for (const col of validCols) {
        if (col in cloned) {
          sanitized[col] = cloned[col];
        }
      }
      return sanitized;
    }

    return cloned;
  };

  const verifyLeadsColumns = async (): Promise<{ success: boolean; error?: string }> => {
    return { success: true };
  };

  const isNumericColumnKey = (key: string): boolean => {
    if (!key || typeof key !== 'string') return false;
    const k = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    const knownKeys = new Set([
      'budget', 'package_price', 'package_cost', 'quotation_amount',
      'quotation_discount', 'quotationdiscount',
      'additional_services_cost', 'additionalservicescost',
      'final_quotation_amount', 'finalquotationamount',
      'final_amount', 'final_package_amount', 'total_amount',
      'advance_received', 'advance_collected', 'advance_payment', 'advance_paid',
      'balance_amount', 'balance', 'total_pax', 'guest_pax', 'staff_pax',
      'lead_value', 'lead_score', 'pincode', 'tax_amount', 'subtotal',
      'grand_total', 'total_payment', 'contract_final_amount', 'advance_payment_received',
      'pending_amount', 'number_of_team_members', 'event_duration', 'quantity', 'discount',
      'price', 'cost', 'amount', 'rate', 'fee', 'whatsapp_number', 'mobile', 'alternate_mobile',
      'sales_staff_mobile'
    ]);
    if (knownKeys.has(key) || knownKeys.has(k)) return true;
    return (
      k.includes('amount') ||
      k.includes('cost') ||
      k.includes('price') ||
      k.includes('discount') ||
      k.includes('pax') ||
      k.includes('budget') ||
      k.includes('pincode') ||
      k.includes('zipcode') ||
      k.includes('balance') ||
      k.includes('advance') ||
      k.includes('score') ||
      k.includes('tax') ||
      k.includes('fee') ||
      k.includes('rate') ||
      k.includes('subtotal') ||
      k.includes('total') ||
      k.includes('duration') ||
      k.includes('quantity') ||
      k.endsWith('count')
    );
  };

  const sanitizeTimeFieldsForDb = (record: any, table?: string) => {
    if (!record || typeof record !== 'object') return record;
    const clone = { ...record };
    
    // Fallbacks for leads table not-null constraints

    const timeFields = ['event_time', 'event_start_time', 'event_end_time', 'reporting_time', 'confirmed_event_time', 'booking_time'];
    const dateFields = [
      'event_date', 'booking_date', 'event_start_date', 'event_end_date', 'Event_End_Date', 'delivery_target_date',
      'editing_start_date', 'target_delivery_date', 'expected_delivery_date', 'actual_delivery_date', 
      'delivery_date', 'event_completed_date', 'uploaded_date', 'return_date', 'payment_date', 
      'follow_up_date', 'next_follow_up_date', 'Next_Follow_up_Date', 'client_approval_date', 'assigned_date', 
      'assignment_date', 'created_date', 'generated_date', 'p_generated_date', 'purchase_date', 
      'reporting_date', 'Reporting_date', 'target_finish_date', 'server_upload_event_date', 
      'server_upload_confirmed_at', 'server_upload_validated_at'
    ];

    // Comprehensive numeric sanitization to ensure empty strings are NEVER sent to NUMERIC/DECIMAL/INT columns
    for (const key of Object.keys(clone)) {
      if (key.toLowerCase() === 'whatsapp_number') {
        const val = clone[key];
        if (val === '' || val === null || val === undefined || val === 'NaN' || val === 'null' || val === 'undefined') {
          clone[key] = null;
        } else {
          const digits = String(val).replace(/\D/g, '');
          clone[key] = digits ? Number(digits) : null;
        }
        continue;
      }
      if (isNumericColumnKey(key)) {
        const val = clone[key];
        const isPhone = key.includes('mobile') || key.includes('whatsapp') || key.includes('phone');
        if (val === '' || val === null || val === undefined || val === 'NaN' || val === 'null' || val === 'undefined') {
          clone[key] = (key === 'total_pax' && table === 'leads') ? 0 : null;
        } else if (typeof val === 'number') {
          if (isNaN(val)) {
            clone[key] = (key === 'total_pax' && table === 'leads') ? 0 : null;
          }
        } else if (typeof val === 'string') {
          const trimmed = val.trim();
          if (trimmed === '') {
            clone[key] = (key === 'total_pax' && table === 'leads') ? 0 : null;
          } else if (!isPhone) {
            const num = Number(trimmed);
            if (isNaN(num)) {
              clone[key] = null;
            } else {
              clone[key] = num;
            }
          }
        }
      }
    }

    for (const field of dateFields) {
      if (field in clone) {
        const val = clone[field];
        if (val === undefined || val === null || String(val).trim() === '') {
          clone[field] = null;
        }
      }
    }
    
    for (const field of timeFields) {
      if (field in clone) {
        const val = clone[field];
        if (val === undefined || val === null) {
          clone[field] = null;
        } else {
          const str = String(val).trim();
          if (str === '' || str === 'null' || str === 'undefined' || str === 'Invalid Date') {
            clone[field] = null;
          } else {
            try {
              const ampmMatch = str.replace(/\s+/g, ' ').toUpperCase().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/);
              const hhmmMatch = str.replace(/\s+/g, ' ').match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[+-]\d{2}(?::?\d{2})?|Z)?$/i);
              if (ampmMatch) {
                let hours = parseInt(ampmMatch[1], 10);
                const minutes = ampmMatch[2];
                const seconds = ampmMatch[3] || '00';
                const period = ampmMatch[4];
                if (period === 'PM' && hours < 12) hours += 12;
                else if (period === 'AM' && hours === 12) hours = 0;
                clone[field] = `${String(hours).padStart(2, '0')}:${minutes}:${seconds}`;
              } else if (hhmmMatch) {
                const hours = parseInt(hhmmMatch[1], 10);
                const minutes = hhmmMatch[2];
                const seconds = hhmmMatch[3] || '00';
                clone[field] = `${String(hours).padStart(2, '0')}:${minutes}:${seconds}`;
              } else {
                clone[field] = null;
              }
            } catch (e) {
              clone[field] = null;
            }
          }
        }
      }
    }

    // Double check NOT NULL for leads just in case it got nulled

    return clone;
  };

  // Synchronous CRUD wrappers for updating Supabase in backgrounds
const safeParseResponse = async (response: Response): Promise<{ ok: boolean; data: any; isJson: boolean; text: string }> => {
  try {
    const text = await response.text();
    if (!text || (!text.trim().startsWith('{') && !text.trim().startsWith('['))) {
      return { ok: false, data: null, isJson: false, text };
    }
    const data = JSON.parse(text);
    return { ok: response.ok, data, isJson: true, text };
  } catch (err) {
    return { ok: false, data: null, isJson: false, text: '' };
  }
};

  const NON_EXISTENT_LOG_TABLES = new Set(['activity_logs', 'login_logs', 'analytics_snapshots', 'staff_task_submissions']);

  const pushInsert = async (table: string, record: any): Promise<{ success: boolean; data?: any; error?: string; localFallback?: boolean }> => {
    if (!supabaseClient || NON_EXISTENT_LOG_TABLES.has(table)) return { success: true, localFallback: true };
    mutationVersionRef.current += 1;
    try {
      let sanitized: any;
      if (Array.isArray(record)) {
        if (record.length === 0) return { success: true };
        sanitized = record.map((recItem) => {
          const itemCopy = { ...recItem };
          if (table === 'leads') {
            if (!('total_pax' in itemCopy)) itemCopy.total_pax = 0;
            if (!('reference_source' in itemCopy)) itemCopy.reference_source = '';
            const anyStatus = itemCopy.status || itemCopy.current_status || 'New Lead';
            itemCopy.status = anyStatus;
            itemCopy.current_status = anyStatus;
            if (currentUserName) {
              itemCopy.created_by = `${currentUserName}|${currentRole || 'System'}`;
            }
          }
          const san = sanitizeTimeFieldsForDb(stripClientOnlyFields(table, itemCopy), table);
          if (table === 'operations_staff' && san.staff_id) {
            san.staff_id = mapToDbStaffId(san.staff_id);
          }
          if (table === 'equipment' && san.equipment_id) {
            san.equipment_id = mapToDbEquipmentId(san.equipment_id);
          }
          if (table === 'raw_footage') {
            if (!san.tracking_id) san.tracking_id = `TRK-${Date.now().toString(36).toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`;
            if (!san.event_completed_date) san.event_completed_date = new Date().toISOString().split('T')[0];
            if (san.raw_received === undefined) san.raw_received = san.status === 'Received' || !!san.server_path;
            if (!san.status) san.status = san.raw_received ? 'Received' : 'Pending';
          }
          if (table === 'equipment_handovers') {
            if (!san.handover_id) san.handover_id = `HND-${Math.floor(1000 + Math.random() * 9000)}`;
            if (!san.created_at) san.created_at = new Date().toISOString();
            if (!san.return_date) san.return_date = new Date().toISOString().split('T')[0];
          }
          if (table === 'payment_history') {
            const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
            if (!san.id || !uuidRegex.test(san.id)) {
              san.id = generateUUID();
            }
          }
          return san;
        });
      } else {
        if (table === 'leads') {
          if (!('total_pax' in record)) {
            record.total_pax = 0;
          }
          if (!('reference_source' in record)) {
            record.reference_source = '';
          }
        }
        sanitized = sanitizeTimeFieldsForDb(stripClientOnlyFields(table, record), table);
        if (table === 'payment_history') {
          const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
          if (!sanitized.id || !uuidRegex.test(sanitized.id)) {
            sanitized.id = generateUUID();
          }
        }
        if (table === 'operations_staff' && sanitized.staff_id) {
          sanitized.staff_id = mapToDbStaffId(sanitized.staff_id);
        }
        if (table === 'equipment' && sanitized.equipment_id) {
          sanitized.equipment_id = mapToDbEquipmentId(sanitized.equipment_id);
        }
        if (table === 'raw_footage') {
          if (!sanitized.tracking_id) sanitized.tracking_id = `TRK-${Date.now().toString(36).toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`;
          if (!sanitized.event_completed_date) sanitized.event_completed_date = new Date().toISOString().split('T')[0];
          if (sanitized.raw_received === undefined) sanitized.raw_received = sanitized.status === 'Received' || !!sanitized.server_path;
          if (!sanitized.status) sanitized.status = sanitized.raw_received ? 'Received' : 'Pending';
        }
        if (table === 'equipment_handovers') {
          if (!sanitized.handover_id) sanitized.handover_id = `HND-${Math.floor(1000 + Math.random() * 9000)}`;
          if (!sanitized.created_at) sanitized.created_at = new Date().toISOString();
          if (!sanitized.return_date) sanitized.return_date = new Date().toISOString().split('T')[0];
        }
        if (table === 'leads') {
          const anyStatus = sanitized.status || sanitized.current_status || record.status || record.current_status || 'New Lead';
          sanitized.status = anyStatus;
          sanitized.current_status = anyStatus;
          if (currentUserName) {
            sanitized.created_by = `${currentUserName}|${currentRole || 'System'}`;
          }
        }
      }
      // Try sending to server-side proxy first (15s timeout + 2 retries on transient/rate-limit errors)
      try {
        const response = await fetchWriteWithRetry('/api/db/insert', async () => ({
          method: 'POST',
          credentials: 'include',
          headers: await getAuthRequestHeaders(),
          body: JSON.stringify({ table, record: sanitized })
        }));
        const parsed = await safeParseResponse(response);
        if (parsed.isJson && parsed.data && typeof parsed.data === 'object') {
          const resJson = parsed.data;
          if (resJson && resJson.success) {
            console.log(`[pushInsert Proxy SUCCESS] for ${table}:`, resJson.data);
            updateDiagnosticMetric('insert', 'ok');

            // Clean up matching local record if any from erp_local_<tableKey>
            const localKey = `erp_local_${table}`;
            const existingLocalStr = localStorage.getItem(localKey);
            if (existingLocalStr) {
              try {
                const localRecords = JSON.parse(existingLocalStr);
                if (Array.isArray(localRecords)) {
                  const idCol = table === 'leads' ? 'lead_id' : (table === 'orders' ? 'order_id' : null);
                  if (idCol) {
                    const recIds = Array.isArray(record) ? record.map(r => r[idCol]).filter(Boolean) : [record[idCol]].filter(Boolean);
                    if (recIds.length > 0) {
                      const filtered = localRecords.filter((r: any) => r && !recIds.includes(r[idCol]));
                      localStorage.setItem(localKey, JSON.stringify(filtered));
                    }
                  }
                }
              } catch (e) {
                console.error(`Error cleaning up local records on insert for ${table}:`, e);
              }
            }

            if (table === 'raw_footage') {
              const insertedItems = Array.isArray(resJson.data)
                ? resJson.data
                : (resJson.data ? [resJson.data] : (Array.isArray(sanitized) ? sanitized : [sanitized]));
              setRawFootage(prev => {
                let next = [...prev];
                for (const item of insertedItems) {
                  if (!item) continue;
                  const idx = next.findIndex(r =>
                    (item.tracking_id && r.tracking_id === item.tracking_id) ||
                    (item.assignment_id && r.assignment_id && r.assignment_id === item.assignment_id)
                  );
                  if (idx >= 0) next[idx] = { ...next[idx], ...item };
                  else next.push(item);
                }
                try { localStorage.setItem('erp_raw_footage', JSON.stringify(next)); } catch (_) {}
                return next;
              });
            }
            if (table === 'staff_assignments') {
              const insertedItems = Array.isArray(resJson.data)
                ? resJson.data
                : (resJson.data ? [resJson.data] : (Array.isArray(sanitized) ? sanitized : [sanitized]));
              setStaffAssignments(prev => {
                let next = [...prev];
                for (const item of insertedItems) {
                  if (!item) continue;
                  const idx = next.findIndex(a => item.assignment_id && a.assignment_id === item.assignment_id);
                  if (idx >= 0) next[idx] = { ...next[idx], ...item };
                  else next.push(item);
                }
                try { localStorage.setItem('erp_staff_assignments', JSON.stringify(next)); } catch (_) {}
                return next;
              });
            }
            if (table === 'lead_equipment_history') {
              const insertedItems = Array.isArray(resJson.data)
                ? resJson.data
                : (resJson.data ? [resJson.data] : (Array.isArray(sanitized) ? sanitized : [sanitized]));
              setLeadEquipmentHistory(prev => [...insertedItems.filter(Boolean), ...prev]);
            }

            broadcastSyncPing();
            return { success: true, data: resJson.data };
          } else {
            console.warn(`[pushInsert Proxy WARN] server returned success=false for ${table}`, resJson?.error);
            return { success: false, error: resJson?.error || "Server validation failed" };
          }
        } else {
          console.warn(`[pushInsert Proxy WARN] server returned non-JSON or status ${response.status} for ${table}, falling back...`);
        }
      } catch (proxyErr) {
        console.warn(`[pushInsert Proxy ERROR] failed to reach server for ${table}, falling back...`, proxyErr);
      }

      try {
        // supabaseClient transport enforces 15s per-attempt timeout + 2 retries
        const { data: fallbackInsData, error } = await withTimeout(
          supabaseClient.from(table).insert(sanitized).select(),
          55000,
          `Insert into ${table}`
        );
        if (error) {
          if (['activity_logs', 'notifications', 'analytics_snapshots'].includes(table)) {
            return { success: true };
          }
          console.error(`[Server DB insert Error] ${table}:`, error?.message || String(error));
          updateDiagnosticMetric('insert', 'fail', error?.message || String(error));
          return { success: false, error: `[Table: ${table}] ${error?.message || String(error)}` };
        } else {
          updateDiagnosticMetric('insert', 'ok');

          // Clean up matching local record if any from erp_local_<tableKey>
          const localKey = `erp_local_${table}`;
          const existingLocalStr = localStorage.getItem(localKey);
          if (existingLocalStr) {
            try {
              const localRecords = JSON.parse(existingLocalStr);
              if (Array.isArray(localRecords)) {
                const idCol = table === 'leads' ? 'lead_id' : (table === 'orders' ? 'order_id' : null);
                if (idCol) {
                  const recIds = Array.isArray(record) ? record.map(r => r[idCol]).filter(Boolean) : [record[idCol]].filter(Boolean);
                  if (recIds.length > 0) {
                    const filtered = localRecords.filter((r: any) => r && !recIds.includes(r[idCol]));
                    localStorage.setItem(localKey, JSON.stringify(filtered));
                  }
                }
              }
            } catch (e) {
              console.error(`Error cleaning up local records on insert for ${table}:`, e);
            }
          }

          // Realtime subscription will handle syncing new records
          broadcastSyncPing();

          return { success: true, data: Array.isArray(record) ? fallbackInsData : (fallbackInsData?.[0] || fallbackInsData) };
        }
      } catch (sbErr: any) {
        console.error(`Supabase insert exception in ${table}:`, sbErr?.message || String(sbErr));
        updateDiagnosticMetric('insert', 'fail', sbErr?.message || String(sbErr));
        return { success: false, error: sbErr?.message || String(sbErr) };
      }
    } catch (err: any) {
      console.warn(`Supabase Insert exception in ${table}:`, err?.message || String(err));
      updateDiagnosticMetric('insert', 'fail', err?.message || String(err));
      return { success: false, error: err?.message || String(err) };
    }
  };

  const pushUpdate = async (table: string, matchColumn: string, matchValue: any, updates: any): Promise<{ success: boolean; data?: any; error?: string; localFallback?: boolean }> => {
    if (!supabaseClient || NON_EXISTENT_LOG_TABLES.has(table)) return { success: true, localFallback: true };
    mutationVersionRef.current += 1;
    try {
      const sanitized = sanitizeTimeFieldsForDb(stripClientOnlyFields(table, updates), table);
      let finalMatchValue = matchValue;
      if (table === 'payment_history') {
        if (matchColumn === 'payment_history_id') {
          matchColumn = 'id';
        }
      }
      if (table === 'operations_staff') {
        if (matchColumn === 'staff_id' && matchValue) {
          finalMatchValue = mapToDbStaffId(matchValue);
        }
        if (sanitized.staff_id) {
          sanitized.staff_id = mapToDbStaffId(sanitized.staff_id);
        }
      }
      // Enforce permanent lock on staff mobile number and email after creation
      if (table === 'operations_staff' || table === 'production_staff' || table === 'staff') {
        delete sanitized.mobile;
        delete sanitized.phone;
        delete sanitized.mobile_number;
        delete sanitized.email;
      }
      if (table === 'equipment') {
        if (matchColumn === 'equipment_id' && matchValue) {
          finalMatchValue = mapToDbEquipmentId(matchValue);
        }
        if (sanitized.equipment_id) {
          sanitized.equipment_id = mapToDbEquipmentId(sanitized.equipment_id);
        }
      }
      if (table === 'leads') {
        const leadId = matchColumn === 'lead_id' ? matchValue : null;
        const prevLead = leads.find(l => l.lead_id === leadId);
        if (!('total_pax' in sanitized)) {
          sanitized.total_pax = prevLead ? (prevLead.total_pax ?? 0) : 0;
        }
        if (!('reference_source' in sanitized)) {
          sanitized.reference_source = prevLead ? (prevLead.reference_source ?? '') : '';
        }
      }
      console.log(`[pushUpdate START] table: ${table}, match: ${matchColumn}=${matchValue}`, sanitized);

      // --- CONSTRAINT BYPASS LOGIC ---
      if (table === 'leads') {
        const anyStatus = sanitized.status || sanitized.current_status || updates.status || updates.current_status;
        if (anyStatus) {
          sanitized.status = anyStatus;
          sanitized.current_status = anyStatus;
        }
        if (currentUserName) {
          sanitized.updated_by = `${currentUserName}|${currentRole || 'System'}`;
        }
      } else if (table === 'orders') {
        if (sanitized.current_stage) {
          sanitized.order_status = ['Closed', 'Delivered', 'Paid'].includes(sanitized.current_stage) ? sanitized.current_stage : 'Confirmed';
        }
      }
      // -------------------------------
      
      if (Object.keys(sanitized).length === 0) {
        console.log(`[pushUpdate SKIPPED] No valid columns to update for ${table}.`);
        return { success: true };
      }

      console.log(`[pushUpdate EXECUTING] on ${table}:`, sanitized);
      
      // Try sending to server-side proxy first (15s timeout + 2 retries on transient/rate-limit errors)
      try {
        const response = await fetchWriteWithRetry('/api/db/update', async () => ({
          method: 'POST',
          credentials: 'include',
          headers: await getAuthRequestHeaders(),
          body: JSON.stringify({ table, matchColumn, matchValue: finalMatchValue, updates: sanitized })
        }));
        const parsed = await safeParseResponse(response);
        if (parsed.isJson && parsed.data && typeof parsed.data === 'object') {
          const resJson = parsed.data;
          if (resJson && resJson.success) {
            console.log(`[pushUpdate Proxy SUCCESS] for ${table}:`, resJson.data);
            updateDiagnosticMetric('update', 'ok');
            if (table === 'operations') {
              setOperations(prev => {
                let found = false;
                const updated = prev.map(op => {
                  if (op.order_id === finalMatchValue || op.operation_id === finalMatchValue) {
                    found = true;
                    return { ...op, ...sanitized };
                  }
                  return op;
                });
                if (!found && matchColumn === 'order_id') {
                  return [...updated, {
                    operation_id: `OP-${finalMatchValue}`,
                    order_id: finalMatchValue,
                    photographer_assigned: 'Unassigned',
                    videographer_assigned: 'Unassigned',
                    drone_operator_assigned: 'Unassigned',
                    assistant_assigned: 'Unassigned',
                    equipment_kit: '',
                    reporting_time: '08:00',
                    event_status: 'Completed',
                    updated_by: currentUserName || 'System',
                    ...sanitized
                  }];
                }
                return updated;
              });
            }
            if (table === 'editor_assignments') {
              const linkVal = sanitized.Edited_Drive_Link || sanitized.edited_drive_link || updates.Edited_Drive_Link || updates.edited_drive_link;
              setEditorAssignments(prev => {
                const updated = prev.map(a => a.assignment_id === finalMatchValue ? {
                  ...a,
                  ...updates,
                  ...sanitized,
                  Edited_Drive_Link: linkVal || a.Edited_Drive_Link,
                  edited_drive_link: linkVal || a.edited_drive_link
                } : a);
                try {
                  localStorage.setItem('erp_editor_assignments', JSON.stringify(updated));
                } catch (_) {}
                return updated;
              });
            }
            if (table === 'staff_assignments') {
              setStaffAssignments(prev => {
                const updated = prev.map(a => (matchColumn === 'assignment_id' ? a.assignment_id === finalMatchValue : (matchColumn === 'order_id' ? a.order_id === finalMatchValue : false)) ? {
                  ...a,
                  ...updates,
                  ...sanitized
                } : a);
                try {
                  localStorage.setItem('erp_staff_assignments', JSON.stringify(updated));
                } catch (_) {}
                return updated;
              });
            }
            if (table === 'raw_footage') {
              setRawFootage(prev => {
                const updated = prev.map(rf => (matchColumn === 'tracking_id' ? rf.tracking_id === finalMatchValue : (matchColumn === 'order_id' ? rf.order_id === finalMatchValue : false)) ? {
                  ...rf,
                  ...updates,
                  ...sanitized
                } : rf);
                try {
                  localStorage.setItem('erp_raw_footage', JSON.stringify(updated));
                } catch (_) {}
                return updated;
              });
            }
            if (table === 'orders') {
              setOrders(prev => {
                const updated = prev.map(o => (matchColumn === 'order_id' ? o.order_id === finalMatchValue : false) ? {
                  ...o,
                  ...updates,
                  ...sanitized
                } : o);
                try {
                  localStorage.setItem('erp_orders', JSON.stringify(updated));
                } catch (_) {}
                return updated;
              });
            }
            if (table === 'leads') {
              const leadId = finalMatchValue;
              const prevLead = leads.find(l => l.lead_id === leadId);
              const oldStatus = prevLead ? (prevLead.current_status || prevLead.status || 'New Lead') : 'New Lead';
              const anyStatus = sanitized.status || sanitized.current_status || updates.status || updates.current_status;
              
              setLeads(prev => {
                const updated = prev.map(l => (matchColumn === 'lead_id' ? l.lead_id === finalMatchValue : false) ? {
                  ...l,
                  ...updates,
                  ...sanitized,
                  ...(anyStatus ? { status: anyStatus, current_status: anyStatus } : {})
                } : l);
                try {
                  localStorage.setItem('erp_leads', JSON.stringify(updated));
                } catch (_) {}
                return updated;
              });

              if (anyStatus && anyStatus !== oldStatus) {
                const timestamp = new Date().toISOString();
                const linkedOrder = orders.find(o => o.lead_id === leadId);
                const orderId = linkedOrder ? linkedOrder.order_id : null;
                const authorString = currentUserName ? `${currentUserName}|${currentRole || 'System'}` : 'System';
                
                const historyPayload = {
                  history_id: `HST-${Math.floor(1000 + Math.random() * 9000)}`,
                  lead_id: leadId,
                  order_id: orderId,
                  old_status: oldStatus,
                  new_status: anyStatus,
                  changed_by: authorString,
                  remarks: sanitized.remarks || updates.remarks || ''
                };
                
                const optimisticHist = {
                  id: `local-hist-${leadId}-${Date.now()}`,
                  ...historyPayload,
                  created_at: timestamp
                };
                syncStatusHistoryEntries([optimisticHist]);
                pushInsert('lead_status_history', historyPayload)
                  .then((insRes) => {
                    const rows = Array.isArray(insRes?.data) ? insRes.data : (insRes?.data ? [insRes.data] : []);
                    if (rows.length > 0) {
                      syncStatusHistoryEntries(rows);
                    }
                  })
                  .catch(e => console.warn("Failed to insert status history:", e));
              }
            }

            mutationVersionRef.current += 1;
            broadcastSyncPing();
            return { success: true, data: resJson.data };
          } else {
            console.warn(`[pushUpdate Proxy WARN] server returned success=false for ${table}`, resJson?.error);
            return { success: false, error: resJson?.error || "Server validation failed" };
          }
        } else {
          console.warn(`[pushUpdate Proxy WARN] server returned non-JSON or status ${response.status} for ${table}, falling back...`);
        }
      } catch (proxyErr: any) {
        console.warn(`[pushUpdate Proxy ERROR] failed to reach server for ${table}, falling back...`, proxyErr);
      }

      try {
        // supabaseClient transport enforces 15s per-attempt timeout + 2 retries
        let { error, data } = await withTimeout(
          supabaseClient.from(table).update(sanitized).eq(matchColumn, finalMatchValue).select(),
          55000,
          `Update ${table}`
        );
        
        // Automatic unified fallback for missing column errors, database check constraints or value exceptions
        if (error && (
          error.message.toLowerCase().includes('could not find the') ||
          error.message.toLowerCase().includes('schema cache') ||
          error.message.toLowerCase().includes('column')
        )) {
          const p1 = error.message.match(/Could not find the ['"]([^'"]+)['"] column/i);
          const p2 = error.message.match(/column ['"]([^'"]+)['"] (of relation|does not exist)/i);
          const p3 = error.message.match(/column ['"]([^'"]+)['"]/i);
          
          let colName = p1?.[1] || p2?.[1] || (p3?.[1] && !['of', 'in', 'on', 'from'].includes(p3[1].toLowerCase()) ? p3[1] : null);
          if (colName && colName in sanitized) {
            console.warn(`[pushUpdate FALLBACK] Stripping non-existent column "${colName}" from ${table} update and retrying...`);
            delete sanitized[colName];
            const retryRes = await withTimeout(
              supabaseClient.from(table).update(sanitized).eq(matchColumn, finalMatchValue).select(),
              15000,
              `Retry update ${table}`
            );
            error = retryRes.error;
            data = retryRes.data;
          }
        }

        if (error && (
          error.message.toLowerCase().includes('constraint') || 
          error.message.toLowerCase().includes('check') || 
          error.message.toLowerCase().includes('violate') || 
          error.message.toLowerCase().includes('status_check') ||
          error.message.toLowerCase().includes('invalid')
        )) {
           let fallbackNeeded = false;
           if (table === 'leads' && sanitized.status) {
              console.warn(`[pushUpdate FALLBACK] Constraint error on leads for status (${sanitized.status}). Stripping status and retrying with current_status only...`);
              delete sanitized.status;
              fallbackNeeded = true;
           }
           if (table === 'orders' && sanitized.order_status) {
              console.warn(`[pushUpdate FALLBACK] Constraint error on orders for stage (${sanitized.current_stage}). Stripping order_status and retrying...`);
              delete sanitized.order_status;
              fallbackNeeded = true;
           }
           if (table === 'production' && sanitized.editing_status) {
              console.warn(`[pushUpdate FALLBACK] Constraint error on production for status (${sanitized.editing_status}). Stripping editing_status and retrying...`);
              delete sanitized.editing_status;
              fallbackNeeded = true;
           }
           if (fallbackNeeded) {
              const fallback = await withTimeout(
                supabaseClient.from(table).update(sanitized).eq(matchColumn, matchValue).select(),
                15000,
                `Fallback update ${table}`
              );
              error = fallback.error;
              data = fallback.data;
           }
        }
        if (error) {
          if (['activity_logs', 'notifications', 'analytics_snapshots'].includes(table)) {
            return { success: true };
          }
          console.error(`[Server DB update Error] ${table}:`, error?.message || String(error));
          updateDiagnosticMetric('update', 'fail', error?.message || String(error));
          return { success: false, error: `[Table: ${table}] ${error?.message || String(error)}` };
        } else {
          console.log(`[pushUpdate SUCCESS] returned data:`, data);
          updateDiagnosticMetric('update', 'ok');
          if (table === 'leads') {
            const leadId = matchValue;
            const prevLead = leads.find(l => l.lead_id === leadId);
            const oldStatus = prevLead ? (prevLead.current_status || prevLead.status || 'New Lead') : 'New Lead';
            const anyStatus = sanitized.status || sanitized.current_status || updates.status || updates.current_status;
            
            if (anyStatus && anyStatus !== oldStatus) {
              const timestamp = new Date().toISOString();
              const linkedOrder = orders.find(o => o.lead_id === leadId);
              const orderId = linkedOrder?.order_id || null;
              
              const roleParts = (currentUserName && currentUserName.includes('|')) 
                ? currentUserName.split('|') 
                : [currentUserName || 'System', currentRole || 'System'];
              const changedBy = roleParts[0];
              const changedByRole = roleParts[1] || currentRole || 'System';
              
              const newHist = {
                lead_id: leadId,
                order_id: orderId,
                old_status: oldStatus,
                new_status: anyStatus,
                changed_by: changedBy,
                changed_by_role: changedByRole,
                remarks: updates.remarks || sanitized.remarks || 'Status updated from dashboard',
                created_at: timestamp
              };
              
              try {
                const insertRes = await withTimeout(
                  supabaseClient.from('lead_status_history').insert(newHist),
                  12000,
                  'Insert lead status history'
                );
                if (insertRes.error) {
                  console.warn("Failed to insert lead status history in pushUpdate:", insertRes.error?.message || insertRes.error);
                } else {
                  syncStatusHistoryEntries([newHist]);
                }
              } catch (e: any) {
                console.warn("Failed to insert lead status history in pushUpdate (exception):", e?.message || e);
              }
              
              setLeads((prev) => 
                prev.map((ld) => {
                  if (ld.lead_id === leadId) {
                    return {
                      ...ld,
                      status: anyStatus,
                      current_status: anyStatus,
                      updated_at: timestamp
                    };
                  }
                  return ld;
                })
              );
            }
          }

          if (table === 'editor_assignments') {
            const linkVal = sanitized.Edited_Drive_Link || sanitized.edited_drive_link || updates.Edited_Drive_Link || updates.edited_drive_link;
            setEditorAssignments(prev => {
              const updated = prev.map(a => a.assignment_id === matchValue ? {
                ...a,
                ...updates,
                ...sanitized,
                Edited_Drive_Link: linkVal || a.Edited_Drive_Link,
                edited_drive_link: linkVal || a.edited_drive_link
              } : a);
              try {
                localStorage.setItem('erp_editor_assignments', JSON.stringify(updated));
              } catch (_) {}
              return updated;
            });
          }

          // Clean up from erp_local_<tableKey> upon successful db write
          const localKey = `erp_local_${table}`;
          const existingLocalStr = localStorage.getItem(localKey);
          if (existingLocalStr) {
            try {
              const localRecords = JSON.parse(existingLocalStr);
              if (Array.isArray(localRecords)) {
                const filtered = localRecords.filter((r: any) => r && r[matchColumn] !== matchValue);
                localStorage.setItem(localKey, JSON.stringify(filtered));
              }
            } catch (e) {
              console.error(`Error cleaning up local records for ${table}:`, e);
            }
          }

          // Realtime subscription will handle syncing updated records
          broadcastSyncPing();

          return { success: true };
        }
      } catch (sbErr: any) {
        console.error(`Supabase update exception in ${table}:`, sbErr?.message || String(sbErr));
        updateDiagnosticMetric('update', 'fail', sbErr?.message || String(sbErr));
        return { success: false, error: sbErr?.message || String(sbErr) };
      }
    } catch (err: any) {
      console.warn(`[pushUpdate EXCEPTION] in ${table}:`, err?.message || String(err));
      updateDiagnosticMetric('update', 'fail', err?.message || String(err));
      return { success: false, error: err?.message || String(err) };
    }
  };

  const pushDelete = async (table: string, matchColumn: string, matchValue: any): Promise<{ success: boolean; error?: string }> => {
    if (!supabaseClient || NON_EXISTENT_LOG_TABLES.has(table)) return { success: true };
    mutationVersionRef.current += 1;
    try {
      let finalMatchValue = matchValue;
      if (table === 'operations_staff' && matchColumn === 'staff_id' && matchValue) {
        finalMatchValue = mapToDbStaffId(matchValue);
      }
      if (table === 'equipment' && matchColumn === 'equipment_id' && matchValue) {
        finalMatchValue = mapToDbEquipmentId(matchValue);
      }
      // Remove from local fallback store
      const localKey = `erp_local_${table}`;
      const existingLocalStr = localStorage.getItem(localKey);
      if (existingLocalStr) {
        try {
          const localRecords = JSON.parse(existingLocalStr);
          const filtered = localRecords.filter((r: any) => r && r[matchColumn] !== matchValue);
          localStorage.setItem(localKey, JSON.stringify(filtered));
        } catch (e) {}
      }

      // Try sending to server-side proxy first (15s timeout + 2 retries on transient/rate-limit errors)
      try {
        const response = await fetchWriteWithRetry('/api/db/delete', async () => ({
          method: 'POST',
          credentials: 'include',
          headers: await getAuthRequestHeaders(),
          body: JSON.stringify({ table, matchColumn, matchValue: finalMatchValue })
        }));
        const parsed = await safeParseResponse(response);
        if (parsed.ok && parsed.isJson) {
          const resJson = parsed.data;
          if (resJson && resJson.success) {
            console.log(`[pushDelete Proxy SUCCESS] for ${table}`);
            updateDiagnosticMetric('delete', 'ok');
            broadcastSyncPing();
            return { success: true };
          } else {
            console.warn(`[pushDelete Proxy WARN] server returned success=false for ${table}, falling back...`, resJson?.error);
          }
        } else {
          console.warn(`[pushDelete Proxy WARN] server returned non-JSON or status ${response.status} for ${table}, falling back...`);
        }
      } catch (proxyErr) {
        console.warn(`[pushDelete Proxy ERROR] failed to reach server for ${table}, falling back...`, proxyErr);
      }

      try {
        const { error } = await withTimeout(
          supabaseClient.from(table).delete().eq(matchColumn, finalMatchValue).select(),
          55000,
          `Delete from ${table}`
        );
        if (error) {
          if (['activity_logs', 'notifications', 'analytics_snapshots'].includes(table)) {
            return { success: true };
          }
          console.warn(`Supabase Delete error in ${table}:`, error?.message || String(error));
          updateDiagnosticMetric('delete', 'fail', error?.message || String(error));
          return { success: false, error: `[Table: ${table}] ${error?.message || String(error)}` };
        } else {
          updateDiagnosticMetric('delete', 'ok');
          broadcastSyncPing();
          return { success: true };
        }
      } catch (sbErr: any) {
        if (['activity_logs', 'notifications', 'analytics_snapshots'].includes(table)) {
          return { success: true };
        }
        console.warn(`Supabase delete exception in ${table}:`, sbErr?.message || String(sbErr));
        updateDiagnosticMetric('delete', 'fail', sbErr?.message || String(sbErr));
        return { success: false, error: sbErr?.message || String(sbErr) };
      }
    } catch (err: any) {
      updateDiagnosticMetric('delete', 'fail', err?.message || String(err));
      return { success: false, error: err?.message || String(err) };
    }
  };

  const pushUpsert = async (table: string, record: any) => {
    if (!supabaseClient || NON_EXISTENT_LOG_TABLES.has(table)) return { success: true };
    mutationVersionRef.current += 1;
    try {
      const sanitized = stripClientOnlyFields(table, record);
      
      // Try proxy first (15s timeout + 2 retries on transient/rate-limit errors)
      try {
        const response = await fetchWriteWithRetry('/api/db/upsert', async () => ({
          method: 'POST',
          credentials: 'include',
          headers: await getAuthRequestHeaders(),
          body: JSON.stringify({ table, record: sanitized })
        }));
        const parsed = await safeParseResponse(response);
        if (parsed.isJson && parsed.data && typeof parsed.data === 'object') {
          const resJson = parsed.data;
          if (resJson && resJson.success) {
            updateDiagnosticMetric('insert', 'ok');
            broadcastSyncPing();
            return { success: true, data: resJson.data };
          } else {
            console.warn(`[pushUpsert Proxy WARN] server returned success=false for ${table}`, resJson?.error);
            return { success: false, error: resJson?.error || "Server validation failed" };
          }
        }
      } catch (proxyErr) {
        console.warn(`[pushUpsert Proxy ERROR] failed to reach server for ${table}, falling back...`, proxyErr);
      }

      try {
        const { error } = await withTimeout(
          supabaseClient.from(table).upsert(sanitized),
          55000,
          `Upsert ${table}`
        );
        if (error) {
          if (['activity_logs', 'notifications', 'analytics_snapshots'].includes(table)) {
            return { success: true };
          }
          console.warn(`Supabase Upsert error in ${table}:`, error?.message || String(error));
          updateDiagnosticMetric('insert', 'fail', error?.message || String(error));
          return { success: false, error: `[Table: ${table}] ${error?.message || String(error)}` };
        } else {
          updateDiagnosticMetric('insert', 'ok');
          broadcastSyncPing();
          return { success: true };
        }
      } catch (sbErr: any) {
        if (['activity_logs', 'notifications', 'analytics_snapshots'].includes(table)) {
          return { success: true };
        }
        console.warn(`Supabase upsert exception in ${table}:`, sbErr?.message || String(sbErr));
        updateDiagnosticMetric('insert', 'fail', sbErr?.message || String(sbErr));
        return { success: false, error: sbErr?.message || String(sbErr) };
      }
    } catch (err: any) {
      updateDiagnosticMetric('insert', 'fail', err?.message || String(err));
      return { success: false, error: err?.message || String(err) };
    }
  };

  // Fetch full dataset from Supabase
  const seedDatabase = async () => {
    if (!supabaseClient) return;
    try {
      console.log('Database is empty, starting automated initial seeding to Supabase...');
      for (const u of INITIAL_USERS) {
        await supabaseClient.from('users').upsert({
          ...u,
          id: mapToDbUserId(u.id),
          username: u.username || u.email.split('@')[0]
        });
      }
      // Upsert other tables
      if (INITIAL_LEADS?.length > 0) await supabaseClient.from('leads').upsert(INITIAL_LEADS);
      if (INITIAL_ORDERS?.length > 0) await supabaseClient.from('orders').upsert(INITIAL_ORDERS);
      if (INITIAL_OPERATIONS?.length > 0) await supabaseClient.from('operations').upsert(INITIAL_OPERATIONS);
      if (INITIAL_RAW_FOOTAGE?.length > 0) await supabaseClient.from('raw_footage').upsert(INITIAL_RAW_FOOTAGE);
      if (INITIAL_PRODUCTION?.length > 0) await supabaseClient.from('production').upsert(INITIAL_PRODUCTION);
      if (INITIAL_PAYMENTS?.length > 0) await supabaseClient.from('payments').upsert(INITIAL_PAYMENTS);
      try { if (INITIAL_LOGS?.length > 0) await supabaseClient.from('activity_logs').upsert(INITIAL_LOGS); } catch (e) {}
      try {
        if (INITIAL_PACKAGES?.length > 0) {
          for (const pkg of INITIAL_PACKAGES) {
            await pushUpsert('packages', mapPackageToDbPayload(pkg));
          }
        }
      } catch (e) {
        console.warn('Initial package seeding warning:', e);
      }

      console.log('Database initial seeding completed successfully.');
    } catch (err: any) {
      console.error('Automated database seeding failed:', err);
    }
  };

  // Fetch full dataset from Supabase with session-epoch isolation, automatic retry, and per-table error protection
  const fetchFromDb = async (showLoader = false, forceFresh = false) => {
    if (!supabaseClient) return;

    const myEpoch = sessionEpochRef.current;
    const now = Date.now();

    // Discard any stuck or cross-session in-flight fetch promise
    if (
      activeFetchPromiseRef.current &&
      (forceFresh || activeFetchEpochRef.current !== myEpoch || now - lastFetchTimeRef.current > 26000)
    ) {
      isFetchingRef.current = false;
      activeFetchPromiseRef.current = null;
      activeFetchEpochRef.current = -1;
    }

    // Throttle only non-forced background refreshes after the active session has already hydrated once
    if (!showLoader && !forceFresh && hasHydratedSessionDataRef.current) {
      if (isFetchingRef.current && activeFetchEpochRef.current === myEpoch) {
        return activeFetchPromiseRef.current || Promise.resolve();
      }
      if (now - lastFetchTimeRef.current < 8000) {
        return activeFetchPromiseRef.current || Promise.resolve();
      }
    }

    if (showLoader) setIsDataLoading(true);

    if (!forceFresh && activeFetchPromiseRef.current && activeFetchEpochRef.current === myEpoch) {
      return activeFetchPromiseRef.current;
    }

    if (selfHealTimerRef.current) {
      clearTimeout(selfHealTimerRef.current);
      selfHealTimerRef.current = null;
    }

    const fetchPromise = (async () => {
      isFetchingRef.current = true;
      activeFetchEpochRef.current = myEpoch;
      lastFetchTimeRef.current = Date.now();
      const myFetchSeq = ++fetchSeqRef.current;

      const tables = [
        'users', 'leads', 'orders', 'operations', 'raw_footage', 'production',
        'payments', 'activity_logs', 'operations_staff', 'notifications',
        'equipment', 'lead_packages', 'packages', 'staff_assignments',
        'quotations', 'lead_status_history', 'lead_staff_assignment_history',
        'lead_equipment_history', 'lead_events', 'equipment_handovers',
        'production_specialties', 'editor_assignments', 'production_staff', 'calendar_memos', 'payment_history'
      ];

      const fetchSingleTableViaProxy = async (
        tableName: string,
        headersOverride?: Record<string, string>
      ): Promise<{ data: any[]; error: any }> => {
        if (tableName === 'activity_logs' || tableName === 'equipment_handovers') {
          return { data: [], error: null };
        }
        const hdrs = headersOverride || (await getAuthRequestHeaders());
        const bodyPayload: Record<string, any> = { table: tableName };
        if (tableName === 'operations_staff') {
          bodyPayload.orderColumn = 'name';
          bodyPayload.ascending = true;
        } else if (tableName === 'notifications' || tableName === 'packages' || tableName === 'calendar_memos') {
          bodyPayload.orderColumn = 'created_at';
          bodyPayload.ascending = false;
        } else if (tableName === 'lead_status_history' || tableName === 'lead_events') {
          bodyPayload.orderColumn = 'created_at';
          bodyPayload.ascending = true;
        } else if (tableName === 'lead_staff_assignment_history') {
          bodyPayload.orderColumn = 'assigned_at';
          bodyPayload.ascending = false;
        } else if (tableName === 'lead_equipment_history') {
          bodyPayload.orderColumn = 'returned_at';
          bodyPayload.ascending = false;
        }
        const singleRes = await fetchWithTimeout('/api/db/select', {
          method: 'POST',
          credentials: 'include',
          headers: hdrs,
          body: JSON.stringify(bodyPayload)
        }, 16000);
        const parsedSingle = await safeParseResponse(singleRes);
        if (parsedSingle.ok && parsedSingle.isJson && parsedSingle.data?.success && Array.isArray(parsedSingle.data.data)) {
          return { data: parsedSingle.data.data, error: null };
        }
        return {
          data: [],
          error: { message: parsedSingle.data?.error || `Proxy select failed for ${tableName} (HTTP ${singleRes.status})` }
        };
      };

      try {
        let runAgain = true;
        let staleRetryCount = 0;
        while (runAgain) {
          if (sessionEpochRef.current !== myEpoch) return;
          fetchPendingRef.current = false;
          const fetchStartMutationVersion = mutationVersionRef.current;

          let results: any[] = [];
          let usedServerSelectAll = false;
          let authHeaders = await getAuthRequestHeaders();
          const caPromise = fetchWithTimeout('/api/client-acceptance/list', {
            credentials: 'include',
            headers: authHeaders
          }, 12000)
            .then(safeParseResponse)
            .catch(() => null);

          try {
            let selectAllParsed: { ok: boolean; data: any; isJson: boolean; text: string } | null = null;
            let lastSelectAllErr: any = null;
            for (let attempt = 0; attempt < 2; attempt++) {
              if (sessionEpochRef.current !== myEpoch) return;
              if (attempt > 0) {
                await new Promise((r) => setTimeout(r, 350));
                authHeaders = await getAuthRequestHeaders();
              }
              try {
                const proxyRes = await fetchWithTimeout('/api/db/select-all', {
                  method: 'POST',
                  credentials: 'include',
                  headers: authHeaders
                }, 22000);
                const parsed = await safeParseResponse(proxyRes);
                if (parsed.ok && parsed.isJson && parsed.data && parsed.data.success && Array.isArray(parsed.data.data)) {
                  selectAllParsed = parsed;
                  break;
                }
                lastSelectAllErr = new Error(parsed.data?.error || `Proxy select-all HTTP ${proxyRes.status}`);
              } catch (attemptErr) {
                lastSelectAllErr = attemptErr;
              }
            }

            if (selectAllParsed) {
              usedServerSelectAll = true;
              const serverDataList = selectAllParsed.data.data;
              const serverErrorsList = selectAllParsed.data.errors || [];
              results = serverDataList.map((data: any, idx: number) => ({
                data: Array.isArray(data) ? data : [],
                error: serverErrorsList[idx] ? { message: serverErrorsList[idx] } : null
              }));

              // Inline heal for any individual table slot that reported a server error
              const erroredIndices: number[] = [];
              for (let idx = 0; idx < results.length; idx++) {
                if (results[idx]?.error && idx !== 7 && idx !== 19 && tables[idx]) {
                  erroredIndices.push(idx);
                }
              }
              if (erroredIndices.length > 0 && sessionEpochRef.current === myEpoch) {
                const retryHeaders = await getAuthRequestHeaders();
                await Promise.all(
                  erroredIndices.map(async (idx) => {
                    try {
                      const healed = await fetchSingleTableViaProxy(tables[idx], retryHeaders);
                      if (!healed.error) {
                        results[idx] = healed;
                      }
                    } catch (_) {}
                  })
                );
              }
            } else {
              throw lastSelectAllErr || new Error('Proxy select-all returned non-success response');
            }
          } catch (e) {
            console.warn('[RoleContext] select-all proxy failed after retry, falling back to authenticated per-table fetches:', e);
            const fallbackHeaders = await getAuthRequestHeaders();
            const directSupabaseQueries = () => [
              supabaseClient.from('users').select('*'),
              supabaseClient.from('leads').select('*').order('lead_id', { ascending: false }),
              supabaseClient.from('orders').select('*').order('created_at', { ascending: false }),
              supabaseClient.from('operations').select('*'),
              supabaseClient.from('raw_footage').select('*'),
              supabaseClient.from('production').select('*'),
              supabaseClient.from('payments').select('*'),
              Promise.resolve({ data: [], error: null }),
              supabaseClient.from('operations_staff').select('*').order('name'),
              supabaseClient.from('notifications').select('*').order('created_at', { ascending: false }),
              supabaseClient.from('equipment').select('*').order('created_at', { ascending: false }),
              supabaseClient.from('lead_packages').select('*'),
              supabaseClient.from('packages').select('*').order('created_at', { ascending: false }),
              supabaseClient.from('staff_assignments').select('*'),
              supabaseClient.from('quotations').select('*'),
              supabaseClient.from('lead_status_history').select('*').order('created_at', { ascending: false }).limit(5000),
              supabaseClient.from('lead_staff_assignment_history').select('*').order('assigned_at', { ascending: false }),
              supabaseClient.from('lead_equipment_history').select('*').order('returned_at', { ascending: false }),
              supabaseClient.from('lead_events').select('*').order('created_at', { ascending: true }),
              Promise.resolve({ data: [], error: null }),
              supabaseClient.from('production_specialties').select('*'),
              supabaseClient.from('editor_assignments').select('*'),
              supabaseClient.from('production_staff').select('*'),
              supabaseClient.from('calendar_memos').select('*').order('created_at', { ascending: false }),
              supabaseClient.from('payment_history').select('*')
            ];

            // Prefer authenticated /api/db/select per table first so manager-token sessions never hit anon RLS []
            results = await withTimeout(
              Promise.all(
                tables.map(async (tName, idx) => {
                  const proxyTableRes = await fetchSingleTableViaProxy(tName, fallbackHeaders).catch((err: any) => ({
                    data: [],
                    error: { message: err?.message || String(err) }
                  }));
                  if (!proxyTableRes.error) {
                    return proxyTableRes;
                  }
                  // Only fall back to direct Supabase client if browser Supabase actually holds an authenticated user JWT
                  try {
                    const { data: sessData } = await supabaseClient.auth.getSession();
                    if (sessData?.session?.access_token) {
                      const sbQueries = directSupabaseQueries();
                      const sbRes: any = await withTimeout(Promise.resolve(sbQueries[idx]), 12000, `Fetch table #${idx}`);
                      if (!sbRes?.error) {
                        return { data: Array.isArray(sbRes?.data) ? sbRes.data : [], error: null };
                      }
                    }
                  } catch (_) {}
                  return proxyTableRes;
                })
              ),
              24000,
              'Fallback database sync'
            );
          }

        if (sessionEpochRef.current !== myEpoch) {
          return;
        }

        for (let i = 0; i < (results || []).length; i++) {
          if (results[i]?.error) {
             console.warn(`Data Fetch Warning in table ${tables[i] || i}:`, results[i].error);
          }
        }

        const safeResults = (results || []).map(r => r || { data: [] });
        const okSlot = (idx: number): boolean =>
          Boolean(results && results[idx] && !results[idx].error && Array.isArray(safeResults[idx]?.data));

        const [
          { data: dbUsers } = { data: [] },
          { data: dbLeads } = { data: [] },
          { data: dbOrders } = { data: [] },
          { data: dbOperations } = { data: [] },
          { data: dbRawFootage } = { data: [] },
          { data: dbProduction } = { data: [] },
          { data: dbPayments } = { data: [] },
          { data: dbLogs } = { data: [] },
          { data: dbStaff } = { data: [] },
          { data: dbNotifications } = { data: [] },
          { data: dbEquipment } = { data: [] },
          { data: dbLeadPackages } = { data: [] },
          { data: dbPackages } = { data: [] },
          { data: dbStaffAssignments } = { data: [] },
          { data: dbQuotations } = { data: [] },
          { data: dbStatusHistory } = { data: [] },
          { data: dbLeadStaffAssignmentHistory } = { data: [] },
          { data: dbLeadEquipmentHistory } = { data: [] },
          { data: dbLeadEvents } = { data: [] },
          { data: dbHandovers } = { data: [] },
          { data: dbSpecList } = { data: [] },
          { data: dbAssignList } = { data: [] },
          { data: dbProdStaff } = { data: [] },
          { data: dbCalendarMemos } = { data: [] },
          { data: dbPaymentHistory } = { data: [] }
        ] = safeResults;

        if (okSlot(0) && dbUsers && dbUsers.length === 0) {
          await seedDatabase();
          fetchPendingRef.current = true;
          break;
        }
        if (mutationVersionRef.current !== fetchStartMutationVersion && staleRetryCount < 3) {
          staleRetryCount += 1;
          fetchPendingRef.current = true;
          runAgain = true;
          continue;
        }

        // Prevent out-of-order older responses from overwriting newer applied state
        if (sessionEpochRef.current !== myEpoch || myFetchSeq < appliedFetchSeqRef.current) {
          return;
        }
        appliedFetchSeqRef.current = myFetchSeq;

        if (okSlot(0) && dbUsers) {
          setUsers(dbUsers.map(mapUserFieldsFromDb));
        }

        const safeLeadEventsForSort = okSlot(18) && Array.isArray(dbLeadEvents) ? dbLeadEvents : [];
        if (okSlot(1) && dbLeads) {
          const leadEventsByLeadId = new Map<string, any[]>();
          if (okSlot(18) && Array.isArray(dbLeadEvents)) {
            for (let i = 0; i < dbLeadEvents.length; i++) {
              const e = dbLeadEvents[i];
              if (!e || !e.lead_id) continue;
              const list = leadEventsByLeadId.get(e.lead_id);
              if (list) list.push(e);
              else leadEventsByLeadId.set(e.lead_id, [e]);
            }
          }
          const parsedLeads = dbLeads.map((l: any) => {
            let evts = [];
            const matchedLeadEvents = leadEventsByLeadId.get(l.lead_id);
            if (matchedLeadEvents && matchedLeadEvents.length > 0) {
              evts = matchedLeadEvents.map((e: any) => ({
                ...e,
                event_start_date: e.event_start_date || e.event_date || '',
                event_end_date: e.event_end_date || e.Event_End_Date || '',
                event_start_time: e.event_start_time || '',
                event_end_time: e.event_end_time || '',
                reporting_date: e.reporting_date || e.Reporting_date || '',
                Reporting_date: e.Reporting_date || e.reporting_date || '',
                reporting_time: e.reporting_time || ''
              }));
            }
            if (evts.length === 0 && l.events && Array.isArray(l.events) && l.events.length > 0) {
              evts = l.events;
            }
            const deserializedFromNotes = l.notes_special_customizations ? deserializeLeadEvents(l.notes_special_customizations).events : [];
            if (evts.length === 0 && deserializedFromNotes && deserializedFromNotes.length > 0) {
              evts = deserializedFromNotes;
            }

            // Ensure each event in evts has its event-specific deliverables and team members
            evts = evts.map((e: any, idx: number) => {
              const eId = e.id || e.event_id || `EVT-0${idx + 1}`;
              const eName = e.event_name || e.custom_event_name || e.event_type || `Event ${idx + 1}`;

              let eventDeliverables = e.deliverables;
              if ((!eventDeliverables || (Array.isArray(eventDeliverables) && eventDeliverables.length === 0)) && l.deliverables_description) {
                const parsed = parseDeliverablesWithQty(l.deliverables_description, eName, eId, idx);
                if (parsed.length > 0) {
                  eventDeliverables = parsed;
                }
              }

              let eventTeamMembers = e.team_members || e.Team_Members;
              if ((!eventTeamMembers || (Array.isArray(eventTeamMembers) && eventTeamMembers.length === 0)) && (l.team_members || l.Team_member || l.Team_Members)) {
                const rawTm = l.team_members || l.Team_member || l.Team_Members;
                const parsedTm = parseTeamMembers(rawTm, eName, eId, idx);
                if (parsedTm.length > 0) {
                  eventTeamMembers = parsedTm;
                }
              }

              return {
                ...e,
                id: eId,
                event_id: eId,
                event_name: eName,
                deliverables: eventDeliverables || [],
                team_members: eventTeamMembers || []
              };
            });

            let finalStatus = l.current_status || l.status || 'New Lead';
            if (finalStatus === 'Follow-up' || finalStatus === 'Follow-Up') {
              finalStatus = 'Follow Up';
            }
            const teamData = l.Team_member || l.Team_Members || l.team_members || l.Team_members || l.team_member || '';
            const finalQuoteAmt = l.Final_Quotation_Amount ?? l.final_quotation_amount ?? l.final_amount ?? null;
            const finalPkgAmt = l.Final_Package_Amount ?? l.final_package_amount ?? finalQuoteAmt;
            const cleanLostReason = l.Lost_Reason || l.lost_reason || l.LostReason || l.lostReason || '';
            const cleanLostNotes = l.Lost_Notes || l.lost_notes || l.LostNotes || l.lostNotes || '';
            const cleanEventName = (l.custom_event_name || l.event_name || '').toString().trim();
            return { 
              ...l, 
              event_name: cleanEventName,
              custom_event_name: cleanEventName,
              Lost_Reason: cleanLostReason,
              lost_reason: cleanLostReason,
              Lost_Notes: cleanLostNotes,
              lost_notes: cleanLostNotes,
              Final_Quotation_Amount: finalQuoteAmt !== null && finalQuoteAmt !== undefined && !isNaN(Number(finalQuoteAmt)) ? Number(finalQuoteAmt) : null,
              Final_Package_Amount: finalPkgAmt !== null && finalPkgAmt !== undefined && !isNaN(Number(finalPkgAmt)) ? Number(finalPkgAmt) : null,
              final_package_amount: finalPkgAmt !== null && finalPkgAmt !== undefined && !isNaN(Number(finalPkgAmt)) ? Number(finalPkgAmt) : undefined,
              Team_member: teamData, 
              Team_Members: teamData, 
              team_members: teamData,
              status: finalStatus, 
              current_status: finalStatus, 
              events: evts 
            };
          });
          const mappedDbOrders = okSlot(2) && dbOrders
            ? dbOrders.map((o: any) => ({ ...o, current_stage: o.current_stage || o.order_status }))
            : null;
          const initialSortCtx = buildEventSortLookupContext({
            leads: parsedLeads,
            orders: mappedDbOrders || [],
            leadEvents: safeLeadEventsForSort
          });
          setLeads(sortRecordsByUpcomingEventDate(parsedLeads, initialSortCtx));
          if (mappedDbOrders) {
            setOrders(sortRecordsByUpcomingEventDate(mappedDbOrders, initialSortCtx));
          }
        } else if (okSlot(2) && dbOrders) {
          const mappedDbOrders = dbOrders.map((o: any) => ({ ...o, current_stage: o.current_stage || o.order_status }));
          const initialSortCtx = buildEventSortLookupContext({
            orders: mappedDbOrders,
            leadEvents: safeLeadEventsForSort
          });
          setOrders(sortRecordsByUpcomingEventDate(mappedDbOrders, initialSortCtx));
        }
        if (okSlot(3) && dbOperations) setOperations(dbOperations);
        if (okSlot(4) && dbRawFootage) setRawFootage(dbRawFootage);
        if (okSlot(5) && dbProduction) {
          const enrichedProduction = dbProduction.map((item: any) => {
            const valUploads = (item.validated_server_uploads && typeof item.validated_server_uploads === 'object') ? item.validated_server_uploads : {};
            return {
              ...item,
              delivery_method: item.delivery_method || valUploads.delivery_method || undefined,
              server_link: item.server_link || valUploads.server_link || (valUploads.delivery_method === 'server_link' ? item.delivery_link : undefined),
              physical_drive_details: item.physical_drive_details || valUploads.physical_drive_details || undefined,
              final_image_url: item.final_image_url || valUploads.final_image_url || undefined,
              final_image_name: item.final_image_name || valUploads.final_image_name || undefined,
              final_image_uploaded_at: item.final_image_uploaded_at || valUploads.final_image_uploaded_at || undefined,
              final_image_event_id: item.final_image_event_id || valUploads.final_image_event_id || undefined,
              final_image_event_name: item.final_image_event_name || valUploads.final_image_event_name || undefined
            };
          });
          // Deduplicate and consolidate multiple production items for the same order/lead
          const cleanProdList: any[] = [];
          for (const item of enrichedProduction) {
            const orderId = item.order_id || (item.tracking_id?.startsWith('OR') ? item.tracking_id : undefined);
            const leadId = item.lead_id || (item.tracking_id?.startsWith('LD') ? item.tracking_id : undefined);
            const primaryKey = orderId || leadId || item.tracking_id || item.production_id;
            if (!primaryKey) {
              cleanProdList.push(item);
              continue;
            }
            const existingIdx = cleanProdList.findIndex(p => {
              const pOrd = p.order_id || (p.tracking_id?.startsWith('OR') ? p.tracking_id : undefined);
              const pLd = p.lead_id || (p.tracking_id?.startsWith('LD') ? p.tracking_id : undefined);
              const pKey = pOrd || pLd || p.tracking_id || p.production_id;
              return (orderId && (pOrd === orderId || p.tracking_id === orderId)) ||
                     (leadId && (pLd === leadId || p.tracking_id === leadId)) ||
                     (pKey === primaryKey);
            });
            if (existingIdx === -1) {
              cleanProdList.push(item);
            } else {
              // Merge attributes into existing canonical production record
              const existing = cleanProdList[existingIdx];
              if (item.editor_assigned && item.editor_assigned !== 'Unassigned' && (!existing.editor_assigned || existing.editor_assigned === 'Unassigned')) {
                existing.editor_assigned = item.editor_assigned;
              }
              if (item.assigned_staff && !existing.assigned_staff) existing.assigned_staff = item.assigned_staff;
              if (item.raw_footage_location && !existing.raw_footage_location) existing.raw_footage_location = item.raw_footage_location;
              if (item.delivery_method && !existing.delivery_method) existing.delivery_method = item.delivery_method;
              if (item.server_link && !existing.server_link) existing.server_link = item.server_link;
              if (item.physical_drive_details && !existing.physical_drive_details) existing.physical_drive_details = item.physical_drive_details;
              if (item.final_image_url && !existing.final_image_url) {
                existing.final_image_url = item.final_image_url;
                existing.final_image_name = item.final_image_name;
                existing.final_image_uploaded_at = item.final_image_uploaded_at;
                existing.final_image_event_id = item.final_image_event_id;
                existing.final_image_event_name = item.final_image_event_name;
              }
              if (existing.event_id && item.event_id && existing.event_id !== item.event_id) {
                existing.event_id = 'MULTIPLE';
              }
            }
          }
          setProduction(cleanProdList);
        }
        if (okSlot(6) && dbPayments) setPayments(dbPayments);
        if (okSlot(24) && dbPaymentHistory) {
          let rejectedIds = new Set<string>();
          try {
            const rejectedSaved = localStorage.getItem('rejected_payment_history_ids');
            if (rejectedSaved) rejectedIds = new Set(JSON.parse(rejectedSaved));
          } catch (_) {}

          const mappedHistory = dbPaymentHistory.map((h: any) => {
            const histId = String(h.id || h.payment_history_id || '');
            const isExplicitlyRejected = h.approval_status === 'Rejected' || 
              rejectedIds.has(histId) ||
              (typeof h.notes === 'string' && (
                h.notes.includes('Rejected') || 
                h.notes.includes('[REJECTED]') || 
                h.notes.endsWith('- Rejected') || 
                h.notes.toLowerCase().includes('rejected by business owner')
              ));

            const isPending = !isExplicitlyRejected && (
              h.approval_status === 'Waiting for Approval' || 
              (typeof h.notes === 'string' && h.notes.includes('Waiting for Approval'))
            );

            return {
              ...h,
              approval_status: isExplicitlyRejected ? 'Rejected' : (isPending ? 'Waiting for Approval' : 'Approved')
            };
          });
          setPaymentHistory(mappedHistory);
        }
        try {
          const cachedApprovals = localStorage.getItem('pending_payment_approvals');
          if (cachedApprovals) {
            const parsed = JSON.parse(cachedApprovals);
            if (Array.isArray(parsed) && parsed.length > 0) {
              setPaymentHistory(prev => {
                const map = new Map(prev.map(p => [p.id || p.payment_history_id, p]));
                parsed.forEach((item: any) => {
                  const key = item.id || item.payment_history_id;
                  if (key) map.set(key, item);
                });
                return Array.from(map.values());
              });
            }
          }
        } catch (_) {}
        if (okSlot(7) && dbLogs && dbLogs.length > 0) setLogs(dbLogs);
        if (okSlot(19) && dbHandovers && dbHandovers.length > 0) {
          setEquipmentHandovers(dbHandovers);
        } else if (okSlot(17) && dbLeadEquipmentHistory && dbLeadEquipmentHistory.length > 0) {
          const mappedFromHistory = dbLeadEquipmentHistory.map((deh: any) => ({
            handover_id: deh.id,
            order_id: deh.order_id || deh.lead_id,
            equipment_name: deh.equipment_name,
            return_status: (deh.equipment_status === 'Returned' || deh.equipment_status === 'Equipment Handover Completed') ? 'Returned' : (deh.equipment_status || 'Returned'),
            return_date: deh.returned_at ? deh.returned_at.split('T')[0] : (deh.created_at ? deh.created_at.split('T')[0] : new Date().toISOString().split('T')[0]),
            returned_by: deh.returned_by || 'Staff',
            notes: deh.remarks || '',
            created_at: deh.created_at || deh.returned_at
          }));
          setEquipmentHandovers(mappedFromHistory);
        }
        if (okSlot(20) && dbSpecList) setSpecialities(dbSpecList);
        if (okSlot(21) && dbAssignList) {
          let cachedAssignments: EditorAssignment[] = [];
          try {
            const saved = localStorage.getItem('erp_editor_assignments');
            if (saved) {
              const parsed = JSON.parse(saved);
              if (Array.isArray(parsed)) cachedAssignments = parsed;
            }
          } catch (_) {}

          const cachedEditorById = new Map<string, EditorAssignment>();
          for (const c of cachedAssignments) {
            if (c?.assignment_id && !cachedEditorById.has(c.assignment_id)) {
              cachedEditorById.set(c.assignment_id, c);
            }
          }

          const mappedEditorAssignments = dbAssignList.map((item: any) => {
            const cached = item?.assignment_id ? cachedEditorById.get(item.assignment_id) : undefined;
            return {
              ...cached,
              ...item,
              Edited_Drive_Link: item.Edited_Drive_Link || item.edited_drive_link || cached?.Edited_Drive_Link || cached?.edited_drive_link || null,
              edited_drive_link: item.edited_drive_link || item.Edited_Drive_Link || cached?.edited_drive_link || cached?.Edited_Drive_Link || null,
              confirmation_proof: item.confirmation_proof || cached?.confirmation_proof || null,
              customer_communication_proof: item.customer_communication_proof || cached?.customer_communication_proof || null,
              client_communication_proof: item.client_communication_proof || cached?.client_communication_proof || null,
              customer_review_image: item.customer_review_image || cached?.customer_review_image || null,
              proof_url: item.proof_url || cached?.proof_url || null,
              proof_image: item.proof_image || cached?.proof_image || null,
              uploaded_proof: item.uploaded_proof || cached?.uploaded_proof || null,
              server_upload_confirmed: item.server_upload_confirmed ?? cached?.server_upload_confirmed ?? false,
              server_upload_event_date: item.server_upload_event_date || cached?.server_upload_event_date || '',
              server_upload_folder_name: item.server_upload_folder_name || item.folder_name || cached?.server_upload_folder_name || cached?.folder_name || '',
              folder_name: item.folder_name || item.server_upload_folder_name || cached?.folder_name || cached?.server_upload_folder_name || '',
              server_upload_confirmed_at: item.server_upload_confirmed_at || cached?.server_upload_confirmed_at || '',
              server_upload_confirmed_by: item.server_upload_confirmed_by || cached?.server_upload_confirmed_by || '',
              edited_folder_uploaded_to_server: item.edited_folder_uploaded_to_server ?? cached?.edited_folder_uploaded_to_server ?? false,
              server_file_link: item.server_file_link || item.upload_link || item.upload_link_path || cached?.server_file_link || cached?.upload_link || '',
              upload_link: item.upload_link || item.server_file_link || cached?.upload_link || '',
              upload_link_path: item.upload_link_path || item.server_file_link || cached?.upload_link_path || ''
            };
          });
          setEditorAssignments(mappedEditorAssignments);
          window.setTimeout(() => {
            try {
              localStorage.setItem('erp_editor_assignments', JSON.stringify(mappedEditorAssignments));
            } catch (_) {}
          }, 0);
        }
        
        if (okSlot(8) && dbStaff) {
           setStaff(dbStaff.map((item: any) => {
              let extra: any = {};
              if (item.notes && typeof item.notes === 'string' && item.notes.trim().startsWith('{') && item.notes.trim().endsWith('}')) {
                try { extra = JSON.parse(item.notes); } catch (e) {}
              }
              const { current_password: _cp, password: _p, Password: _P, ...cleanExtra } = extra;
              const rawMob = item.mobile ?? item.mobile_number ?? '';
              const rawWa = item.whatsapp_number ?? extra.whatsapp_number ?? rawMob;
              const mappedItem: any = {
                ...item,
                ...cleanExtra,
                staff_id: mapFromDbStaffId(item.staff_id),
                mobile: rawMob !== null && rawMob !== undefined ? String(rawMob).trim() : '',
                whatsapp_number: rawWa !== null && rawWa !== undefined ? String(rawWa).trim() : '',
                email: item.email !== null && item.email !== undefined ? String(item.email).trim() : '',
                auth_user_id: extra.auth_user_id || item.auth_user_id || undefined,
                notes: (item.notes && typeof item.notes === 'string' && item.notes.trim().startsWith('{') && item.notes.trim().endsWith('}')) ? (extra.notes || '') : item.notes,
                Skill: Array.isArray(item.Skill) ? item.Skill : (typeof item.Skill === 'string' ? item.Skill.split(',').map(s=>s.trim()).filter(Boolean) : (Array.isArray(extra.Skill) ? extra.Skill : [])),
                Staff_Type: item.Staff_Type || extra.Staff_Type || 'In-House'
              };
              delete mappedItem.password;
              delete mappedItem.Password;
              delete mappedItem.current_password;
              return mappedItem;
           }));
        }

        if (okSlot(22) && dbProdStaff) {
           setProductionStaff(dbProdStaff.map(item => mapProductionStaffFromDb(item)));
        }
        
        if (okSlot(9) && dbNotifications) {
          registerLoadedNotificationsInSignatureCache(dbNotifications);
          setNotifications(dbNotifications.map(mapNotificationFromDb));
        }
        if (okSlot(10) && dbEquipment && dbEquipment.length > 0) {
          const mappedEquipment = dbEquipment.map((item: any) => ({
            ...item,
            equipment_id: mapFromDbEquipmentId(item.equipment_id || item.id),
            equipment_name: item.equipment_name || item.name || 'Unnamed Gear',
            equipment_type: item.equipment_type || item.Equipment_Category || item.category || 'Other',
            brand: item.brand ?? '',
            model: item.model ?? '',
            serial_number: item.serial_number ?? '',
            status: item.status || item.Equipment_Status || 'Active'
          }));
          setEquipment(mappedEquipment);
          try {
            localStorage.setItem('erp_equipment', JSON.stringify(mappedEquipment));
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('equipment-inventory-updated', { detail: mappedEquipment }));
            }
          } catch (_) {}
        } else if (okSlot(10) && dbEquipment && dbEquipment.length === 0) {
          setEquipment([]);
          try {
            localStorage.setItem('erp_equipment', JSON.stringify([]));
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('equipment-inventory-updated', { detail: [] }));
            }
          } catch (_) {}
        }
        if (okSlot(11) && dbLeadPackages) setLeadPackages(dbLeadPackages);
        
        let finalPackagesData = okSlot(12) ? (dbPackages || []) : [];
        if (!usedServerSelectAll && (!finalPackagesData || finalPackagesData.length < 10)) {
          try {
            const authHeaders = await getAuthRequestHeaders();
            const proxyRes = await fetch('/api/db/select', {
              method: 'POST',
              credentials: 'include',
              headers: authHeaders,
              body: JSON.stringify({ table: 'packages' })
            });
            const parsed = await safeParseResponse(proxyRes);
            if (parsed.ok && parsed.isJson) {
              const proxyJson = parsed.data;
              if (proxyJson && proxyJson.success && Array.isArray(proxyJson.data) && proxyJson.data.length > finalPackagesData.length) {
                finalPackagesData = proxyJson.data;
              }
            }
          } catch (e) {
            console.warn('[RoleContext] Proxy fetch packages fallback error:', e);
          }
        }

        // Retrieve deleted package IDs from localStorage so deleted items never resurrect on page reload
        let deletedPkgIds: string[] = [];
        try {
          const delStr = localStorage.getItem('erp_deleted_package_ids');
          if (delStr) {
            const parsedDel = JSON.parse(delStr);
            if (Array.isArray(parsedDel)) deletedPkgIds = parsedDel.map(String);
          }
        } catch (_) {}

        // Map fetched package data from database
        const mappedDbPkgs = (finalPackagesData && finalPackagesData.length > 0) 
          ? finalPackagesData
              .map(mapDbRecordToPackage)
              .filter(p => p && p.package_id && !deletedPkgIds.includes(String(p.package_id)))
          : [];
        
        const pkgMap = new Map<string, Package>();
        // Only include INITIAL_PACKAGES that have not been deleted
        (INITIAL_PACKAGES || [])
          .filter(p => p && p.package_id && !deletedPkgIds.includes(String(p.package_id)))
          .forEach(p => pkgMap.set(String(p.package_id), p));

        mappedDbPkgs.forEach(p => pkgMap.set(String(p.package_id), p));

        // Sync all custom categories found in packages to persistent storage
        try {
          mappedDbPkgs.forEach(p => {
            if (p.category) saveCustomCategoryToStorage(p.category);
            if (p.event_type) saveCustomCategoryToStorage(p.event_type);
          });
        } catch (_) {}

        if (okSlot(12) || finalPackagesData.length > 0) {
          setPackages(Array.from(pkgMap.values()));
        }
        if (okSlot(23) && dbCalendarMemos) setCalendarMemos(dbCalendarMemos);
        if (okSlot(13) && dbStaffAssignments) {
          let cachedAssignments: any[] = [];
          try {
            const raw = localStorage.getItem('erp_staff_assignments');
            if (raw) cachedAssignments = JSON.parse(raw);
          } catch (e) {}

          const cachedByAssignId = new Map<string, any>();
          const cachedByTaskId = new Map<string, any>();
          const cachedByOrderId = new Map<string, any[]>();
          if (Array.isArray(cachedAssignments)) {
            for (const c of cachedAssignments) {
              if (!c) continue;
              if (c.assignment_id && !cachedByAssignId.has(c.assignment_id)) {
                cachedByAssignId.set(c.assignment_id, c);
              }
              if (c.task_id && !cachedByTaskId.has(c.task_id)) {
                cachedByTaskId.set(c.task_id, c);
              }
              if (c.order_id) {
                const list = cachedByOrderId.get(c.order_id);
                if (list) list.push(c);
                else cachedByOrderId.set(c.order_id, [c]);
              }
            }
          }

          const latestRfLinkByAssignId = new Map<string, { ts: number; link: string }>();
          if (Array.isArray(dbRawFootage)) {
            for (const rf of dbRawFootage) {
              if (!rf || !rf.assignment_id) continue;
              const link = String(rf.server_path || rf.drive_link || '').trim();
              if (!link) continue;
              const rawTs = new Date(rf.uploaded_date || 0).getTime();
              const ts = isNaN(rawTs) ? 0 : rawTs;
              const prev = latestRfLinkByAssignId.get(rf.assignment_id);
              if (!prev || ts > prev.ts) {
                latestRfLinkByAssignId.set(rf.assignment_id, { ts, link });
              }
            }
          }

          const latestHistLinkByAssignId = new Map<string, { ts: number; link: string }>();
          if (Array.isArray(dbLeadEquipmentHistory)) {
            for (const h of dbLeadEquipmentHistory) {
              if (!h || !h.remarks) continue;
              try {
                const p = typeof h.remarks === 'string' ? JSON.parse(h.remarks) : h.remarks;
                const pAssignId = typeof p?.assignment_id === 'string' ? p.assignment_id : '';
                if (!pAssignId) continue;
                if (h.assignment_id && h.assignment_id !== pAssignId) continue;
                const link = typeof p?.raw_footage_link === 'string' ? p.raw_footage_link.trim() : '';
                if (!link) continue;
                const rawTs = new Date(h.returned_at || h.created_at || 0).getTime();
                const ts = isNaN(rawTs) ? 0 : rawTs;
                const prev = latestHistLinkByAssignId.get(pAssignId);
                if (!prev || ts > prev.ts) {
                  latestHistLinkByAssignId.set(pAssignId, { ts, link });
                }
              } catch (_) {}
            }
          }

          const enriched = dbStaffAssignments.map((sa: any) => {
            let staffName = sa.staff_name || '';
            if (staffName.includes('__SLOT__')) {
              staffName = staffName.split('__SLOT__')[0];
            }
            const cleanSa = { 
              ...sa, 
              staff_name: staffName,
              staff_role: sa.staff_role ? String(sa.staff_role).replace(/[\uFEFF]+/g, '').trim() : sa.staff_role
            };

            // 1. Direct match by assignment_id
            let cached = cleanSa.assignment_id ? cachedByAssignId.get(cleanSa.assignment_id) : undefined;

            // 2. Match by task_id
            if (!cached && cleanSa.task_id) {
              cached = cachedByTaskId.get(cleanSa.task_id);
            }

            // 3. Match within the same event_id
            if (!cached && cleanSa.order_id) {
              const orderCandidates = cachedByOrderId.get(cleanSa.order_id);
              if (orderCandidates) {
                const lowerCleanName = cleanSa.staff_name ? cleanSa.staff_name.toLowerCase() : '';
                cached = orderCandidates.find((c: any) => 
                  (c.staff_id === cleanSa.staff_id || (c.staff_name && lowerCleanName && c.staff_name.toLowerCase() === lowerCleanName)) &&
                  (cleanSa.event_id ? c.event_id === cleanSa.event_id : true)
                );
              }
            }

            let resolvedEq: string[] = [];
            const rawDbEq = cleanSa.equipment || cleanSa.assigned_equipment;
            if (Array.isArray(rawDbEq) && rawDbEq.length > 0) {
              resolvedEq = rawDbEq.filter((item: any) => typeof item === 'string' && item.trim());
            } else if (typeof rawDbEq === 'string' && rawDbEq.trim()) {
              try {
                const parsed = JSON.parse(rawDbEq);
                if (Array.isArray(parsed)) resolvedEq = parsed.filter((item: any) => typeof item === 'string' && item.trim());
              } catch(e) {
                const cleaned = rawDbEq.replace(/^\{|\}$/g, '');
                if (cleaned) resolvedEq = cleaned.split(',').map((s: string) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
              }
            } else if (cached && Array.isArray(cached.equipment) && cached.equipment.length > 0) {
              resolvedEq = cached.equipment;
            }

            // Resolve event_id rigorously: from DB column, then from deterministic ID pattern, then cached
            let resolvedEventId = cleanSa.event_id || '';
            if (!resolvedEventId && cleanSa.assignment_id && cleanSa.assignment_id.startsWith('ASST-')) {
              const parts = cleanSa.assignment_id.split('-');
              if (parts.length >= 3 && parts[2]) resolvedEventId = parts[2];
            }
            if (!resolvedEventId && cleanSa.task_id && cleanSa.task_id.startsWith('TASK_')) {
              const parts = cleanSa.task_id.split('_');
              if (parts.length >= 3 && parts[2]) resolvedEventId = parts[2];
            }
            if (!resolvedEventId && cached?.event_id) {
              resolvedEventId = cached.event_id;
            }

            let resolvedEventName = cleanSa.event_name || cached?.event_name || '';
            let resolvedMobile = cleanSa.mobile || cached?.mobile || '';
            let resolvedStaffType = cleanSa.staff_type || cached?.staff_type || 'In-House';

            // Ensure raw_footage_link is always populated when present in proofs, raw_footage, or lead_equipment_history for this exact assignment_id
            let resolvedRawFootageLink = typeof cleanSa.raw_footage_link === 'string' ? cleanSa.raw_footage_link.trim() : '';
            if (!resolvedRawFootageLink && cleanSa.proofs) {
              try {
                const pObj = typeof cleanSa.proofs === 'string' ? JSON.parse(cleanSa.proofs) : cleanSa.proofs;
                if (typeof pObj?.raw_footage_link === 'string' && pObj.raw_footage_link.trim()) {
                  resolvedRawFootageLink = pObj.raw_footage_link.trim();
                }
              } catch (_) {}
            }
            if (!resolvedRawFootageLink && cleanSa.assignment_id) {
              const rfHit = latestRfLinkByAssignId.get(cleanSa.assignment_id);
              if (rfHit) resolvedRawFootageLink = rfHit.link;
            }
            if (!resolvedRawFootageLink && cleanSa.assignment_id) {
              const histHit = latestHistLinkByAssignId.get(cleanSa.assignment_id);
              if (histHit) resolvedRawFootageLink = histHit.link;
            }

            return {
              ...cleanSa,
              event_id: resolvedEventId,
              event_name: resolvedEventName,
              equipment: resolvedEq,
              mobile: resolvedMobile,
              staff_type: resolvedStaffType,
              raw_footage_link: resolvedRawFootageLink || cleanSa.raw_footage_link || null
            };
          });

          setStaffAssignments(enriched);
          window.setTimeout(() => {
            try {
              localStorage.setItem('erp_staff_assignments', JSON.stringify(enriched));
            } catch (_) {}
          }, 0);
        }
        
        if (okSlot(14) && dbQuotations) {
          setQuotations(dbQuotations.map((q: any) => {
             let srv = q.services_included;
             if (typeof srv === 'string') {
               try { srv = JSON.parse(srv); } catch(e){}
             }
             if (srv && !Array.isArray(srv) && typeof srv === 'object' && srv.services) {
               srv = srv.services;
             }
             return { ...q, services_included: Array.isArray(srv) ? srv : [] };
          }));
        }
        
        if (okSlot(15) && dbStatusHistory) {
          const sortedStatusHistory = [...dbStatusHistory].sort((a: any, b: any) => {
            const ta = a?.created_at ? new Date(a.created_at).getTime() : 0;
            const tb = b?.created_at ? new Date(b.created_at).getTime() : 0;
            return (isNaN(ta) ? 0 : ta) - (isNaN(tb) ? 0 : tb);
          });
          setStatusHistory(sortedStatusHistory);
          window.setTimeout(() => {
            try {
              localStorage.setItem('erp_status_history', JSON.stringify(sortedStatusHistory));
            } catch (_) {}
          }, 0);
        }
        if (okSlot(16) && dbLeadStaffAssignmentHistory) setLeadStaffAssignmentHistory(dbLeadStaffAssignmentHistory);
        if (okSlot(17) && dbLeadEquipmentHistory) setLeadEquipmentHistory(dbLeadEquipmentHistory);

        // Resolve parallel Client Acceptance Verifications fetch without blocking primary dashboard paint
        caPromise
          .then((parsedCa) => {
            if (
              sessionEpochRef.current === myEpoch &&
              parsedCa &&
              parsedCa.ok &&
              parsedCa.isJson &&
              parsedCa.data?.success &&
              Array.isArray(parsedCa.data?.data)
            ) {
              setClientAcceptanceVerifications(parsedCa.data.data);
            }
          })
          .catch((caErr) => {
            console.warn('[RoleContext] Error loading client acceptance verifications:', caErr);
          });

        const criticalSlots = [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 13, 14, 15, 17, 18, 21, 22, 24];
        const allCriticalHealthy = criticalSlots.every(okSlot);
        if (allCriticalHealthy) {
          hasHydratedSessionDataRef.current = true;
          updateDiagnosticMetric('read', 'ok');
          updateDiagnosticMetric('connection', 'connected');
        } else if (sessionEpochRef.current === myEpoch && currentUserRef.current) {
          // Schedule automatic non-blocking background self-heal so transient partial table issues recover without manual refresh
          if (selfHealTimerRef.current) clearTimeout(selfHealTimerRef.current);
          selfHealTimerRef.current = setTimeout(() => {
            if (sessionEpochRef.current === myEpoch && currentUserRef.current) {
              fetchFromDb(false, true).catch(() => {});
            }
          }, 1500);
        }

        runAgain = fetchPendingRef.current;
      }
    } catch (err: any) {
      console.error('Data fetch error:', err);
      updateDiagnosticMetric('read', 'fail', err?.message || String(err));
      if (sessionEpochRef.current === myEpoch && currentUserRef.current && !hasHydratedSessionDataRef.current) {
        if (selfHealTimerRef.current) clearTimeout(selfHealTimerRef.current);
        selfHealTimerRef.current = setTimeout(() => {
          if (sessionEpochRef.current === myEpoch && currentUserRef.current) {
            fetchFromDb(false, true).catch(() => {});
          }
        }, 1500);
      }
    } finally {
      if (sessionEpochRef.current === myEpoch && activeFetchPromiseRef.current === fetchPromise) {
        isFetchingRef.current = false;
        fetchPendingRef.current = false;
        activeFetchPromiseRef.current = null;
        activeFetchEpochRef.current = -1;
        setIsDataLoading(false);
      }
    }
  })();

  activeFetchPromiseRef.current = fetchPromise;
  return fetchPromise;
};

  // Listen to Supabase Auth state changes to synchronize session and handle on-the-fly profiles
  useEffect(() => {
    if (!supabaseClient) return;

    const inFlightProfileSyncs = new Map<string, Promise<any>>();

    const syncProfileAndSession = async (session: any) => {
      if (!session || !session.user) {
        return;
      }
      const authUser = session.user;
      const email = authUser.email?.toLowerCase().trim();
      const syncKey = String(authUser.id || email || 'active-session');

      const existingSync = inFlightProfileSyncs.get(syncKey);
      if (existingSync) {
        return existingSync;
      }

      const runSync = (async () => {
      // Skip DB fetch only if an explicit login() submission is currently in progress
      if (isLoggingInRef.current) {
        console.log(`[SYNC SESSION] Skipping fetch for ${email} because login is in progress.`);
        return;
      }

      console.log(`[SYNC SESSION] Verifying authenticated profile for ${email} / Auth ID: ${authUser.id}`);
      
      // Look up profile in public.users, and only query staff tables when account is not a system division account
      let dbUser: any = null;
      let matchedProdStaff: any[] = [];
      let matchedOpStaff: any[] = [];

      try {
        const cleanMobile = String(authUser.user_metadata?.mobile || '').replace(/[^\d+]/g, '');
        const isSysEarly = isSystemDivisionAccount({ id: authUser.id, email });
        const matchesAuthStaffRow = (row: any): boolean => {
          if (!row) return false;
          if (authUser.id) {
            if (String(row.staff_id || '') === String(authUser.id)) return true;
            if (String(row.notes || '').toLowerCase().includes(String(authUser.id).toLowerCase())) return true;
          }
          if (email && String(row.email || '').trim().toLowerCase() === email) return true;
          if (cleanMobile && cleanMobile.length >= 7 && !/^\+?0+$/.test(cleanMobile) && String(row.mobile || '').trim() === cleanMobile) {
            return true;
          }
          return false;
        };

        const [userRes, prodRes, opRes] = await Promise.all([
          supabaseClient.from('users').select('*').eq('id', authUser.id).maybeSingle(),
          isSysEarly ? Promise.resolve({ data: [] }) : supabaseClient.from('production_staff').select('*'),
          isSysEarly ? Promise.resolve({ data: [] }) : supabaseClient.from('operations_staff').select('*')
        ]);

        dbUser = userRes?.data;
        if (prodRes && prodRes.data && Array.isArray(prodRes.data)) {
          matchedProdStaff = prodRes.data.filter(matchesAuthStaffRow).map(mapProductionStaffFromDb);
        }
        if (opRes && opRes.data && Array.isArray(opRes.data)) {
          matchedOpStaff = opRes.data.filter(matchesAuthStaffRow).map((os: any) => ({
            ...os,
            staff_id: mapFromDbStaffId(os.staff_id),
            mobile: os.mobile != null ? String(os.mobile).trim() : '',
            whatsapp_number: os.whatsapp_number != null ? String(os.whatsapp_number).trim() : '',
            email: os.email != null ? String(os.email).trim() : '',
            auth_user_id: extractAuthUserIdFromNotes(os.notes) || os.auth_user_id
          }));
        }

        if (!dbUser && email) {
          const { data: userByEmail } = await supabaseClient
            .from('users')
            .select('*')
            .ilike('email', email)
            .maybeSingle();

          if (userByEmail) {
            dbUser = userByEmail;
          }
        }

        // Additional fallback: lookup by normalized mobile
        if (!dbUser && cleanMobile && cleanMobile.length >= 7 && !/^\+?0+$/.test(cleanMobile)) {
          const { data: userByMobile } = await supabaseClient
            .from('users')
            .select('*')
            .eq('mobile', cleanMobile)
            .maybeSingle();
          if (userByMobile) {
            dbUser = userByMobile;
          }
        }
      } catch (err: any) {
        console.warn("[SYNC SESSION] Error searching for user profile:", err?.message || err);
      }

      let finalProfileUser: User | null = null;

      if (dbUser) {
        finalProfileUser = mapUserFieldsFromDb(dbUser);
      } else {
        // Fallback to cached profile in localStorage if offline or transient network failure
        try {
          const savedStr = localStorage.getItem('erp_current_user');
          if (savedStr) {
            const saved = JSON.parse(savedStr);
            if (saved && (saved.email?.toLowerCase() === email || saved.id === mapFromDbUserId(authUser.id) || saved.id === authUser.id)) {
              finalProfileUser = saved;
            }
          }
        } catch (e) {}

        // Reconstruct profile directly from matched staff or system division metadata when public.users row is absent
        if (!finalProfileUser) {
          const prodDirect = matchedProdStaff.find(ps => (ps as any).auth_user_id === authUser.id) ||
            matchedProdStaff.find(ps => email && String(ps.email || '').trim().toLowerCase() === email) ||
            matchedProdStaff[0];
          const opDirect = matchedOpStaff.find(os => (os as any).auth_user_id === authUser.id) ||
            matchedOpStaff.find(os => email && String(os.email || '').trim().toLowerCase() === email) ||
            matchedOpStaff[0];
          const staffSrc = prodDirect || opDirect;
          const isSys = isSystemDivisionAccount({ id: authUser.id, email });
          if (staffSrc || isSys) {
            const guessedRole: UserRole = isSys
              ? resolveAuthoritativeRole({ id: authUser.id, email, role: authUser.user_metadata?.role }, [], [])
              : (prodDirect ? 'Production Staff' : 'Operation Staff');
            const defaultDisplayName = email === 'system@admin.com' ? 'System Administrator' : 'User';
            finalProfileUser = mapUserFieldsFromDb({
              id: authUser.id,
              name: staffSrc?.name || authUser.user_metadata?.name || defaultDisplayName,
              email: email || staffSrc?.email || '',
              username: email || staffSrc?.email || '',
              mobile: String(staffSrc?.mobile ?? authUser.user_metadata?.mobile ?? ''),
              role: guessedRole,
              active: staffSrc ? String(staffSrc.status || '').toLowerCase() !== 'inactive' : true
            });
          }
        }

        if (!finalProfileUser) {
          console.warn(`Profile missing in DB for auth user ${email}. Retaining current session if active.`);
          return;
        }
      }

      const isSystemAcct = isSystemDivisionAccount(finalProfileUser);
      const verifiedRole = isSystemAcct
        ? resolveAuthoritativeRole({ ...finalProfileUser, ...dbUser }, [], [])
        : resolveAuthoritativeRole({ ...finalProfileUser, ...dbUser }, matchedOpStaff, matchedProdStaff);

      // Check deactivation strictly against the authoritative table for the resolved role
      const hasInactiveProd = matchedProdStaff.some(ps => String(ps.status || '').toLowerCase() === 'inactive');
      const hasInactiveOp = matchedOpStaff.some(os => String(os.status || '').toLowerCase() === 'inactive');
      const staffDeactivated = !isSystemAcct && (
        (verifiedRole === 'Production Staff' && matchedProdStaff.length > 0 && hasInactiveProd) ||
        (verifiedRole === 'Operation Staff' && matchedOpStaff.length > 0 && hasInactiveOp)
      );
      const isDeactivated =
        finalProfileUser && (
          finalProfileUser.active === false ||
          String((finalProfileUser as any).active) === 'false' ||
          staffDeactivated
        );

      if (isDeactivated) {
        console.warn(`[SYNC SESSION] User is deactivated. Logging out.`);
        logout();
        return;
      }

      if (finalProfileUser) {
        finalProfileUser.role = verifiedRole;
        delete (finalProfileUser as any).password;
        delete (finalProfileUser as any).Password;
        console.log(`[SYNC SESSION] Authoritatively verified role: ${verifiedRole} for ${finalProfileUser.name}`);

        setCurrentUser(finalProfileUser);
        setCurrentRoleState(verifiedRole);
        setCurrentUserNameState(finalProfileUser.name);

        localStorage.setItem('erp_current_user', JSON.stringify(finalProfileUser));
        localStorage.setItem('erp_role', verifiedRole);
        localStorage.setItem('erp_user_name', finalProfileUser.name);
        return { user: finalProfileUser, role: verifiedRole };
      }
      return null;
      })();

      inFlightProfileSyncs.set(syncKey, runSync);
      try {
        return await runSync;
      } finally {
        inFlightProfileSyncs.delete(syncKey);
      }
    };

    const MANAGER_ROLES = new Set<UserRole>(['Business Owner', 'Operations Team', 'Production Team', 'Sales Team']);

    const syncManagerSessionFromAuth = async (activeSession: any, emailHint?: string) => {
      if (!activeSession?.access_token) return;
      try {
        const sessRes = await fetch('/api/auth/manager-session', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${activeSession.access_token}`
          },
          body: JSON.stringify({
            userId: activeSession.user?.id,
            accessToken: activeSession.access_token,
            email: emailHint || activeSession.user?.email
          })
        });
        const sessData = await sessRes.json().catch(() => ({}));
        if (sessRes.ok && sessData.success && sessData.token) {
          localStorage.setItem('erp_manager_token', sessData.token);
        } else {
          console.warn('[SYNC SESSION] Manager session token mint failed:', sessRes.status, sessData?.error || sessData);
        }
      } catch (e: any) {
        console.warn('[SYNC SESSION] Manager session sync error:', e?.message || e);
      }
    };

    // Check initial session
    supabaseClient.auth.getSession().then(async ({ data: { session } }) => {
      let activeSession = session;
      if (activeSession?.expires_at && activeSession.expires_at * 1000 < Date.now() + 30_000) {
        const refreshed = await supabaseClient!.auth.refreshSession().catch(() => null);
        if (refreshed?.data?.session) {
          activeSession = refreshed.data.session;
        }
      }

      if (activeSession) {
        const synced = await syncProfileAndSession(activeSession);
        if (synced && MANAGER_ROLES.has(synced.role)) {
          const existingErpToken = localStorage.getItem('erp_manager_token');
          if (!existingErpToken) {
            await syncManagerSessionFromAuth(activeSession, synced.user?.email);
          } else {
            try {
              const vRes = await fetch('/api/auth/verify-session', {
                method: 'POST',
                credentials: 'include',
                headers: {
                  'Content-Type': 'application/json',
                  'Authorization': `Bearer ${activeSession.access_token}`,
                  'X-ERP-Session': existingErpToken
                },
                body: JSON.stringify({})
              });
              const vData = await vRes.json().catch(() => ({}));
              if (vRes.ok && vData.valid && vData.token) {
                localStorage.setItem('erp_manager_token', vData.token);
              } else if (vRes.status === 401 || vRes.status === 403) {
                await syncManagerSessionFromAuth(activeSession, synced.user?.email);
              }
            } catch (_) {}
          }
        }
      } else if (!isLoggingInRef.current) {
        const savedUserStr = localStorage.getItem('erp_current_user');
        const erpToken = localStorage.getItem('erp_manager_token');
        if (savedUserStr || erpToken) {
          try {
            const vRes = await fetch('/api/auth/verify-session', {
              method: 'POST',
              credentials: 'include',
              headers: {
                'Content-Type': 'application/json',
                ...(erpToken ? { 'X-ERP-Session': erpToken } : {})
              },
              body: JSON.stringify({})
            });
            const vData = await vRes.json().catch(() => ({}));
            if (vRes.ok && vData.valid) {
              if (vData.token) {
                localStorage.setItem('erp_manager_token', vData.token);
              }
              if (!savedUserStr && (vData.userId || vData.email)) {
                try {
                  let restoredRow: any = null;
                  if (vData.userId) {
                    const { data } = await supabaseClient!.from('users').select('*').eq('id', vData.userId).maybeSingle();
                    if (data) restoredRow = data;
                  }
                  if (!restoredRow && vData.email) {
                    const { data } = await supabaseClient!.from('users').select('*').ilike('email', vData.email).maybeSingle();
                    if (data) restoredRow = data;
                  }
                  if (!restoredRow && String(vData.email || '').trim().toLowerCase() === 'system@admin.com') {
                    restoredRow = {
                      id: vData.userId || 'system-admin',
                      name: 'System Administrator',
                      email: 'system@admin.com',
                      username: 'system@admin.com',
                      mobile: '',
                      role: 'Business Owner',
                      active: true
                    };
                  }
                  if (restoredRow) {
                    const mapped = mapUserFieldsFromDb(restoredRow);
                    mapped.role = (vData.role as UserRole) || mapped.role;
                    delete mapped.password;
                    delete mapped.Password;
                    setCurrentUser(mapped);
                    setCurrentRoleState(mapped.role);
                    setCurrentUserNameState(mapped.name);
                    localStorage.setItem('erp_current_user', JSON.stringify(mapped));
                    localStorage.setItem('erp_role', mapped.role);
                    localStorage.setItem('erp_user_name', mapped.name);
                  }
                } catch (_) {}
              }
            } else if (vRes.status === 401 || vRes.status === 403) {
              localStorage.removeItem('erp_current_user');
              localStorage.removeItem('erp_role');
              localStorage.removeItem('erp_user_name');
              localStorage.removeItem('erp_manager_token');
              localStorage.removeItem('erp_session_token');
              setIsDataLoading(false);
              setCurrentUser(null);
            }
          } catch (_) {}
        } else {
          setIsDataLoading(false);
        }
      }
    }).catch(e => {
      console.warn("Supabase getSession failed:", e?.message || String(e));
    });

    // Subscribe to auth state changes
    const { data: { subscription } } = supabaseClient.auth.onAuthStateChange(async (event, session) => {
      console.log(`[SUPABASE AUTH EVENT]: ${event}`);
      if (isLoggingInRef.current) {
        return;
      }
      if (session) {
        if ((event === 'SIGNED_IN' || event === 'INITIAL_SESSION') && Date.now() - lastFastLoginAtRef.current < 5000) {
          return;
        }
        const synced = await syncProfileAndSession(session);
        if (synced && MANAGER_ROLES.has(synced.role) && !isLoggingInRef.current && (event === 'TOKEN_REFRESHED' || !localStorage.getItem('erp_manager_token'))) {
          await syncManagerSessionFromAuth(session, synced.user?.email);
        }
      } else {
        // Ignore stale SIGNED_OUT events emitted during an active login transition
        if (event === 'SIGNED_OUT' && !isLoggingInRef.current) {
          setInMemoryAccessToken(null);
          setIsDataLoading(false);
          setCurrentUser(null);
          localStorage.removeItem('erp_current_user');
          localStorage.removeItem('erp_role');
          localStorage.removeItem('erp_user_name');
          localStorage.removeItem('erp_manager_token');
          localStorage.removeItem('erp_session_token');
        }
      }
    });

    return () => {
      subscription.unsubscribe();
    };
  }, []);

  // Synchronous database fetching and real-time subscription channels
  useEffect(() => {
    if (!currentUser) {
      setIsDataLoading(false);
      return;
    }
    fetchFromDb(!hasHydratedSessionDataRef.current).catch(e => console.warn('fetchFromDb initial failed:', e?.message || e));

    if (!supabaseClient) return;

    const tableSpecs = [
      { table: 'users', key: 'id', setter: setUsers },
      { table: 'leads', key: 'lead_id', setter: setLeads },
      { table: 'orders', key: 'order_id', setter: setOrders },
      { table: 'operations', key: 'operation_id', setter: setOperations },
      { table: 'raw_footage', key: 'tracking_id', setter: setRawFootage },
      { table: 'production', key: 'production_id', setter: setProduction },
      { table: 'payments', key: 'payment_id', setter: setPayments },
      { table: 'operations_staff', key: 'staff_id', setter: setStaff },
      { table: 'production_staff', key: 'staff_id', setter: setProductionStaff },
      { table: 'notifications', key: 'notification_id', setter: setNotifications },
      { table: 'equipment', key: 'equipment_id', setter: setEquipment },
      { table: 'production_specialties', key: 'speciality_id', setter: setSpecialities },
      { table: 'editor_assignments', key: 'assignment_id', setter: setEditorAssignments },
      { table: 'staff_assignments', key: 'assignment_id', setter: setStaffAssignments },
      { table: 'lead_packages', key: 'lead_package_id', setter: setLeadPackages },
      { table: 'quotations', key: 'quotation_id', setter: setQuotations },
      { table: 'lead_status_history', key: 'id', setter: setStatusHistory },
      { table: 'lead_staff_assignment_history', key: 'id', setter: setLeadStaffAssignmentHistory },
      { table: 'lead_equipment_history', key: 'id', setter: setLeadEquipmentHistory },
      { table: 'packages', key: 'package_id', setter: setPackages },
      { table: 'calendar_memos', key: 'id', setter: setCalendarMemos },
      { table: 'payment_history', key: 'id', setter: setPaymentHistory }
    ];

    let isEffectActive = true;
    let activeChannel: any = null;
    let channelStatus = 'INITIAL';
    let isSubscribingChannel = false;
    let channelEpoch = 0;

    const createAndSubscribeUnifiedChannel = () => {
      if (!isEffectActive || !supabaseClient) return;
      isSubscribingChannel = true;
      channelEpoch += 1;
      const channel = supabaseClient.channel(`erp-realtime-all-${channelEpoch}`);
      activeChannel = channel;
      tableSpecs.forEach(({ table, key, setter }) => {
        channel.on(
        'postgres_changes',
        { event: '*', schema: 'public', table },
        (payload) => {
          updateDiagnosticMetric('realtime', 'ok');
          if (SHARED_LOOKUP_TABLES.has(table)) {
            invalidateSharedLookupCache(table);
          }
          if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') {
            if (table === 'notifications' && payload.new) {
              registerLoadedNotificationsInSignatureCache([payload.new]);
            }
            setter((prev: any[]) => {
              const item = payload.new;
              let mappedItem = table === 'users' ? { ...item, id: mapFromDbUserId(item.id) } : item;
              if (table === 'notifications') mappedItem = mapNotificationFromDb(item);
              if (table === 'leads') {
                const existingLead = prev.find((l: any) => l.lead_id === mappedItem.lead_id);
                let finalEvents = mappedItem.events && Array.isArray(mappedItem.events) && mappedItem.events.length > 0 
                  ? mappedItem.events 
                  : (existingLead?.events || []);
                if (finalEvents.length === 0) {
                  finalEvents = deserializeLeadEvents(mappedItem.notes_special_customizations).events || [];
                }

                finalEvents = finalEvents.map((e: any, idx: number) => {
                  const eId = e.id || e.event_id || `EVT-0${idx + 1}`;
                  const eName = e.event_name || e.custom_event_name || e.event_type || `Event ${idx + 1}`;

                  let eventDeliverables = e.deliverables;
                  if ((!eventDeliverables || (Array.isArray(eventDeliverables) && eventDeliverables.length === 0)) && (mappedItem.deliverables_description || existingLead?.deliverables_description)) {
                    const delText = mappedItem.deliverables_description || existingLead?.deliverables_description;
                    const parsed = parseDeliverablesWithQty(delText, eName, eId, idx);
                    if (parsed.length > 0) {
                      eventDeliverables = parsed;
                    }
                  }

                  let eventTeamMembers = e.team_members || e.Team_Members;
                  if ((!eventTeamMembers || (Array.isArray(eventTeamMembers) && eventTeamMembers.length === 0)) && (mappedItem.team_members || mappedItem.Team_member || mappedItem.Team_Members || existingLead?.team_members)) {
                    const rawTm = mappedItem.team_members || mappedItem.Team_member || mappedItem.Team_Members || existingLead?.team_members;
                    const parsedTm = parseTeamMembers(rawTm, eName, eId, idx);
                    if (parsedTm.length > 0) {
                      eventTeamMembers = parsedTm;
                    }
                  }

                  return {
                    ...e,
                    id: eId,
                    event_id: eId,
                    event_name: eName,
                    deliverables: eventDeliverables || [],
                    team_members: eventTeamMembers || []
                  };
                });

                const preservedTeam = mappedItem.Team_member ?? mappedItem.Team_Members ?? mappedItem.team_members ?? existingLead?.Team_member ?? existingLead?.Team_Members ?? existingLead?.team_members;
                mappedItem = { 
                  ...(existingLead || {}),
                  ...mappedItem, 
                  status: mappedItem.current_status || mappedItem.status || 'New Lead', 
                  current_status: mappedItem.current_status || mappedItem.status || 'New Lead',
                  events: finalEvents,
                  ...(preservedTeam !== undefined ? { Team_member: preservedTeam, Team_Members: preservedTeam, team_members: preservedTeam } : {})
                };
              }
              if (table === 'staff_assignments') {
                const existingSa = prev.find((x: any) => x[key] === item[key]);
                let staffName = item.staff_name || '';
                if (staffName.includes('__SLOT__')) {
                  staffName = staffName.split('__SLOT__')[0];
                }
                let resolvedEq: string[] = [];
                const rawDbEq = item.equipment || item.assigned_equipment;
                if (Array.isArray(rawDbEq) && rawDbEq.length > 0) {
                  resolvedEq = rawDbEq.filter((eqItem: any) => typeof eqItem === 'string' && eqItem.trim());
                } else if (typeof rawDbEq === 'string' && rawDbEq.trim()) {
                  try {
                    const parsed = JSON.parse(rawDbEq);
                    if (Array.isArray(parsed)) resolvedEq = parsed.filter((eqItem: any) => typeof eqItem === 'string' && eqItem.trim());
                  } catch (_) {
                    const cleaned = rawDbEq.replace(/^\{|\}$/g, '');
                    if (cleaned) resolvedEq = cleaned.split(',').map((s: string) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
                  }
                } else if (existingSa && Array.isArray(existingSa.equipment)) {
                  resolvedEq = existingSa.equipment;
                }
                let resolvedEventId = item.event_id || '';
                if (!resolvedEventId && item.assignment_id && String(item.assignment_id).startsWith('ASST-')) {
                  const parts = String(item.assignment_id).split('-');
                  if (parts.length >= 3 && parts[2]) resolvedEventId = parts[2];
                }
                if (!resolvedEventId && item.task_id && String(item.task_id).startsWith('TASK_')) {
                  const parts = String(item.task_id).split('_');
                  if (parts.length >= 3 && parts[2]) resolvedEventId = parts[2];
                }
                if (!resolvedEventId && existingSa?.event_id) {
                  resolvedEventId = existingSa.event_id;
                }
                mappedItem = {
                  ...(existingSa || {}),
                  ...item,
                  staff_name: staffName,
                  staff_role: item.staff_role ? String(item.staff_role).trim() : item.staff_role,
                  equipment: resolvedEq,
                  event_id: resolvedEventId
                };
              }
              if (table === 'orders') mappedItem = { ...mappedItem, current_stage: mappedItem.current_stage || mappedItem.order_status };
              if (table === 'payment_history') {
                let rejectedIds = new Set<string>();
                try {
                  const rejectedSaved = localStorage.getItem('rejected_payment_history_ids');
                  if (rejectedSaved) rejectedIds = new Set(JSON.parse(rejectedSaved));
                } catch (_) {}

                const histId = String(mappedItem.id || mappedItem.payment_history_id || '');
                const isExplicitlyRejected = mappedItem.approval_status === 'Rejected' || 
                  rejectedIds.has(histId) ||
                  (typeof mappedItem.notes === 'string' && (
                    mappedItem.notes.includes('Rejected') || 
                    mappedItem.notes.includes('[REJECTED]') || 
                    mappedItem.notes.endsWith('- Rejected') || 
                    mappedItem.notes.toLowerCase().includes('rejected by business owner')
                  ));

                const isPending = !isExplicitlyRejected && (
                  mappedItem.approval_status === 'Waiting for Approval' || 
                  (typeof mappedItem.notes === 'string' && mappedItem.notes.includes('Waiting for Approval'))
                );

                mappedItem = {
                  ...mappedItem,
                  approval_status: isExplicitlyRejected ? 'Rejected' : (isPending ? 'Waiting for Approval' : 'Approved')
                };
              }
              if (table === 'users') mappedItem = mapUserFieldsFromDb(item);
              if (table === 'operations_staff') {
                let extra: any = {};
                if (item.notes && typeof item.notes === 'string' && item.notes.trim().startsWith('{') && item.notes.trim().endsWith('}')) {
                  try { extra = JSON.parse(item.notes); } catch (e) {}
                }
                const { current_password: _cp, password: _p, Password: _P, ...cleanExtra } = extra;
                const rawMob = item.mobile ?? item.mobile_number ?? '';
                const rawWa = item.whatsapp_number ?? extra.whatsapp_number ?? rawMob;
                mappedItem = {
                  ...item,
                  ...cleanExtra,
                  staff_id: mapFromDbStaffId(item.staff_id),
                  mobile: rawMob !== null && rawMob !== undefined ? String(rawMob).trim() : '',
                  whatsapp_number: rawWa !== null && rawWa !== undefined ? String(rawWa).trim() : '',
                  email: item.email !== null && item.email !== undefined ? String(item.email).trim() : '',
                  auth_user_id: extra.auth_user_id || item.auth_user_id || undefined,
                  notes: (item.notes && typeof item.notes === 'string' && item.notes.trim().startsWith('{') && item.notes.trim().endsWith('}')) ? (extra.notes || '') : item.notes
                };
                delete mappedItem.password;
                delete mappedItem.Password;
                delete mappedItem.current_password;
              }
              if (table === 'production_staff') {
                mappedItem = mapProductionStaffFromDb(item);
              }
              if (table === 'production') {
                const valUploads = (item.validated_server_uploads && typeof item.validated_server_uploads === 'object') ? item.validated_server_uploads : {};
                mappedItem = {
                  ...item,
                  delivery_method: item.delivery_method || valUploads.delivery_method || undefined,
                  server_link: item.server_link || valUploads.server_link || (valUploads.delivery_method === 'server_link' ? item.delivery_link : undefined),
                  physical_drive_details: item.physical_drive_details || valUploads.physical_drive_details || undefined,
                  final_image_url: item.final_image_url || valUploads.final_image_url || undefined,
                  final_image_name: item.final_image_name || valUploads.final_image_name || undefined,
                  final_image_uploaded_at: item.final_image_uploaded_at || valUploads.final_image_uploaded_at || undefined,
                  final_image_event_id: item.final_image_event_id || valUploads.final_image_event_id || undefined,
                  final_image_event_name: item.final_image_event_name || valUploads.final_image_event_name || undefined
                };
              }
              if (table === 'packages') mappedItem = mapDbRecordToPackage(item);
              if (table === 'equipment') {
                mappedItem = {
                  ...item,
                  equipment_id: mapFromDbEquipmentId(item.equipment_id || item.id),
                  equipment_name: item.equipment_name || item.name || 'Unnamed Gear',
                  equipment_type: item.equipment_type || item.Equipment_Category || item.category || 'Other',
                  brand: item.brand ?? '',
                  model: item.model ?? '',
                  serial_number: item.serial_number ?? '',
                  status: item.status || item.Equipment_Status || 'Active'
                };
              }
              
              const exists = prev.some((x: any) => x[key] === mappedItem[key]);
              let nextList: any[];
              if (exists) {
                nextList = prev.map((x: any) => (x[key] === mappedItem[key] ? mappedItem : x));
              } else if (['leads', 'orders', 'activity_logs', 'notifications', 'equipment'].includes(table)) {
                nextList = [mappedItem, ...prev];
              } else {
                nextList = [...prev, mappedItem];
              }
              if (table === 'staff_assignments') {
                try { localStorage.setItem('erp_staff_assignments', JSON.stringify(nextList)); } catch (_) {}
              } else if (table === 'lead_status_history') {
                try { localStorage.setItem('erp_status_history', JSON.stringify(nextList)); } catch (_) {}
              } else if (table === 'equipment') {
                try {
                  localStorage.setItem('erp_equipment', JSON.stringify(nextList));
                  if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('equipment-inventory-updated', { detail: nextList }));
                  }
                } catch (_) {}
              }
              return nextList;
            });
          } else if (payload.eventType === 'DELETE') {
            setter((prev: any[]) => {
              const oldItem = payload.old;
              const matchVal = table === 'users'
                ? mapFromDbUserId(oldItem.id)
                : (table === 'equipment' ? mapFromDbEquipmentId(oldItem.equipment_id || oldItem.id) : oldItem[key]);
              const nextList = prev.filter(x => x[key] !== matchVal);
              if (table === 'staff_assignments') {
                try { localStorage.setItem('erp_staff_assignments', JSON.stringify(nextList)); } catch (_) {}
              } else if (table === 'equipment') {
                try {
                  localStorage.setItem('erp_equipment', JSON.stringify(nextList));
                  if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('equipment-inventory-updated', { detail: nextList }));
                  }
                } catch (_) {}
              }
              return nextList;
            });
          }
        }
      );
    });

      channel.on('postgres_changes', { event: '*', schema: 'public', table: 'lead_events' }, () => {
        updateDiagnosticMetric('realtime', 'ok');
        broadcastSyncPing();
      });

      channel.subscribe((status: string) => {
        if (!isEffectActive || activeChannel !== channel) return;
        channelStatus = status;
        isSubscribingChannel = false;
        if (status === 'SUBSCRIBED') {
          updateDiagnosticMetric('realtime', 'ok');
        } else {
          updateDiagnosticMetric('realtime', 'fail');
        }
      });
    };

    createAndSubscribeUnifiedChannel();

    let lastHiddenAt = 0;
    let isRecoveringTabState = false;

    const handleIdleTabResume = async (forceResync: boolean = false, idleDurationMs: number = 0) => {
      if (!isEffectActive || isRecoveringTabState) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

      isRecoveringTabState = true;
      try {
        // 1. Expire local cached state older than 15 minutes
        purgeExpiredLocalCaches(LOCAL_CACHE_TTL_MS);

        // 2. Refresh expired or near-expired auth session when returning to an idle tab
        const shouldForceAuthCheck = forceResync || idleDurationMs >= 2 * 60 * 1000;
        await refreshErpAuthSession(shouldForceAuthCheck);

        if (!isEffectActive) return;

        // 3. Reconnect Realtime WebSocket if it dropped while the tab was idle/asleep
        if (
          activeChannel &&
          !isSubscribingChannel &&
          (channelStatus === 'CLOSED' ||
            channelStatus === 'CHANNEL_ERROR' ||
            channelStatus === 'TIMED_OUT')
        ) {
          const staleChannel = activeChannel;
          activeChannel = null;
          await cleanupRealtimeChannel(supabaseClient, staleChannel);
          if (isEffectActive) {
            createAndSubscribeUnifiedChannel();
          }
        }

        // 4. Re-sync active database state cleanly
        const now = Date.now();
        const shouldBypassThrottle = forceResync || idleDurationMs >= 15_000;
        if (shouldBypassThrottle || now - lastFetchTimeRef.current >= 20_000) {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('erp-resync-active-data'));
          }
          await fetchFromDb(false).catch((e) =>
            console.warn('fetchFromDb on tab resume failed:', e?.message || e)
          );
        }
      } finally {
        isRecoveringTabState = false;
      }
    };

    const handleFocus = () => {
      void handleIdleTabResume(false, lastHiddenAt > 0 ? Date.now() - lastHiddenAt : 0);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        lastHiddenAt = Date.now();
      } else if (document.visibilityState === 'visible') {
        const idleMs = lastHiddenAt > 0 ? Date.now() - lastHiddenAt : 0;
        lastHiddenAt = 0;
        void handleIdleTabResume(idleMs >= 15_000, idleMs);
      }
    };

    const handleOnline = () => {
      void handleIdleTabResume(true, 60_000);
    };

    const handleSessionRecovered = () => {
      void handleIdleTabResume(true, 0);
    };

    window.addEventListener('focus', handleFocus);
    window.addEventListener('online', handleOnline);
    window.addEventListener('erp-session-recovered', handleSessionRecovered);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    // Background polling fallback & 15-minute local cache sweep every 60 seconds
    const pollingInterval = setInterval(() => {
      purgeExpiredLocalCaches(LOCAL_CACHE_TTL_MS);
      if (document.visibilityState !== 'visible') {
        return;
      }
      const now = Date.now();
      if (now - lastFetchTimeRef.current < 45000) {
        return;
      }
      fetchFromDb(false).catch(e => console.warn('fetchFromDb polling failed:', e?.message || e));
    }, 60000);

    return () => {
      isEffectActive = false;
      if (syncPingTimerRef.current) {
        clearTimeout(syncPingTimerRef.current);
        syncPingTimerRef.current = null;
      }
      const channelToCleanup = activeChannel;
      activeChannel = null;
      void cleanupRealtimeChannel(supabaseClient, channelToCleanup);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('erp-session-recovered', handleSessionRecovered);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      clearInterval(pollingInterval);
    };
  }, [currentUser?.id]);

  const syncPingTimerRef = useRef<any>(null);
  const broadcastSyncPing = async () => {
    if (syncPingTimerRef.current) {
      clearTimeout(syncPingTimerRef.current);
    }
    syncPingTimerRef.current = setTimeout(() => {
      syncPingTimerRef.current = null;
      fetchFromDb(false).catch(e => console.warn('fetchFromDb failed:', e?.message || e));
    }, 10000);
  };



  // Handle auto-logout if user is deactivated and synchronize role integrity
  useEffect(() => {
    if (!currentUser) return;

    // For staff roles, do not evaluate role or deactivation until staff tables have populated from DB
    const isSystemAcct = isSystemDivisionAccount(currentUser);
    const isStaffRole = !isSystemAcct && (currentUser.role === 'Operation Staff' || currentUser.role === 'Production Staff');
    if (isStaffRole && staff.length === 0 && productionStaff.length === 0) {
      return;
    }

    if (users.length > 0 || staff.length > 0 || productionStaff.length > 0) {
      let isActive = true; // Default to true if not found yet
      let found = false;
      let matchedStaffMember: any = null;

      const curEmail = String(currentUser.email ?? '').trim().toLowerCase();
      const curMobDigits = String(currentUser.mobile ?? '').replace(/\D/g, '');
      const curMobLast10 = curMobDigits.length >= 10 ? curMobDigits.slice(-10) : curMobDigits;
      const curHasValidMob = curMobDigits.length >= 7 && !/^0+$/.test(curMobDigits);

      const matchesStaffRec = (s: any) => {
        if (!s) return false;
        const sAuthId = (s as any).auth_user_id || extractAuthUserIdFromNotes(s.notes) || '';
        if (s.staff_id === currentUser.id || s.staff_id === mapToDbUserId(currentUser.id) || (sAuthId && sAuthId === currentUser.id)) return true;
        const sEmail = String(s.email ?? '').trim().toLowerCase();
        if (sEmail && curEmail && sEmail === curEmail) return true;
        const sMobDigits = String(s.mobile ?? '').replace(/\D/g, '');
        const sMobLast10 = sMobDigits.length >= 10 ? sMobDigits.slice(-10) : sMobDigits;
        if (curHasValidMob && sMobDigits.length >= 7 && !/^0+$/.test(sMobDigits) && (sMobDigits === curMobDigits || (curMobLast10 && sMobLast10 === curMobLast10))) return true;
        return false;
      };

      // Check the relevant staff table according to current user role (never match system division accounts to staff tables)
      if (!isSystemAcct) {
        if (currentUser.role === 'Operation Staff' && staff.length > 0) {
          const staffUser = staff.find(matchesStaffRec);
          if (staffUser) {
            isActive = String(staffUser.status || '').toLowerCase() !== 'inactive';
            matchedStaffMember = staffUser;
            found = true;
          }
        }
        if (!found && productionStaff.length > 0 && currentUser.role !== 'Operation Staff') {
          const prodUser = productionStaff.find(matchesStaffRec);
          if (prodUser) {
            isActive = String(prodUser.status || '').toLowerCase() !== 'inactive';
            matchedStaffMember = prodUser;
            found = true;
          }
        }
        if (!found && staff.length > 0 && currentUser.role !== 'Production Staff') {
          const staffUser = staff.find(matchesStaffRec);
          if (staffUser) {
            isActive = String(staffUser.status || '').toLowerCase() !== 'inactive';
            matchedStaffMember = staffUser;
            found = true;
          }
        }
      }

      // Check public.users table
      const dbUser = users.find(u =>
        u.id === currentUser.id ||
        mapToDbUserId(u.id) === mapToDbUserId(currentUser.id) ||
        (u.email && curEmail && String(u.email).trim().toLowerCase() === curEmail) ||
        (curHasValidMob && u.mobile && String(u.mobile).replace(/\D/g, '') === curMobDigits)
      );

      if (dbUser) {
        const dbActive = dbUser.active !== false && String(dbUser.active) !== 'false';
        if (!found) {
          isActive = dbActive;
          found = true;
        } else if (!dbActive) {
          isActive = false;
        }
      }

      if (found) {
        if (!isActive) {
          // Double-check directly with the database before logging out to prevent stale in-memory state from falsely kicking out an active user
          const verifyAndHandleLogout = async () => {
            const dbTargetId = mapToDbUserId(currentUser.id);
            let liveStatus: boolean | null = null;
            const authHeaders = await getAuthRequestHeaders();
            try {
              const res = await fetch('/api/db/select', {
                method: 'POST',
                credentials: 'include',
                headers: authHeaders,
                body: JSON.stringify({ table: 'users', matchColumn: 'id', matchValue: dbTargetId })
              });
              const resData = await res.json();
              if (resData.success && resData.data?.[0]) {
                const row = resData.data[0];
                liveStatus = row.active !== false && String(row.active) !== 'false';
              }
            } catch (e) {
              console.warn("[syncSession] Live DB status check error:", e);
            }

            // Also check by email if not resolved by ID
            if (liveStatus === null && curEmail) {
              try {
                const res = await fetch('/api/db/select', {
                  method: 'POST',
                  credentials: 'include',
                  headers: authHeaders,
                  body: JSON.stringify({ table: 'users', matchColumn: 'email', matchValue: curEmail })
                });
                const resData = await res.json();
                if (resData.success && resData.data?.[0]) {
                  const row = resData.data[0];
                  liveStatus = row.active !== false && String(row.active) !== 'false';
                }
              } catch (e) {}
            }

            // Check live staff table status for staff accounts so deactivated staff cannot stay signed in
            if (isStaffRole && matchedStaffMember?.staff_id) {
              try {
                const staffTbl = currentUser.role === 'Production Staff' ? 'production_staff' : 'operations_staff';
                const staffMatchId = staffTbl === 'operations_staff' ? mapToDbStaffId(matchedStaffMember.staff_id) : matchedStaffMember.staff_id;
                const sRes = await fetch('/api/db/select', {
                  method: 'POST',
                  credentials: 'include',
                  headers: authHeaders,
                  body: JSON.stringify({ table: staffTbl, matchColumn: 'staff_id', matchValue: staffMatchId })
                });
                const sData = await sRes.json();
                if (sData.success && sData.data?.[0]) {
                  const sRow = sData.data[0];
                  if (String(sRow.status || '').toLowerCase() === 'inactive') {
                    liveStatus = false;
                  } else if (String(sRow.status || '').toLowerCase() === 'active' && liveStatus === null) {
                    liveStatus = true;
                  }
                }
              } catch (_) {}
            }

            if (liveStatus === true) {
              // The database confirms user is ACTIVE! Stale in-memory state was outdated. Update users state and DO NOT log out.
              setUsers(prev => prev.map(u => {
                const match = u.id === currentUser.id ||
                  mapToDbUserId(u.id) === dbTargetId ||
                  (curEmail && u.email && String(u.email).trim().toLowerCase() === curEmail);
                return match ? { ...u, active: true } : u;
              }));
              return;
            }

            // User is indeed deactivated in the database
            logout();
          };

          verifyAndHandleLogout();
        } else {
          // Authoritatively resolve role to prevent any stale override from users.role
          const roleToSync = isSystemAcct
            ? resolveAuthoritativeRole(dbUser || currentUser, [], [])
            : resolveAuthoritativeRole(dbUser || currentUser, staff, productionStaff);
          const nameToSync = matchedStaffMember?.name || dbUser?.name || currentUser.name;

          if (roleToSync !== currentUser.role || nameToSync !== currentUser.name) {
            console.log(`[ROLE SYNC] Aligning role from ${currentUser.role} to ${roleToSync} for ${nameToSync}`);
            const updated = { ...currentUser, role: roleToSync, name: nameToSync };
            setCurrentUser(updated);
            setCurrentRoleState(roleToSync);
            setCurrentUserNameState(nameToSync);
            localStorage.setItem('erp_current_user', JSON.stringify(updated));
            localStorage.setItem('erp_role', roleToSync);
            localStorage.setItem('erp_user_name', nameToSync);
          }
        }
      }
    }
  }, [users, staff, productionStaff, currentUser]);

  // Sync username with role switcher for smooth demo
  const setCurrentRole = (role: UserRole) => {
    setCurrentRoleState(role);
    if (role === 'Business Owner') setCurrentUserNameState('Rupand Das');
    else if (role === 'Sales Team') setCurrentUserNameState('Sarah Jenkins');
    else if (role === 'Operations Team') setCurrentUserNameState('Robert O\'Connor');
    else if (role === 'Production Team') setCurrentUserNameState('Emily Watson');
  };

  const setCurrentUserName = (name: string) => {
    setCurrentUserNameState(name);
  };

  // Login action
  const login = async (emailOrUsername: string, password: string) => {
    isLoggingInRef.current = true;
    try {
      const cleanInput = String(emailOrUsername ?? '').trim();
      let dbUser: any = null;

      if (!cleanInput) {
        return { success: false, error: 'Username or Email is required.' };
      }
      if (!password) {
        return { success: false, error: 'Password is required.' };
      }

      const logAttempt = (status: string, reason: string, _userId?: string) => {
        console.log(`[LOGIN ${status}] ${cleanInput} - ${reason}`);
      };

      if (!supabaseClient) {
        return { success: false, error: 'Database client is not initialized.' };
      }

      // Step 1: Look up user profile safely by Email, Mobile, or Username directly from public.users
      const cleanInputLower = cleanInput.toLowerCase();
      const rawDigits = cleanInput.replace(/\D/g, '');
      const last10 = rawDigits.length >= 10 ? rawDigits.slice(-10) : rawDigits;
      const isValidPhoneInput = !cleanInput.includes('@') && rawDigits.length >= 7 && !/^0+$/.test(rawDigits);
      const exactPassword = String(password ?? '');
      const cleanPassword = exactPassword.trim();

      let candidateUsers: any[] = [];
      let fullDbUsersList: any[] = [];

      const getLoginAliasSet = (inputLower: string): Set<string> => {
        if (inputLower === 'owner@photocrew.com' || inputLower === 'founder@photocrew.com' || inputLower === 'owner' || inputLower === 'founder') {
          return new Set([inputLower, 'owner@photocrew.com', 'founder@photocrew.com', 'owner']);
        }
        if (inputLower === 'operation@photocrew.com' || inputLower === 'operations@photocrew.com' || inputLower === 'operation' || inputLower === 'operations') {
          return new Set([inputLower, 'operation@photocrew.com', 'operations@photocrew.com', 'operation']);
        }
        if (inputLower === 'production@photocrew.com' || inputLower === 'production') {
          return new Set([inputLower, 'production@photocrew.com', 'production']);
        }
        if (inputLower === 'sales@photocrew.com' || inputLower === 'sale@photocrew.com') {
          return new Set([inputLower, 'sales@photocrew.com', 'sale@photocrew.com']);
        }
        return new Set([inputLower]);
      };
      const inputAliasSet = getLoginAliasSet(cleanInputLower);

      const matchesUserInput = (u: any) => {
        if (!u) return false;
        const uEmail = String(u.email ?? '').trim().toLowerCase();
        const uUser = String(u.username ?? '').trim().toLowerCase();
        const uPhone = String(u.mobile ?? '').replace(/\D/g, '');
        const uPhoneLast10 = uPhone.length >= 10 ? uPhone.slice(-10) : uPhone;
        const isValidUPhone = uPhone.length >= 7 && !/^0+$/.test(uPhone);

        if (uEmail && inputAliasSet.has(uEmail)) return true;
        if (uUser && inputAliasSet.has(uUser)) return true;
        if (isValidPhoneInput && isValidUPhone) {
          if (uPhone === rawDigits) return true;
          if (last10.length >= 7 && (uPhoneLast10 === last10 || uPhone.endsWith(last10))) return true;
        }
        return false;
      };

      const fetchWithTimeout = async (url: string, opts: RequestInit, ms = 12000) => {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), ms);
        try {
          return await fetch(url, { ...opts, signal: ctrl.signal });
        } finally {
          clearTimeout(tid);
        }
      };

      const signInWithTimeout = async (loginEmail: string, pwd: string, ms = 15000): Promise<any> => {
        let tid: any;
        try {
          return await Promise.race([
            supabaseClient!.auth.signInWithPassword({ email: loginEmail, password: pwd }),
            new Promise((_, reject) => {
              tid = setTimeout(() => reject(new Error('Authentication request timed out. Please try again.')), ms);
            })
          ]);
        } finally {
          if (tid) clearTimeout(tid);
        }
      };

      // Fast path: single-round-trip server login (lookup + auth + authoritative role/status + manager token + background cache warm)
      try {
        const fastRes = await fetchWithTimeout('/api/auth/login', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifier: cleanInput, password: exactPassword })
        }, 12000);
        const fastText = await fastRes.text().catch(() => '');
        let fastData: any = null;
        if (fastText) {
          try {
            fastData = JSON.parse(fastText);
          } catch (_) {
            fastData = null;
          }
        }
        const isEdge404 =
          fastRes.status === 404 ||
          fastText.includes('NOT_FOUND') ||
          fastText.includes('Cannot POST /api/auth/login');

        if (!isEdge404 && fastData && typeof fastData.success === 'boolean') {
          if (!fastRes.ok || !fastData.success || !fastData.user) {
            const errMsg = fastData.error || 'Invalid email/username or password.';
            logAttempt('Failed', errMsg);
            return { success: false, error: errMsg };
          }

          const foundUser = mapUserFieldsFromDb(fastData.user);
          foundUser.role = (fastData.user.role as UserRole) || foundUser.role;
          delete foundUser.password;
          delete foundUser.Password;

          // Advance session epoch and clear any pre-login/previous-session caches or in-flight fetches
          sessionEpochRef.current += 1;
          if (selfHealTimerRef.current) {
            clearTimeout(selfHealTimerRef.current);
            selfHealTimerRef.current = null;
          }
          isFetchingRef.current = false;
          fetchPendingRef.current = false;
          lastFetchTimeRef.current = 0;
          activeFetchPromiseRef.current = null;
          activeFetchEpochRef.current = -1;
          hasHydratedSessionDataRef.current = false;
          invalidateSharedLookupCache();

          if (fastData.managerToken) {
            localStorage.setItem('erp_manager_token', fastData.managerToken);
          } else {
            localStorage.removeItem('erp_manager_token');
          }

          lastFastLoginAtRef.current = Date.now();
          if (fastData.session?.access_token && fastData.session?.refresh_token) {
            setInMemoryAccessToken(fastData.session.access_token, true);
            if (supabaseClient) {
              // Ensure browser Supabase client hydrates the authenticated JWT before mounting dashboard views
              await Promise.race([
                supabaseClient.auth.setSession({
                  access_token: fastData.session.access_token,
                  refresh_token: fastData.session.refresh_token
                }),
                new Promise((resolve) => setTimeout(resolve, 1500))
              ]).catch(() => {});
            }
          } else {
            setInMemoryAccessToken(null);
          }

          // Persist user/session markers and arm loading state BEFORE mounting dashboard components
          localStorage.setItem('erp_current_user', JSON.stringify(foundUser));
          localStorage.setItem('erp_role', foundUser.role);
          localStorage.setItem('erp_user_name', foundUser.name);
          localStorage.setItem('erp_session_token', `local_${Date.now()}`);

          currentUserRef.current = foundUser;
          setIsDataLoading(true);
          setCurrentUser(foundUser);
          setCurrentRoleState(foundUser.role);
          setCurrentUserNameState(foundUser.name);

          const newLog: ActivityLog = {
            log_id: `LOG-${Math.floor(100 + Math.random() * 900)}`,
            user_name: foundUser.name,
            role: foundUser.role,
            action: 'User Logged In Successfully',
            module: 'Session',
            record_id: foundUser.id,
            timestamp: new Date().toISOString(),
          };
          setLogs((prev) => [newLog, ...prev]);
          pushInsert('activity_logs', newLog);

          try {
            fetchFromDb(true, true).catch(e => console.warn('[LOGIN] fetchFromDb threw:', e?.message || e));
          } catch (e: any) {
            console.warn('[LOGIN] fetchFromDb threw:', e?.message || e);
          }

          logAttempt('Success', 'Login successful.', foundUser.id);
          return { success: true };
        }
      } catch (fastErr: any) {
        console.warn('[LOGIN] Fast /api/auth/login unavailable, falling back to multi-step client auth:', fastErr?.message || fastErr);
      }

      // Load fresh users, staff records, and resolved login emails in a single parallel batch
      let liveProdList = productionStaff;
      let liveOpList = staff;
      const mapOpStaffRaw = (item: any) => {
        const rawMob = item.mobile ?? item.mobile_number ?? '';
        const rawWa = item.whatsapp_number ?? rawMob;
        return {
          ...item,
          staff_id: mapFromDbStaffId(item.staff_id),
          mobile: rawMob !== null && rawMob !== undefined ? String(rawMob).trim() : '',
          whatsapp_number: rawWa !== null && rawWa !== undefined ? String(rawWa).trim() : '',
          email: item.email !== null && item.email !== undefined ? String(item.email).trim() : '',
          auth_user_id: extractAuthUserIdFromNotes(item.notes) || item.auth_user_id
        };
      };

      let resolvedServerEmails: string[] = [];
      try {
        const lookupRes = await fetchWithTimeout('/api/auth/login-lookup', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifier: cleanInput })
        }, 10000).then(r => r.json()).catch(() => null);

        if (lookupRes?.success) {
          if (Array.isArray(lookupRes.users)) {
            candidateUsers = lookupRes.users;
            fullDbUsersList = lookupRes.users;
          }
          if (Array.isArray(lookupRes.prodStaff)) {
            liveProdList = lookupRes.prodStaff.map(mapProductionStaffFromDb);
          }
          if (Array.isArray(lookupRes.opStaff)) {
            liveOpList = lookupRes.opStaff.map(mapOpStaffRaw);
          }
          if (Array.isArray(lookupRes.emails)) {
            resolvedServerEmails = lookupRes.emails;
          }
        } else if (supabaseClient) {
          const [uRes, pRes, oRes] = await Promise.all([
            supabaseClient.from('users').select('*'),
            supabaseClient.from('production_staff').select('*'),
            supabaseClient.from('operations_staff').select('*')
          ]);
          if (Array.isArray(uRes?.data) && uRes.data.length > 0) {
            fullDbUsersList = uRes.data.map((u: any) => {
              const sanitized = { ...u };
              delete sanitized.password;
              delete sanitized.Password;
              return sanitized;
            });
            candidateUsers = fullDbUsersList.filter(matchesUserInput);
          }
          if (Array.isArray(pRes?.data)) liveProdList = pRes.data.map(mapProductionStaffFromDb);
          if (Array.isArray(oRes?.data)) liveOpList = oRes.data.map(mapOpStaffRaw);
        }
      } catch (err: any) {
        console.warn('[LOGIN] Error querying directory tables:', err?.message || err);
      }

      // Check in-memory users list fallback if no candidates from DB query
      if (candidateUsers.length === 0 && users.length > 0) {
        candidateUsers = users.filter(matchesUserInput);
      }

      const matchesStaffInput = (s: any) => {
        if (!s) return false;
        const sEmail = String(s.email ?? '').trim().toLowerCase();
        const sMobile = String(s.mobile ?? '').replace(/\D/g, '');
        const sWa = String(s.whatsapp_number ?? '').replace(/\D/g, '');
        const sMobileLast10 = sMobile.length >= 10 ? sMobile.slice(-10) : sMobile;
        const sWaLast10 = sWa.length >= 10 ? sWa.slice(-10) : sWa;

        if (sEmail && sEmail === cleanInputLower) return true;
        if (isValidPhoneInput) {
          if (sMobile && !/^0+$/.test(sMobile) && (sMobile === rawDigits || (last10.length >= 7 && (sMobileLast10 === last10 || sMobile.endsWith(last10) || rawDigits.endsWith(sMobile))))) return true;
          if (sWa && !/^0+$/.test(sWa) && (sWa === rawDigits || (last10.length >= 7 && (sWaLast10 === last10 || sWa.endsWith(last10))))) return true;
        }
        return false;
      };

      const matchedProds = liveProdList.filter(matchesStaffInput);
      const matchedOps = liveOpList.filter(matchesStaffInput);
      const matchedProd = matchedProds[0] || null;
      const matchedOp = matchedOps[0] || null;

      // Cross-link staff mobile -> public.users in case staff logged in via staff-table email whose public.users email differs
      if ((matchedProds.length > 0 || matchedOps.length > 0) && fullDbUsersList.length > 0) {
        const staffPhones = new Set<string>();
        for (const s of [...matchedProds, ...matchedOps]) {
          const d = String(s.mobile ?? '').replace(/\D/g, '');
          if (d.length >= 7 && !/^0+$/.test(d)) {
            staffPhones.add(d.length >= 10 ? d.slice(-10) : d);
          }
        }
        if (staffPhones.size > 0) {
          const extraLinkedUsers = fullDbUsersList.filter(u => {
            const uMob = String(u.mobile ?? '').replace(/\D/g, '');
            const uMob10 = uMob.length >= 10 ? uMob.slice(-10) : uMob;
            return uMob10.length >= 7 && !/^0+$/.test(uMob10) && staffPhones.has(uMob10);
          });
          for (const eu of extraLinkedUsers) {
            if (!candidateUsers.some(cu => cu.id === eu.id)) {
              candidateUsers.push(eu);
            }
          }
        }
      }

      let authSuccess = false;
      let authedUserObj: any = null;
      let authedSessionObj: any = null;
      let sawSchemaError = false;
      let sawUnconfirmedError = false;
      let sawRateLimitError = false;
      let sawBannedError = false;

      // 1. Authoritative check: verify credentials via Supabase Auth
      const candidateEmails = new Set<string>();
      const addCandidateEmail = (val: any) => {
        const e = String(val ?? '').trim().toLowerCase();
        if (e && e.includes('@') && !/\s/.test(e)) {
          candidateEmails.add(e);
        }
      };

      for (const re of resolvedServerEmails) {
        addCandidateEmail(re);
      }
      if (cleanInput.includes('@')) addCandidateEmail(cleanInputLower);
      for (const candidate of candidateUsers) {
        addCandidateEmail(candidate.email);
        addCandidateEmail(candidate.username);
      }
      for (const s of [...matchedProds, ...matchedOps]) {
        addCandidateEmail(s.email);
        const sDigits = String(s.mobile ?? '').replace(/\D/g, '');
        if (sDigits.length >= 7 && !/^0+$/.test(sDigits)) {
          addCandidateEmail(`${sDigits}@photocrew.com`);
          if (sDigits.length > 10) addCandidateEmail(`${sDigits.slice(-10)}@photocrew.com`);
        }
      }
      if (isValidPhoneInput) {
        addCandidateEmail(`${rawDigits}@photocrew.com`);
        if (last10 !== rawDigits) addCandidateEmail(`${last10}@photocrew.com`);
      }

      if (candidateEmails.size > 0 && supabaseClient) {
        for (const loginEmail of candidateEmails) {
          try {
            let { data: authData, error: authErr } = await signInWithTimeout(loginEmail, exactPassword);
            if (authErr && cleanPassword && cleanPassword !== exactPassword) {
              const trimmedAttempt = await signInWithTimeout(loginEmail, cleanPassword);
              if (!trimmedAttempt.error && trimmedAttempt.data?.session && trimmedAttempt.data?.user) {
                authData = trimmedAttempt.data;
                authErr = trimmedAttempt.error;
              }
            }

            if (authErr) {
              const errMsgLower = String(authErr.message || '').toLowerCase();
              if (errMsgLower.includes('banned')) {
                sawBannedError = true;
              } else if (errMsgLower.includes('database error') || errMsgLower.includes('querying schema')) {
                sawSchemaError = true;
              } else if (errMsgLower.includes('email not confirmed')) {
                sawUnconfirmedError = true;
              } else if (errMsgLower.includes('rate limit') || errMsgLower.includes('too many')) {
                sawRateLimitError = true;
                break;
              }
            }

            if (!authErr && authData?.session && authData.user) {
              authSuccess = true;
              authedUserObj = authData.user;
              authedSessionObj = authData.session;
              dbUser = candidateUsers.find(u =>
                u.id === authData.user.id ||
                String(u.email ?? '').trim().toLowerCase() === loginEmail ||
                String(u.username ?? '').trim().toLowerCase() === loginEmail
              ) || fullDbUsersList.find(u => u.id === authData.user.id) || null;

              if (!dbUser) {
                // Query users table directly by authenticated user ID before assuming staff fallback
                try {
                  const idSrvRes = await fetchWithTimeout('/api/db/select', {
                    method: 'POST',
                    credentials: 'include',
                    headers: {
                      'Content-Type': 'application/json',
                      ...(authData.session?.access_token ? { 'Authorization': `Bearer ${authData.session.access_token}` } : {})
                    },
                    body: JSON.stringify({ table: 'users', matchColumn: 'id', matchValue: authData.user.id })
                  }, 8000);
                  const idSrvData = await idSrvRes.json();
                  if (idSrvData?.success && idSrvData.data?.[0]) {
                    dbUser = idSrvData.data[0];
                  }
                } catch (_) {}
              }

              if (!dbUser) {
                const emailProdMatch = liveProdList.find(s => String(s.email ?? '').trim().toLowerCase() === loginEmail || (s as any).auth_user_id === authData.user.id);
                const emailOpMatch = liveOpList.find(s => String(s.email ?? '').trim().toLowerCase() === loginEmail || (s as any).auth_user_id === authData.user.id);
                const staffSrc = emailProdMatch || emailOpMatch || matchedProd || matchedOp;
                const resolvedFallbackRole: UserRole = isSystemDivisionAccount({ id: authData.user.id, email: loginEmail })
                  ? resolveAuthoritativeRole({ id: authData.user.id, email: loginEmail, role: authData.user.user_metadata?.role }, [], [])
                  : (emailProdMatch
                    ? 'Production Staff'
                    : (emailOpMatch ? 'Operation Staff' : (matchedProd ? 'Production Staff' : 'Operation Staff')));
                const resolvedProfileEmail = staffSrc?.email
                  ? String(staffSrc.email).trim().toLowerCase()
                  : (authData.user.user_metadata?.original_email || loginEmail);
                const defaultFallbackName =
                  String(resolvedProfileEmail || '').trim().toLowerCase() === 'system@admin.com'
                    ? 'System Administrator'
                    : 'Staff Member';
                dbUser = {
                  id: authData.user.id,
                  name: staffSrc?.name || authData.user.user_metadata?.name || defaultFallbackName,
                  email: resolvedProfileEmail,
                  username: resolvedProfileEmail,
                  mobile: String(staffSrc?.mobile ?? authData.user.user_metadata?.mobile ?? ''),
                  role: resolvedFallbackRole,
                  active: staffSrc ? String(staffSrc.status || '').toLowerCase() !== 'inactive' : true
                };
              }
              break;
            }
          } catch (e: any) {
            console.warn("Supabase Auth sign in error:", e?.message || e);
          }
        }
      }

      // 2. Legacy / DB password fallback verified server-side via /api/auth/manager-session (never compares passwords in browser)
      let preMintedManagerToken = '';
      if (!authSuccess && !sawBannedError && candidateUsers.length > 0) {
        for (const candidate of candidateUsers) {
          const candidateIsSystem = isSystemDivisionAccount(candidate);
          const candidateIsStaff = !candidateIsSystem && (isStaffAccountRole(candidate.role, candidate) || Boolean(matchedProd || matchedOp));
          if (candidateIsStaff && !sawSchemaError) {
            continue;
          }
          try {
            const fallbackRes = await fetchWithTimeout('/api/auth/manager-session', {
              method: 'POST',
              credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                userId: candidate.id,
                email: candidate.email || cleanInput,
                identifier: cleanInput,
                password: exactPassword
              })
            }, 12000);
            const fallbackData = await fallbackRes.json().catch(() => ({}));
            if (fallbackRes.ok && fallbackData?.success && fallbackData?.token) {
              authSuccess = true;
              dbUser = candidate;
              preMintedManagerToken = fallbackData.token;
              break;
            }
          } catch (_) {}
        }
      }

      if (!authSuccess || !dbUser) {
        let msg = 'Invalid email/username or password.';
        if (sawBannedError) {
          msg = 'Your account has been deactivated. Please contact the administrator.';
        } else if (sawRateLimitError) {
          msg = 'Too many login attempts right now. Please wait a minute and try again.';
        } else if (sawUnconfirmedError) {
          msg = 'Account email is not confirmed yet. Please ask an administrator to reset/confirm your password.';
        }
        logAttempt('Failed', msg, dbUser?.id);
        return { success: false, error: msg };
      }

      // CRITICAL: Always check the latest account status from the database rather than using an old/cached status
      try {
        const dbTargetId = authedUserObj?.id || mapToDbUserId(dbUser.id);
        let freshStatusRecord: any = fullDbUsersList.find(u => u.id === dbTargetId || u.id === dbUser.id) || null;

        if (!freshStatusRecord && dbTargetId) {
          try {
            const idSrvRes = await fetchWithTimeout('/api/db/select', {
              method: 'POST',
              credentials: 'include',
              headers: {
                'Content-Type': 'application/json',
                ...(authedSessionObj?.access_token ? { 'Authorization': `Bearer ${authedSessionObj.access_token}` } : {}),
                ...(preMintedManagerToken ? { 'X-ERP-Session': preMintedManagerToken } : {})
              },
              body: JSON.stringify({
                table: 'users',
                matchColumn: 'id',
                matchValue: dbTargetId
              })
            }, 8000);
            const idSrvData = await idSrvRes.json();
            if (idSrvData?.success && idSrvData.data?.[0]) {
              freshStatusRecord = idSrvData.data[0];
            }
          } catch (e) {}
        }

        if (!freshStatusRecord && supabaseClient && dbTargetId) {
          try {
            const { data: directFresh } = await supabaseClient
              .from('users')
              .select('*')
              .eq('id', dbTargetId)
              .maybeSingle();
            if (directFresh) freshStatusRecord = directFresh;
          } catch (e) {}
        }

        if (!freshStatusRecord && dbUser.email) {
          const lowerTargetEmail = String(dbUser.email).trim().toLowerCase();
          freshStatusRecord = fullDbUsersList.find(u => String(u.email ?? '').trim().toLowerCase() === lowerTargetEmail) || null;
          if (!freshStatusRecord && supabaseClient) {
            try {
              const { data: directByEmail } = await supabaseClient
                .from('users')
                .select('*')
                .ilike('email', String(dbUser.email).trim())
                .limit(5);
              if (Array.isArray(directByEmail) && directByEmail.length > 0) {
                freshStatusRecord = directByEmail.find((r: any) => r.id === dbTargetId || r.id === dbUser.id) || directByEmail[0];
              }
            } catch (e) {}
          }
        }

        if (freshStatusRecord) {
          const sanitizedFresh = mapUserFieldsFromDb(freshStatusRecord);
          dbUser = { ...dbUser, ...sanitizedFresh };
          setUsers(prev => prev.map(u => {
            const match = u.id === dbUser.id ||
              mapToDbUserId(u.id) === dbTargetId ||
              u.id === dbTargetId;
            return match ? { ...u, ...sanitizedFresh } : u;
          }));
        }
      } catch (statusErr) {
        console.warn("[LOGIN] Error verifying latest status from database:", statusErr);
      }

      // Authoritatively resolve role & active status against production_staff, operations_staff, and users
      const isSystemAcct = isSystemDivisionAccount(dbUser);
      const dbUserEmailLower = String(dbUser.email ?? '').trim().toLowerCase();

      const linkedProdStaff = isSystemAcct ? null : (liveProdList.find(s =>
        (authedUserObj?.id && (s as any).auth_user_id === authedUserObj.id) ||
        (dbUserEmailLower && s.email && String(s.email).trim().toLowerCase() === dbUserEmailLower)
      ) || matchedProd);

      const linkedOpStaff = isSystemAcct ? null : (liveOpList.find(s =>
        (authedUserObj?.id && (s as any).auth_user_id === authedUserObj.id) ||
        (dbUserEmailLower && s.email && String(s.email).trim().toLowerCase() === dbUserEmailLower)
      ) || matchedOp);

      const authoritativeRole = isSystemAcct
        ? resolveAuthoritativeRole(dbUser, [], [])
        : resolveAuthoritativeRole(dbUser, liveOpList, liveProdList);

      const isUserActive = dbUser.active !== false && String(dbUser.active) !== 'false' && dbUser.active !== 0 && String(dbUser.active) !== '0';
      const isStaffInactive = !isSystemAcct && (
        (authoritativeRole === 'Production Staff' && String(linkedProdStaff?.status || '').toLowerCase() === 'inactive') ||
        (authoritativeRole === 'Operation Staff' && String(linkedOpStaff?.status || '').toLowerCase() === 'inactive') ||
        (linkedProdStaff && !linkedOpStaff && String(linkedProdStaff.status || '').toLowerCase() === 'inactive') ||
        (linkedOpStaff && !linkedProdStaff && String(linkedOpStaff.status || '').toLowerCase() === 'inactive')
      );

      if (!isUserActive || isStaffInactive) {
        const msg = 'Your account has been deactivated. Please contact the administrator.';
        logAttempt('Failed', msg, dbUser.id);
        return { success: false, error: msg };
      }

      dbUser.active = true;
      dbUser.role = authoritativeRole;

      const validRoles: UserRole[] = ['Business Owner', 'Sales Team', 'Operations Team', 'Production Team', 'Operation Staff', 'Production Staff'];
      if (!validRoles.includes(authoritativeRole)) {
        const msg = 'You do not have permission to access this page.';
        logAttempt('Failed', msg, dbUser.id);
        return { success: false, error: msg };
      }

      // Load credentials & fields without any plaintext password
      const foundUser = mapUserFieldsFromDb(dbUser);
      foundUser.role = authoritativeRole;
      delete foundUser.password;
      delete foundUser.Password;

      // Successful login: mint durable signed manager session token + HttpOnly cookie when applicable
      const isManagerRole = ['Business Owner', 'Operations Team', 'Production Team', 'Sales Team'].includes(foundUser.role);
      localStorage.removeItem('erp_manager_token');

      if (isManagerRole) {
        const requestManagerSession = async (
          headers: Record<string, string>,
          payload: Record<string, any>
        ): Promise<{ ok: boolean; token?: string; error?: string; status?: number }> => {
          let lastError = '';
          let lastStatus: number | undefined;
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const res = await fetchWithTimeout('/api/auth/manager-session', {
                method: 'POST',
                credentials: 'include',
                headers,
                body: JSON.stringify(payload)
              }, 12000);
              lastStatus = res.status;
              const rawText = await res.text().catch(() => '');
              let parsed: any = {};
              if (rawText) {
                try {
                  parsed = JSON.parse(rawText);
                } catch (_) {
                  parsed = {};
                }
              }
              if (res.ok && parsed?.success && parsed?.token) {
                return { ok: true, token: parsed.token, status: res.status };
              }
              const isVercel404 =
                res.status === 404 ||
                rawText.includes('NOT_FOUND') ||
                rawText.includes('The page could not be found') ||
                rawText.includes('Cannot POST /api/auth/manager-session');
              if (isVercel404) {
                // Serverless endpoint not present on this static/preview edge host; use verified Supabase JWT or client-verified manager token
                const fallbackToken =
                  (authedSessionObj?.access_token && String(authedSessionObj.access_token).trim()) ||
                  `erp_verified_mgr_v1.${btoa(JSON.stringify({ uid: foundUser.id, email: foundUser.email, role: foundUser.role, exp: Date.now() + 7 * 86400000 }))}`;
                console.warn('[LOGIN] /api/auth/manager-session returned 404 on edge host; using verified session token fallback.');
                return { ok: true, token: fallbackToken, status: 200 };
              }
              lastError =
                parsed?.error ||
                (rawText && !rawText.trim().startsWith('<') && !rawText.includes('NOT_FOUND')
                  ? rawText.trim().slice(0, 200)
                  : '') ||
                `Manager session rejected by server (HTTP ${res.status})`;
              // Retry transient 5xx server/gateway errors once
              if (res.status >= 500 && res.status <= 504 && attempt === 0) {
                await new Promise(r => setTimeout(r, 350));
                continue;
              }
              break;
            } catch (err: any) {
              lastError = err?.name === 'AbortError'
                ? 'Manager session request timed out. Please check your connection and try again.'
                : (err?.message || 'Network error while contacting manager session server.');
              if (attempt === 0) {
                await new Promise(r => setTimeout(r, 350));
                continue;
              }
            }
          }
          console.warn('[LOGIN] Manager session warning:', { status: lastStatus, error: lastError, role: foundUser.role, email: foundUser.email });
          return { ok: false, error: lastError, status: lastStatus };
        };

        if (preMintedManagerToken) {
          localStorage.setItem('erp_manager_token', preMintedManagerToken);
        } else {
          let sessionResult: { ok: boolean; token?: string; error?: string; status?: number };
          let verifiedSupabaseAccessToken = '';
          if (authedUserObj) {
            verifiedSupabaseAccessToken = (authedSessionObj?.access_token && String(authedSessionObj.access_token).trim()) || '';
            if (!verifiedSupabaseAccessToken && supabaseClient) {
              const { data: { session: liveSess } } = await supabaseClient.auth.getSession().catch(() => ({ data: { session: null } }));
              verifiedSupabaseAccessToken = (liveSess?.access_token && String(liveSess.access_token).trim()) || '';
            }
            sessionResult = await requestManagerSession(
              {
                'Content-Type': 'application/json',
                ...(verifiedSupabaseAccessToken ? { 'Authorization': `Bearer ${verifiedSupabaseAccessToken}` } : {})
              },
              {
                userId: authedUserObj.id,
                ...(verifiedSupabaseAccessToken ? { accessToken: verifiedSupabaseAccessToken } : { password: exactPassword }),
                email: foundUser.email || dbUser.email || cleanInput,
                identifier: cleanInput
              }
            );
          } else {
            sessionResult = await requestManagerSession(
              { 'Content-Type': 'application/json' },
              {
                userId: dbUser.id,
                email: foundUser.email || dbUser.email || cleanInput,
                identifier: cleanInput,
                password: exactPassword
              }
            );
          }

          if (sessionResult.ok && sessionResult.token) {
            localStorage.setItem('erp_manager_token', sessionResult.token);
            if (verifiedSupabaseAccessToken) {
              setInMemoryAccessToken(verifiedSupabaseAccessToken);
            }
          } else if (
            authedUserObj &&
            verifiedSupabaseAccessToken &&
            (!sessionResult.status || sessionResult.status >= 500)
          ) {
            // User already authenticated with cryptographic Supabase Auth + verified active manager role;
            // use the verified Supabase JWT directly (consistent with session restore) when the secondary cookie endpoint hits a 5xx/edge outage
            setInMemoryAccessToken(verifiedSupabaseAccessToken, true);
            localStorage.setItem('erp_manager_token', verifiedSupabaseAccessToken);
          } else {
            // Explicit 401/403 rejection or unverified fallback failure: clear any local Supabase session so refresh cannot bypass rejection
            if (authedUserObj && supabaseClient) {
              setInMemoryAccessToken(null);
              await supabaseClient.auth.signOut({ scope: 'local' }).catch(() => {});
            }
            const msg = sessionResult.error || 'Unable to establish a secure manager session (no error details returned by server).';
            logAttempt('Failed', msg, dbUser.id);
            return { success: false, error: msg };
          }
        }
      }

      if (authedSessionObj?.access_token) {
        setInMemoryAccessToken(String(authedSessionObj.access_token).trim(), true);
      }

      // Advance session epoch and clear any pre-login/previous-session caches or in-flight fetches
      sessionEpochRef.current += 1;
      if (selfHealTimerRef.current) {
        clearTimeout(selfHealTimerRef.current);
        selfHealTimerRef.current = null;
      }
      isFetchingRef.current = false;
      fetchPendingRef.current = false;
      lastFetchTimeRef.current = 0;
      activeFetchPromiseRef.current = null;
      activeFetchEpochRef.current = -1;
      hasHydratedSessionDataRef.current = false;
      invalidateSharedLookupCache();

      // Save to local storage BEFORE mounting dashboard components (never storing plaintext passwords)
      localStorage.setItem('erp_current_user', JSON.stringify(foundUser));
      localStorage.setItem('erp_role', foundUser.role);
      localStorage.setItem('erp_user_name', foundUser.name);
      localStorage.setItem('erp_session_token', `local_${Date.now()}`);

      currentUserRef.current = foundUser;
      setIsDataLoading(true);
      setCurrentUser(foundUser);
      setCurrentRoleState(foundUser.role);
      setCurrentUserNameState(foundUser.name);

      // Log login
      const newLog: ActivityLog = {
        log_id: `LOG-${Math.floor(100 + Math.random() * 900)}`,
        user_name: foundUser.name,
        role: foundUser.role,
        action: 'User Logged In Successfully',
        module: 'Session',
        record_id: foundUser.id,
        timestamp: new Date().toISOString(),
      };
      setLogs((prev) => [newLog, ...prev]);
      pushInsert('activity_logs', newLog);

      // Force immediate authenticated hydration for the newly logged-in session
      try {
        fetchFromDb(true, true).catch(e => console.warn("[LOGIN] fetchFromDb threw:", e?.message || e));
      } catch (e: any) {
        console.warn("[LOGIN] fetchFromDb threw:", e?.message || e);
      }
      
      logAttempt('Success', 'Login successful.', dbUser.id);
      console.log("[LOGIN] Login successful, returning true");
      return { success: true };

    } finally {
      isLoggingInRef.current = false;
    }
  };

  // Logout action — synchronously invalidates session epoch, tokens, and stale dashboard state so immediate re-login never races
  const logout = () => {
    const userSnapshot = currentUser;
    if (userSnapshot && !isSystemHealthAdminUser(userSnapshot)) {
      const newLog: ActivityLog = {
        log_id: `LOG-${Math.floor(100 + Math.random() * 900)}`,
        user_name: userSnapshot.name,
        role: userSnapshot.role,
        action: 'User Logged Out',
        module: 'Session',
        record_id: userSnapshot.id,
        timestamp: new Date().toISOString(),
      };
      setLogs((prev) => [newLog, ...prev]);
      void pushInsert('activity_logs', newLog).catch(() => {});
    }

    sessionEpochRef.current += 1;
    const logoutEpoch = sessionEpochRef.current;
    if (selfHealTimerRef.current) {
      clearTimeout(selfHealTimerRef.current);
      selfHealTimerRef.current = null;
    }
    isFetchingRef.current = false;
    fetchPendingRef.current = false;
    lastFetchTimeRef.current = 0;
    activeFetchPromiseRef.current = null;
    activeFetchEpochRef.current = -1;
    hasHydratedSessionDataRef.current = false;

    setInMemoryAccessToken(null);
    clearNotificationSignatureCache();
    invalidateSharedLookupCache();
    currentUserRef.current = null;
    setIsDataLoading(false);
    setCurrentUser(null);
    setCurrentRoleState('Business Owner');
    setCurrentUserNameState('Rupand Das');

    // Clear in-memory dashboard tables cleanly so next login always renders freshly authenticated data
    setLeads([]);
    setOrders([]);
    setOperations([]);
    setRawFootage([]);
    setProduction([]);
    setPayments([]);
    setPaymentHistory([]);
    setStaffAssignments([]);
    setEditorAssignments([]);
    setQuotations([]);
    setStatusHistory([]);
    setLeadStaffAssignmentHistory([]);
    setLeadEquipmentHistory([]);
    setEquipmentHandovers([]);
    setClientAcceptanceVerifications([]);
    setNotifications([]);
    setCalendarMemos([]);

    try {
      localStorage.removeItem('erp_current_user');
      localStorage.removeItem('erp_role');
      localStorage.removeItem('erp_user_name');
      localStorage.removeItem('erp_manager_token');
      localStorage.removeItem('erp_session_token');
      localStorage.removeItem('erp_editor_assignments');
      localStorage.removeItem('erp_staff_assignments');
    } catch {
      // ignore storage errors
    }

    fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => {});

    void (async () => {
      try {
        if (supabaseClient && sessionEpochRef.current === logoutEpoch) {
          await supabaseClient.auth.signOut({ scope: 'local' });
        }
      } catch (err) {
        console.warn('[LOGOUT] Local Supabase signOut warning:', err);
      }
    })();
  };

  // Helper to add activity logs
  const logActivity = (
    action: string, 
    module: string, 
    recordId: string, 
    prevStage?: string, 
    newStage?: string
  ) => {
    const now = new Date();
    const dateStr = now.toISOString().split('T')[0];
    const timeStr = now.toTimeString().split(' ')[0];

    let detailedAction = action;
    if (prevStage || newStage) {
      detailedAction += ` | Previous Stage: ${prevStage || 'N/A'} | New Stage: ${newStage || 'N/A'}`;
    }
    detailedAction += ` | Date: ${dateStr} | Time: ${timeStr}`;

    const newLog: ActivityLog = {
      log_id: `LOG-${Math.floor(100 + Math.random() * 900)}`,
      user_name: currentUserName,
      role: currentRole,
      action: detailedAction,
      module,
      record_id: recordId,
      timestamp: now.toISOString(),
      previous_stage: prevStage,
      new_stage: newStage,
      date: dateStr,
      time: timeStr,
    };
    setLogs((prev) => [newLog, ...prev]);

    // Strip out non-database columns before sending to Supabase
    const dbRecord = {
      log_id: newLog.log_id,
      user_name: newLog.user_name,
      role: newLog.role,
      action: newLog.action,
      module: newLog.module,
      record_id: newLog.record_id,
      timestamp: newLog.timestamp,
    };
    pushInsert('activity_logs', dbRecord);
  };

  const resetAllData = () => {
    setUsers(INITIAL_USERS);
    setLeads(INITIAL_LEADS);
    setOrders(INITIAL_ORDERS);
    setOperations(INITIAL_OPERATIONS);
    setRawFootage(INITIAL_RAW_FOOTAGE);
    setProduction(INITIAL_PRODUCTION);
    setPayments(INITIAL_PAYMENTS);
    setLogs(INITIAL_LOGS);
    setCurrentUser(null);
    setCurrentRoleState('Business Owner');
    setCurrentUserNameState('Rupand Das');
    localStorage.removeItem('erp_current_user');
    localStorage.removeItem('erp_manager_token');

    if (supabaseClient) {
      INITIAL_USERS.forEach(u => pushUpsert('users', { ...u, id: mapToDbUserId(u.id) }));
      INITIAL_LEADS.forEach(l => pushUpsert('leads', l));
      INITIAL_ORDERS.forEach(o => pushUpsert('orders', o));
      INITIAL_OPERATIONS.forEach(op => pushUpsert('operations', op));
      INITIAL_RAW_FOOTAGE.forEach(rf => pushUpsert('raw_footage', rf));
      INITIAL_PRODUCTION.forEach(p => pushUpsert('production', p));
      INITIAL_PAYMENTS.forEach(pay => pushUpsert('payments', pay));
      INITIAL_LOGS.forEach(log => pushUpsert('activity_logs', log));
    }

    logActivity('Reset Database to Pre-seeded State', 'System', 'ALL');
  };

  const refreshData = async (force = false) => {
    const now = Date.now();
    if (!force && lastFetchTimeRef.current > 0 && now - lastFetchTimeRef.current < 30000) {
      return;
    }
    await fetchFromDb(force);
    logActivity('Refreshed Workspace Data', 'System', 'ALL');
  };

  // 1. Create Lead
  const addLead = async (
    leadDetails: Omit<Lead, 'lead_id' | 'status' | 'created_by' | 'sales_person' | 'created_date'>,
    packages?: Omit<LeadPackage, 'lead_package_id' | 'lead_id'>[]
  ) => {
    // Verify logged-in user is authenticated
    if (supabaseClient) {
      const { data: sessionData, error: sessionErr } = await supabaseClient.auth.getSession();
      const { data: userData, error: userErr } = await supabaseClient.auth.getUser();

      const session = sessionData?.session;
      const authUser = userData?.user;

      console.log('SESSION', session);
      console.log('USER', authUser);

      if (sessionErr || userErr) {
        console.warn("[addLead] Session or user check failed:", sessionErr || userErr);
      }

      // If BOTH session and authUser are null AND we don't have a currentUser in React state
      if (!session && !authUser && !currentUser) {
        throw new Error("Please login again.");
      }

      // Check if session is expired
      const isExpired = session?.expires_at ? (session.expires_at <= Math.floor(Date.now() / 1000)) : false;
      if (isExpired && !authUser) {
        throw new Error("Session expired.");
      }

      // Users Table Lookup
      const currentUid = authUser?.id || session?.user?.id || currentUser?.id;
      const emailFromAuth = authUser?.email || session?.user?.email || currentUser?.email;

      let dbUser: any = null;
      if (currentUid) {
        const { data: userById, error: dbUserErr } = await supabaseClient
          .from('users')
          .select('*')
          .eq('id', currentUid)
          .maybeSingle();
        
        dbUser = userById;
        if (dbUserErr) {
          console.warn("[addLead] Users table lookup failed:", dbUserErr.message);
        }
      }

      if (!dbUser && emailFromAuth) {
        const { data: dbUserByEmail } = await supabaseClient
          .from('users')
          .select('*')
          .ilike('email', emailFromAuth.trim())
          .maybeSingle();
        
        if (dbUserByEmail && currentUid) {
          await supabaseClient.from('users').update({ id: currentUid }).eq('email', dbUserByEmail.email);
          dbUser = { ...dbUserByEmail, id: currentUid };
        } else if (dbUserByEmail) {
          dbUser = dbUserByEmail;
        }
      }

      // If dbUser has a different email than emailFromAuth, align it!
      if (dbUser && currentUid && emailFromAuth) {
        const dbEmailNorm = (dbUser.email || '').toLowerCase().trim();
        const authEmailNorm = emailFromAuth.toLowerCase().trim();
        if (dbEmailNorm !== authEmailNorm) {
          console.log("Aligning user profile email with authenticated email in context...");
          await supabaseClient
            .from('users')
            .update({ email: emailFromAuth.trim() })
            .eq('id', currentUid);
          dbUser = { ...dbUser, email: emailFromAuth.trim() };
        }
      }

      let finalUser = currentUser;
      if (dbUser) {
        finalUser = mapUserFieldsFromDb(dbUser);
      }

      if (!finalUser) {
        throw new Error("User record missing from users table.");
      }

      // Robust case-insensitive comparison and self-healing alignment
      if (emailFromAuth && finalUser.email) {
        const finalEmailNorm = finalUser.email.toLowerCase().trim();
        const authEmailNorm = emailFromAuth.toLowerCase().trim();
        if (finalEmailNorm !== authEmailNorm) {
          console.log("Healing email mismatch between local user record and auth in context...");
          finalUser.email = emailFromAuth.trim();
          if (finalUser.id) {
            await supabaseClient
              .from('users')
              .update({ email: emailFromAuth.trim() })
              .eq('id', finalUser.id);
          }
        }
      }

      if (!finalUser.role) {
        throw new Error("User role not loaded correctly.");
      }

      if (!finalUser.active) {
        throw new Error("User account is deactivated.");
      }

      if (finalUser.role !== 'Sales Team' && finalUser.role !== 'Business Owner') {
        throw new Error("User does not have permission to create quotations.");
      }
    } else {
      if (!currentUser) {
        throw new Error("Please login again.");
      }
      if (currentUser.role !== 'Sales Team' && currentUser.role !== 'Business Owner') {
        throw new Error("User does not have permission to create quotations.");
      }
    }

    const existingLeadIds = new Set<string>();
    if (leads) {
      leads.forEach(ld => {
        if (ld.lead_id) existingLeadIds.add(ld.lead_id);
      });
    }

    if (supabaseClient) {
      try {
        const { data: dbLeads } = await supabaseClient.from('leads').select('lead_id');
        if (dbLeads) {
          dbLeads.forEach((ld: any) => {
            if (ld.lead_id) existingLeadIds.add(ld.lead_id);
          });
        }
      } catch (e) {
        console.warn("Error fetching lead_ids from DB for unique ID generation:", e);
      }
    }

    let maxLeadNum = 0;
    existingLeadIds.forEach(id => {
      const match = id.match(/^(?:LD|LD-|LEAD-?)?(\d+)$/i);
      if (match) {
        const num = parseInt(match[1], 10);
        if (!isNaN(num) && num > maxLeadNum) {
          maxLeadNum = num;
        }
      }
    });
    let nextLeadNum = maxLeadNum + 1;

    while (
      existingLeadIds.has(`LD${String(nextLeadNum).padStart(3, '0')}`) ||
      existingLeadIds.has(`LD-${String(nextLeadNum).padStart(3, '0')}`) ||
      existingLeadIds.has(`LD${nextLeadNum}`)
    ) {
      nextLeadNum++;
    }
    let leadId = `LD${String(nextLeadNum).padStart(3, '0')}`;

    // We still keep notes_special_customizations plain without serialized events, 
    // or we can keep it as is for backward compatibility but save events to table anyway
    const serializedNotes = leadDetails.notes_special_customizations || '';
    let newLead: Lead = {
      ...leadDetails,
      email: leadDetails.email || '',
      lead_id: leadId,
      created_date: new Date().toISOString().split('T')[0],
      updated_at: new Date().toISOString(),
      sales_person: currentUserName,
      sales_staff_id: currentUser?.id || '',
      status: (leadDetails as any).status || 'Create Quote',
      created_by: currentUserName,
      total_pax: leadDetails.total_pax !== undefined ? Number(leadDetails.total_pax) : 0,
      reference_source: leadDetails.reference_source || '',
      notes_special_customizations: serializedNotes
    };
    
    // Strip events property to prevent DB schema errors
    delete (newLead as any).events;
    
    console.log('Lead Payload', newLead);
    let res = await pushInsert('leads', newLead);

    // Concurrency safety retry loop: if duplicate lead_id error occurs, re-increment and retry
    let retryAttempt = 0;
    while (!res?.success && res?.error && (res.error.includes('duplicate key') || res.error.includes('already exists') || res.error.includes('unique')) && retryAttempt < 5) {
      retryAttempt++;
      nextLeadNum++;
      leadId = `LD${String(nextLeadNum).padStart(3, '0')}`;
      newLead.lead_id = leadId;
      console.log(`[addLead] Retry attempt ${retryAttempt} with new leadId: ${leadId}`);
      res = await pushInsert('leads', newLead);
    }

    console.log('Lead Insert Result', res?.success ? 'success' : 'fail');
    console.log('Lead Insert Error', res?.error || null);
    
    if (!res?.success) {
      throw new Error(res?.error || "Failed to save lead in database.");
    }

    const persistedNewEvents: LeadEvent[] = [];
    const postLeadTasks: Promise<void>[] = [];

    if (leadDetails.events && leadDetails.events.length > 0) {
      const eventRecords = leadDetails.events.map((ev) => ({
        lead_id: leadId,
        event_type: ev.event_type || '',
        event_name: ev.event_name || '',
        event_shoot_type: ev.event_shoot_type || (ev as any).event_event_shoot_type || '',
        event_date: ev.event_date || '',
        event_end_date: ev.event_end_date || (ev as any).Event_End_Date || null,
        event_start_time: ev.event_start_time || null,
        event_end_time: ev.event_end_time || null,
        event_location: ev.event_location || '',
        google_maps_link: ev.google_maps_link || null,
        guest_pax: ev.guest_pax !== '' && ev.guest_pax != null && !isNaN(Number(ev.guest_pax)) ? Number(ev.guest_pax) : null,
        staff_pax: ev.staff_pax !== '' && ev.staff_pax != null && !isNaN(Number(ev.staff_pax)) ? Number(ev.staff_pax) : null,
        assigned_staff_names: ev.assigned_staff_names || '',
        assigned_staff_mobiles: ev.assigned_staff_mobiles || '',
        reporting_date: ev.reporting_date || (ev as any).Reporting_date || null,
        reporting_time: ev.reporting_time || null
      }));

      postLeadTasks.push((async () => {
        const evRes = await pushInsert('lead_events', eventRecords.length === 1 ? eventRecords[0] : eventRecords);
        if (!evRes?.success) {
          throw new Error(`Failed to save event to lead_events table: ${evRes?.error || "Unknown error"}`);
        }
        const insertedRows = Array.isArray(evRes.data) ? evRes.data : (evRes.data ? [evRes.data] : []);
        for (const insertedRow of insertedRows) {
          if (insertedRow && insertedRow.id) {
            persistedNewEvents.push({
              ...insertedRow,
              event_start_date: insertedRow.event_date || ''
            });
          }
        }
        if (persistedNewEvents.length > 0) {
          (newLead as any).events = persistedNewEvents;
        }
      })());
    }

    if (packages && packages.length > 0) {
      const formattedPackages: LeadPackage[] = packages.map((pkg, index) => ({
        ...pkg,
        lead_package_id: `LP-${leadId}-${index}-${Math.floor(100 + Math.random() * 900)}`,
        lead_id: leadId,
        created_at: new Date().toISOString()
      }));
      postLeadTasks.push((async () => {
        await Promise.all(formattedPackages.map((p) => pushInsert('lead_packages', p)));
      })());
    }

    if (postLeadTasks.length > 0) {
      await Promise.all(postLeadTasks);
    }

    //  // Disabled to prevent full reload

    addNotification({
      user_id: 'All',
      project_id: leadId,
      task_id: 'New Lead Inflow',
      notification_type: 'New Lead Created',
      title: '🆕 New Lead Created',
      message: `A new Lead (${leadId}) has been created for ${newLead.customer_name}. Reference Source: ${newLead.reference_source || 'Direct'}.`,
      recipient_role: 'Business Owner'
    });

    logActivity(`Created Lead: ${newLead.customer_name}`, 'Sales', leadId, 'N/A', 'New Lead');
    
    setLeads((prev) => {
      // Avoid duplicate insert if already exists
      if (prev.some(l => l.lead_id === leadId)) return prev;
      return [newLead, ...prev];
    });

    return leadId;
  };

    const saveLeadPackages = async (
    leadId: string,
    packagesSelected: Omit<LeadPackage, 'lead_package_id' | 'lead_id'>[]
  ) => {
    const existing = leadPackages.filter(lp => lp.lead_id === leadId);
    const targetLead = leads.find(l => l.lead_id === leadId);
    const leadEventsList = targetLead?.events || [];

    if (packagesSelected && packagesSelected.length > 0) {
      const newPkgIds = new Set(packagesSelected.map(p => p.package_id));

      const pkgOps: Promise<any>[] = [];

      for (const ex of existing) {
        if (!newPkgIds.has(ex.package_id)) {
          pkgOps.push(pushDelete('lead_packages', 'lead_package_id', ex.lead_package_id));
        }
      }

      for (const [, pkg] of packagesSelected.entries()) {
        const existingPkg = existing.find(ex => ex.package_id === pkg.package_id);
        
        const edInclusions = pkg.editable_inclusions || (existingPkg ? existingPkg.editable_inclusions : undefined);
        const edDeliverables = pkg.editable_deliverables || (existingPkg ? existingPkg.editable_deliverables : undefined);

        let teamMembersJson = pkg.Team_Members_Included || (existingPkg ? existingPkg.Team_Members_Included : null);
        let deliverablesJson = pkg.deliverables_descriptionn || (existingPkg ? existingPkg.deliverables_descriptionn : null);

        if (!teamMembersJson && edInclusions) {
          teamMembersJson = (leadEventsList && leadEventsList.length > 0)
            ? leadEventsList.map(event => {
                const evId = String(event.id || event.event_id || '');
                const eventKey = `${pkg.package_id}_${evId}`;
                const list = edInclusions[eventKey] !== undefined
                  ? edInclusions[eventKey]
                  : (edInclusions[evId] !== undefined
                      ? edInclusions[evId]
                      : (leadEventsList.length === 1 ? (edInclusions[pkg.package_id] || []) : []));
                return {
                  event_id: evId,
                  event_name: event.event_name || event.event_type || 'Unnamed Event',
                  team_members: list.filter(Boolean)
                };
              })
            : [
                {
                  event_id: 'default',
                  event_name: "General",
                  team_members: (edInclusions[pkg.package_id] || []).filter(Boolean)
                }
              ];
        }

        if (!deliverablesJson && edDeliverables) {
          deliverablesJson = (leadEventsList && leadEventsList.length > 0)
            ? leadEventsList.map(event => {
                const evId = String(event.id || event.event_id || '');
                const eventKey = `${pkg.package_id}_${evId}`;
                const list = edDeliverables[eventKey] !== undefined
                  ? edDeliverables[eventKey]
                  : (edDeliverables[evId] !== undefined
                      ? edDeliverables[evId]
                      : (leadEventsList.length === 1 ? (edDeliverables[pkg.package_id] || []) : []));
                return {
                  event_id: evId,
                  event_name: event.event_name || event.event_type || 'Unnamed Event',
                  deliverables: list.filter(Boolean)
                };
              })
            : [
                {
                  event_id: 'default',
                  event_name: "General",
                  deliverables: (edDeliverables[pkg.package_id] || []).filter(Boolean)
                }
              ];
        }

        const updatedPkgData = {
          ...pkg,
          ...(teamMembersJson ? { Team_Members_Included: teamMembersJson } : {}),
          ...(deliverablesJson ? { deliverables_descriptionn: deliverablesJson } : {})
        };

        if (existingPkg) {
          pkgOps.push(pushUpdate('lead_packages', 'lead_package_id', existingPkg.lead_package_id, {
            ...updatedPkgData
          }));
        } else {
          pkgOps.push(pushInsert('lead_packages', {
            ...updatedPkgData,
            lead_package_id: `LP-${leadId}-${pkg.package_id}`,
            lead_id: leadId,
            created_at: new Date().toISOString()
          } as LeadPackage));
        }
      }

      if (pkgOps.length > 0) {
        await Promise.all(pkgOps);
      }
    } else {
      await pushDelete('lead_packages', 'lead_id', leadId);
    }
  };

  // 2. Lead Follow-Up (Screen 3)
  const updateLeadFollowUp = async (
    leadId: string, 
    status: CurrentStage, 
    callNotes: string, 
    nextFollowUpDate: string, 
    quotationAmount?: number, 
    negotiationNotes?: string
  ) => {
    if (!leadId || typeof leadId !== 'string' || leadId.trim() === '') {
      throw new Error('lead_id is missing or invalid.');
    }

    const targetLead = leads.find((ld) => ld.lead_id === leadId);
    if (!targetLead) {
      throw new Error(`Lead record with ID "${leadId}" was not found in local cache.`);
    }

    const previousStage = targetLead ? (targetLead.current_status || targetLead.status || 'New Lead') : 'New Lead';
    const timestamp = new Date().toISOString();

    // Normalize different spellings of Follow Up to prevent fragmented sources of truth
    const normalizedStatus = (status as string === 'Follow-up' || status as string === 'Follow-Up' || status === 'Follow Up') ? 'Follow Up' : status;

    const updatesPayload: any = {
      status: normalizedStatus,
      current_status: normalizedStatus,
      budget: quotationAmount !== undefined ? quotationAmount : targetLead?.budget,
      remarks: `${targetLead?.remarks || ''}\n[Update ${timestamp.split('T')[0]}]: ${callNotes}. ${negotiationNotes ? 'Neg Notes: ' + negotiationNotes : ''}. Next follow-up: ${nextFollowUpDate}`,
      updated_by: currentUserName,
      updated_at: timestamp
    };
    
    updatesPayload.follow_up_notes = callNotes || null;
    updatesPayload.next_follow_up_date = nextFollowUpDate || null;
    
    // Extract time tag if present in callNotes
    const timeMatch = (callNotes || '').match(/\[Time:\s*([0-9]{1,2}:[0-9]{2}(?:\s*[AP]M)?)\]/i);
    if (timeMatch) {
      updatesPayload.next_follow_up_time = timeMatch[1].trim();
    }
    
    if (normalizedStatus === 'Lost Lead') {
      const reasonVal = callNotes || '';
      const notesVal = negotiationNotes || '';
      updatesPayload["Lost_Reason"] = reasonVal;
      updatesPayload["lost_reason"] = reasonVal;
      updatesPayload["Lost_Notes"] = notesVal;
      updatesPayload["lost_notes"] = notesVal;
    }

    const res = await pushUpdate('leads', 'lead_id', leadId, updatesPayload);

    if (!res?.success) {
      throw new Error(res?.error || "Failed to save follow-up details in database.");
    }

    if (normalizedStatus !== previousStage) {
      const linkedOrder = orders.find(o => o.lead_id === leadId);
      const orderId = linkedOrder?.order_id || null;

      if (normalizedStatus === 'Order Confirmed' && !orderId) {
        throw new Error(`"order_id" is required for "Order Confirmed" status, but it was not found or is missing.`);
      }
      
      const roleParts = (currentUserName && currentUserName.includes('|')) 
        ? currentUserName.split('|') 
        : [currentUserName || 'System', currentRole || 'System'];
      const changedBy = roleParts[0];
      const changedByRole = roleParts[1] || currentRole || 'System';

      const newHist = {
        lead_id: leadId,
        order_id: orderId,
        old_status: previousStage,
        new_status: normalizedStatus,
        changed_by: changedBy,
        changed_by_role: changedByRole,
        remarks: callNotes || 'Status updated from CRM follow-up panel',
        created_at: timestamp
      };

      const resHist = await pushInsert('lead_status_history', newHist);
      if (!resHist?.success) {
        throw new Error(`"lead_status_history" insert failed. Error: ${resHist?.error || "Unknown error"}`);
      }
      setStatusHistory(prev => [...prev, newHist]);
    }

    setLeads((prev) => 
      prev.map((ld) => {
        if (ld.lead_id === leadId) {
          const updatedLd = {
            ...ld,
            status: normalizedStatus,
            current_status: normalizedStatus,
            budget: quotationAmount !== undefined ? quotationAmount : ld.budget,
            remarks: `${ld.remarks || ''}\n[Update ${timestamp.split('T')[0]}]: ${callNotes}. ${negotiationNotes ? 'Neg Notes: ' + negotiationNotes : ''}. Next follow-up: ${nextFollowUpDate}`,
            follow_up_notes: callNotes || undefined,
            next_follow_up_date: nextFollowUpDate || undefined,
            updated_by: currentUserName,
            updated_at: timestamp
          };
          if (normalizedStatus === 'Lost Lead') {
             const reasonVal = callNotes || '';
             const notesVal = negotiationNotes || '';
             (updatedLd as any).Lost_Reason = reasonVal;
             (updatedLd as any).lost_reason = reasonVal;
             (updatedLd as any).Lost_Notes = notesVal;
             (updatedLd as any).lost_notes = notesVal;
          }
          return updatedLd;
        }
        return ld;
      })
    );

    
    logActivity(`Updated Lead Follow-up, stage: ${status}`, 'Sales', leadId, previousStage, status);
  };

  // 3. Confirm Order (Action button)
  const confirmOrder = async (
    leadId: string, 
    packageName: string, 
    quotationAmount: number, 
    advanceReceived: number,
    eventDate?: string,
    eventTime?: string,
    paymentMode?: string,
    notes?: string,
    reportingTime?: string,
    transactionId?: string
  ) => {
    if (!leadId || typeof leadId !== 'string' || leadId.trim() === '') {
      throw new Error('lead_id is missing or invalid.');
    }
    if (inFlightOrderConfirmRef.current.has(leadId)) {
      throw new Error('Order confirmation is already in progress for this lead. Please wait.');
    }
    inFlightOrderConfirmRef.current.add(leadId);
    try {

    const targetLead = leads.find((ld) => ld.lead_id === leadId);
    if (!targetLead) {
      throw new Error(`Lead record with ID "${leadId}" was not found in local cache.`);
    }

    const cleanTxnId = (transactionId && typeof transactionId === 'string' && transactionId.trim() !== '' && transactionId.trim() !== 'N/A' && transactionId.trim() !== 'null' && transactionId.trim() !== 'NULL') ? transactionId.trim() : null;
    const resolvedRemarks = `${targetLead.remarks || ''}\n[Booking Confirmed Update ${new Date().toISOString().split('T')[0]}]: ${notes || 'No extra notes'}. Payment Mode: ${paymentMode || 'N/A'}`;
    const timestamp = new Date().toISOString();

    // Stage 1: Run initial read lookups in parallel instead of 3 separate sequential roundtrips
    let freshDbLead: any = null;
    let dbOrderRow: any = null;
    let dbOrderIdsList: any[] | null = null;
    if (supabaseClient) {
      const [leadRes, orderRes, orderIdsRes] = await Promise.all([
        withTimeout(supabaseClient.from('leads').select('*').eq('lead_id', leadId).maybeSingle(), 12000, 'Fetch lead for confirmOrder').catch(() => ({ data: null })),
        withTimeout(supabaseClient.from('orders').select('*').eq('lead_id', leadId).maybeSingle(), 12000, 'Fetch order for confirmOrder').catch(() => ({ data: null })),
        withTimeout(supabaseClient.from('orders').select('order_id'), 12000, 'Fetch order IDs for confirmOrder').catch(() => ({ data: null }))
      ]);
      if (leadRes?.data) freshDbLead = leadRes.data;
      if (orderRes?.data) dbOrderRow = orderRes.data;
      if (orderIdsRes?.data) dbOrderIdsList = orderIdsRes.data;
    }

    const effectiveLead = freshDbLead ? { ...targetLead, ...freshDbLead } : targetLead;
    const leadDiscount = Number(effectiveLead.Quotation_Discount ?? effectiveLead.quotation_discount ?? 0);
    const leadAdditional = Number(effectiveLead.Additional_Services_Cost ?? effectiveLead.additional_services_cost ?? 0);
    const rawPkgPrice = Number(effectiveLead.package_price || 0);
    const rawBudget = Number(effectiveLead.budget || 0);

    // Package Base Price must always retain the original package amount — NEVER add discount to base price.
    const resolvedPackageBasePrice = rawPkgPrice > 0
      ? rawPkgPrice
      : (rawBudget > 0 ? rawBudget : Number(quotationAmount || 0));

    // Final Quotation Amount = Package Base Price - Quotation Discount (+ Additional Services Cost if any)
    const resolvedFinalQuotationAmount = resolvedPackageBasePrice > 0
      ? Math.max(0, resolvedPackageBasePrice - leadDiscount + leadAdditional)
      : Number(quotationAmount || 0);

    const cleanAdvance = Number(advanceReceived) || 0;
    if (cleanAdvance < 0) {
      throw new Error('Advance payment amount cannot be negative.');
    }
    if (resolvedFinalQuotationAmount >= 0 && cleanAdvance > resolvedFinalQuotationAmount + 0.01) {
      throw new Error(`Payment exceeds the remaining quotation amount. Maximum payable amount is ₹${Math.max(0, resolvedFinalQuotationAmount).toLocaleString('en-IN')}.`);
    }

    // Resolve masterOrderId before writing so leads update and orders write can execute in parallel
    let masterOrderId = '';
    let nextOrderNum = 1;
    let existingOrder = augmentedOrders.find(o => o.lead_id === leadId);
    let orderExistsInDb = false;

    if (dbOrderRow) {
      masterOrderId = dbOrderRow.order_id;
      orderExistsInDb = true;
    }

    if (!masterOrderId) {
      if (existingOrder && existingOrder.order_id) {
        masterOrderId = existingOrder.order_id;
      } else {
        // Generate a new Order ID starting with OR001
        nextOrderNum = 1;
        const existingOrderIds = new Set<string>();
        orders.forEach(o => { if (o.order_id) existingOrderIds.add(o.order_id); });
        augmentedOrders.forEach(o => { if (o.order_id) existingOrderIds.add(o.order_id); });
        if (dbOrderIdsList) {
          dbOrderIdsList.forEach((o: any) => { if (o.order_id) existingOrderIds.add(o.order_id); });
        }

        let maxOrderNum = 0;
        existingOrderIds.forEach(id => {
          const match = id.match(/^(?:OR|ORD|OR-|\bORDER-?)?(\d+)$/i);
          if (match) {
            const num = parseInt(match[1], 10);
            if (!isNaN(num) && num > maxOrderNum) {
              maxOrderNum = num;
            }
          }
        });
        nextOrderNum = maxOrderNum + 1;

        while (
          existingOrderIds.has(`OR${String(nextOrderNum).padStart(3, '0')}`) ||
          existingOrderIds.has(`OR-${String(nextOrderNum).padStart(3, '0')}`) ||
          existingOrderIds.has(`ORD-${String(nextOrderNum).padStart(3, '0')}`) ||
          existingOrderIds.has(`OR${nextOrderNum}`)
        ) {
          nextOrderNum++;
        }
        masterOrderId = `OR${String(nextOrderNum).padStart(3, '0')}`;
      }
    }

    if (!masterOrderId) {
      throw new Error(`"order_id" could not be generated or found for Order Confirmation.`);
    }

    // Stage 2: Persist lead update + order insert/update (and existing payment/operation check if order already existed) in parallel
    const leadUpdatePromise = pushUpdate('leads', 'lead_id', leadId, { 
      status: 'Order Confirmed', 
      current_status: 'Order Confirmed', 
      booking_status: 'Confirmed',
      quotation_locked: true,
      booking_date: new Date().toISOString().split('T')[0],
      booking_time: new Date().toLocaleTimeString(),
      package_name: packageName,
      Final_Package_Amount: resolvedFinalQuotationAmount,
      final_package_amount: resolvedFinalQuotationAmount,
      Final_Quotation_Amount: resolvedFinalQuotationAmount,
      Quotation_Discount: leadDiscount,
      quotation_discount: leadDiscount,
      Additional_Services_Cost: leadAdditional,
      additional_services_cost: leadAdditional,
      advance_collected: advanceReceived,
      payment_mode: paymentMode || 'N/A',
      transaction_id: cleanTxnId || undefined,
      contract_notes: notes || 'No extra notes',
      event_date: eventDate || effectiveLead.event_date,
      event_time: eventTime || effectiveLead.event_time,
      reporting_time: reportingTime || effectiveLead.reporting_time,
      remarks: resolvedRemarks,
      updated_by: currentUserName, 
      updated_at: timestamp,
      package_price: resolvedPackageBasePrice,
      budget: resolvedPackageBasePrice
    });

    const orderWritePromise = (async () => {
      if (orderExistsInDb) {
        const rOrd = await pushUpdate('orders', 'order_id', masterOrderId, {
          customer_name: effectiveLead.customer_name,
          mobile: effectiveLead.mobile,
          event_type: effectiveLead.event_type,
          custom_event_name: effectiveLead.custom_event_name || '',
          custom_event_type: effectiveLead.custom_event_type || '',
          event_date: eventDate || effectiveLead.event_date || undefined,
          event_time: eventTime || effectiveLead.event_time || undefined,
          reporting_time: reportingTime || effectiveLead.reporting_time || undefined,
          event_location: effectiveLead.event_location,
          package_name: packageName,
          quotation_amount: resolvedFinalQuotationAmount,
          advance_received: 0,
          balance_amount: resolvedFinalQuotationAmount,
          order_status: 'Confirmed',
          current_stage: 'Order Confirmed',
          sales_person: currentUserName,
          updated_by: currentUserName,
          updated_at: timestamp,
          client_residence_address: effectiveLead.client_residence_address || '',
          city: effectiveLead.city || '',
          state: effectiveLead.state || '',
          pincode: effectiveLead.pincode || '',
          desired_event_shoot_type: effectiveLead.desired_event_shoot_type || '',
          package_price: resolvedPackageBasePrice,
          deliverables_description: effectiveLead.deliverables_description || '',
          notes_special_customizations: effectiveLead.notes_special_customizations || '',
          quotation_discount: leadDiscount,
          additional_services_cost: leadAdditional,
        });
        if (!rOrd?.success) throw new Error("Failed to update existing order: " + rOrd?.error);
        setOrders(prev => prev.map(o => o.order_id === masterOrderId ? {
          ...o,
          customer_name: effectiveLead.customer_name,
          mobile: effectiveLead.mobile,
          event_type: effectiveLead.event_type,
          event_date: eventDate || effectiveLead.event_date || o.event_date,
          event_time: eventTime || effectiveLead.event_time || o.event_time,
          reporting_time: reportingTime || effectiveLead.reporting_time || o.reporting_time,
          event_location: effectiveLead.event_location,
          package_name: packageName,
          package_price: resolvedPackageBasePrice,
          quotation_discount: leadDiscount,
          additional_services_cost: leadAdditional,
          quotation_amount: resolvedFinalQuotationAmount,
          balance_amount: resolvedFinalQuotationAmount,
          order_status: 'Confirmed',
          current_stage: 'Order Confirmed',
          updated_at: timestamp
        } : o));
      } else {
        const newOrder: Order = {
          order_id: masterOrderId,
          lead_id: leadId,
          customer_name: effectiveLead.customer_name,
          mobile: effectiveLead.mobile,
          event_type: effectiveLead.event_type,
          custom_event_name: effectiveLead.custom_event_name || '',
          custom_event_type: effectiveLead.custom_event_type || '',
          shoot_type: effectiveLead.shoot_type || '',
          event_date: eventDate || effectiveLead.event_date || undefined,
          event_time: eventTime || effectiveLead.event_time || undefined,
          reporting_time: reportingTime || effectiveLead.reporting_time || undefined,
          event_location: effectiveLead.event_location,
          package_name: packageName,
          quotation_amount: resolvedFinalQuotationAmount,
          advance_received: 0,
          balance_amount: resolvedFinalQuotationAmount,
          order_status: 'Confirmed',
          current_stage: 'Order Confirmed',
          sales_person: currentUserName,
          created_at: timestamp,
          updated_by: currentUserName,
          updated_at: timestamp,
          whatsapp_number: effectiveLead.whatsapp_number || undefined,
          address: effectiveLead.address || '',
          city: effectiveLead.city || '',
          state: effectiveLead.state || '',
          pincode: effectiveLead.pincode || '',
          client_residence_address: effectiveLead.client_residence_address || '',
          desired_event_shoot_type: effectiveLead.desired_event_shoot_type || '',
          package_price: resolvedPackageBasePrice,
          deliverables_description: effectiveLead.deliverables_description || '',
          notes_special_customizations: effectiveLead.notes_special_customizations || '',
          quotation_discount: leadDiscount,
          additional_services_cost: leadAdditional,
        };
        let rOrd = await pushInsert('orders', newOrder);
        let orderRetry = 0;
        while (!rOrd?.success && rOrd?.error && (rOrd.error.includes('duplicate key') || rOrd.error.includes('already exists') || rOrd.error.includes('unique')) && orderRetry < 5) {
          orderRetry++;
          nextOrderNum++;
          masterOrderId = `OR${String(nextOrderNum).padStart(3, '0')}`;
          newOrder.order_id = masterOrderId;
          console.log(`[confirmOrder] Retry attempt ${orderRetry} with new masterOrderId: ${masterOrderId}`);
          rOrd = await pushInsert('orders', newOrder);
        }
        if (!rOrd?.success) throw new Error("Failed to insert Order: " + rOrd?.error);
        setOrders(prev => {
          const filtered = prev.filter(o => o.order_id !== masterOrderId);
          return [newOrder, ...filtered];
        });
      }
    })();

    const existingPayCheckPromise = (orderExistsInDb && supabaseClient)
      ? withTimeout(supabaseClient.from('payments').select('payment_id').eq('order_id', masterOrderId).maybeSingle(), 10000, 'Fetch existing payment').catch(() => ({ data: null }))
      : Promise.resolve({ data: null });

    const existingOpCheckPromise = (orderExistsInDb && supabaseClient)
      ? withTimeout(supabaseClient.from('operations').select('operation_id').eq('order_id', masterOrderId).maybeSingle(), 10000, 'Fetch existing operation').catch(() => ({ data: null }))
      : Promise.resolve({ data: null });

    const [resLead, , dbPaymentRes, dbOpRes] = await Promise.all([
      leadUpdatePromise,
      orderWritePromise,
      existingPayCheckPromise,
      existingOpCheckPromise
    ]);

    if (!resLead?.success) {
      throw new Error(resLead?.error || "Failed to update lead during order confirmation.");
    }

    // Stage 3: Execute payments, payment_history, operations, and lead_status_history in parallel
    let paymentExistsInDb = Boolean(dbPaymentRes?.data);
    let existingPaymentId = dbPaymentRes?.data?.payment_id || payments.find(p => p.order_id === masterOrderId)?.payment_id;
    let opExistsInDb = Boolean(dbOpRes?.data);
    let existingOpId = dbOpRes?.data?.operation_id || operations.find(o => o.order_id === masterOrderId)?.operation_id;

    const stage3Tasks: Promise<void>[] = [];

    // 3a. Payments table write
    stage3Tasks.push((async () => {
      const hasAdvance = advanceReceived > 0;
      const initialPaymentStatus: PaymentStatus = hasAdvance ? 'Waiting for Approval' : 'Pending';
      if (!paymentExistsInDb) {
        const paymentId = existingPaymentId || `PAY-${Date.now().toString(36).toUpperCase()}-${Math.floor(Math.random() * 10000)}`;
        const newPayment: Payment = {
          payment_id: paymentId,
          order_id: masterOrderId,
          quotation_amount: resolvedFinalQuotationAmount,
          advance_received: 0,
          balance_due: resolvedFinalQuotationAmount,
          final_payment_received: 0,
          payment_date: new Date().toISOString().split('T')[0],
          payment_proof_url: undefined,
          payment_status: initialPaymentStatus,
          transaction_id: cleanTxnId || undefined,
          Payment_type: 'Advance Payment',
          payment_type: 'Advance Payment',
        };
        const rPay = await pushInsert('payments', newPayment);
        if (!rPay?.success) throw new Error("Failed to insert Payment: " + rPay?.error);

        setPayments(prev => {
          const exists = prev.some(p => p.payment_id === paymentId);
          if (exists) {
            return prev.map(p => p.payment_id === paymentId ? { ...p, ...newPayment } : p);
          }
          return [...prev, newPayment];
        });
      } else if (existingPaymentId) {
        const updatedPaymentPayload = {
          quotation_amount: resolvedFinalQuotationAmount,
          advance_received: 0,
          balance_due: resolvedFinalQuotationAmount,
          payment_date: new Date().toISOString().split('T')[0],
          payment_status: initialPaymentStatus,
          transaction_id: cleanTxnId || undefined,
          Payment_type: 'Advance Payment',
          payment_type: 'Advance Payment'
        };
        const rPay = await pushUpdate('payments', 'payment_id', existingPaymentId, updatedPaymentPayload);
        if (!rPay?.success) throw new Error("Failed to update Payment: " + rPay?.error);

        setPayments(prev => prev.map(p => p.payment_id === existingPaymentId ? { ...p, ...updatedPaymentPayload } : p));
      }
    })());

    // 3b. Persist advance payment in payment_history with Waiting for Approval (no redundant full-table re-download)
    if (advanceReceived > 0) {
      stage3Tasks.push((async () => {
        const newHistId = generateUUID();
        const newHistoryItem = {
          id: newHistId,
          order_id: masterOrderId,
          amount: advanceReceived,
          payment_date: new Date().toISOString(),
          transaction_id: cleanTxnId || null,
          payment_mode: paymentMode || 'UPI',
          payment_type: 'Advance Payment',
          updated_by: currentUserName || 'Sales',
          notes: (notes && notes.trim() ? notes.trim() + ' - ' : '') + 'Initial advance payment on order confirmation - Waiting for Approval',
          approval_status: 'Waiting for Approval'
        };

        const resHist = await pushInsert('payment_history', newHistoryItem);
        if (!resHist?.success && resHist?.error && /exceed|maximum payable|invalid|forbidden|unauthorized|failed/i.test(String(resHist.error)) && !supabaseClient) {
          throw new Error(resHist.error);
        }
        if (!resHist?.success && resHist?.error && /exceed|maximum payable/i.test(String(resHist.error))) {
          throw new Error(resHist.error);
        }
        let persistedItem = Array.isArray(resHist?.data) ? (resHist.data[0] || newHistoryItem) : (resHist?.data || newHistoryItem);

        if (!resHist?.success && supabaseClient) {
          const { data: upserted } = await withTimeout(
            supabaseClient.from('payment_history').upsert(newHistoryItem, { onConflict: 'id' }).select(),
            12000,
            'Upsert advance payment history'
          );
          if (upserted && upserted[0]) persistedItem = upserted[0];
        }

        setPaymentHistory(prev => {
          const filtered = prev.filter(h => h.id !== newHistId && h.payment_history_id !== newHistId);
          return [persistedItem, ...filtered];
        });

        try {
          const saved = localStorage.getItem('pending_payment_approvals');
          const parsed = saved ? JSON.parse(saved) : [];
          const filtered = (Array.isArray(parsed) ? parsed : []).filter((p: any) => p.id !== newHistId);
          filtered.unshift(persistedItem);
          localStorage.setItem('pending_payment_approvals', JSON.stringify(filtered));
        } catch (_) {}
      })());
    }

    // 3c. Operations write
    stage3Tasks.push((async () => {
      if (!opExistsInDb) {
        const newOp: Operation = {
          operation_id: existingOpId || `OP-${Date.now().toString(36).toUpperCase()}-${Math.floor(Math.random() * 10000)}`,
          order_id: masterOrderId,
          photographer_assigned: 'Unassigned',
          videographer_assigned: 'Unassigned',
          drone_operator_assigned: 'Unassigned',
          assistant_assigned: 'Unassigned',
          equipment_kit: '',
          reporting_time: reportingTime || '08:00',
          event_status: 'Operations Assigned',
          remarks: notes || '',
          updated_by: currentUserName,
        };
        const rOp = await pushInsert('operations', newOp);
        if (!rOp?.success) throw new Error("Failed to insert Operations: " + rOp?.error);
      } else if (existingOpId) {
        const rOp = await pushUpdate('operations', 'operation_id', existingOpId, {
          reporting_time: reportingTime || '08:00',
          remarks: notes || '',
          updated_by: currentUserName,
        });
        if (!rOp?.success) throw new Error("Failed to update Operations: " + rOp?.error);
      }
    })());

    // 3d. Insert into lead_status_history
    const oldStatus = targetLead.current_status || targetLead.status || 'New Lead';
    if ('Order Confirmed' !== oldStatus) {
      stage3Tasks.push((async () => {
        const roleParts = (currentUserName && currentUserName.includes('|')) 
          ? currentUserName.split('|') 
          : [currentUserName || 'System', currentRole || 'System'];
        const changedBy = roleParts[0];
        const changedByRole = roleParts[1] || currentRole || 'System';

        const newHist = {
          lead_id: leadId,
          order_id: masterOrderId,
          old_status: oldStatus,
          new_status: 'Order Confirmed',
          changed_by: changedBy,
          changed_by_role: changedByRole,
          remarks: notes || 'Order Confirmed & transitioned to Operations',
          created_at: timestamp
        };

        const resHist = await pushInsert('lead_status_history', newHist);
        if (!resHist?.success) {
          throw new Error(`"lead_status_history" insert failed. Error: ${resHist?.error || "Unknown error"}`);
        }
        setStatusHistory(prev => [...prev, newHist]);
      })());
    }

    await Promise.all(stage3Tasks);

    addNotification({
      user_id: 'All',
      project_id: masterOrderId,
      task_id: 'Operations Allocation',
      notification_type: 'New Lead Assigned',
      title: 'New Order Received from Sales',
      message: `A new order (${masterOrderId}) has been confirmed for ${targetLead.customer_name}. Package: ${packageName}. Please assign crew and schedule the event!`,
      recipient_role: 'Operations Team'
    });

    setLeads((prev) => 
      prev.map((ld) => {
        if (ld.lead_id === leadId) {
          return {
            ...ld,
            status: 'Order Confirmed',
            current_status: 'Order Confirmed',
            quotation_locked: true,
            package_price: resolvedPackageBasePrice,
            budget: resolvedPackageBasePrice,
            Quotation_Discount: leadDiscount,
            quotation_discount: leadDiscount,
            Additional_Services_Cost: leadAdditional,
            Final_Quotation_Amount: resolvedFinalQuotationAmount,
            Final_Package_Amount: resolvedFinalQuotationAmount,
            final_package_amount: resolvedFinalQuotationAmount,
            event_date: eventDate || ld.event_date,
            event_time: eventTime || ld.event_time,
            reporting_time: reportingTime || ld.reporting_time,
            remarks: resolvedRemarks,
            updated_by: currentUserName,
            updated_at: timestamp
          };
        }
        return ld;
      })
    );

    

    logActivity(`Confirmed Order for ${targetLead.customer_name}. Package: ${packageName}`, 'Sales', masterOrderId, targetLead.status, 'Order Confirmed');

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('order-confirmed', { detail: { orderId: masterOrderId } }));
      window.dispatchEvent(new CustomEvent('order-updated', { detail: { orderId: masterOrderId } }));
      window.dispatchEvent(new CustomEvent('refresh-pending-payments', { detail: { orderId: masterOrderId } }));
    }
    // Background fetch to guarantee all relational records sync
    fetchFromDb(false).catch(() => {});

    return masterOrderId;
    } finally {
      inFlightOrderConfirmRef.current.delete(leadId);
    }
  };

  // 4. Assign Operations
  const assignOperations = async (
    orderId: string, 
    opData: {
      photographer_assigned: string;
      videographer_assigned: string;
      drone_operator_assigned: string;
      assistant_assigned: string;
      equipment_kit: string;
      reporting_time: string;
      remarks?: string;
      current_stage?: CurrentStage;
      event_date?: string;
      event_time?: string;
      event_status?: string;
    }
  ) => {
    const targetOrder = augmentedOrders.find((o) => o.order_id === orderId);
    if (!targetOrder) throw new Error("Order not found");

    let opExistsInDb = false;
    let existingOpId = operations.find(o => o.order_id === orderId)?.operation_id;

    if (supabaseClient) {
      const { data: dbOp } = await supabaseClient.from('operations').select('operation_id').eq('order_id', orderId).maybeSingle();
      if (dbOp) {
        existingOpId = dbOp.operation_id;
        opExistsInDb = true;
      }
    }

    const opId = existingOpId || `OP-${Date.now().toString(36).toUpperCase()}-${Math.floor(Math.random() * 10000)}`;
    const { current_stage, event_date, event_time, event_status, ...restOpData } = opData;
    
    // Default or specified status / stage
    const targetStatus = event_status || 'Event Scheduled';
    const targetStageNum: CurrentStage = current_stage || 'Event Scheduled';

    // Step 2 & 4: Only allow exact workflow statuses, throw custom error on spelling variations
    const allowedWorkflowStatuses = [
      'Confirm Order',
      'Order Confirmed',
      'New Order Received',
      'Operations Assigned',
      'Assigned Crew',
      'Staff Assigned',
      'Event Scheduled',
      'Event Started',
      'Event Completed',
      'Event Ended',
      'Footage Handover',
      'Verified Footage',
      'Footage Handover Verified',
      'Event Cancelled',
      'Raw Footage Received',
      'Assigned',
      'Completed'
    ];
    if (!allowedWorkflowStatuses.includes(targetStatus)) {
      throw new Error(`Invalid event status being sent to database.`);
    }

    // Map event_status to match DB constraint: CHECK (event_status IN ('Assigned', 'Completed'))
    let dbEventStatus = 'Assigned';
    if (
      targetStatus === 'Completed' || 
      targetStatus === 'Event Completed' || 
      targetStatus === 'Event Ended' ||
      targetStatus === 'Footage Handover' ||
      targetStatus === 'Verified Footage' ||
      targetStatus === 'Footage Handover Verified' ||
      targetStatus === 'Raw Footage Received'
    ) {
      dbEventStatus = 'Completed';
    } else {
      dbEventStatus = 'Assigned';
    }

    const newOp: Operation = {
      operation_id: opId,
      order_id: orderId,
      ...restOpData,
      event_status: dbEventStatus,
      updated_by: currentUserName,
    };

    const previousStage = targetOrder ? targetOrder.current_stage : 'Order Confirmed';
    const timestamp = new Date().toISOString();

    const roleParts = (currentUserName && currentUserName.includes('|')) 
      ? currentUserName.split('|') 
      : [currentUserName || 'System', currentRole || 'System'];
    const changedBy = roleParts[0];
    const changedByRole = roleParts[1] || currentRole || 'System';

    // Optimistic UI updates for immediate responsiveness
    setOrders(prev => prev.map(o => o.order_id === orderId ? {
      ...o,
      current_stage: targetStageNum,
      event_date: event_date || o.event_date,
      event_time: event_time || o.event_time,
      updated_by: currentUserName,
      updated_at: timestamp
    } : o));

    if (targetOrder) {
      setLeads(prev => prev.map(l => l.lead_id === targetOrder.lead_id ? {
        ...l,
        status: targetStageNum,
        current_status: targetStageNum,
        event_date: event_date || targetOrder.event_date,
        event_time: event_time || targetOrder.event_time,
        assigned_staff: (opData as any).assigned_staff,
        assigned_roles: (opData as any).assigned_roles,
        assigned_equipment: opData.equipment_kit,
        reporting_time: opData.reporting_time,
        updated_by: currentUserName,
        updated_at: timestamp
      } : l));
    }

    if (opExistsInDb || existingOpId) {
      setOperations(prev => prev.map(o => o.operation_id === existingOpId ? {
        ...o,
        ...restOpData,
        event_status: dbEventStatus,
        updated_by: currentUserName
      } : o));
    } else {
      setOperations(prev => [newOp, ...prev]);
    }

    const opPromises: Promise<any>[] = [];

    opPromises.push(
      pushUpdate('orders', 'order_id', orderId, { 
        current_stage: targetStageNum,
        event_date: event_date || (targetOrder ? targetOrder.event_date : undefined),
        event_time: event_time || (targetOrder ? targetOrder.event_time : undefined),
        updated_by: currentUserName,
        updated_at: timestamp
      }).then(resOrd => {
        if (!resOrd?.success) throw new Error(resOrd?.error || "Failed to update order status.");
      })
    );

    if (targetOrder) {
      opPromises.push(
        pushUpdate('leads', 'lead_id', targetOrder.lead_id, { 
          status: targetStageNum,
          current_status: targetStageNum,
          event_date: event_date || targetOrder.event_date,
          event_time: event_time || targetOrder.event_time,
          assigned_staff: (opData as any).assigned_staff,
          assigned_roles: (opData as any).assigned_roles,
          assigned_equipment: opData.equipment_kit,
          reporting_time: opData.reporting_time,
          updated_by: currentUserName,
          updated_at: timestamp
        }).then(resLead => {
          if (!resLead?.success) throw new Error(resLead?.error || "Failed to update lead status.");
        })
      );
    }

    if (opExistsInDb || existingOpId) {
      opPromises.push(
        pushUpdate('operations', 'operation_id', existingOpId as string, {
          ...restOpData,
          event_status: dbEventStatus,
          updated_by: currentUserName,
        }).then(resOp => {
          if (!resOp?.success) throw new Error(resOp?.error || "Failed to update operations.");
        })
      );
    } else {
      opPromises.push(
        pushInsert('operations', newOp).then(resOp => {
          if (!resOp?.success) throw new Error(resOp?.error || "Failed to insert operations.");
        })
      );
    }

    // Insert into lead_status_history if stage changed
    if (previousStage !== targetStageNum && targetOrder?.lead_id) {
      const newHist = {
        lead_id: targetOrder.lead_id,
        order_id: orderId,
        old_status: previousStage,
        new_status: targetStageNum,
        changed_by: changedBy,
        changed_by_role: changedByRole,
        remarks: opData.remarks || `Status updated to ${targetStageNum}`,
        created_at: timestamp
      };

      setStatusHistory(prev => [...prev, newHist]);
      opPromises.push(
        pushInsert('lead_status_history', newHist).catch(err => console.warn("Failed to insert lead status history:", err?.message || err))
      );
    }

    await Promise.all(opPromises);

    const customerName = targetOrder ? targetOrder.customer_name : 'Customer';
    const eventName = targetOrder ? (targetOrder.event_type || targetOrder.package_name || 'Event') : 'Wedding';
    const formattedDate = event_date || (targetOrder ? targetOrder.event_date : '');

    // Non-blocking notification
    addNotification({
      user_id: 'All',
      project_id: orderId,
      task_id: 'Operations Assignment',
      notification_type: 'Event Scheduled',
      title: '📅 Event Scheduled',
      message: `${eventName} Event has been scheduled. Customer: ${customerName}. Event: ${eventName}. Date: ${formattedDate}.`,
      recipient_role: 'Sales Team'
    }).catch(err => console.warn("Notification dispatch notice:", err));

    addNotification({
      user_id: 'All',
      project_id: orderId,
      task_id: 'Operations Assignment',
      notification_type: 'Event Scheduled',
      title: '📅 Event Scheduled',
      message: `${eventName} Event has been scheduled. Customer: ${customerName}. Event: ${eventName}. Date: ${formattedDate}.`,
      recipient_role: 'Business Owner'
    });

    logActivity(`Assigned Crew for Order: ${orderId} (Status: ${targetStatus})`, 'Operations', opId, previousStage, targetStageNum);
  };

  const saveStaffAssignments = async (
    orderId: string,
    assignments: {
      assignment_id?: string;
      task_id?: string;
      staff_role: string;
      staff_id: string;
      staff_name: string;
      mobile?: string;
      staff_type?: string;
      equipment?: string[];
      event_id?: string;
      event_name?: string;
      slot_number?: number;
      task_status?: string;
      assignment_status?: string;
    }[],
    targetStage?: CurrentStage,
    metaPayload?: {
      updatedEvents?: any[];
      equipmentKit?: string;
      reportingTime?: string;
      eventDate?: string;
      eventTime?: string;
      remarks?: string;
      equipmentUpdates?: { equipmentId: string; status: string }[];
      equipmentHistoryInserts?: any[];
    }
  ) => {
    if (!orderId) {
      throw new Error("Missing Required Field: order_id is null or empty.");
    }

    const targetOrder = augmentedOrders.find((o) => o.order_id === orderId);
    if (!targetOrder) {
      throw new Error(`Missing Order Record: Order ${orderId} not found locally.`);
    }

    const leadId = targetOrder.lead_id;
    if (!leadId) {
      throw new Error(`Missing Required Field: lead_id is null for Order ${orderId}.`);
    }

    const targetLead = leads.find(l => l.lead_id === leadId);
    if (!targetLead) {
      throw new Error(`Missing Lead Record: Lead ${leadId} not found locally.`);
    }

    const targetOp = augmentedOperations.find(o => o.order_id === orderId);
    const roleParts = (currentUserName && currentUserName.includes('|')) 
      ? currentUserName.split('|') 
      : [currentUserName || 'System', currentRole || 'System'];
    const changedBy = roleParts[0];

    const existingOpRecord = operations.find(o => o.order_id === orderId);
    mutationVersionRef.current += 1;

    // Delegate to centralized operations assignment service
    const result = await executeSaveStaffAssignments({
      orderId,
      leadId,
      assignments,
      targetStage: targetStage as string,
      metaPayload,
      existingStaffAssignments: staffAssignments || [],
      existingOperation: existingOpRecord || targetOp,
      currentOrderStage: targetOrder.current_stage,
      currentUserName: changedBy,
      currentRole,
      staffList: staff || [],
      pushUpdateFn: pushUpdate,
      pushInsertFn: pushInsert
    });

    mutationVersionRef.current += 1;

    // Optimistically update React states
    setStaffAssignments(prev => {
      const otherOrders = prev.filter(sa => sa.order_id !== orderId);
      const combined = [...otherOrders, ...result.savedAssignments];
      try {
        localStorage.setItem('erp_staff_assignments', JSON.stringify(combined));
      } catch (e) {}
      return combined;
    });

    setOperations(prev => {
      const hasExisting = prev.some(op => op.order_id === orderId);
      if (hasExisting) {
        return prev.map(op => op.order_id === orderId ? { ...op, ...result.opUpdates } : op);
      }
      if (result.createdOperation) {
        return [...prev, { ...result.createdOperation, ...result.opUpdates }];
      }
      return [...prev, {
        operation_id: `OP-${orderId}`,
        order_id: orderId,
        photographer_assigned: 'Unassigned',
        videographer_assigned: 'Unassigned',
        drone_operator_assigned: 'Unassigned',
        assistant_assigned: 'Unassigned',
        equipment_kit: '',
        reporting_time: '08:00',
        event_status: 'Assigned Crew',
        updated_by: changedBy,
        ...result.opUpdates
      }];
    });
    setOrders(prev => {
      const updated = prev.map(o => o.order_id === orderId ? { ...o, ...result.orderUpdates } : o);
      try { localStorage.setItem('erp_orders', JSON.stringify(updated)); } catch (_) {}
      return updated;
    });
    setLeads(prev => {
      const updated = prev.map(l => l.lead_id === leadId ? { ...l, ...result.leadUpdates } : l);
      try { localStorage.setItem('erp_leads', JSON.stringify(updated)); } catch (_) {}
      return updated;
    });
    if (result.historyEntry) {
      syncStatusHistoryEntries([result.historyEntry]);
    }

    if (metaPayload?.equipmentUpdates && metaPayload.equipmentUpdates.length > 0) {
      setEquipment(prev => prev.map(eq => {
        const match = metaPayload.equipmentUpdates?.find(u => u.equipmentId === eq.equipment_id);
        return match ? { ...eq, status: match.status as any } : eq;
      }));
    }

    if (metaPayload?.equipmentHistoryInserts && metaPayload.equipmentHistoryInserts.length > 0) {
      setLeadEquipmentHistory(prev => [...(prev || []), ...metaPayload.equipmentHistoryInserts!]);
    }

    const currentLeadStage = targetLead.current_status || targetLead.status || 'Order Confirmed';
    logActivity(`Assigned Crew for Order: ${orderId} (Status: ${targetStage || 'Assigned Crew'})`, 'Operations', targetOp?.operation_id || orderId, currentLeadStage, targetStage);

    // Create notifications for assigned staff asynchronously in background
    Promise.all(assignments.flatMap((a) => {
      const ord = augmentedOrders.find((o) => o.order_id === orderId);
      const op = augmentedOperations.find((o) => o.order_id === orderId);
      const customerName = ord?.customer_name || 'Valued Client';
      const eventType = ord?.event_type || 'Event';
      const eventDate = ord?.event_date || 'N/A';
      const reportingTime = result.opUpdates?.reporting_time || op?.reporting_time || '08:00';

      return [
        // 1. New Event Assigned
        addNotification({
          user_id: a.staff_id,
          project_id: orderId,
          task_id: 'Shoot',
          notification_type: 'New Event Assigned',
          title: 'New Event Assigned',
          message: `You have been assigned as ${a.staff_role} for ${customerName}'s ${eventType} (Order: ${orderId}) on ${eventDate}.`,
          recipient_role: 'Operations Team'
        }),

        // 2. Event Tomorrow Reminder
        addNotification({
          user_id: a.staff_id,
          project_id: orderId,
          task_id: 'Shoot',
          notification_type: 'Event Tomorrow Reminder',
          title: 'Event Tomorrow Reminder',
          message: `Reminder: Tomorrow is the ${eventType} shoot for ${customerName} (Order: ${orderId}). Please report at ${reportingTime}.`,
          recipient_role: 'Operations Team'
        }),

        // 3. Event Today Reminder
        addNotification({
          user_id: a.staff_id,
          project_id: orderId,
          task_id: 'Shoot',
          notification_type: 'Event Today Reminder',
          title: 'Event Today Reminder',
          message: `Reminder: Today is the ${eventType} shoot for ${customerName} (Order: ${orderId}). Report on time at ${reportingTime} and update status through ERP.`,
          recipient_role: 'Operations Team'
        })
      ];
    })).catch(err => console.warn("Staff notification background dispatch:", err));
  };


  // 5. Mark Event Completed (Action button in Operations)
  const markEventCompleted = async (orderId: string, serverPath: string) => {
    const targetOrder = augmentedOrders.find((o) => o.order_id === orderId || o.lead_id === orderId);
    const existingRf = (rawFootage || []).find(f => f.order_id === orderId || (targetOrder?.lead_id && f.lead_id === targetOrder.lead_id));
    const trackingId = existingRf?.tracking_id || `TRK-${orderId}`;

    const newRawFootage: RawFootage = {
      tracking_id: trackingId,
      order_id: orderId,
      event_completed_date: new Date().toISOString().split('T')[0],
      raw_received: false,
      server_path: serverPath || `s3://photocrew-vault-production/2026/${orderId}-shoot/raw/`,
      uploaded_by: currentUserName,
      uploaded_date: new Date().toISOString(),
      status: 'Pending',
    };

    const existingProd = (augmentedProduction || []).find(p => 
      p.order_id === orderId || 
      p.tracking_id === orderId || 
      p.tracking_id === trackingId ||
      (targetOrder?.lead_id && (p.lead_id === targetOrder.lead_id || p.tracking_id === targetOrder.lead_id || p.production_id === `PRD-${targetOrder.lead_id}`)) ||
      p.production_id === `PRD-${orderId}`
    );
    const pId = existingProd?.production_id || `PRD-${targetOrder?.lead_id || orderId}`;

    const newProd: any = {
      ...(existingProd || {}),
      production_id: pId,
      tracking_id: trackingId,
      editor_assigned: existingProd?.editor_assigned || 'Unassigned',
      raw_footage_location: newRawFootage.server_path,
      editing_status: existingProd?.editing_status || 'Raw Footage Received',
      remarks: existingProd?.remarks || 'Raw footage uploaded. Awaiting editor assignment.',
      order_id: orderId,
      lead_id: targetOrder?.lead_id || '',
      customer_name: targetOrder?.customer_name || existingProd?.customer_name || '',
      event_id: existingProd?.event_id || targetOrder?.event_type || '',
      assigned_team: targetOrder?.assigned_team || existingProd?.assigned_team || 'Unassigned',
      final_consolidated_drive_link: newRawFootage.server_path,
      current_status: existingProd?.current_status || 'Raw Footage Received',
      created_at: existingProd?.created_at || new Date().toISOString()
    };

    const previousStage = targetOrder ? targetOrder.current_stage : 'Event Scheduled';
    const timestamp = new Date().toISOString();

    // Execute all independent status and record updates in parallel
    const [r1, r2, r3, rRf, rProd] = await Promise.all([
      pushUpdate('operations', 'order_id', orderId, { event_status: 'Completed' }),
      pushUpdate('orders', 'order_id', orderId, { 
        current_stage: 'Event Completed',
        updated_by: currentUserName,
        updated_at: timestamp
      }),
      targetOrder
        ? pushUpdate('leads', 'lead_id', targetOrder.lead_id, { 
            status: 'Event Completed',
            current_status: 'Event Completed',
            updated_by: currentUserName,
            updated_at: timestamp
          })
        : Promise.resolve({ success: true } as any),
      pushUpsert('raw_footage', newRawFootage),
      pushUpsert('production', newProd)
    ]);

    if (!r1?.success) throw new Error("Failed to update operations status");
    if (!r2?.success) throw new Error("Failed to update order status");
    if (targetOrder && !r3?.success) throw new Error("Failed to update lead status");
    if (!rRf?.success) throw new Error("Failed to insert/update raw footage: " + rRf?.error);
    if (!rProd?.success) throw new Error("Failed to insert/update production data: " + rProd?.error);

    setRawFootage(prev => {
      const idx = prev.findIndex(f => f.order_id === orderId || f.tracking_id === trackingId);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = { ...copy[idx], ...newRawFootage };
        return copy;
      }
      return [newRawFootage, ...prev];
    });

    setProduction(prev => {
      const filtered = prev.filter(p => 
        p.production_id !== pId && 
        p.order_id !== orderId && 
        p.tracking_id !== trackingId &&
        !(targetOrder?.lead_id && (p.lead_id === targetOrder.lead_id || p.tracking_id === targetOrder.lead_id))
      );
      return [newProd, ...filtered];
    });

    //  // Disabled to prevent full reload

    const customerName = targetOrder ? targetOrder.customer_name : 'Customer';
    const eventName = targetOrder ? (targetOrder.event_type || targetOrder.package_name || 'Event') : 'Wedding';

    // 1. Event Completed for Operations Team and Business Owner
    addNotification({
      user_id: 'All',
      project_id: orderId,
      task_id: 'Operations Completion',
      notification_type: 'Event Completed',
      title: '✅ Event Completed',
      message: `${eventName} coverage has been completed. Customer: ${customerName}.`,
      recipient_role: 'Operations Team'
    });
    addNotification({
      user_id: 'All',
      project_id: orderId,
      task_id: 'Operations Completion',
      notification_type: 'Event Completed',
      title: '✅ Event Completed',
      message: `${eventName} coverage has been completed. Customer: ${customerName}.`,
      recipient_role: 'Business Owner'
    });

    // 2. New Event Ready for Editing for Production Team
    addNotification({
      user_id: 'All',
      project_id: orderId,
      task_id: 'Editing Ready',
      notification_type: 'New Event Ready for Editing',
      title: '🎥 New Event Ready for Editing',
      message: `Raw footage for "${eventName}" (Order: ${orderId}) is ready for editing. Customer: ${customerName}.`,
      recipient_role: 'Production Team'
    });

    logActivity(`Marked Event Completed for Order ${orderId}. Raw Footage recorded: ${trackingId}`, 'Operations', orderId, previousStage, 'Event Completed');
  };

  // 6. Production updates (Editing progress, review, approval)
  const updateProduction = async (
    productionId: string, 
    updates: Partial<Omit<Production, 'production_id' | 'tracking_id'>>
  ) => {
    let trackingIdToUpdate = '';
    
    // De-mock production ID if it is PRD-lead_id
    const inferredTrackingId = productionId.startsWith('PRD-') ? productionId.replace('PRD-', '') : productionId;
    let targetProd = augmentedProduction.find((p) => p.production_id === productionId || p.tracking_id === inferredTrackingId);

    // Map Client Accepted to Client Acceptance to ensure proper status history synchronization
    if (updates.editing_status === 'Client Accepted' || updates.editing_status === 'Client Acceptance') {
      updates.editing_status = 'Client Acceptance' as any;
      updates.current_status = 'Client Acceptance' as any;
      updates.production_status = 'Client Acceptance' as any;
    }
    if (updates.production_status === 'Client Accepted') {
      updates.production_status = 'Client Acceptance' as any;
    }
    if (updates.current_status === 'Client Accepted') {
      updates.current_status = 'Client Acceptance' as any;
    }

    let previousStage: CurrentStage = 'Raw Footage Received';
    if (targetProd) {
      const rf = rawFootage.find((f) => f.tracking_id === targetProd.tracking_id);
      const linkedOrder = rf ? augmentedOrders.find((o) => o.order_id === rf.order_id) : undefined;
      if (linkedOrder) {
        previousStage = linkedOrder.current_stage;
      }
    } else {
      // Look up in leads
      const linkedLead = leads.find(l => l.lead_id === inferredTrackingId);
      if (linkedLead) {
        previousStage = linkedLead.status as any;
      }
    }

    const orderName = 'Project';
    const oId = inferredTrackingId;

    // Automatically set dates when stages are completed
    if (updates.editing_status) {
      const todayDateStr = new Date().toISOString().split('T')[0];
      if (updates.editing_status === 'Editing Started') {
        updates.editing_start_date = todayDateStr;
      } else if (['Project Delivered', 'Delivered', 'Completed'].includes(updates.editing_status)) {
        updates.delivery_date = todayDateStr;
        updates.actual_delivery_date = todayDateStr;
      }
    }

    // Send notifications if needed
    if (updates.editor_assigned && updates.editor_assigned !== 'Unassigned') {
      const oldEditor = targetProd?.editor_assigned;
      if (!oldEditor || oldEditor === 'Unassigned' || oldEditor === '') {
        addNotification({
          user_id: updates.editor_assigned,
          project_id: productionId,
          task_id: 'Editing',
          notification_type: 'Task Assigned',
          title: 'Editing Task Assigned',
          message: `A new editing task (Order: ${oId}) has been assigned to ${updates.editor_assigned}.`,
          recipient_role: 'Production Team'
        });
      } else if (oldEditor !== updates.editor_assigned) {
        addNotification({
          user_id: updates.editor_assigned,
          project_id: productionId,
          task_id: 'Editing',
          notification_type: 'Task Reassigned',
          title: 'Editing Task Reassigned',
          message: `Editing task (Order: ${oId}) has been reassigned from ${oldEditor} to ${updates.editor_assigned}.`,
          recipient_role: 'Production Team'
        });
      }
    }

    if (updates.editing_status && (!targetProd || updates.editing_status !== targetProd.editing_status)) {
      const status = updates.editing_status;
      if (status === 'Client Review Sent') {
        addNotification({
          user_id: targetProd?.editor_assigned || 'Unassigned',
          project_id: productionId,
          task_id: 'Editing',
          notification_type: 'Task Completed',
          title: 'Editing Task Completed',
          message: `Editing completed by ${targetProd?.editor_assigned || 'Editor'} (Order: ${oId}). Sent for customer review.`,
          recipient_role: 'Operations Team'
        });
      } else if (status === 'Revision Required') {
        addNotification({
          user_id: targetProd?.editor_assigned || 'Unassigned',
          project_id: productionId,
          task_id: 'Review',
          notification_type: 'Revision Requested',
          title: 'Project Revision Requested',
          message: `Revision was requested (Order: ${oId}). Status updated to Revision Required.`,
          recipient_role: 'Production Team'
        });
      } else if (status === 'Final Approval') {
        addNotification({
          user_id: targetProd?.editor_assigned || 'Unassigned',
          project_id: productionId,
          task_id: 'Review',
          notification_type: 'Project Approved',
          title: 'Project Customer Approved',
          message: `Project (Order: ${oId}) was approved by the customer.`,
          recipient_role: 'All'
        });
      }
    }

    const timestamp = new Date().toISOString();

    // Ensure raw footage row exists if needed before inserting production
    if (!targetProd) {
      let tempOrder = augmentedOrders.find(o => o.order_id === inferredTrackingId || o.lead_id === inferredTrackingId);
      if (!tempOrder) {
        const rf = rawFootage.find(f => f.tracking_id === inferredTrackingId || f.order_id === inferredTrackingId);
        if (rf) {
          tempOrder = augmentedOrders.find(o => o.order_id === rf.order_id);
        }
      }
      if (tempOrder) {
        const rfExists = rawFootage.some(f => f.tracking_id === inferredTrackingId);
        if (!rfExists) {
          const dummyRF = {
            tracking_id: inferredTrackingId,
            order_id: tempOrder.order_id,
            event_completed_date: tempOrder.event_date || new Date().toISOString().split('T')[0],
            raw_received: false,
            server_path: '',
            uploaded_by: currentUserName,
            uploaded_date: new Date().toISOString(),
            status: 'Pending'
          };
          const rRF = await pushInsert('raw_footage', dummyRF);
          if (rRF?.success) {
            setRawFootage(prev => [dummyRF as any, ...prev]);
          } else {
            console.warn("[updateProduction] Failed to auto-insert raw_footage placeholder:", rRF?.error);
          }
        }
      }
    }

    // Normalize status updates according to workflow rules
    const incomingStatus = updates.current_status || updates.editing_status || updates.production_status;
    if (incomingStatus) {
      const norm = normalizeProductionStatus(updates.editing_status, updates.current_status, updates.production_status);
      updates.editing_status = norm.editing_status;
      updates.current_status = norm.current_status;
      updates.production_status = norm.production_status;
    }

    // Set production state in Supabase
    try {

      if (targetProd) {
        const rProd = await pushUpdate('production', 'production_id', targetProd.production_id, updates);
        if (!rProd?.success) {
          console.warn("[updateProduction] DB operation failed for production table update:", rProd?.error);
          throw new Error(rProd?.error || "DB operation failed for production table update");
        } else {
          setProduction(prev => prev.map(p => p.production_id === targetProd.production_id ? { ...p, ...updates } : p));
        }

        // Also update any secondary production records linked to this project
        const secondaryProds = augmentedProduction.filter(p => 
          p.production_id !== targetProd?.production_id && (
            p.tracking_id === targetProd?.tracking_id ||
            p.order_id === targetProd?.tracking_id ||
            p.tracking_id === inferredTrackingId ||
            p.order_id === inferredTrackingId ||
            (targetProd?.order_id && p.order_id === targetProd.order_id) ||
            (targetProd?.lead_id && p.lead_id === targetProd.lead_id)
          )
        );
        for (const sp of secondaryProds) {
          pushUpdate('production', 'production_id', sp.production_id, updates).catch(e => console.warn("[updateProduction] secondary update:", e));
          setProduction(prev => prev.map(p => p.production_id === sp.production_id ? { ...p, ...updates } : p));
        }
      } else {
        const targetOrder = augmentedOrders.find(o => o.order_id === inferredTrackingId || o.lead_id === inferredTrackingId);
        const existingByOrder = augmentedProduction.find(p => 
          p.order_id === inferredTrackingId || 
          p.tracking_id === inferredTrackingId ||
          (targetOrder && (p.lead_id === targetOrder.lead_id || p.order_id === targetOrder.order_id))
        );
        const resolvedPId = existingByOrder?.production_id || (productionId.startsWith('PRD-') ? productionId : `PRD-${productionId}`);
        const newProd: Production = {
          ...(existingByOrder || {}),
          production_id: resolvedPId,
          tracking_id: inferredTrackingId,
          editor_assigned: updates.editor_assigned || existingByOrder?.editor_assigned || 'Unassigned',
          editing_status: (updates.editing_status || existingByOrder?.editing_status || previousStage || 'Raw Footage Received') as any,
          remarks: updates.remarks || existingByOrder?.remarks || '',
          project_priority: updates.project_priority || existingByOrder?.project_priority || 'Medium',
          raw_footage_location: updates.raw_footage_location || existingByOrder?.raw_footage_location || '',
          target_delivery_date: updates.target_delivery_date || existingByOrder?.target_delivery_date || '',
          expected_delivery_date: updates.expected_delivery_date || existingByOrder?.expected_delivery_date || '',
          ...updates
        };
        const rProd = await pushUpsert('production', newProd);
        if (!rProd?.success) {
          console.warn("[updateProduction] DB operation failed for production table upsert:", rProd?.error);
          throw new Error(rProd?.error || "DB operation failed for production table upsert");
        } else {
          setProduction(prev => {
            const filtered = prev.filter(p => 
              p.production_id !== resolvedPId && 
              p.tracking_id !== inferredTrackingId && 
              !(p.order_id && p.order_id === inferredTrackingId) &&
              !(targetOrder?.order_id && p.order_id === targetOrder.order_id)
            );
            return [newProd, ...filtered];
          });
        }
      }

      // If updating to Client Acceptance, synchronize editor assignments as well
      if (updates.editing_status === 'Client Acceptance' || updates.current_status === 'Client Acceptance') {
        const linkedAssigns = (editorAssignments || []).filter(a =>
          a.production_id === productionId ||
          a.production_id === targetProd?.production_id ||
          a.order_id === inferredTrackingId ||
          a.production_id === inferredTrackingId ||
          (targetProd && (a.order_id === targetProd.order_id || a.order_id === targetProd.tracking_id || a.production_id === targetProd.tracking_id))
        );
        for (const la of linkedAssigns) {
          pushUpdate('editor_assignments', 'assignment_id', la.assignment_id, {
            status: 'Client Acceptance'
          }).catch(e => console.warn("[updateProduction] Editor assignment status sync error:", e));
        }
        setEditorAssignments(prev => prev.map(a => {
          const isLinked = a.production_id === productionId ||
            a.production_id === targetProd?.production_id ||
            a.order_id === inferredTrackingId ||
            a.production_id === inferredTrackingId ||
            (targetProd && (a.order_id === targetProd.order_id || a.order_id === targetProd.tracking_id || a.production_id === targetProd.tracking_id));
          return isLinked ? { ...a, status: 'Client Acceptance' as any } : a;
        }));
      }
    } catch (prodErr: any) {
      console.warn("[updateProduction] Production DB write exception:", prodErr?.message || prodErr);
      throw prodErr;
    }

    const actualTrackingId = targetProd ? targetProd.tracking_id : inferredTrackingId;

    // Find linked order using all possible connections (including order_id, lead_id on targetProd)
    let tgtOrder = augmentedOrders.find(o => 
      (targetProd && (o.order_id === (targetProd as any).order_id || o.lead_id === (targetProd as any).lead_id || o.order_id === targetProd.tracking_id || o.lead_id === targetProd.tracking_id)) ||
      o.order_id === actualTrackingId || 
      o.lead_id === actualTrackingId ||
      o.order_id === inferredTrackingId ||
      o.lead_id === inferredTrackingId ||
      o.order_id === productionId ||
      o.lead_id === productionId
    );
    if (!tgtOrder) {
      const rf = rawFootage.find(f => f.tracking_id === actualTrackingId || f.order_id === actualTrackingId || (targetProd && f.tracking_id === targetProd.tracking_id));
      if (rf) {
        tgtOrder = augmentedOrders.find(o => o.order_id === rf.order_id);
      }
    }

    // Find linked lead using all possible connections
    let tgtLead = leads.find(l => 
      (tgtOrder && l.lead_id === tgtOrder.lead_id) ||
      (targetProd && (l.lead_id === (targetProd as any).lead_id || l.lead_id === targetProd.tracking_id)) ||
      l.lead_id === actualTrackingId ||
      l.lead_id === inferredTrackingId ||
      l.lead_id === inferredTrackingId.replace('PRD-', '') ||
      l.lead_id === productionId
    );

    // Determine Stage to update on Order and Lead
    let nextStage: CurrentStage | null = null;
    if (updates.editing_status) {
      nextStage = updates.editing_status as any;
    } else if (updates.editor_assigned && updates.editor_assigned !== 'Unassigned') {
      nextStage = 'Editor Assigned';
    } else if (targetProd) {
      nextStage = targetProd.editing_status as any;
    }

    // Map strings & enforce Business Owner Review before closure
    if (['Closed', 'Order Closed', 'Project Closed', 'Completed', 'Project Completed'].includes(nextStage as string)) {
      if (currentRole !== 'Business Owner' && updates.editing_status !== 'Order Closed') {
        const tgtPayment = payments.find(p => p.order_id === (tgtOrder?.order_id || actualTrackingId) || p.lead_id === (tgtLead?.lead_id));
        
        const validation = performBusinessOwnerReview(tgtOrder, tgtLead, targetProd, tgtPayment);
        if (!validation.isValid) {
          nextStage = 'Business Owner Review';
          logActivity(
            `Business Owner Review Pending for Order ${tgtOrder?.order_id || actualTrackingId}. Pending items: ${validation.pendingItems.join('; ')}`,
            'Business Owner',
            tgtOrder?.order_id || actualTrackingId,
            previousStage,
            'Business Owner Review'
          );
        } else {
          nextStage = 'Order Closed';
          logActivity(
            `Business Owner Review Completed & Validated. Reviewed By: ${currentUserName || 'Business Owner'}, Review Date & Time: ${new Date().toISOString()}, Final Status: Order Closed. Notes: ${updates.remarks || 'None'}`,
            'Business Owner',
            tgtOrder?.order_id || actualTrackingId,
            'Business Owner Review',
            'Order Closed'
          );
        }
      } else {
        nextStage = 'Order Closed';
        logActivity(
          `Business Owner Review Completed & Order Closed. Reviewed By: ${currentUserName || 'Business Owner'}, Review Date & Time: ${new Date().toISOString()}, Final Status: Order Closed. Notes: ${updates.remarks || 'None'}`,
          'Business Owner',
          tgtOrder?.order_id || actualTrackingId,
          'Business Owner Review',
          'Order Closed'
        );
      }
    } else if (nextStage === 'Project Delivered') {
      nextStage = 'Delivered';
    }

    const leadIdToUpdate = tgtLead?.lead_id || tgtOrder?.lead_id || (actualTrackingId.startsWith('PRD-') ? actualTrackingId.replace('PRD-', '') : actualTrackingId);

    const relatedPromises: Promise<any>[] = [];

    if (nextStage && leadIdToUpdate) {
      const leadUpdates: any = {
        updated_by: currentUserName,
        updated_at: timestamp
      };
      if (nextStage) {
        leadUpdates.status = nextStage;
        leadUpdates.current_status = nextStage;
      }
      if (updates.editor_assigned) {
        leadUpdates.assigned_editor = updates.editor_assigned;
      }
      if (updates.assigned_staff) {
        leadUpdates.assigned_editors = updates.assigned_staff;
      }
      if (updates.target_delivery_date) {
        leadUpdates.delivery_target_date = updates.target_delivery_date;
      }
      if ((updates as any).production_role) {
        leadUpdates.production_role = (updates as any).production_role;
      } else if ((updates as any).assigned_role) {
        leadUpdates.production_role = (updates as any).assigned_role;
      }
      
      setLeads(prev => prev.map(l => l.lead_id === leadIdToUpdate ? { ...l, ...leadUpdates } : l));
      relatedPromises.push(
        pushUpdate('leads', 'lead_id', leadIdToUpdate, leadUpdates).catch(err => console.warn("Lead update warning:", err))
      );
    }

    if (nextStage && tgtOrder) {
      let orderStage = nextStage;
      if (orderStage === 'Client Review Sent') orderStage = 'Customer Review';
      if (orderStage === 'Final Approval') orderStage = 'Approved';

      const isAllowedInOrders = !['Editing In Progress', 'Editor Assigned', 'Internal QC Review', 'Revision Required', 'Revision In Progress'].includes(orderStage);
      if (isAllowedInOrders) {
        const ordUpdates: any = {
          current_stage: orderStage,
          updated_by: currentUserName,
          updated_at: timestamp
        };
        setOrders(prev => prev.map(o => o.order_id === tgtOrder!.order_id ? { ...o, ...ordUpdates } : o));
        relatedPromises.push(
          pushUpdate('orders', 'order_id', tgtOrder.order_id, ordUpdates).catch(err => console.warn("Order stage update warning:", err))
        );
      }
    }
    // Record status history & proof attachment
    if (updates.editing_status && nextStage && (previousStage !== nextStage || updates.client_communication_proof)) {
      const roleParts = (currentUserName && currentUserName.includes('|')) 
        ? currentUserName.split('|') 
        : [currentUserName || 'Production Staff', currentRole || 'Production'];
      const changedBy = roleParts[0];
      const changedByRole = roleParts[1] || currentRole || 'Production';
      const proofToRecord = updates.client_communication_proof || (updates as any).customer_communication_proof || (updates as any).proof_url;

      const newHist = {
        lead_id: leadIdToUpdate || actualTrackingId,
        order_id: tgtOrder?.order_id || actualTrackingId,
        old_status: previousStage,
        new_status: nextStage,
        changed_by: changedBy,
        changed_by_role: changedByRole,
        remarks: updates.remarks || (nextStage === 'Client Acceptance' ? 'Client acceptance approved with communication & consent proof' : `Production status updated to ${nextStage}`),
        proof_url: proofToRecord || null,
        created_at: timestamp
      };

      setStatusHistory(prev => [...prev, newHist as any]);
      relatedPromises.push(
        pushInsert('lead_status_history', newHist).catch(shErr => console.warn("Failed to insert lead_status_history in updateProduction:", shErr))
      );
    }

    if (relatedPromises.length > 0) {
      await Promise.all(relatedPromises);
    }

    // Trigger fresh database fetch to ensure complete synchronization
    fetchFromDb(false).catch(e => console.warn('fetchFromDb sync warning:', e?.message || e));

    logActivity(
      `Updated Production ${productionId}: status=${updates.editing_status || 'unchanged'}`, 
      'Production', 
      productionId,
      previousStage,
      nextStage || previousStage
    );
  };

  // accept raw footage as post-production audit step
  const acceptRawFootage = async (trackingId: string) => {
    const rf = rawFootage.find((f) => f.tracking_id === trackingId);
    if (!rf) return;

    const orderId = rf.order_id;
    const previousStage = augmentedOrders.find((o) => o.order_id === orderId)?.current_stage || 'Event Completed';
    const timestamp = new Date().toISOString();

    const targetOrder = augmentedOrders.find((o) => o.order_id === orderId);
    const [r1, r2, r3] = await Promise.all([
      pushUpdate('raw_footage', 'tracking_id', trackingId, { status: 'Received' }),
      pushUpdate('orders', 'order_id', orderId, { 
        current_stage: 'Raw Footage Received',
        updated_by: currentUserName,
        updated_at: timestamp
      }),
      targetOrder
        ? pushUpdate('leads', 'lead_id', targetOrder.lead_id, { 
            status: 'Raw Footage Received',
            current_status: 'Raw Footage Received',
            updated_by: currentUserName,
            updated_at: timestamp
          })
        : Promise.resolve({ success: true } as any)
    ]);

    if (!r1?.success) {
      throw new Error("Failed to update raw footage status in database.");
    }
    if (!r2?.success) {
      throw new Error("Failed to update order status in database.");
    }
    if (targetOrder && !r3?.success) {
      throw new Error("Failed to update lead status in database.");
    }

    //  // Disabled to prevent full reload

    logActivity(`Audited & accepted Raw Footage for Order: ${orderId}. Assigned to editing pipelines.`, 'Production', orderId, previousStage, 'Raw Footage Received');
  };

  const confirmRawFootageReceived = async (
    orderId: string,
    footageLink?: string,
    storageType?: string,
    uploadNotes?: string,
    paymentCollectionStatus?: string,
    additionalReceived?: number,
    transactionId?: string
  ) => {
    // 1. Identify target order and corresponding lead with complete precision
    const targetOrder = augmentedOrders.find((o) => o.order_id === orderId || o.lead_id === orderId) || orders.find((o) => o.order_id === orderId || o.lead_id === orderId);
    
    let matchedLead = leads.find((l) => 
      (targetOrder?.lead_id && l.lead_id === targetOrder.lead_id) ||
      l.lead_id === orderId ||
      l.order_id === orderId ||
      (targetOrder && targetOrder.customer_name && targetOrder.mobile && l.customer_name === targetOrder.customer_name && l.mobile === targetOrder.mobile)
    );

    if (!matchedLead && orderId.startsWith('OR')) {
      const numPart = orderId.replace(/\D/g, '');
      if (numPart) {
        matchedLead = leads.find(l => l.lead_id.replace(/\D/g, '') === numPart || l.lead_id === `LD${numPart.padStart(3, '0')}`);
      }
    }

    const effOrderId = targetOrder?.order_id || (orderId.startsWith('OR') ? orderId : (matchedLead ? (matchedLead.lead_id.startsWith('LD') ? `OR${matchedLead.lead_id.replace(/\D/g, '').padStart(3, '0')}` : matchedLead.lead_id) : orderId));
    const effLeadId = targetOrder?.lead_id || matchedLead?.lead_id || (orderId.startsWith('LD') ? orderId : (matchedLead ? matchedLead.lead_id : (orderId.startsWith('OR') ? `LD${orderId.replace(/\D/g, '').padStart(3, '0')}` : undefined)));
    const previousStage = targetOrder?.current_stage || matchedLead?.current_status || matchedLead?.status || 'Footage Handover';
    const targetStage: CurrentStage = 'Verified Footage';

    const resolvedLink = (footageLink && footageLink.trim()) ? footageLink.trim() : `s3://photocrew-vault-production/2026/${effOrderId}-shoot/raw/`;
    const timestamp = new Date().toISOString();

    // 2. Save consolidated raw footage record WITHOUT overwriting individual staff assignment_id rows
    let existingRf = rawFootage.find(
      f => !f.assignment_id && (f.order_id === effOrderId || (effLeadId && f.order_id === effLeadId))
    );
    let trackingId = existingRf?.tracking_id || `TRK-${Math.floor(2012 + Math.random() * 850)}`;
    const todayYyyyMmDd = timestamp.split('T')[0];

    const finalRf: RawFootage = {
      tracking_id: trackingId,
      order_id: effOrderId,
      event_completed_date: existingRf?.event_completed_date || todayYyyyMmDd,
      raw_received: true,
      server_path: resolvedLink,
      drive_link: resolvedLink,
      uploaded_by: currentUserName || 'Operations Team',
      uploaded_date: timestamp,
      status: 'Received',
      storage_type: storageType || 'Google Drive',
      upload_notes: uploadNotes || '',
    };

    const orderUpdates = { 
      current_stage: targetStage,
      order_status: 'Confirmed',
      updated_by: currentUserName || 'Operations Team',
      updated_at: timestamp
    };
    const opUpdates = { 
      event_status: targetStage,
      Upload_Notes_Remarks: uploadNotes || '',
      upload_notes_remarks: uploadNotes || '',
      Raw_Footage_Drive_Link: resolvedLink,
      raw_footage_drive_link: resolvedLink,
      Consolidated_Drive_Link: resolvedLink,
      consolidated_drive_link: resolvedLink,
      updated_by: currentUserName || 'Operations Team',
      updated_at: timestamp
    };

    const newHist = {
      lead_id: effLeadId || effOrderId,
      order_id: effOrderId,
      old_status: previousStage,
      new_status: targetStage,
      changed_by: currentUserName || 'Operations Team',
      changed_by_role: 'Operations Team',
      remarks: `Verified footage with consolidated link: ${resolvedLink}`,
      created_at: timestamp
    };
    const newEquipmentHist = {
      lead_id: effLeadId || effOrderId,
      order_id: effOrderId,
      equipment_name: 'Raw Footage Verification',
      equipment_status: 'Verified Footage',
      returned_by: currentUserName || 'Operations Team',
      returned_at: timestamp,
      remarks: JSON.stringify({
        raw_footage_link: resolvedLink,
        current_status: 'Verified Footage',
        proof_type: 'Verified Footage',
        uploaded_by: currentUserName || 'Operations Team'
      }),
      created_at: timestamp
    };

    const paymentTask = (async () => {
      if (!paymentCollectionStatus || !targetOrder) return;
      const existingPayment = augmentedPayments.find(p => p.order_id === effOrderId);
      const totalAmount = targetOrder.quotation_amount || 0;
      const advanceAmount = targetOrder.advance_received || 0;
      const finalReceived = additionalReceived || 0;

      let payStatus: PaymentStatus = 'Pending';
      let balanceDue = totalAmount - advanceAmount - finalReceived;

      if (paymentCollectionStatus === 'Full Payment Received') {
        payStatus = 'Fully Paid';
        balanceDue = 0;
      } else if (paymentCollectionStatus === 'Partial Payment Received') {
        payStatus = 'Partially Paid';
      } else if (paymentCollectionStatus === 'Payment Pending') {
        payStatus = 'Pending';
        balanceDue = totalAmount - advanceAmount;
      }

      const payId = existingPayment?.payment_id || `PAY-${Math.floor(3000 + Math.random() * 1000)}`;
      const updatedPayment: Payment = {
        payment_id: payId,
        order_id: effOrderId,
        quotation_amount: totalAmount,
        advance_received: advanceAmount,
        final_payment_received: paymentCollectionStatus === 'Full Payment Received' ? (totalAmount - advanceAmount) : finalReceived,
        balance_due: balanceDue < 0 ? 0 : balanceDue,
        payment_status: payStatus,
        payment_collection_status: paymentCollectionStatus,
        additional_received: paymentCollectionStatus === 'Full Payment Received' ? (totalAmount - advanceAmount) : finalReceived,
        payment_date: new Date().toISOString().split('T')[0],
        transaction_id: transactionId || existingPayment?.transaction_id || undefined,
      };

      if (existingPayment) {
        const rPay = await pushUpdate('payments', 'payment_id', payId, updatedPayment);
        if (!rPay?.success) console.warn("Failed to update payment details: " + rPay?.error);
      } else {
        const rPay = await pushInsert('payments', updatedPayment);
        if (!rPay?.success) console.warn("Failed to insert payment details: " + rPay?.error);
      }
    })();

    // Stage 1: Execute all independent raw_footage, order, lead, operations, staff_assignments, lead_events, payment, and history writes in parallel
    const [rRf, rOrd, rLead, rOp] = await Promise.all([
      pushUpsert('raw_footage', finalRf),
      pushUpdate('orders', 'order_id', effOrderId, orderUpdates),
      effLeadId
        ? pushUpdate('leads', 'lead_id', effLeadId, { 
            status: targetStage,
            current_status: targetStage,
            updated_by: currentUserName || 'Operations Team',
            updated_at: timestamp
          })
        : Promise.resolve({ success: true } as any),
      pushUpdate('operations', 'order_id', effOrderId, opUpdates),
      effLeadId ? pushUpdate('orders', 'lead_id', effLeadId, orderUpdates).catch(() => {}) : Promise.resolve(),
      pushUpdate('staff_assignments', 'order_id', effOrderId, {
        task_status: targetStage,
        assignment_status: 'Completed',
        updated_by: currentUserName || 'Operations Team',
        updated_at: timestamp
      }).catch(e => console.warn("Failed to update staff assignments by order_id:", e)),
      effLeadId
        ? pushUpdate('staff_assignments', 'lead_id', effLeadId, {
            task_status: targetStage,
            assignment_status: 'Completed',
            updated_by: currentUserName || 'Operations Team',
            updated_at: timestamp
          }).catch(e => console.warn("Failed to update staff assignments by lead_id:", e))
        : Promise.resolve(),
      effLeadId
        ? pushUpdate('lead_events', 'lead_id', effLeadId, { proof_type: targetStage, updated_at: timestamp }).catch(() => {})
        : Promise.resolve(),
      paymentTask,
      pushInsert('lead_status_history', newHist).catch(() => {}),
      pushInsert('lead_equipment_history', newEquipmentHist).catch(() => {})
    ]);

    if (!rRf?.success) {
      console.error("[confirmRawFootageReceived] Failed to save raw footage record:", rRf?.error);
      throw new Error(`Failed to save raw footage record: ${rRf?.error || 'Database save failed'}`);
    }
    if (effLeadId && !rLead?.success) {
      console.error("[confirmRawFootageReceived] Failed to update leads table:", rLead?.error);
      throw new Error(`Failed to update lead status to Verified Footage: ${rLead?.error || 'Database update failed'}`);
    }

    const actualTrackingId = (rRf as any)?.data?.[0]?.tracking_id || existingRf?.tracking_id || trackingId;

    setStatusHistory(prev => {
      const updated = [...prev, newHist];
      try { localStorage.setItem('erp_status_history', JSON.stringify(updated)); } catch (_) {}
      return updated;
    });
    setLeadEquipmentHistory(prev => [newEquipmentHist, ...prev]);

    // Stage 2: Run conditional upserts (orders/operations if missing) + production upsert in parallel
    let existingProd = augmentedProduction.find(p => 
      p.tracking_id === actualTrackingId || 
      p.tracking_id === effOrderId || 
      p.order_id === effOrderId ||
      (effLeadId && (p.lead_id === effLeadId || p.tracking_id === effLeadId || p.production_id === `PRD-${effLeadId}`)) ||
      p.production_id === `PRD-${effOrderId}`
    );
    let pId = existingProd?.production_id || `PRD-${effLeadId || effOrderId}`;

    const prodEditingStatus = (existingProd?.editing_status && !['Footage Handover', 'Raw Footage Received', 'Pending'].includes(existingProd.editing_status))
      ? existingProd.editing_status
      : 'Verified Footage';

    const newProd: any = {
      production_id: pId,
      tracking_id: actualTrackingId,
      editor_assigned: existingProd?.editor_assigned || 'Unassigned',
      raw_footage_location: resolvedLink,
      editing_status: prodEditingStatus,
      production_status: prodEditingStatus,
      remarks: `Raw footage received via ${storageType || 'Google Drive'}. ${uploadNotes || ''}`,
      order_id: effOrderId,
      lead_id: effLeadId || targetOrder?.lead_id || '',
      customer_name: targetOrder?.customer_name || matchedLead?.customer_name || 'Client',
      event_id: existingProd?.event_id || targetOrder?.event_type || 'Main Event',
      assigned_team: targetOrder?.assigned_team || 'Unassigned',
      final_consolidated_drive_link: resolvedLink,
      proof_url: resolvedLink,
      current_status: prodEditingStatus,
      created_at: existingProd?.created_at || timestamp
    };

    const stage2Tasks: Promise<any>[] = [];
    const orderAlreadyInDb = orders.some(o => o.order_id === effOrderId);
    if (!rOrd?.success || !orderAlreadyInDb) {
      const fullOrderRecord = {
        order_id: effOrderId,
        lead_id: effLeadId || null,
        customer_name: targetOrder?.customer_name || matchedLead?.customer_name || 'Client',
        mobile: targetOrder?.mobile || matchedLead?.mobile || '',
        event_type: targetOrder?.event_type || matchedLead?.event_type || 'Main Event',
        event_date: targetOrder?.event_date || matchedLead?.event_date || timestamp.split('T')[0],
        current_stage: targetStage,
        order_status: 'Confirmed',
        quotation_amount: targetOrder?.quotation_amount || matchedLead?.budget || 0,
        sales_person: targetOrder?.sales_person || matchedLead?.sales_person || 'Sales Team',
        created_at: targetOrder?.created_at || timestamp,
        updated_by: currentUserName || 'Operations Team',
        updated_at: timestamp
      };
      stage2Tasks.push(pushUpsert('orders', fullOrderRecord).catch(e => console.warn("[confirmRawFootageReceived] Order upsert warning:", e)));
    }
    if (!rOp?.success) {
      stage2Tasks.push(pushUpsert('operations', {
        operation_id: `OP-${effOrderId}`,
        order_id: effOrderId,
        photographer_assigned: 'Unassigned',
        videographer_assigned: 'Unassigned',
        drone_operator_assigned: 'Unassigned',
        assistant_assigned: 'Unassigned',
        equipment_kit: '',
        reporting_time: '08:00',
        ...opUpdates
      }).catch(e => console.warn("Failed to upsert operations record:", e)));
    }
    stage2Tasks.push((async () => {
      try {
        const rProd = await pushUpsert('production', newProd);
        if (!rProd?.success) {
          console.warn("[confirmRawFootageReceived] Production upsert warning:", rProd?.error);
        } else {
          setProduction(prev => {
            const filtered = prev.filter(p => 
              p.production_id !== newProd.production_id && 
              p.production_id !== pId &&
              p.tracking_id !== actualTrackingId &&
              p.order_id !== effOrderId &&
              p.tracking_id !== effOrderId &&
              !(effLeadId && (p.lead_id === effLeadId || p.tracking_id === effLeadId))
            );
            return [newProd, ...filtered];
          });
        }
      } catch (prodErr) {
        console.warn("[confirmRawFootageReceived] Production upsert error:", prodErr);
      }
    })());

    await Promise.all(stage2Tasks);

    // 11. Directly update local state for immediate reactivity (no page refresh required)
    setOrders(prev => {
      const updated = prev.map(o => (o.order_id === effOrderId || (effLeadId && (o.lead_id === effLeadId || o.order_id === effLeadId))) ? { ...o, current_stage: targetStage, order_status: 'Confirmed' } : o);
      try { localStorage.setItem('erp_orders', JSON.stringify(updated)); } catch (_) {}
      return updated;
    });
    if (effLeadId) {
      setLeads(prev => {
        const updated = prev.map(l => (l.lead_id === effLeadId || l.order_id === effOrderId) ? { ...l, status: targetStage, current_status: targetStage } : l);
        try { localStorage.setItem('erp_leads', JSON.stringify(updated)); } catch (_) {}
        return updated;
      });
    }
    setStaffAssignments(prev => {
      const updated = prev.map(sa => (sa.order_id === effOrderId || (effLeadId && sa.lead_id === effLeadId)) ? { ...sa, task_status: 'Verified Footage', assignment_status: 'Completed', raw_footage_link: sa.raw_footage_link || resolvedLink } : sa);
      try { localStorage.setItem('erp_staff_assignments', JSON.stringify(updated)); } catch (_) {}
      return updated;
    });

    setOperations(prev => {
      let found = false;
      const updated = prev.map(op => {
        if (op.order_id === effOrderId) {
          found = true;
          return {
            ...op,
            event_status: 'Verified Footage',
            Upload_Notes_Remarks: uploadNotes || '',
            upload_notes_remarks: uploadNotes || '',
            Raw_Footage_Drive_Link: resolvedLink,
            raw_footage_drive_link: resolvedLink,
            Consolidated_Drive_Link: resolvedLink,
            consolidated_drive_link: resolvedLink
          };
        }
        return op;
      });
      if (!found) {
        return [...updated, {
          operation_id: `OP-${effOrderId}`,
          order_id: effOrderId,
          photographer_assigned: 'Unassigned',
          videographer_assigned: 'Unassigned',
          drone_operator_assigned: 'Unassigned',
          assistant_assigned: 'Unassigned',
          equipment_kit: '',
          reporting_time: '08:00',
          event_status: 'Verified Footage',
          updated_by: currentUserName || 'Operations Team',
          Upload_Notes_Remarks: uploadNotes || '',
          upload_notes_remarks: uploadNotes || '',
          Raw_Footage_Drive_Link: resolvedLink,
          raw_footage_drive_link: resolvedLink,
          Consolidated_Drive_Link: resolvedLink,
          consolidated_drive_link: resolvedLink
        }];
      }
      return updated;
    });

    setRawFootage(prev => {
      const idx = prev.findIndex(f => f.order_id === effOrderId || f.tracking_id === actualTrackingId);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = { ...finalRf, tracking_id: actualTrackingId };
        return copy;
      }
      return [{ ...finalRf, tracking_id: actualTrackingId }, ...prev];
    });

    addNotification({
      user_id: 'All',
      project_id: effOrderId,
      task_id: 'Editing',
      notification_type: 'Task Assigned',
      title: 'New Raw Footage Received',
      message: `Raw footage for "${targetOrder?.package_name || 'Shoot'}" (Order: ${effOrderId}) has been received and verified. Storage Type: ${storageType || 'Google Drive'}. Ready for editing!`,
      recipient_role: 'Production Team'
    });

    logActivity(`Raw Footage Received and Confirmed in system for Order: ${effOrderId}. Drive Link: ${resolvedLink}. Storage: ${storageType || 'Google Drive'}`, 'Operations', effOrderId, previousStage, targetStage);

    // Broadcast synchronization events
    window.dispatchEvent(new CustomEvent('staff_status_updated'));
    window.dispatchEvent(new CustomEvent('order_status_updated', { detail: { orderId: effOrderId, leadId: effLeadId, status: 'Verified Footage' } }));
    broadcastSyncPing();
  };

  const updateOrderStage = async (orderId: string, stage: CurrentStage) => {
    const targetOrder = augmentedOrders.find((o) => o.order_id === orderId || o.lead_id === orderId);
    const resolvedOrderId = targetOrder ? targetOrder.order_id : orderId;
    const previousStage = targetOrder ? targetOrder.current_stage : 'Order Confirmed';
    const timestamp = new Date().toISOString();
    
    let targetStageToSave = stage;
    if (stage === 'Client Accepted' as any) {
      targetStageToSave = 'Client Acceptance' as any;
    }

    if (['Closed', 'Order Closed', 'Project Closed', 'Completed'].includes(targetStageToSave as string)) {
      targetStageToSave = 'Order Closed';
      logActivity(
        `Business Owner Review Completed & Order Closed. Reviewed By: ${currentUserName || 'Business Owner'}, Review Date & Time: ${timestamp}, Final Status: Order Closed.`,
        'Business Owner',
        resolvedOrderId,
        previousStage,
        'Order Closed'
      );
    }

    const rOrd = await pushUpdate('orders', 'order_id', resolvedOrderId, { 
      current_stage: targetStageToSave,
      updated_by: currentUserName,
      updated_at: timestamp
    });
    if (!rOrd?.success) {
      throw new Error("Failed to update order stage: " + rOrd?.error);
    } else {
      setOrders(prev => prev.map(o => o.order_id === resolvedOrderId ? { ...o, current_stage: targetStageToSave } : o));
    }

    if (targetOrder) {
      const rLead = await pushUpdate('leads', 'lead_id', targetOrder.lead_id, { 
        status: targetStageToSave,
        current_status: targetStageToSave,
        updated_by: currentUserName,
        updated_at: timestamp
      });
      if (!rLead?.success) {
        throw new Error("Failed to update lead status: " + rLead?.error);
      }
      setLeads(prev => prev.map(l => l.lead_id === targetOrder.lead_id ? { ...l, status: targetStageToSave, current_status: targetStageToSave } : l));
    }

    const isClientAcc = targetStageToSave === 'Client Acceptance' || targetStageToSave === 'Client Accepted' as any;
    const isClosedStage = ['Closed', 'Order Closed', 'Order Close', 'Project Closed', 'Completed'].includes(targetStageToSave as string);

    const linkedProds = augmentedProduction.filter(p => 
      p.tracking_id === resolvedOrderId || 
      p.order_id === resolvedOrderId || 
      p.production_id === resolvedOrderId ||
      (targetOrder && (p.lead_id === targetOrder.lead_id || p.tracking_id === targetOrder.lead_id))
    );

    let prodUpdatePayload: any = null;
    if (isClosedStage) {
      prodUpdatePayload = {
        editing_status: 'Order Closed',
        current_status: targetStageToSave === 'Order Close' ? 'Order Close' : 'Order Closed',
        production_status: 'Order Closed'
      };
    } else if (isClientAcc) {
      prodUpdatePayload = {
        editing_status: 'Client Acceptance',
        current_status: 'Client Acceptance',
        production_status: 'Client Acceptance'
      };
    } else {
      prodUpdatePayload = {
        editing_status: targetStageToSave,
        current_status: targetStageToSave,
        production_status: targetStageToSave
      };
    }

    if (prodUpdatePayload) {
      for (const lp of linkedProds) {
        pushUpdate('production', 'production_id', lp.production_id, prodUpdatePayload).catch(err => console.warn("[updateOrderStage] Production update warning:", err));
      }
      setProduction(prev => prev.map(p => {
        const isLinked = p.tracking_id === resolvedOrderId || p.order_id === resolvedOrderId || p.production_id === resolvedOrderId || (targetOrder && (p.lead_id === targetOrder.lead_id || p.tracking_id === targetOrder.lead_id));
        return isLinked ? { ...p, ...prodUpdatePayload } : p;
      }));

      // Also update linked editor assignments if Client Acceptance or Closed
      if (isClientAcc || isClosedStage) {
        const matchingAssignments = (editorAssignments || []).filter(a => 
          a.order_id === resolvedOrderId || 
          linkedProds.some(lp => lp.production_id === a.production_id)
        );
        for (const ma of matchingAssignments) {
          pushUpdate('editor_assignments', 'assignment_id', ma.assignment_id, {
            status: isClientAcc ? 'Client Acceptance' : 'Completed'
          }).catch(err => console.warn("[updateOrderStage] Editor assignment update warning:", err));
        }
        setEditorAssignments(prev => prev.map(a => 
          (a.order_id === resolvedOrderId || linkedProds.some(lp => lp.production_id === a.production_id))
            ? { ...a, status: (isClientAcc ? 'Client Acceptance' : 'Completed') as any }
            : a
        ));
      }
    }

    // Insert into lead_status_history if stage changed
    if (previousStage !== targetStageToSave) {
      const roleParts = (currentUserName && currentUserName.includes('|')) 
        ? currentUserName.split('|') 
        : [currentUserName || 'System', currentRole || 'System'];
      const changedBy = roleParts[0];
      const changedByRole = roleParts[1] || currentRole || 'System';

      const targetLeadId = targetOrder?.lead_id || (linkedProds[0] as any)?.lead_id || (resolvedOrderId.startsWith('LD') ? resolvedOrderId : null);

      const newHist = {
        lead_id: targetLeadId || resolvedOrderId,
        order_id: resolvedOrderId,
        old_status: previousStage,
        new_status: targetStageToSave,
        changed_by: changedBy,
        changed_by_role: changedByRole,
        remarks: `Order stage updated to ${targetStageToSave}`,
        created_at: timestamp
      };

      setStatusHistory(prev => [...prev, newHist as any]);
      pushInsert('lead_status_history', newHist).catch(err => console.warn("Failed to insert lead_status_history in updateOrderStage:", err));
    }

    fetchFromDb(false).catch(err => console.warn("[updateOrderStage] fetchFromDb sync notice:", err));

    logActivity(`Updated stage for Order ${orderId}`, 'Operations', orderId, previousStage, targetStageToSave);
  };

  // 7. Mark Delivered (Action button)
  const markDelivered = async (trackingId: string, remarks?: string) => {
    const targetFootage = rawFootage.find((rf) => rf.tracking_id === trackingId);
    if (!targetFootage) return;

    const orderId = targetFootage.order_id;
    const previousStage = augmentedOrders.find((o) => o.order_id === orderId)?.current_stage || 'Approved';

    const targetStage: CurrentStage = 'Closed';
    const timestamp = new Date().toISOString();

    const targetProd = augmentedProduction.find((p) => p.tracking_id === trackingId);
    if (targetProd) {
      const linkedOrder = augmentedOrders.find((o) => o.order_id === orderId);
      const orderName = linkedOrder?.package_name || 'Project';
      addNotification({
        user_id: targetProd.editor_assigned,
        project_id: targetProd.production_id,
        task_id: 'Delivery',
        notification_type: 'Project Delivered',
        title: 'Project Delivered to Client',
        message: `Project "${orderName}" (Order: ${orderId}) has been successfully delivered and completed.`,
        recipient_role: 'All'
      });
      addNotification({
        user_id: targetProd.editor_assigned,
        project_id: targetProd.production_id,
        task_id: 'Delivery',
        notification_type: 'Task Completed',
        title: 'Delivery Task Completed',
        message: `Delivery completed for "${orderName}" (Order: ${orderId}).`,
        recipient_role: 'Production Team'
      });
      addNotification({
        user_id: 'All',
        project_id: orderId,
        task_id: 'Delivery',
        notification_type: 'Project Delivered',
        title: '✅ Project Delivered',
        message: `Customer deliverables for "${orderName}" (Order: ${orderId}) have been completed and delivered successfully.`,
        recipient_role: 'Sales Team'
      });
      addNotification({
        user_id: 'All',
        project_id: orderId,
        task_id: 'Delivery',
        notification_type: 'Project Delivered',
        title: '✅ Project Delivered',
        message: `Customer deliverables for "${orderName}" (Order: ${orderId}) have been completed and delivered successfully.`,
        recipient_role: 'Business Owner'
      });
    }

    // Update production, order, and lead stage in parallel
    const prodUpdates = targetProd ? {
      editing_status: 'Delivered',
      customer_review_status: 'Approved',
      delivery_date: timestamp.split('T')[0],
      remarks: `${targetProd.remarks || ''}\n${remarks || 'Delivered to client.'}`
    } : null;
    const tgtOrder = augmentedOrders.find((o) => o.order_id === orderId);

    const [rProd, rOrd, rLead] = await Promise.all([
      targetProd && prodUpdates
        ? pushUpdate('production', 'production_id', targetProd.production_id, prodUpdates)
        : Promise.resolve({ success: true } as any),
      pushUpdate('orders', 'order_id', orderId, { 
        current_stage: targetStage, 
        order_status: 'Delivered',
        updated_by: currentUserName,
        updated_at: timestamp
      }),
      tgtOrder
        ? pushUpdate('leads', 'lead_id', tgtOrder.lead_id, { 
            status: targetStage,
            current_status: targetStage,
            updated_by: currentUserName,
            updated_at: timestamp
          })
        : Promise.resolve({ success: true } as any)
    ]);

    if (targetProd && !rProd?.success) {
      throw new Error("Failed to update production: " + rProd?.error);
    }
    if (!rOrd?.success) {
      throw new Error("Failed to update order status: " + rOrd?.error);
    }
    if (tgtOrder && !rLead?.success) {
      throw new Error("Failed to update lead status: " + rLead?.error);
    }

    if (targetProd && prodUpdates) {
      setProduction(prev => prev.map(p => p.production_id === targetProd.production_id ? { ...p, ...prodUpdates } as any : p));
    }

    setOrders(prev => prev.map(o => {
      if (o.order_id === orderId) {
        return {
          ...o,
          current_stage: targetStage,
          order_status: 'Delivered',
          updated_by: currentUserName,
          updated_at: timestamp
        };
      }
      return o;
    }));

    if (tgtOrder) {
      setLeads(prev => prev.map(l => {
        if (l.lead_id === tgtOrder.lead_id) {
          return {
            ...l,
            status: targetStage,
            current_status: targetStage,
            updated_by: currentUserName,
            updated_at: timestamp
          };
        }
        return l;
      }));
    }

    //  // Disabled to prevent full reload

    logActivity(`Marked Project Delivered to client for Order: ${orderId}`, 'Production', trackingId, previousStage, targetStage);
  };

  // 8. Payments update
  const recordPayment = async (
    orderId: string, 
    amountReceived: number, 
    paymentDate: string, 
    proofUrl?: string,
    transactionId?: string,
    paymentMode?: string,
    paymentNotes?: string,
    paymentType?: string
  ) => {
    const cleanOrderId = String(orderId || '').trim();
    if (!cleanOrderId) throw new Error("Order ID is required to record payment.");

    const actualAmountReceived = Number(amountReceived) || 0;
    if (actualAmountReceived <= 0) throw new Error("Payment amount must be greater than zero.");

    // Resolve linked order to ensure accurate canonical Order ID mapping across all prefix aliases
    const matchingIdsList = getAllMatchingOrderIds(cleanOrderId, null, orders, leads);
    const matchingIdsSet = new Set(matchingIdsList);

    const linkedOrder = orders.find(o => 
      matchingIdsSet.has(o.order_id) || (o.lead_id && matchingIdsSet.has(o.lead_id))
    );
    const resolvedOrderId = linkedOrder?.order_id || cleanOrderId;
    const resolvedLeadId = linkedOrder?.lead_id || (cleanOrderId.startsWith('LD') ? cleanOrderId : undefined);

    if (inFlightRecordPaymentRef.current.has(resolvedOrderId)) {
      throw new Error('A payment submission is already in progress for this order. Please wait.');
    }
    inFlightRecordPaymentRef.current.add(resolvedOrderId);

    try {
      const allResolvedIds = new Set(getAllMatchingOrderIds(resolvedOrderId, resolvedLeadId, orders, leads));

      let targetPayment = augmentedPayments.find((p) => 
        allResolvedIds.has(p.order_id) || (p.lead_id && allResolvedIds.has(p.lead_id))
      ) || payments.find(p => 
        allResolvedIds.has(p.order_id) || (p.lead_id && allResolvedIds.has(p.lead_id))
      );

      const resolvedProofUrl = proofUrl || 'https://photocrew-receipts.s3.amazonaws.com/rec-custom.pdf';
      const finalPaymentType = paymentType || (targetPayment as any)?.Payment_type || targetPayment?.payment_type || 'Event Date Payment';
      const cleanTxnId = (transactionId && typeof transactionId === 'string' && transactionId.trim() !== '' && transactionId.trim() !== 'N/A' && transactionId.trim() !== 'null' && transactionId.trim() !== 'NULL') ? transactionId.trim() : null;
      const resolvedTxnId = cleanTxnId !== null ? cleanTxnId : (targetPayment?.transaction_id || undefined);

      const resolvedPaymentDate = paymentDate 
        ? (paymentDate.includes('T') ? paymentDate : `${paymentDate}T${new Date().toTimeString().split(' ')[0]}`) 
        : new Date().toISOString();

      // Re-fetch live payment_history, orders, and leads from Supabase to enforce strict payment cap across multi-user sessions
      let liveHistList: any[] = paymentHistory || [];
      let liveOrderRow: any = linkedOrder || null;
      let liveLeadRow: any = leads.find(l => l.lead_id === (linkedOrder?.lead_id || resolvedLeadId || cleanOrderId)) || null;
      if (supabaseClient) {
        const idArray = Array.from(allResolvedIds).filter(Boolean);
        const [phRes, ordRes, ldRes] = await Promise.all([
          idArray.length > 0
            ? withTimeout(supabaseClient.from('payment_history').select('*').in('order_id', idArray), 10000, 'Fetch live payment_history').catch(() => ({ data: null }))
            : Promise.resolve({ data: null }),
          withTimeout(supabaseClient.from('orders').select('*').eq('order_id', resolvedOrderId).maybeSingle(), 10000, 'Fetch live order').catch(() => ({ data: null })),
          (resolvedLeadId || linkedOrder?.lead_id)
            ? withTimeout(supabaseClient.from('leads').select('*').eq('lead_id', resolvedLeadId || linkedOrder?.lead_id).maybeSingle(), 10000, 'Fetch live lead').catch(() => ({ data: null }))
            : Promise.resolve({ data: null })
        ]);
        if (Array.isArray(phRes?.data)) liveHistList = phRes.data;
        if (ordRes?.data) liveOrderRow = ordRes.data;
        if (ldRes?.data) liveLeadRow = ldRes.data;
      }

      // 1. Build payment_history record so payments + payment_history writes can run in parallel
      const existingHist = cleanTxnId ? liveHistList.find(h => 
        allResolvedIds.has(String(h.order_id || '').trim()) && 
        h.transaction_id && String(h.transaction_id).trim() === cleanTxnId
      ) : null;

      const histIdToUse = existingHist ? (existingHist.id || existingHist.payment_history_id) : generateUUID();

      const finalQuotationAmount = Math.max(0, Number(
        liveOrderRow?.quotation_amount ??
        liveOrderRow?.final_amount ??
        liveLeadRow?.Final_Quotation_Amount ??
        liveLeadRow?.final_quotation_amount ??
        liveLeadRow?.Final_Package_Amount ??
        liveLeadRow?.final_package_amount ??
        liveLeadRow?.final_amount ??
        targetPayment?.quotation_amount ??
        liveLeadRow?.budget ??
        0
      ));

      const totalPaid = liveHistList
        .filter(h => {
          const hOrderId = String(h.order_id || '').trim();
          const hId = String(h.id || h.payment_history_id || '').trim();
          if (!allResolvedIds.has(hOrderId)) return false;
          if (existingHist && hId === String(histIdToUse)) return false;
          const isRejected = h.approval_status === 'Rejected' ||
            (typeof h.notes === 'string' && (h.notes.includes('Rejected') || h.notes.includes('[REJECTED]') || h.notes.toLowerCase().includes('rejected by business owner')));
          return !isRejected;
        })
        .reduce((sum, h) => sum + (Number(h.amount) || 0), 0);

      const remainingBalance = Math.max(0, finalQuotationAmount - totalPaid);
      if (finalQuotationAmount > 0 && actualAmountReceived > remainingBalance + 0.01) {
        throw new Error(`Payment exceeds the remaining quotation amount. Maximum payable amount is ₹${remainingBalance.toLocaleString('en-IN')}.`);
      }

      const userNote = (paymentNotes && paymentNotes.trim()) ? paymentNotes.trim() : 'Recorded by Sales';
      const noteWithApprovalStatus = `${userNote} - Waiting for Approval`;

      const historyItemPayload = {
        id: histIdToUse,
        order_id: resolvedOrderId,
        amount: actualAmountReceived,
        payment_date: resolvedPaymentDate,
        transaction_id: cleanTxnId || null,
        payment_mode: paymentMode || 'UPI',
        payment_type: finalPaymentType,
        updated_by: currentUserName || 'Sales',
        notes: noteWithApprovalStatus,
        approval_status: 'Waiting for Approval'
      };

      const newPayId = !targetPayment ? `PAY-${Date.now().toString(36).toUpperCase()}-${Math.floor(Math.random() * 10000)}` : '';
      const newPaymentRecord: Payment | null = !targetPayment ? {
        payment_id: newPayId,
        order_id: resolvedOrderId,
        quotation_amount: finalQuotationAmount || actualAmountReceived,
        advance_received: 0,
        balance_due: Math.max(0, (finalQuotationAmount || actualAmountReceived) - actualAmountReceived),
        final_payment_received: 0,
        payment_date: resolvedPaymentDate.split('T')[0],
        payment_status: 'Waiting for Approval',
        transaction_id: resolvedTxnId,
        payment_type: finalPaymentType,
        Payment_type: finalPaymentType
      } : null;

      // 2. Persist payments and payment_history in parallel without duplicate writes or full-table re-fetches
      const paymentWriteTask = (async () => {
        if (targetPayment) {
          const rPay = await pushUpdate('payments', 'payment_id', targetPayment.payment_id, {
            payment_status: 'Waiting for Approval',
            transaction_id: resolvedTxnId,
            payment_type: finalPaymentType,
            Payment_type: finalPaymentType
          });
          if (!rPay?.success && supabaseClient) {
            console.warn("[recordPayment] Proxy update warning, falling back to direct Supabase:", rPay?.error);
            try {
              await withTimeout(
                supabaseClient
                  .from('payments')
                  .update({
                    payment_status: 'Waiting for Approval',
                    transaction_id: resolvedTxnId,
                    payment_type: finalPaymentType,
                    Payment_type: finalPaymentType,
                    updated_at: new Date().toISOString()
                  })
                  .eq('payment_id', targetPayment.payment_id),
                12000,
                'Fallback payments update'
              );
            } catch (_) {}
          }
        } else if (newPaymentRecord) {
          const rPay = await pushInsert('payments', newPaymentRecord);
          if (!rPay?.success && supabaseClient) {
            try {
              await withTimeout(
                supabaseClient.from('payments').upsert(newPaymentRecord, { onConflict: 'payment_id' }),
                12000,
                'Fallback payments upsert'
              );
            } catch (_) {}
          }
        }
      })();

      const historyWriteTask = (async (): Promise<{ saved: boolean; row: any }> => {
        const saveRes = existingHist
          ? await pushUpdate('payment_history', 'id', histIdToUse, historyItemPayload)
          : await pushInsert('payment_history', historyItemPayload);

        if (saveRes?.success) {
          const returnedRow = Array.isArray((saveRes as any).data)
            ? ((saveRes as any).data[0] || historyItemPayload)
            : ((saveRes as any).data || historyItemPayload);
          return { saved: true, row: returnedRow };
        }

        if (saveRes?.error && /exceed|maximum payable|negative|unauthorized|forbidden|authentication/i.test(String(saveRes.error))) {
          throw new Error(saveRes.error);
        }

        if (supabaseClient) {
          const { data: directData, error: directErr } = await withTimeout(
            supabaseClient
              .from('payment_history')
              .upsert(historyItemPayload, { onConflict: 'id' })
              .select(),
            12000,
            'Direct payment_history upsert'
          );
          if (directErr) {
            throw new Error("Database save failed: " + directErr.message);
          }
          if (directData && directData.length > 0) {
            return { saved: true, row: directData[0] };
          }
        }
        return { saved: false, row: historyItemPayload };
      })();

      const [, histResult] = await Promise.all([paymentWriteTask, historyWriteTask]);

      if (!histResult.saved) {
        throw new Error("Failed to save and verify payment in database. Please try again.");
      }

      // 3. Update local React state immediately using persisted records
      if (targetPayment) {
        setPayments(prev => {
          const exists = prev.some(p => p.payment_id === targetPayment!.payment_id);
          const updatedPayment = {
            ...targetPayment!,
            payment_status: 'Waiting for Approval' as PaymentStatus,
            transaction_id: resolvedTxnId,
            Payment_type: finalPaymentType,
            payment_type: finalPaymentType
          };
          if (exists) {
            return prev.map(p => p.payment_id === targetPayment!.payment_id ? { ...p, ...updatedPayment } : p);
          }
          return [...prev, updatedPayment];
        });
      } else if (newPaymentRecord) {
        setPayments(prev => {
          const filtered = prev.filter(p => p.payment_id !== newPaymentRecord.payment_id);
          return [...filtered, newPaymentRecord];
        });
      }

      const persistedHistRow = { ...historyItemPayload, ...(histResult.row || {}) };
      setPaymentHistory(prev => {
        const filtered = prev.filter(h => h.id !== histIdToUse && h.payment_history_id !== histIdToUse);
        return [persistedHistRow, ...filtered];
      });

      // 5. Update local storage for immediate multi-tab sync
      try {
        const saved = localStorage.getItem('pending_payment_approvals');
        const parsed = saved ? JSON.parse(saved) : [];
        const filtered = (Array.isArray(parsed) ? parsed : []).filter((p: any) => p.id !== histIdToUse && p.payment_history_id !== histIdToUse);
        filtered.unshift(historyItemPayload);
        localStorage.setItem('pending_payment_approvals', JSON.stringify(filtered));

        // Remove from rejected if it was previously rejected
        const rejectedSaved = localStorage.getItem('rejected_payment_history_ids');
        if (rejectedSaved) {
          const rejectedSet = new Set(JSON.parse(rejectedSaved));
          rejectedSet.delete(histIdToUse);
          localStorage.setItem('rejected_payment_history_ids', JSON.stringify(Array.from(rejectedSet)));
        }
      } catch (_) {}

      logActivity(`Submitted payment of ₹${actualAmountReceived} for Order ${resolvedOrderId} - Waiting for Approval`, 'Finance', resolvedOrderId);

      broadcastSyncPing();

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('payment-updated', { detail: { orderId: resolvedOrderId } }));
        window.dispatchEvent(new CustomEvent('refresh-pending-payments', { detail: { orderId: resolvedOrderId } }));
      }
    } finally {
      inFlightRecordPaymentRef.current.delete(resolvedOrderId);
    }
  };

  const approvePayment = async (historyId: string, orderId: string) => {
    if (!historyId) return;
    if (inFlightPaymentActionsRef.current.has(historyId)) {
      console.log(`[approvePayment] historyId ${historyId} is already being processed.`);
      return;
    }
    inFlightPaymentActionsRef.current.add(historyId);

    try {
      let targetHistory = paymentHistory.find(h => 
        h.id === historyId || 
        h.payment_history_id === historyId || 
        String(h.id) === String(historyId) ||
        (h.transaction_id && String(h.transaction_id) === String(historyId))
      );
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(historyId);
      if (!targetHistory && supabaseClient && isUuid) {
        const { data } = await supabaseClient.from('payment_history').select('*').eq('id', historyId).maybeSingle();
        if (data) targetHistory = data;
      }

      // Check if already approved
      if (targetHistory && targetHistory.approval_status === 'Approved') {
        console.log(`[approvePayment] Payment ${historyId} is already approved.`);
        return;
      }

      const resolvedOrderId = orderId || targetHistory?.order_id || '';
      const allResolvedIds = new Set(getAllMatchingOrderIds(resolvedOrderId, targetHistory?.order_id, orders, leads));

      const rawNotes = (targetHistory?.notes || '')
        .replace(/ - Waiting for Approval/g, '')
        .replace(/Waiting for Approval/g, '')
        .replace(/ - Approved/g, '')
        .replace(/Approved by Business Owner/g, '')
        .replace(/ - Rejected/g, '')
        .replace(/Rejected by Business Owner/g, '')
        .trim();

      const cleanNotes = rawNotes ? `${rawNotes} - Approved` : 'Approved by Business Owner';

      const updatePayload = { 
        order_id: resolvedOrderId || targetHistory?.order_id,
        transaction_id: targetHistory?.transaction_id || undefined,
        approval_status: 'Approved',
        notes: cleanNotes
      };

      // 1. Single authoritative server-proxy update (with bounded timeout, RLS bypass, and automatic fallback)
      const res = await pushUpdate('payment_history', 'id', historyId, updatePayload);
      if (!res?.success) {
        console.error("Failed to update approval in DB:", res?.error);
        throw new Error(`Failed to approve payment: ${res?.error || 'Database update failed'}`);
      }
      const updatedRow = Array.isArray(res.data) ? res.data[0] : res.data;
      if (updatedRow && typeof updatedRow === 'object') {
        targetHistory = { ...targetHistory, ...updatedRow };
      }

      // 3. Update React payment history state immediately
      setPaymentHistory(prev => prev.map(h => (h.id === historyId || h.payment_history_id === historyId || String(h.id) === String(historyId)) ? { ...h, approval_status: 'Approved', notes: cleanNotes } : h));

      // 4. Update local storage caches
      try {
        const saved = localStorage.getItem('pending_payment_approvals');
        if (saved) {
          const parsed = JSON.parse(saved);
          const filtered = (Array.isArray(parsed) ? parsed : []).filter((p: any) => 
            String(p.id) !== String(historyId) && String(p.payment_history_id) !== String(historyId)
          );
          localStorage.setItem('pending_payment_approvals', JSON.stringify(filtered));
        }

        const rejectedSaved = localStorage.getItem('rejected_payment_history_ids');
        if (rejectedSaved) {
          const rejectedSet = new Set(JSON.parse(rejectedSaved));
          rejectedSet.delete(historyId);
          if (targetHistory?.payment_history_id) rejectedSet.delete(targetHistory.payment_history_id);
          if (targetHistory?.id) rejectedSet.delete(targetHistory.id);
          localStorage.setItem('rejected_payment_history_ids', JSON.stringify(Array.from(rejectedSet)));
        }

        const approvedSaved = localStorage.getItem('approved_payment_history_ids');
        const approvedSet = new Set(approvedSaved ? JSON.parse(approvedSaved) : []);
        approvedSet.add(historyId);
        if (targetHistory?.payment_history_id) approvedSet.add(targetHistory.payment_history_id);
        if (targetHistory?.id) approvedSet.add(targetHistory.id);
        localStorage.setItem('approved_payment_history_ids', JSON.stringify(Array.from(approvedSet)));
      } catch (_) {}

      // 5. Re-fetch live payment_history + parent order/payment before recalculating so concurrent approvals never overwrite each other
      const amountToApply = Number(targetHistory?.amount) || 0;
      let targetPayment = augmentedPayments.find(p => allResolvedIds.has(p.order_id) || (p.lead_id && allResolvedIds.has(p.lead_id))) || payments.find(p => allResolvedIds.has(p.order_id) || (p.lead_id && allResolvedIds.has(p.lead_id)));
      let targetOrder = augmentedOrders.find(o => allResolvedIds.has(o.order_id) || (o.lead_id && allResolvedIds.has(o.lead_id))) || orders.find(o => allResolvedIds.has(o.order_id) || (o.lead_id && allResolvedIds.has(o.lead_id)));

      let sourceHistoryList = paymentHistory;
      if (supabaseClient) {
        const idArray = Array.from(allResolvedIds).filter(Boolean);
        const [phLiveRes, ordLiveRes] = await Promise.all([
          idArray.length > 0
            ? withTimeout(supabaseClient.from('payment_history').select('*').in('order_id', idArray), 10000, 'Fetch live payment_history on approve').catch(() => ({ data: null }))
            : Promise.resolve({ data: null }),
          resolvedOrderId
            ? withTimeout(supabaseClient.from('orders').select('*').eq('order_id', resolvedOrderId).maybeSingle(), 10000, 'Fetch live order on approve').catch(() => ({ data: null }))
            : Promise.resolve({ data: null })
        ]);
        if (Array.isArray(phLiveRes?.data) && phLiveRes.data.length > 0) {
          sourceHistoryList = phLiveRes.data;
        }
        if (ordLiveRes?.data) {
          targetOrder = { ...targetOrder, ...ordLiveRes.data };
        }
      }

      const updatedHistoryList = sourceHistoryList.map(h => 
        (h.id === historyId || h.payment_history_id === historyId || String(h.id) === String(historyId)) 
          ? { ...h, approval_status: 'Approved', notes: cleanNotes } 
          : h
      );

      const remainingPending = updatedHistoryList.some(h => 
        allResolvedIds.has(String(h.order_id || '').trim()) && 
        (String(h.id) !== String(historyId) && String(h.payment_history_id) !== String(historyId)) && 
        h.approval_status !== 'Rejected' &&
        (h.approval_status === 'Waiting for Approval' || (h.notes && h.notes.includes('Waiting for Approval')))
      );

      const approvedHistories = updatedHistoryList.filter(h => 
        allResolvedIds.has(String(h.order_id || '').trim()) && 
        h.approval_status !== 'Rejected' && 
        (h.approval_status === 'Approved' || (!h.notes || (!h.notes.includes('Waiting for Approval') && !h.notes.includes('Rejected'))))
      );

      const totalApprovedReceived = approvedHistories.reduce((sum, h) => sum + (Number(h.amount) || 0), 0);
      const quotationAmt = Number(targetOrder?.quotation_amount || targetPayment?.quotation_amount || 0);
      if (quotationAmt > 0 && totalApprovedReceived > quotationAmt + 0.01) {
        const allowedMax = Math.max(0, quotationAmt - Math.max(0, totalApprovedReceived - amountToApply));
        throw new Error(`Payment exceeds the remaining quotation amount. Maximum payable amount is ₹${allowedMax.toLocaleString('en-IN')}.`);
      }
      const outstanding = Math.max(0, quotationAmt - totalApprovedReceived);
      const isFullyPaid = outstanding === 0 && quotationAmt > 0;

      const newPaymentStatus: PaymentStatus = remainingPending 
        ? 'Waiting for Approval' 
        : (isFullyPaid ? 'Fully Paid' : (totalApprovedReceived > 0 ? 'Partially Paid' : 'Pending'));

      const parallelTasks: Promise<any>[] = [];

      if (targetPayment) {
        const isAdvance = targetHistory?.payment_type === 'Advance Payment' || (targetPayment.advance_received || 0) === 0;
        let newAdvance = Number(targetPayment.advance_received) || 0;
        let newFinal = Number(targetPayment.final_payment_received) || 0;

        if (isAdvance && newAdvance === 0) {
          newAdvance = Math.min(quotationAmt, totalApprovedReceived);
        } else {
          newFinal = Math.max(0, totalApprovedReceived - newAdvance);
        }

        if (newAdvance + newFinal !== totalApprovedReceived) {
          if (newAdvance === 0) newAdvance = Math.min(quotationAmt, totalApprovedReceived);
          else newFinal = Math.max(0, totalApprovedReceived - newAdvance);
        }

        const paymentUpdates = {
          advance_received: newAdvance,
          final_payment_received: newFinal,
          balance_due: outstanding,
          payment_status: newPaymentStatus
        };

        parallelTasks.push(pushUpdate('payments', 'payment_id', targetPayment.payment_id, paymentUpdates));
        setPayments(prev => prev.map(p => p.payment_id === targetPayment.payment_id ? { ...p, ...paymentUpdates } : p));
      }

      if (targetOrder) {
        parallelTasks.push(pushUpdate('orders', 'order_id', targetOrder.order_id, {
          balance_amount: outstanding,
          advance_received: totalApprovedReceived,
          updated_by: currentUserName,
          updated_at: new Date().toISOString()
        }));
        setOrders(prev => prev.map(o => o.order_id === targetOrder.order_id ? { ...o, balance_amount: outstanding, advance_received: totalApprovedReceived } : o));
      }

      if (parallelTasks.length > 0) {
        await Promise.all(parallelTasks);
      }

      logActivity(`Approved payment of ₹${amountToApply} for Order ${resolvedOrderId}. Status: ${newPaymentStatus}`, 'Finance', resolvedOrderId);

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('payment-updated', { detail: { orderId: resolvedOrderId } }));
        window.dispatchEvent(new CustomEvent('refresh-pending-payments', { detail: { orderId: resolvedOrderId } }));
      }
    } finally {
      inFlightPaymentActionsRef.current.delete(historyId);
    }
  };

  const rejectPayment = async (historyId: string, orderId: string) => {
    if (!historyId) return;
    if (inFlightPaymentActionsRef.current.has(historyId)) {
      console.log(`[rejectPayment] historyId ${historyId} is already being processed.`);
      return;
    }
    inFlightPaymentActionsRef.current.add(historyId);

    try {
      let targetHistory = paymentHistory.find(h => 
        h.id === historyId || 
        h.payment_history_id === historyId || 
        String(h.id) === String(historyId) ||
        (h.transaction_id && String(h.transaction_id) === String(historyId))
      );
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(historyId);
      if (!targetHistory && supabaseClient && isUuid) {
        const { data } = await supabaseClient.from('payment_history').select('*').eq('id', historyId).maybeSingle();
        if (data) targetHistory = data;
      }

      // Check if already rejected
      if (targetHistory && targetHistory.approval_status === 'Rejected') {
        console.log(`[rejectPayment] Payment ${historyId} is already rejected.`);
        return;
      }

      const resolvedOrderId = orderId || targetHistory?.order_id || '';
      const allResolvedIds = new Set(getAllMatchingOrderIds(resolvedOrderId, targetHistory?.order_id, orders, leads));

      // Strip previous status tags and append - Rejected
      const rawNotes = (targetHistory?.notes || '')
        .replace(/ - Waiting for Approval/g, '')
        .replace(/Waiting for Approval/g, '')
        .replace(/ - Approved/g, '')
        .replace(/Approved by Business Owner/g, '')
        .replace(/ - Rejected/g, '')
        .replace(/Rejected by Business Owner/g, '')
        .trim();

      const cleanNotes = rawNotes ? `${rawNotes} - Rejected` : 'Rejected by Business Owner';

      const updatePayload = { 
        order_id: resolvedOrderId || targetHistory?.order_id,
        approval_status: 'Rejected',
        notes: cleanNotes
      };

      // 1. Single authoritative server-proxy update (eliminates duplicate direct+proxy write)
      const res = await pushUpdate('payment_history', 'id', historyId, updatePayload);
      if (!res?.success) {
        console.error("Failed to update rejection in DB:", res?.error);
        throw new Error(`Failed to reject payment: ${res?.error || 'Database update failed'}`);
      }
      const updatedRow = Array.isArray(res.data) ? res.data[0] : res.data;
      if (updatedRow && typeof updatedRow === 'object') {
        targetHistory = { ...targetHistory, ...updatedRow };
      }

      // 3. Update React payment history state immediately
      setPaymentHistory(prev => prev.map(h => (h.id === historyId || h.payment_history_id === historyId || String(h.id) === String(historyId)) ? { ...h, approval_status: 'Rejected', notes: cleanNotes } : h));

      // 4. Update local storage caches
      try {
        const saved = localStorage.getItem('pending_payment_approvals');
        if (saved) {
          const parsed = JSON.parse(saved);
          const filtered = parsed.filter((p: any) => p.id !== historyId && p.payment_history_id !== historyId);
          localStorage.setItem('pending_payment_approvals', JSON.stringify(filtered));
        }

        const rejectedSaved = localStorage.getItem('rejected_payment_history_ids');
        const rejectedSet = new Set(rejectedSaved ? JSON.parse(rejectedSaved) : []);
        rejectedSet.add(historyId);
        if (targetHistory?.payment_history_id) rejectedSet.add(targetHistory.payment_history_id);
        if (targetHistory?.id) rejectedSet.add(targetHistory.id);
        localStorage.setItem('rejected_payment_history_ids', JSON.stringify(Array.from(rejectedSet)));

        const approvedSaved = localStorage.getItem('approved_payment_history_ids');
        if (approvedSaved) {
          const approvedSet = new Set(JSON.parse(approvedSaved));
          approvedSet.delete(historyId);
          if (targetHistory?.payment_history_id) approvedSet.delete(targetHistory.payment_history_id);
          if (targetHistory?.id) approvedSet.delete(targetHistory.id);
          localStorage.setItem('approved_payment_history_ids', JSON.stringify(Array.from(approvedSet)));
        }
      } catch (_) {}

      // 5. Re-fetch live payment_history + parent order before recalculating after rejection
      let targetPayment = augmentedPayments.find(p => allResolvedIds.has(p.order_id) || (p.lead_id && allResolvedIds.has(p.lead_id))) || payments.find(p => allResolvedIds.has(p.order_id) || (p.lead_id && allResolvedIds.has(p.lead_id)));
      let targetOrder = augmentedOrders.find(o => allResolvedIds.has(o.order_id) || (o.lead_id && allResolvedIds.has(o.lead_id))) || orders.find(o => allResolvedIds.has(o.order_id) || (o.lead_id && allResolvedIds.has(o.lead_id)));

      let sourceHistoryList = paymentHistory;
      if (supabaseClient) {
        const idArray = Array.from(allResolvedIds).filter(Boolean);
        const [phLiveRes, ordLiveRes] = await Promise.all([
          idArray.length > 0
            ? withTimeout(supabaseClient.from('payment_history').select('*').in('order_id', idArray), 10000, 'Fetch live payment_history on reject').catch(() => ({ data: null }))
            : Promise.resolve({ data: null }),
          resolvedOrderId
            ? withTimeout(supabaseClient.from('orders').select('*').eq('order_id', resolvedOrderId).maybeSingle(), 10000, 'Fetch live order on reject').catch(() => ({ data: null }))
            : Promise.resolve({ data: null })
        ]);
        if (Array.isArray(phLiveRes?.data) && phLiveRes.data.length > 0) {
          sourceHistoryList = phLiveRes.data;
        }
        if (ordLiveRes?.data) {
          targetOrder = { ...targetOrder, ...ordLiveRes.data };
        }
      }

      const updatedHistoryList = sourceHistoryList.map(h => 
        (h.id === historyId || h.payment_history_id === historyId || String(h.id) === String(historyId)) 
          ? { ...h, approval_status: 'Rejected', notes: cleanNotes } 
          : h
      );

      const remainingPending = updatedHistoryList.some(h => 
        allResolvedIds.has(String(h.order_id || '').trim()) && 
        (h.id !== historyId && h.payment_history_id !== historyId && String(h.id) !== String(historyId)) && 
        h.approval_status !== 'Rejected' &&
        (h.approval_status === 'Waiting for Approval' || (h.notes && h.notes.includes('Waiting for Approval')))
      );

      const approvedHistories = updatedHistoryList.filter(h => 
        allResolvedIds.has(String(h.order_id || '').trim()) && 
        h.approval_status !== 'Rejected' && 
        (h.approval_status === 'Approved' || (!h.notes || (!h.notes.includes('Waiting for Approval') && !h.notes.includes('Rejected'))))
      );

      const totalApprovedReceived = approvedHistories.reduce((sum, h) => sum + (Number(h.amount) || 0), 0);
      const quotationAmt = Number(targetOrder?.quotation_amount || targetPayment?.quotation_amount || 0);
      const outstanding = Math.max(0, quotationAmt - totalApprovedReceived);
      const isFullyPaid = outstanding === 0 && quotationAmt > 0;

      const newPaymentStatus: PaymentStatus = remainingPending 
        ? 'Waiting for Approval' 
        : (isFullyPaid ? 'Fully Paid' : (totalApprovedReceived > 0 ? 'Partially Paid' : 'Pending'));

      const parallelTasks: Promise<any>[] = [];

      if (targetPayment) {
        const paymentUpdates = {
          advance_received: Math.min(quotationAmt, totalApprovedReceived),
          final_payment_received: Math.max(0, totalApprovedReceived - Math.min(quotationAmt, totalApprovedReceived)),
          balance_due: outstanding,
          payment_status: newPaymentStatus
        };

        parallelTasks.push(pushUpdate('payments', 'payment_id', targetPayment.payment_id, paymentUpdates));
        setPayments(prev => prev.map(p => p.payment_id === targetPayment.payment_id ? { ...p, ...paymentUpdates } : p));
      }

      if (targetOrder) {
        parallelTasks.push(pushUpdate('orders', 'order_id', targetOrder.order_id, {
          balance_amount: outstanding,
          advance_received: totalApprovedReceived,
          updated_by: currentUserName,
          updated_at: new Date().toISOString()
        }));
        setOrders(prev => prev.map(o => o.order_id === targetOrder.order_id ? { ...o, balance_amount: outstanding, advance_received: totalApprovedReceived } : o));
      }

      if (parallelTasks.length > 0) {
        await Promise.all(parallelTasks);
      }
      
      logActivity(`Rejected payment of ₹${Number(targetHistory?.amount || 0)} for Order ${resolvedOrderId}`, 'Finance', resolvedOrderId);

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('payment-updated', { detail: { orderId: resolvedOrderId } }));
        window.dispatchEvent(new CustomEvent('refresh-pending-payments', { detail: { orderId: resolvedOrderId } }));
      }
    } finally {
      inFlightPaymentActionsRef.current.delete(historyId);
    }
  };

  // User Management Admin features
  const addUser = async (name: string, email: string, mobile: string, role: UserRole, active: boolean, password?: string, employee_id?: string) => {
    // Validate global mobile and email uniqueness
    const uniqueCheck = checkGlobalStaffUniqueness({
      mobile,
      email: (email && email.trim() !== '') ? email.trim() : undefined,
      excludeId: null,
      usersList: users,
      opStaffList: staff,
      prodStaffList: productionStaff
    });
    if (!uniqueCheck.isUnique) {
      throw new Error(uniqueCheck.error);
    }

    const newId = crypto.randomUUID ? crypto.randomUUID() : `U-${Math.floor(1000 + Math.random() * 9000)}`;
    const safeEmail = (email && email.trim() !== '') ? email.trim().toLowerCase() : `${mobile ? mobile.replace(/[^a-zA-Z0-9]/g, '') : 'user'}_${newId.substring(0,6)}@photocrew.com`;
    const safeUsername = safeEmail.split('@')[0];
    
    // Create via server admin endpoint to ensure Supabase Auth and public.users sync
    let finalAuthId = newId;
    if (password) {
      const cleanPwd = password.trim();
      if (cleanPwd.length < 6) {
        throw new Error('Password must be at least 6 characters long.');
      }
      const authRes = await fetchWithTimeout('/api/auth/create-user', {
        method: 'POST',
        credentials: 'include',
        headers: await getAuthRequestHeaders(),
        body: JSON.stringify({
          email: safeEmail,
          password: cleanPwd,
          name: name,
          role: role,
          mobile: mobile,
          active: active
        })
      });
      const authData = await authRes.json().catch(() => ({}));
      if (!authRes.ok || !authData.success) {
        throw new Error(authData.error || 'Failed to create authentication account');
      }
      if (authData.auth_user_id || authData.data?.user?.id) {
        finalAuthId = authData.auth_user_id || authData.data.user.id;
      }
    }

    const newUser: any = {
      id: finalAuthId,
      name,
      mobile,
      email: safeEmail,
      role,
      active,
      created_at: new Date().toISOString(),
      username: safeUsername,
      employee_id
    };
    if (!isStaffAccountRole(role) && password) {
      newUser.password = password;
    }

    const dbRes = await pushUpsert('users', {
      ...newUser,
      id: mapToDbUserId(finalAuthId),
      role: newUser.role === 'Production Staff' ? 'Production Team' : newUser.role,
      password: isStaffAccountRole(role) ? null : (password || null)
    });
    if (!dbRes.success) {
      if (dbRes.error && dbRes.error.includes('users_email_key')) {
        throw new Error("This email address is already registered.");
      }
      throw new Error(dbRes.error || "Failed to save user to database");
    }

    setUsers((prev) => [...prev.filter(u => u.id !== newUser.id), newUser]);
    logActivity(`Added New User Account: ${name} (${role})`, 'UserManagement', finalAuthId);
  };

  const signUpUser = async (name: string, username: string, email: string, mobile: string, role: UserRole, password: string) => {
    throw new Error('User registration is disabled. Only pre-configured system accounts are permitted.');
  };

  const editUser = async (id: string, updates: { name: string, email?: string, mobile?: string, role?: UserRole, active: boolean, employee_id?: string, password?: string }) => {
    const dbUserId = mapToDbUserId(id);
    let targetUser = users.find(u => u.id === id || mapToDbUserId(u.id) === dbUserId || u.id === dbUserId);

    if (!targetUser && supabaseClient) {
      try {
        const { data: fetchedUser } = await supabaseClient
          .from('users')
          .select('*')
          .eq('id', dbUserId)
          .maybeSingle();
        if (fetchedUser) {
          targetUser = mapUserFieldsFromDb(fetchedUser);
        }
      } catch (fetchErr) {
        console.warn("Error fetching user in editUser:", fetchErr);
      }
    }

    const candidateMobile = updates.mobile !== undefined ? updates.mobile : targetUser?.mobile;
    const candidateEmail = updates.email !== undefined ? updates.email : targetUser?.email;
    const uniqueCheck = checkGlobalStaffUniqueness({
      mobile: candidateMobile,
      email: candidateEmail,
      excludeId: id,
      excludeEmail: targetUser?.email,
      excludeMobile: targetUser?.mobile,
      usersList: users,
      opStaffList: staff,
      prodStaffList: productionStaff
    });
    if (!uniqueCheck.isUnique) {
      throw new Error(uniqueCheck.error);
    }

    const safeName = updates.name !== undefined ? updates.name : (targetUser?.name || '');
    const safeEmail = (updates.email && updates.email.trim() !== '') ? updates.email.trim() : (targetUser?.email || `${String(updates.mobile || targetUser?.mobile || 'user').replace(/[^a-zA-Z0-9]/g, '')}_${id.substring(0,6)}@photocrew.com`);
    const safeMobile = updates.mobile !== undefined ? updates.mobile : (targetUser?.mobile || '');
    const safeRole = updates.role || targetUser?.role || 'Sales Team';
    const safeActive = updates.active !== undefined ? (updates.active !== false && updates.active !== 'false') : (targetUser?.active ?? true);
    const safeEmployeeId = updates.employee_id !== undefined ? updates.employee_id : (targetUser?.employee_id || '');
    const cleanPassword = updates.password ? updates.password.trim() : '';

    if (cleanPassword && cleanPassword.length < 6) {
      throw new Error('Password must be at least 6 characters long.');
    }

    // 1. Sync with auth server strictly before proceeding
    const authRes = await fetchWithTimeout('/api/auth/update-user', {
      method: 'POST',
      credentials: 'include',
      headers: await getAuthRequestHeaders(),
      body: JSON.stringify({
        auth_id: dbUserId,
        email: safeEmail,
        mobile: safeMobile,
        name: safeName,
        role: safeRole,
        active: safeActive,
        ...(cleanPassword ? { password: cleanPassword } : {})
      })
    });
    const authData = await authRes.json().catch(() => ({}));
    if (!authRes.ok || !authData.success) {
      throw new Error(authData.error || 'Failed to update user authentication credentials.');
    }

    const resolvedAuthId = authData.auth_user_id || dbUserId;

    // 2. Update memory state (never retain plaintext staff passwords in state)
    const updatedUserObj: any = {
      ...targetUser,
      name: safeName,
      email: safeEmail,
      mobile: safeMobile,
      role: safeRole,
      active: safeActive,
      employee_id: safeEmployeeId,
      id: targetUser?.id || resolvedAuthId
    };
    if (isStaffAccountRole(safeRole)) {
      delete updatedUserObj.password;
      delete updatedUserObj.Password;
    }

    setUsers((prev) => prev.map((u) => {
      const match = u.id === id ||
        mapToDbUserId(u.id) === dbUserId ||
        u.id === dbUserId ||
        u.id === resolvedAuthId ||
        (targetUser?.email && u.email && u.email.toLowerCase() === targetUser.email.toLowerCase()) ||
        (targetUser?.mobile && u.mobile && u.mobile === targetUser.mobile);
      return match ? { ...u, ...updatedUserObj } : u;
    }));

    logActivity(`Updated User Account Profile: ${safeName}`, 'UserManagement', id);
    try {
      broadcastSyncPing();
      fetchFromDb(false);
    } catch (e) {}
  };

  const deleteUser = async (id: string) => {
    let targetUser = users.find(u => u.id === id);
    if (!targetUser) return;
    
    try {
      const { error } = await supabaseClient.from('users').delete().eq('id', mapToDbUserId(id));
      if (error) throw error;
    } catch (e: any) {
      console.error("Failed to delete from DB", e);
      throw new Error(e.message || "Failed to delete user from database");
    }
    
    setUsers((prev) => prev.filter(u => u.id !== id));
    logActivity(`Deleted User Account: ${targetUser.name}`, 'UserManagement', id);
  };

  const toggleUserStatus = async (id: string) => {
    const dbUserId = mapToDbUserId(id);
    let targetUser = users.find(u => u.id === id || mapToDbUserId(u.id) === dbUserId || u.id === dbUserId);
    
    const authHeaders = await getAuthRequestHeaders();
    // Always fetch fresh state from the live database first to ensure toggle direction is accurate
    let currentActive = targetUser ? (targetUser.active !== false && targetUser.active !== 'false') : false;
    try {
      const srvRes = await fetch('/api/db/select', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders,
        body: JSON.stringify({ table: 'users', matchColumn: 'id', matchValue: dbUserId })
      });
      const srvData = await srvRes.json();
      if (srvData.success && srvData.data?.[0]) {
        currentActive = srvData.data[0].active !== false && srvData.data[0].active !== 'false';
        if (!targetUser) {
          targetUser = mapUserFieldsFromDb(srvData.data[0]);
        }
      }
    } catch (fetchErr) {
      console.warn("Live DB select error in toggleUserStatus:", fetchErr);
    }

    if (!targetUser && supabaseClient) {
      try {
        const { data: fetchedUser } = await supabaseClient
          .from('users')
          .select('*')
          .eq('id', dbUserId)
          .maybeSingle();
        if (fetchedUser) {
          targetUser = mapUserFieldsFromDb(fetchedUser);
          currentActive = fetchedUser.active !== false && fetchedUser.active !== 'false';
        }
      } catch (fetchErr) {
        console.warn("Error fetching user in toggleUserStatus:", fetchErr);
      }
    }
    
    if (!targetUser) return;
    const nextActive = !currentActive;
    
    // 1. Direct update in public.users table for immediate persistence
    if (supabaseClient) {
      try {
        await supabaseClient.from('users').update({ active: nextActive }).eq('id', dbUserId);
      } catch (sbErr) {
        console.warn("Direct Supabase update warning in toggleUserStatus:", sbErr);
      }
    }

    // 2. Also update in users table via server proxy with service role
    try {
      await fetch('/api/db/update', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders,
        body: JSON.stringify({ table: 'users', matchColumn: 'id', matchValue: dbUserId, updates: { active: nextActive } })
      });
    } catch (pushErr) {
      console.warn("Server db/update active warning in toggleUserStatus:", pushErr);
    }

    // 3. Also update via server auth admin endpoint
    try {
      await fetchWithTimeout('/api/auth/update-user', {
        method: 'POST',
        credentials: 'include',
        headers: await getAuthRequestHeaders(),
        body: JSON.stringify({
          auth_id: dbUserId,
          active: nextActive
        })
      });
    } catch (authErr) {
      console.warn("Server auth active status sync warning in toggleUserStatus:", authErr);
    }
    
    // 4. Update in-memory users state across all matching keys immediately
    setUsers((prev) => prev.map((u) => {
      const match = u.id === id || 
                    mapToDbUserId(u.id) === dbUserId || 
                    u.id === dbUserId ||
                    (targetUser?.email && u.email && u.email.toLowerCase() === targetUser.email.toLowerCase()) ||
                    (targetUser?.mobile && u.mobile && u.mobile === targetUser.mobile);
      return match ? { ...u, active: nextActive } : u;
    }));

    logActivity(`${nextActive ? 'Activated' : 'Deactivated'} User Account: ${targetUser.name}`, 'UserManagement', id);

    try {
      broadcastSyncPing();
      fetchFromDb(false);
    } catch (e) {}
  };

  const resetUserPassword = async (id: string, newPassword: string) => {
    const dbUserId = mapToDbUserId(id);

    let targetUser = users.find(u => u.id === id || mapToDbUserId(u.id) === dbUserId || u.id === dbUserId);

    if (!targetUser && supabaseClient) {
      try {
        const { data: fetchedUser } = await supabaseClient
          .from('users')
          .select('*')
          .eq('id', dbUserId)
          .maybeSingle();
        if (fetchedUser) {
          targetUser = mapUserFieldsFromDb(fetchedUser);
        }
      } catch (fetchErr) {
        console.warn("Error fetching user for password reset:", fetchErr);
      }
    }

    const matchedProdStaff = productionStaff.find(ps => {
      if (ps.staff_id === id || ps.staff_id === dbUserId || (ps as any).auth_user_id === id || (ps as any).auth_user_id === dbUserId) return true;
      if (targetUser?.email && ps.email && ps.email.trim().toLowerCase() === targetUser.email.trim().toLowerCase()) return true;
      return false;
    });
    const matchedOpStaff = staff.find(os => {
      if (os.staff_id === id || os.staff_id === dbUserId || (os as any).auth_user_id === id || (os as any).auth_user_id === dbUserId) return true;
      if (targetUser?.email && os.email && os.email.trim().toLowerCase() === targetUser.email.trim().toLowerCase()) return true;
      return false;
    });

    const staffTypeHint = matchedProdStaff ? 'production' : (matchedOpStaff ? 'operations' : undefined);
    const staffIdHint = matchedProdStaff?.staff_id || matchedOpStaff?.staff_id;
    const cleanPassword =
      staffTypeHint === 'production'
        ? (typeof newPassword === 'string' && newPassword.trim() !== '' ? newPassword : '')
        : newPassword.trim();
    if (!cleanPassword || cleanPassword.length < 6) {
      throw new Error('Password must be at least 6 characters long.');
    }

    // Authoritative Supabase Auth update (syncs production_staff.Password for production staff)
    const authRes = await fetchWithTimeout('/api/auth/update-user', {
      method: 'POST',
      credentials: 'include',
      headers: await getAuthRequestHeaders(),
      body: JSON.stringify({
        auth_id: dbUserId,
        staff_id: staffIdHint,
        staff_type: staffTypeHint,
        email: targetUser?.email || matchedProdStaff?.email || matchedOpStaff?.email,
        mobile: targetUser?.mobile || matchedProdStaff?.mobile || matchedOpStaff?.mobile,
        password: cleanPassword,
        name: targetUser?.name || matchedProdStaff?.name || matchedOpStaff?.name,
        role: targetUser?.role || (matchedProdStaff ? 'Production Staff' : (matchedOpStaff ? 'Operation Staff' : undefined))
      })
    });
    const authData = await authRes.json().catch(() => ({}));
    if (!authRes.ok || !authData.success) {
      throw new Error(authData.error || 'Failed to update password in authentication system.');
    }

    setUsers((prev) => prev.map((u) => {
      if (u.id === id || mapToDbUserId(u.id) === dbUserId || u.id === dbUserId) {
        const cleaned = { ...u };
        delete (cleaned as any).password;
        delete (cleaned as any).Password;
        return cleaned;
      }
      return u;
    }));

    logActivity(`Reset Password for User account: ${targetUser?.name || id}`, 'UserManagement', id);
  };

  const addStaff = async (member: Omit<Staff, "staff_id">) => {
    // Validate global mobile and email uniqueness
    const uniqueCheck = checkGlobalStaffUniqueness({
      mobile: member.mobile,
      email: member.email,
      excludeId: null,
      usersList: users,
      opStaffList: staff,
      prodStaffList: productionStaff
    });
    if (!uniqueCheck.isUnique) {
      throw new Error(uniqueCheck.error);
    }

    const rawPwd = typeof (member as any).password === 'string' && (member as any).password.trim()
      ? (member as any).password.trim()
      : (typeof (member as any).Password === 'string' && (member as any).Password.trim() ? (member as any).Password.trim() : '');
    if (rawPwd && rawPwd.length < 6) {
      throw new Error('Password must be at least 6 characters long.');
    }

    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const staffId = (member as any).staff_id && uuidRegex.test(String((member as any).staff_id))
      ? (member as any).staff_id
      : (crypto.randomUUID ? crypto.randomUUID() : `55555555-5555-5555-5555-${Math.floor(100000000000 + Math.random() * 900000000000)}`);

    const allowedOpsRoles = ['Photographer', 'Videographer', 'Assistant', 'Manager'];
    let safeRole = member.role || 'Photographer';
    if (!allowedOpsRoles.includes(safeRole)) {
      const rLower = String(safeRole).toLowerCase();
      if (rLower.includes('video')) safeRole = 'Videographer';
      else if (rLower.includes('assist')) safeRole = 'Assistant';
      else if (rLower.includes('manag')) safeRole = 'Manager';
      else safeRole = 'Photographer';
    }

    const cleanWhatsapp = member.whatsapp_number
      ? Number(String(member.whatsapp_number).replace(/\D/g, '').slice(-10))
      : (member.mobile ? Number(cleanPhone(member.mobile)) : null);

    const timestamp = new Date().toISOString();
    const { password: _p, Password: _P, current_password: _cp, ...memberWithoutPassword } = member as any;
    const newStaff: Staff = {
      ...memberWithoutPassword,
      staff_id: staffId,
      role: safeRole as any,
      whatsapp_number: cleanWhatsapp as any,
      created_by: currentUserName,
      updated_by: currentUserName,
      created_at: timestamp,
      updated_at: timestamp
    };

    const res = await pushInsert('operations_staff', newStaff);
    if (!res.success) {
      throw new Error(res.error || 'Failed to add staff');
    }

    let createdAuthUserId: string | undefined;
    if (rawPwd) {
      const emailVal = (member.email || '').trim().toLowerCase() || `${member.mobile ? cleanPhone(member.mobile) : 'staff'}@photocrew.com`;
      try {
        const authRes = await fetchWithTimeout('/api/auth/create-user', {
          method: 'POST',
          credentials: 'include',
          headers: await getAuthRequestHeaders(),
          body: JSON.stringify({
            staff_id: staffId,
            staff_type: 'operations',
            email: emailVal,
            password: rawPwd,
            name: member.name,
            role: 'Operation Staff',
            mobile: member.mobile,
            active: member.status !== 'Inactive'
          })
        });
        const authData = await authRes.json().catch(() => ({}));
        if (!authRes.ok || !authData.success) {
          await pushDelete('operations_staff', 'staff_id', staffId).catch(() => null);
          throw new Error(authData.error || 'Failed to configure staff login credentials');
        }
        createdAuthUserId = authData.auth_user_id || authData.data?.user?.id;
        if (createdAuthUserId) {
          (newStaff as any).auth_user_id = createdAuthUserId;
        }

        setUsers((prev) => {
          const cleanM = cleanPhone(member.mobile);
          const filtered = prev.filter(u =>
            !(u.id === createdAuthUserId || u.id === staffId || (cleanM && cleanPhone(u.mobile) === cleanM) || (u.email && u.email.toLowerCase() === emailVal))
          );
          return [...filtered, {
            id: createdAuthUserId || staffId,
            name: member.name,
            mobile: member.mobile,
            email: emailVal,
            username: emailVal,
            role: 'Operation Staff',
            active: member.status !== 'Inactive',
            created_at: new Date().toISOString()
          } as User];
        });
      } catch (err: any) {
        await pushDelete('operations_staff', 'staff_id', staffId).catch(() => null);
        throw new Error(err?.message || 'Failed to create staff authentication account');
      }
    }

    setStaff((prev) => [newStaff, ...prev]);
    logActivity(`Added Staff Member: ${newStaff.name}`, 'StaffManagement', staffId);
    return res;
  };

  const updateStaff = async (staffId: string, updates: Partial<Staff>) => {
    const prevStaff = [...staff];
    const existing = staff.find(s => s.staff_id === staffId);
    const timestamp = new Date().toISOString();

    // Strip mobile, email, and any password fields from operations_staff updates
    const {
      mobile, phone, mobile_number, email,
      password: rawPassword, Password: rawPasswordUpper, current_password: _cp,
      ...safeUpdates
    } = updates as any;

    const cleanPwd = (typeof rawPassword === 'string' && rawPassword.trim() ? rawPassword.trim() : '') ||
      (typeof rawPasswordUpper === 'string' && rawPasswordUpper.trim() ? rawPasswordUpper.trim() : '');
    if (cleanPwd && cleanPwd.length < 6) {
      throw new Error('Password must be at least 6 characters long.');
    }

    const resolvedAuthId = (updates as any).auth_user_id || (existing as any)?.auth_user_id || extractAuthUserIdFromNotes(existing?.notes);
    const targetEmail = (existing?.email || '').trim().toLowerCase();
    const targetMobile = existing?.mobile;
    const nextActive = safeUpdates.status !== undefined ? safeUpdates.status !== 'Inactive' : (existing ? existing.status !== 'Inactive' : undefined);

    // 1. Update authentication credentials / active status first so errors abort cleanly before saving
    let updatedAuthUserId = resolvedAuthId;
    if (cleanPwd || safeUpdates.status !== undefined || safeUpdates.name !== undefined) {
      if (cleanPwd || resolvedAuthId || targetEmail) {
        const authRes = await fetchWithTimeout('/api/auth/update-user', {
          method: 'POST',
          credentials: 'include',
          headers: await getAuthRequestHeaders(),
          body: JSON.stringify({
            auth_id: resolvedAuthId,
            staff_id: staffId,
            staff_type: 'operations',
            email: targetEmail,
            mobile: targetMobile,
            name: safeUpdates.name || existing?.name,
            role: 'Operation Staff',
            ...(nextActive !== undefined ? { active: nextActive } : {}),
            ...(cleanPwd ? { password: cleanPwd } : {})
          })
        });
        const authData = await authRes.json().catch(() => ({}));
        if (authRes.status === 401) {
          throw new Error('Your login session expired or is missing a security token. Please log out and log in again.');
        }
        if ((cleanPwd || authRes.status === 403) && (!authRes.ok || !authData.success)) {
          throw new Error(authData.error || 'Failed to update staff password in authentication provider.');
        }
        if (authData.auth_user_id) {
          updatedAuthUserId = authData.auth_user_id;
        }
      }
    }

    // 2. Preserve auth_user_id inside serialized notes JSON if notes or metadata exist
    const dbPayload: any = { ...safeUpdates, updated_by: currentUserName, updated_at: timestamp };
    delete dbPayload.mobile;
    delete dbPayload.phone;
    delete dbPayload.mobile_number;
    delete dbPayload.email;
    delete dbPayload.password;
    delete dbPayload.current_password;
    delete dbPayload.auth_user_id;
    if (cleanPwd) {
      dbPayload.Password = cleanPwd;
    } else {
      delete dbPayload.Password;
    }

    if (dbPayload.notes !== undefined || updatedAuthUserId) {
      const plainNotes = dbPayload.notes !== undefined
        ? String(dbPayload.notes || '')
        : (typeof existing?.notes === 'string' && !existing.notes.trim().startsWith('{') ? existing.notes : '');
      if (updatedAuthUserId) {
        dbPayload.notes = JSON.stringify({
          auth_user_id: updatedAuthUserId,
          ...(plainNotes ? { notes: plainNotes } : {})
        });
      }
    }

    const updatedWithMetadata: any = {
      ...safeUpdates,
      ...(existing?.mobile ? { mobile: existing.mobile } : {}),
      ...(existing?.email ? { email: existing.email } : {}),
      ...(updatedAuthUserId ? { auth_user_id: updatedAuthUserId } : {}),
      updated_by: currentUserName,
      updated_at: timestamp
    };
    if (cleanPwd) {
      updatedWithMetadata.Password = cleanPwd;
    } else {
      delete updatedWithMetadata.Password;
    }
    delete updatedWithMetadata.password;
    delete updatedWithMetadata.current_password;

    setStaff((prev) => prev.map((s) => s.staff_id === staffId ? { ...s, ...updatedWithMetadata } : s));

    const res = await pushUpdate('operations_staff', 'staff_id', staffId, dbPayload);
    if (!res.success) {
      setStaff(prevStaff);
      throw new Error(res.error || 'Failed to update staff');
    }

    logActivity(`Updated Staff Member details: ${staffId}`, 'StaffManagement', staffId);

    setUsers((prev) => prev.map(u => {
      const cleanM = cleanPhone(targetMobile);
      const matches = (updatedAuthUserId && u.id === updatedAuthUserId) ||
        (targetEmail && u.email && u.email.toLowerCase() === targetEmail) ||
        (cleanM && cleanPhone(u.mobile) === cleanM);
      if (!matches) return u;
      const nextU: any = {
        ...u,
        ...(safeUpdates.name ? { name: safeUpdates.name } : {}),
        ...(nextActive !== undefined ? { active: nextActive } : {})
      };
      delete nextU.password;
      delete nextU.Password;
      return nextU;
    }));

    return res;
  };

  const deleteStaff = async (staffId: string) => {
    const prevStaff = [...staff];
    const target = staff.find((s) => s.staff_id === staffId);
    setStaff((prev) => prev.filter((s) => s.staff_id !== staffId));
    try {
      await pushDelete('operations_staff', 'staff_id', staffId);

      // Cleanup corresponding user record and authentication
      const targetMobile = target?.mobile ? cleanPhone(target.mobile) : null;
      const targetEmail = target?.email ? cleanEmail(target.email) : null;
      const targetAuthId = (target as any)?.auth_user_id || extractAuthUserIdFromNotes(target?.notes) || null;

      try {
        await pushDelete('users', 'id', staffId);
        if (targetAuthId) {
          await pushDelete('users', 'id', targetAuthId);
        }
        if (targetEmail) {
          await pushDelete('users', 'email', targetEmail);
        }
        if (targetMobile && targetMobile.length >= 7) {
          await pushDelete('users', 'mobile', targetMobile);
        }
      } catch (_) {}

      try {
        await fetchWithTimeout('/api/auth/delete-user', {
          method: 'POST',
          credentials: 'include',
          headers: await getAuthRequestHeaders(),
          body: JSON.stringify({
            staff_id: staffId,
            auth_id: targetAuthId,
            email: targetEmail,
            mobile: targetMobile
          })
        });
      } catch (_) {}

      setUsers((prev) => prev.filter(u => {
        if (u.id === staffId || (targetAuthId && u.id === targetAuthId)) return false;
        if (targetMobile && cleanPhone(u.mobile) === targetMobile) return false;
        if (targetEmail && cleanEmail(u.email) === targetEmail) return false;
        return true;
      }));

      logActivity(`Removed Staff Member: ${staffId}`, 'StaffManagement', staffId);
    } catch (err: any) {
      setStaff(prevStaff);
      throw new Error(err.message || 'Failed to delete staff');
    }
  };

  const addProductionStaff = async (member: Omit<Staff, "staff_id">) => {
    // Validate global mobile and email uniqueness
    const uniqueCheck = checkGlobalStaffUniqueness({
      mobile: member.mobile,
      email: member.email,
      excludeId: null,
      usersList: users,
      opStaffList: staff,
      prodStaffList: productionStaff
    });
    if (!uniqueCheck.isUnique) {
      throw new Error(uniqueCheck.error);
    }

    const rawProdUpper = (member as any).Password;
    const rawProdLower = (member as any).password;
    const pwd =
      typeof rawProdUpper === 'string' && rawProdUpper.trim() !== ''
        ? rawProdUpper
        : (typeof rawProdLower === 'string' && rawProdLower.trim() !== '' ? rawProdLower : '');
    if (pwd && pwd.length < 6) {
      throw new Error('Password must be at least 6 characters long.');
    }

    const staffId = `STF-${Math.floor(10000 + Math.random() * 90000)}`;
    const timestamp = new Date().toISOString();
    const { password: _p, Password: _P, current_password: _cp, ...memberWithoutPassword } = member as any;
    const newStaff: Staff = {
      ...memberWithoutPassword,
      staff_id: staffId,
      created_by: currentUserName,
      updated_by: currentUserName,
      created_at: timestamp,
      updated_at: timestamp
    };

    const dbPayload = await mapProductionStaffToDb({
      ...newStaff,
      ...(pwd ? { Password: pwd } : {})
    });
    const res = await pushInsert('production_staff', dbPayload);
    if (!res.success) {
      throw new Error(res.error || 'Failed to add production staff');
    }

    if (pwd) {
      const emailVal = (member.email || '').trim().toLowerCase() || `${member.mobile ? cleanPhone(member.mobile) : 'staff'}@photocrew.com`;
      try {
        const authRes = await fetchWithTimeout('/api/auth/create-user', {
          method: 'POST',
          credentials: 'include',
          headers: await getAuthRequestHeaders(),
          body: JSON.stringify({
            staff_id: staffId,
            staff_type: 'production',
            email: emailVal,
            password: pwd,
            name: member.name,
            role: 'Production Staff',
            mobile: member.mobile,
            active: member.status !== 'Inactive'
          })
        });
        const authData = await authRes.json().catch(() => ({}));
        if (!authRes.ok || !authData.success) {
          await pushDelete('production_staff', 'staff_id', staffId).catch(() => null);
          throw new Error(authData.error || 'Failed to configure production staff login credentials');
        }
        const createdAuthId = authData.auth_user_id || authData.data?.user?.id;
        if (createdAuthId) {
          (newStaff as any).auth_user_id = createdAuthId;
        }

        setUsers((prev) => {
          const cleanM = cleanPhone(member.mobile);
          const filtered = prev.filter(u =>
            !(u.id === createdAuthId || u.id === staffId || (cleanM && cleanPhone(u.mobile) === cleanM) || (u.email && u.email.toLowerCase() === emailVal))
          );
          return [...filtered, {
            id: createdAuthId || staffId,
            name: member.name,
            mobile: member.mobile,
            email: emailVal,
            username: emailVal,
            role: 'Production Staff',
            active: member.status !== 'Inactive',
            created_at: new Date().toISOString()
          } as User];
        });
      } catch (err: any) {
        await pushDelete('production_staff', 'staff_id', staffId).catch(() => null);
        throw new Error(err?.message || 'Failed to create production staff authentication account');
      }
    }

    setProductionStaff((prev) => {
      const exists = prev.some(s => s.staff_id === staffId);
      return exists
        ? prev.map(s => s.staff_id === staffId ? { ...s, ...newStaff } : s)
        : [newStaff, ...prev];
    });
    logActivity(`Added Production Staff Member: ${newStaff.name}`, 'StaffManagement', staffId);
    return res;
  };

  const updateProductionStaff = async (staffId: string, updates: Partial<Staff>) => {
    const prevStaffList = [...productionStaff];
    const existing = productionStaff.find(s => s.staff_id === staffId);
    const timestamp = new Date().toISOString();

    const {
      mobile, phone, mobile_number, email,
      password: rawPassword, Password: rawPasswordUpper, current_password: _cp,
      ...safeUpdates
    } = updates as any;

    const pwd =
      typeof rawPassword === 'string' && rawPassword.trim() !== ''
        ? rawPassword
        : (typeof rawPasswordUpper === 'string' && rawPasswordUpper.trim() !== '' ? rawPasswordUpper : '');
    if (pwd && pwd.length < 6) {
      throw new Error('Password must be at least 6 characters long.');
    }

    let updatedAuthId = (updates as any).auth_user_id || (existing as any)?.auth_user_id || extractAuthUserIdFromNotes(existing?.notes);
    const targetEmail = String(existing?.email ?? '').trim().toLowerCase();
    const targetMobile = existing?.mobile;
    const nextActive = safeUpdates.status !== undefined ? safeUpdates.status !== 'Inactive' : (existing ? existing.status !== 'Inactive' : undefined);

    if (pwd || safeUpdates.status !== undefined || safeUpdates.name !== undefined) {
      if (pwd || updatedAuthId || targetEmail || targetMobile) {
        const authRes = await fetchWithTimeout('/api/auth/update-user', {
          method: 'POST',
          credentials: 'include',
          headers: await getAuthRequestHeaders(),
          body: JSON.stringify({
            auth_id: updatedAuthId,
            staff_id: staffId,
            staff_type: 'production',
            email: targetEmail || undefined,
            mobile: targetMobile,
            name: safeUpdates.name || existing?.name,
            role: 'Production Staff',
            ...(nextActive !== undefined ? { active: nextActive } : {}),
            ...(pwd ? { password: pwd } : {})
          })
        });
        const authData = await authRes.json().catch(() => ({}));
        if (authRes.status === 401) {
          throw new Error('Your login session expired or is missing a security token. Please log out and log in again.');
        }
        if (!authRes.ok || !authData.success) {
          if (pwd) {
            throw new Error(authData.error || 'Failed to update production staff password.');
          }
          // Non-password status updates still fail loudly if an Auth account exists and update failed
          if ((updatedAuthId && safeUpdates.status !== undefined && authRes.status !== 404) || authRes.status === 403) {
            throw new Error(authData.error || 'Failed to synchronize production staff status with authentication.');
          }
          console.warn('[updateProductionStaff] Auth sync notice:', authData.error || authRes.statusText);
        }
        if (authData.auth_user_id) {
          updatedAuthId = authData.auth_user_id;
        }
        if (authData.data?.record) {
          const syncedRec = mapUserFieldsFromDb(authData.data.record);
          setUsers(prev => {
            const existsInState = prev.some(u => u.id === syncedRec.id || (syncedRec.email && String(u.email || '').toLowerCase() === syncedRec.email.toLowerCase()));
            if (existsInState) {
              return prev.map(u => (u.id === syncedRec.id || (syncedRec.email && String(u.email || '').toLowerCase() === syncedRec.email.toLowerCase())) ? { ...u, ...syncedRec } : u);
            }
            return [...prev, syncedRec];
          });
        }
      }
    }

    // Preserve all existing metadata/notes fields on partial updates so toggling status or editing name never wipes Staff_Type/city/employee_id/skills
    const preservedNotesText = typeof safeUpdates.notes === 'string'
      ? safeUpdates.notes
      : (typeof existing?.notes === 'string' ? existing.notes : '');

    const mergedStaffSnapshot: any = {
      ...(existing || {}),
      ...safeUpdates,
      staff_id: staffId,
      ...(updatedAuthId ? { auth_user_id: updatedAuthId } : {}),
      notes: preservedNotesText,
      updated_by: currentUserName,
      updated_at: timestamp
    };
    delete mergedStaffSnapshot.password;
    delete mergedStaffSnapshot.Password;
    delete mergedStaffSnapshot.current_password;
    if (pwd) {
      mergedStaffSnapshot.Password = pwd;
    }

    const updatedWithMetadata: any = {
      ...safeUpdates,
      ...(existing?.mobile ? { mobile: existing.mobile } : {}),
      ...(existing?.email ? { email: existing.email } : {}),
      ...(updatedAuthId ? { auth_user_id: updatedAuthId } : {}),
      updated_by: currentUserName,
      updated_at: timestamp
    };
    delete updatedWithMetadata.password;
    delete updatedWithMetadata.Password;
    delete updatedWithMetadata.current_password;

    setProductionStaff((prev) => prev.map((s) => s.staff_id === staffId ? { ...s, ...updatedWithMetadata } : s));

    const dbUpdates = await mapProductionStaffToDb(mergedStaffSnapshot);
    delete (dbUpdates as any).staff_id;
    delete (dbUpdates as any).mobile;
    delete (dbUpdates as any).phone;
    delete (dbUpdates as any).mobile_number;
    delete (dbUpdates as any).email;
    delete (dbUpdates as any).password;
    if (pwd) {
      (dbUpdates as any).Password = pwd;
    } else {
      delete (dbUpdates as any).Password;
    }
    // Never overwrite joining_date/role/department unintentionally during partial status/profile edits
    if (safeUpdates.joining_date === undefined) delete (dbUpdates as any).joining_date;
    if (safeUpdates.role === undefined) delete (dbUpdates as any).role;
    if (safeUpdates.department === undefined) delete (dbUpdates as any).department;

    const res = await pushUpdate('production_staff', 'staff_id', staffId, dbUpdates);
    if (!res.success) {
      setProductionStaff(prevStaffList);
      throw new Error(res.error || 'Failed to update production staff');
    }

    logActivity(`Updated Production Staff Member details: ${staffId}`, 'StaffManagement', staffId);

    setUsers((prev) => prev.map(u => {
      const cleanM = cleanPhone(targetMobile);
      const matches = (updatedAuthId && (u.id === updatedAuthId || mapToDbUserId(u.id) === updatedAuthId)) ||
        (targetEmail && u.email && u.email.toLowerCase() === targetEmail) ||
        (cleanM && cleanM.length >= 7 && cleanPhone(u.mobile) === cleanM);
      if (!matches) return u;
      const nextU: any = {
        ...u,
        role: 'Production Team',
        ...(safeUpdates.name ? { name: safeUpdates.name } : {}),
        ...(nextActive !== undefined ? { active: nextActive } : {})
      };
      delete nextU.password;
      delete nextU.Password;
      return nextU;
    }));

    return res;
  };

  const deleteProductionStaff = async (staffId: string) => {
    const prevStaffList = [...productionStaff];
    const target = productionStaff.find((s) => s.staff_id === staffId);
    setProductionStaff((prev) => prev.filter((s) => s.staff_id !== staffId));
    const res = await pushDelete('production_staff', 'staff_id', staffId);
    if (res.success) {
      // Cleanup corresponding user record and authentication
      const targetMobile = target?.mobile ? cleanPhone(target.mobile) : null;
      const targetEmail = target?.email ? cleanEmail(target.email) : null;
      const targetAuthId = (target as any)?.auth_user_id || null;

      try {
        await pushDelete('users', 'id', staffId);
        if (targetAuthId) {
          await pushDelete('users', 'id', targetAuthId);
        }
        if (targetEmail) {
          await pushDelete('users', 'email', targetEmail);
        }
        if (targetMobile && targetMobile.length >= 7) {
          await pushDelete('users', 'mobile', targetMobile);
        }
      } catch (_) {}

      // Delete from server auth endpoint
      try {
        await fetchWithTimeout('/api/auth/delete-user', {
          method: 'POST',
          credentials: 'include',
          headers: await getAuthRequestHeaders(),
          body: JSON.stringify({
            staff_id: staffId,
            auth_id: targetAuthId,
            email: targetEmail,
            mobile: targetMobile
          })
        });
      } catch (_) {}

      // Cleanup local users state
      setUsers((prev) => prev.filter(u => {
        if (u.id === staffId || (targetAuthId && u.id === targetAuthId)) return false;
        if (targetMobile && cleanPhone(u.mobile) === targetMobile) return false;
        if (targetEmail && cleanEmail(u.email) === targetEmail) return false;
        return true;
      }));

      logActivity(`Deleted Production Staff Member: ${staffId}`, 'StaffManagement', staffId);
    } else {
      setProductionStaff(prevStaffList);
      throw new Error(res.error || 'Failed to delete production staff');
    }
    return res;
  };

  const syncEquipmentStorageAndNotify = (list: Equipment[]) => {
    try {
      localStorage.setItem('erp_equipment', JSON.stringify(list));
    } catch (_) {}
    try {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('equipment-inventory-updated', { detail: list }));
      }
    } catch (_) {}
  };

  const addEquipment = async (equip: Omit<Equipment, 'equipment_id'>) => {
    const equipmentId = generateUUID();
    const now = new Date().toISOString();
    const cleanName = String(equip.equipment_name || '').trim();
    const cleanBrand = String(equip.brand || '').trim();
    const cleanType = String(equip.equipment_type || equip.Equipment_Category || equip.category || 'Camera').trim() || 'Camera';
    const cleanStatus = String(equip.status || equip.Equipment_Status || 'Active').trim() || 'Active';
    const qty = Number.isFinite(Number(equip.quantity)) && Number(equip.quantity) >= 1 ? Math.floor(Number(equip.quantity)) : 1;
    const availQty = equip.available_quantity !== undefined && Number.isFinite(Number(equip.available_quantity)) && Number(equip.available_quantity) >= 0
      ? Math.floor(Number(equip.available_quantity))
      : qty;

    const newEquip: Equipment = {
      ...equip,
      equipment_id: equipmentId,
      equipment_name: cleanName,
      equipment_type: cleanType,
      Equipment_Category: cleanType,
      brand: cleanBrand,
      model: equip.model ? String(equip.model).trim() : '',
      serial_number: equip.serial_number ? String(equip.serial_number).trim() : '',
      quantity: qty,
      available_quantity: availQty,
      status: cleanStatus,
      Equipment_Status: cleanStatus,
      purchase_date: equip.purchase_date ? String(equip.purchase_date).trim() : '',
      created_at: now,
      updated_at: now,
      created_by: currentUserName || 'System',
      updated_by: currentUserName || 'System'
    };

    // Optimistic Update
    setEquipment((prev) => {
      const next = [newEquip, ...prev.filter(e => e.equipment_id !== equipmentId)];
      syncEquipmentStorageAndNotify(next);
      return next;
    });

    let res: { success: boolean; data?: any; error?: string } | null = null;
    try {
      const response = await fetchWriteWithRetry('/api/equipment/add', async () => ({
        method: 'POST',
        credentials: 'include',
        headers: await getAuthRequestHeaders(),
        body: JSON.stringify(newEquip)
      }));
      const parsed = await safeParseResponse(response);
      if (parsed.isJson && parsed.data && typeof parsed.data === 'object') {
        const resJson = parsed.data;
        if (resJson.success) {
          res = { success: true, data: resJson.data };
          broadcastSyncPing();
        } else {
          res = { success: false, error: resJson.error || 'Failed to register equipment.' };
        }
      } else if (response.status === 404) {
        res = await pushInsert('equipment', newEquip);
      } else {
        res = await pushInsert('equipment', newEquip);
      }
    } catch (_) {
      res = await pushInsert('equipment', newEquip);
    }

    if (res && res.success) {
      const rawSaved = Array.isArray(res.data) ? res.data[0] : res.data;
      const savedEquip: Equipment = rawSaved && typeof rawSaved === 'object'
        ? {
            ...newEquip,
            ...rawSaved,
            equipment_id: mapFromDbEquipmentId(rawSaved.equipment_id || rawSaved.id || equipmentId),
            equipment_name: rawSaved.equipment_name || newEquip.equipment_name,
            equipment_type: rawSaved.equipment_type || rawSaved.Equipment_Category || newEquip.equipment_type,
            brand: rawSaved.brand ?? newEquip.brand,
            model: rawSaved.model ?? newEquip.model,
            serial_number: rawSaved.serial_number ?? newEquip.serial_number,
            status: rawSaved.status || rawSaved.Equipment_Status || newEquip.status
          }
        : newEquip;

      setEquipment((prev) => {
        const filtered = prev.filter(
          e => e.equipment_id !== equipmentId && e.equipment_id !== savedEquip.equipment_id
        );
        const next = [savedEquip, ...filtered];
        syncEquipmentStorageAndNotify(next);
        return next;
      });
      logActivity(`Registered New Studio Gear: ${savedEquip.equipment_name}`, 'EquipmentManagement', savedEquip.equipment_id);
      return { ...res, data: savedEquip };
    } else {
      // Revert if failed
      setEquipment((prev) => {
        const next = prev.filter(e => e.equipment_id !== equipmentId);
        syncEquipmentStorageAndNotify(next);
        return next;
      });
      throw new Error(res?.error || 'Failed to register equipment');
    }
  };

  const updateEquipment = async (equipmentId: string, updates: Partial<Equipment>) => {
    const prevEquipment = [...equipment];
    const now = new Date().toISOString();
    const updatedFields: Partial<Equipment> = {
      ...updates,
      updated_at: now,
      updated_by: currentUserName || 'System'
    };
    if (updatedFields.equipment_type) {
      updatedFields.Equipment_Category = updatedFields.equipment_type;
    }
    if (updatedFields.status) {
      updatedFields.Equipment_Status = updatedFields.status;
    }

    setEquipment((prev) => {
      const next = prev.map((e) => e.equipment_id === equipmentId ? { ...e, ...updatedFields } : e);
      syncEquipmentStorageAndNotify(next);
      return next;
    });
    
    const res = await pushUpdate('equipment', 'equipment_id', equipmentId, updatedFields);
    if (res.success) {
      logActivity(`Updated Studio Gear: ${equipmentId}`, 'EquipmentManagement', equipmentId);
    } else {
      setEquipment(prevEquipment);
      syncEquipmentStorageAndNotify(prevEquipment);
      throw new Error(res.error || 'Failed to update equipment');
    }
    return res;
  };

  const deleteEquipment = async (equipmentId: string) => {
    const isAssigned = operations.some(op => op.equipment_kit && op.equipment_kit.includes(equipmentId)) || 
                       equipmentHandovers.some(h => h.equipment_name && h.equipment_name.includes(equipmentId) && h.return_status === 'Not Returned');
    
    if (isAssigned) {
      throw new Error("This equipment is currently assigned to an active event or handover and cannot be deleted.");
    }

    const prevEquipment = [...equipment];
    setEquipment((prev) => {
      const next = prev.filter((e) => e.equipment_id !== equipmentId);
      syncEquipmentStorageAndNotify(next);
      return next;
    });
    
    const res = await pushDelete('equipment', 'equipment_id', equipmentId);
    if (res.success) {
      logActivity(`De-registered Studio Gear: ${equipmentId}`, 'EquipmentManagement', equipmentId);
    } else {
      setEquipment(prevEquipment);
      syncEquipmentStorageAndNotify(prevEquipment);
      throw new Error(res.error || 'Failed to delete equipment');
    }
    return res;
  };

  const addCalendarMemo = async (memo: Omit<CalendarMemo, 'id' | 'created_at' | 'updated_at'>) => {
    if (!supabaseClient) return;
    const { data, error } = await supabaseClient.from('calendar_memos').insert([memo]).select().single();
    if (error) {
      console.error('Failed to add memo:', error);
      throw error;
    }
    if (data) {
      setCalendarMemos((prev) => [data, ...prev]);
    }
  };

  const updateCalendarMemo = async (id: string, updates: Partial<CalendarMemo>) => {
    if (!supabaseClient) return;
    const { data, error } = await supabaseClient.from('calendar_memos').update(updates).eq('id', id).select().single();
    if (error) {
      console.error('Failed to update memo:', error);
      throw error;
    }
    if (data) {
      setCalendarMemos((prev) => prev.map((m) => m.id === id ? data : m));
    }
  };

  const deleteCalendarMemo = async (id: string) => {
    if (!supabaseClient) return;
    const { error } = await supabaseClient.from('calendar_memos').delete().eq('id', id);
    if (error) {
      console.error('Failed to delete memo:', error);
      throw error;
    }
    setCalendarMemos((prev) => prev.filter((m) => m.id !== id));
  };

  const addPackage = async (pkg: Omit<Package, 'package_id'>) => {
    const package_id = `PKG-${(pkg.category || 'W').substring(0, 1).toUpperCase()}${Math.floor(100 + Math.random() * 900)}`;
    const newPkg: Package = {
      ...pkg,
      package_id,
      created_at: new Date().toISOString()
    };

    const extraData = {
      category: newPkg.category,
      deliverables: newPkg.deliverables,
      team_members: newPkg.team_members || '',
      seasonal_offer: newPkg.seasonal_offer || '',
      terms_conditions: newPkg.terms_conditions || '',
      event_type: newPkg.event_type || newPkg.category || '',
      duration: newPkg.duration || '',
      package_includes: newPkg.package_includes || ''
    };

    const dbPayload = {
      package_id: newPkg.package_id,
      name: newPkg.package_name,
      description: JSON.stringify(extraData),
      price: newPkg.price,
      status: newPkg.status,
      created_at: newPkg.created_at,
      category: newPkg.category
    };

    // 1. Perform Database Schema Validation before the operation
    try {
      await validatePackagesDatabase('INSERT', dbPayload);
    } catch (e) {
      console.error(e);
      throw e;
    }

    try {
      if (supabaseClient) {
        const { error } = await supabaseClient.from('packages').insert(dbPayload);
        if (error) throw error;

        // 2. Post-Save Verification
        const { data: verifyData, error: verifyError } = await supabaseClient.from('packages').select('*').eq('package_id', package_id);
        if (verifyError || !verifyData || verifyData.length === 0) {
          throw new Error(verifyError?.message || 'Record not found after creation');
        }

        const savedRec = verifyData[0];
        if (!savedRec.package_id || !savedRec.name || savedRec.price === null || !savedRec.status || savedRec.description === null) {
          throw new Error('Verification failed: Post-save verification detected NULL required fields.');
        }

        const savedPkg = mapDbRecordToPackage(savedRec);
        
        // Update local React state only after successful post-save verification!
        setPackages((prev) => [savedPkg, ...prev]);

        if (savedPkg.category) saveCustomCategoryToStorage(savedPkg.category);
        if (savedPkg.event_type) saveCustomCategoryToStorage(savedPkg.event_type);

        window.alert('Package Created Successfully');
        logActivity(`Created Package: ${savedPkg.package_name}`, 'Sales', package_id, 'Active', 'Active');
        return package_id;
      } else {
        throw new Error('Supabase client is not initialized.');
      }
    } catch (err: any) {
      console.error(err);
      window.alert(`❌ Database Error\n\nTable: packages\n\nReason: ${err.message || err}`);
      throw err;
    }
  };

  const updatePackage = async (packageId: string, updates: Partial<Package>) => {
    const existing = packages.find(p => p.package_id === packageId);
    if (!existing) {
      const errorMsg = `Package with ID ${packageId} not found in state.`;
      window.alert(errorMsg);
      throw new Error(errorMsg);
    }

    const merged = { ...existing, ...updates };

    const extraData = {
      category: merged.category,
      deliverables: merged.deliverables,
      team_members: merged.team_members || '',
      seasonal_offer: merged.seasonal_offer || '',
      terms_conditions: merged.terms_conditions || '',
      event_type: merged.event_type || merged.category || '',
      duration: merged.duration || '',
      package_includes: merged.package_includes || ''
    };

    const dbPayload = {
      package_id: packageId,
      name: merged.package_name,
      description: JSON.stringify(extraData),
      price: merged.price,
      status: merged.status,
      created_at: merged.created_at || new Date().toISOString(),
      category: merged.category
    };

    // 1. Perform Database Schema Validation before the operation
    try {
      await validatePackagesDatabase('UPDATE', dbPayload);
    } catch (e) {
      console.error(e);
      throw e;
    }

    try {
      if (supabaseClient) {
        const { error } = await supabaseClient.from('packages').update({
          name: dbPayload.name,
          description: dbPayload.description,
          price: dbPayload.price,
          status: dbPayload.status,
          category: dbPayload.category
        }).eq('package_id', packageId);
        
        if (error) throw error;

        // 2. Post-Save Verification
        const { data: verifyData, error: verifyError } = await supabaseClient.from('packages').select('*').eq('package_id', packageId);
        if (verifyError || !verifyData || verifyData.length === 0) {
          throw new Error(verifyError?.message || 'Record not found after update');
        }

        const savedRec = verifyData[0];
        if (!savedRec.package_id || !savedRec.name || savedRec.price === null || !savedRec.status || savedRec.description === null) {
          throw new Error('Verification failed: Post-save verification detected NULL required fields.');
        }

        const updatedPkg = mapDbRecordToPackage(savedRec);

        // Update local React state only after successful post-save verification!
        setPackages((prev) => prev.map((p) => p.package_id === packageId ? updatedPkg : p));

        if (updatedPkg.category) saveCustomCategoryToStorage(updatedPkg.category);
        if (updatedPkg.event_type) saveCustomCategoryToStorage(updatedPkg.event_type);

        window.alert('Package Updated Successfully');
        logActivity(`Updated Package: ${updatedPkg.package_name}`, 'Sales', packageId, 'Active', 'Active');
      } else {
        throw new Error('Supabase client is not initialized.');
      }
    } catch (err: any) {
      console.error(err);
      window.alert(`❌ Database Error\n\nTable: packages\n\nReason: ${err.message || err}`);
      throw err;
    }
  };

  const deletePackage = async (packageId: string) => {
    if (!packageId || typeof packageId !== 'string' || !packageId.trim()) {
      const err = new Error('Invalid package identifier. Cannot delete without a valid package ID.');
      console.error(err);
      throw err;
    }

    try {
      const targetId = packageId.trim();
      const pkg = packages.find(p => p.package_id === targetId);
      const pkgName = pkg ? pkg.package_name : targetId;

      // 1. Perform database delete through pushDelete (uses server-side proxy with service role key & direct Supabase delete)
      const result = await pushDelete('packages', 'package_id', targetId);
      
      // If pushDelete reported failure, retry directly on Supabase targeting 'id' or 'package_id'
      if (!result.success && supabaseClient) {
        try {
          const { error: idError } = await supabaseClient.from('packages').delete().eq('id', targetId);
          if (!idError) {
            result.success = true;
          }
        } catch (_) {}
      }

      if (!result.success) {
        throw new Error(result.error || 'Failed to delete package from database. Please check your connection and permissions.');
      }

      // 2. Remove from local storage fallback store & record in deleted package IDs
      try {
        const localKey = 'erp_local_packages';
        const existingLocalStr = localStorage.getItem(localKey);
        if (existingLocalStr) {
          const localRecords = JSON.parse(existingLocalStr);
          const filtered = localRecords.filter((r: any) => r && r.package_id !== targetId && r.id !== targetId);
          localStorage.setItem(localKey, JSON.stringify(filtered));
        }

        const deletedKey = 'erp_deleted_package_ids';
        const existingDeletedStr = localStorage.getItem(deletedKey);
        let deletedList: string[] = [];
        if (existingDeletedStr) {
          try {
            const parsed = JSON.parse(existingDeletedStr);
            if (Array.isArray(parsed)) deletedList = parsed;
          } catch (_) {}
        }
        if (!deletedList.includes(targetId)) {
          deletedList.push(targetId);
          localStorage.setItem(deletedKey, JSON.stringify(deletedList));
        }
      } catch (_) {}

      // 3. Update local React state only after confirmed database deletion
      setPackages((prev) => prev.filter((p) => String(p.package_id) !== targetId));
      logActivity(`Deleted Package: ${pkgName}`, 'Sales', targetId, 'Active', 'Deleted');
    } catch (err: any) {
      console.error('[deletePackage Error]', err);
      throw err;
    }
  };

  const hasCurrentUserStaffProfile = (): boolean => {
    if (!currentUser) return false;
    if (!isStaffAccountRole(currentUser.role, currentUser)) return true;
    const uid = String(currentUser.id || '').trim();
    const email = String(currentUser.email || '').trim().toLowerCase();
    const matchesRow = (s: any) => {
      if (!s) return false;
      const sid = String(s.staff_id || s.id || '').trim();
      const authId = String(s.auth_user_id || '').trim();
      const sEmail = String(s.email || '').trim().toLowerCase();
      return (uid && (sid === uid || authId === uid || mapToDbStaffId(sid) === uid)) || (email && sEmail === email);
    };
    return staff.some(matchesRow) || productionStaff.some(matchesRow);
  };

  const addNotification = async (payload: Omit<Notification, 'notification_id' | 'created_at' | 'read_status'> & { notification_id?: string; read_status?: boolean }) => {
    const rawId = payload.notification_id || `NTF-${6001 + Math.floor(Math.random() * 10000)}`;
    const notification_id = toDeterministicNotificationUuid(rawId);
    const newNotif: Notification = {
      ...payload,
      notification_id,
      created_at: new Date().toISOString(),
      read_status: payload.read_status ?? false
    };
    if (rawId !== notification_id) {
      (newNotif as any).logical_id = rawId;
    }
    
    // Optimistic UI update
    setNotifications((prev) => {
      const exists = prev.some(n => n.notification_id === notification_id || (n as any).logical_id === rawId);
      if (exists) return prev;
      return [newNotif, ...prev];
    });
    
    // Save to database (skips cleanly for system@admin.com or profile-less staff)
    await saveNotificationToSupabase(newNotif, {
      currentUser,
      hasStaffProfile: hasCurrentUserStaffProfile(),
    });
  };

  const markNotificationRead = async (notificationId: string) => {
    const now = new Date().toISOString();
    const dbNotificationId = toDeterministicNotificationUuid(notificationId);
    setNotifications((prev) => prev.map((n) => (n.notification_id === notificationId || n.notification_id === dbNotificationId || (n as any).logical_id === notificationId) ? { ...n, read_status: true, is_read: true, read: true, read_at: now } : n));
    if (!supabaseClient || shouldSkipNotificationWrites(currentUser, { hasStaffProfile: hasCurrentUserStaffProfile() })) return;
    
    const { error } = await supabaseClient
      .from('notifications')
      .update({ is_read: true, read_at: now })
      .eq('notification_id', dbNotificationId);
    if (error) {
      console.warn("Failed updating notification read state:", error);
    }
  };

  const markAllNotificationsRead = async () => {
    const visibleNotifs = notifications.filter(n => {
      if (currentRole !== 'Business Owner') {
        return n.recipient_role === currentRole || n.recipient_role === 'All';
      }
      return true;
    });

    const unreadIds = visibleNotifs.filter(n => !n.read_status).map(n => n.notification_id);
    if (unreadIds.length === 0) return;

    const now = new Date().toISOString();
    setNotifications((prev) => prev.map((n) => unreadIds.includes(n.notification_id) ? { ...n, read_status: true, is_read: true, read: true, read_at: now } : n));

    if (!supabaseClient || shouldSkipNotificationWrites(currentUser, { hasStaffProfile: hasCurrentUserStaffProfile() })) return;

    const dbUnreadIds = Array.from(new Set(unreadIds.map(id => toDeterministicNotificationUuid(id))));
    const { error } = await supabaseClient
      .from('notifications')
      .update({ is_read: true, read_at: now })
      .in('notification_id', dbUnreadIds);
    if (error) {
      console.warn("Failed batch update of notifications:", error);
    }
  };

  const deleteNotification = async (notificationId: string) => {
    const dbNotificationId = toDeterministicNotificationUuid(notificationId);
    setNotifications((prev) => prev.filter((n) => n.notification_id !== notificationId && n.notification_id !== dbNotificationId));

    try {
      const deletedStr = localStorage.getItem('erp_deleted_notifications');
      const deletedIds = deletedStr ? JSON.parse(deletedStr) : [];
      if (!deletedIds.includes(notificationId)) {
        deletedIds.push(notificationId);
      }
      if (!deletedIds.includes(dbNotificationId)) {
        deletedIds.push(dbNotificationId);
      }
      localStorage.setItem('erp_deleted_notifications', JSON.stringify(deletedIds));
    } catch (e) {
      console.warn("Failed to write deleted notification to localStorage:", e);
    }

    if (!supabaseClient || isSystemHealthAdminUser(currentUser)) return;

    const { error } = await supabaseClient
      .from('notifications')
      .delete()
      .eq('notification_id', dbNotificationId);
    if (error) {
      console.warn("Failed to delete notification in Supabase:", error);
    }
  };

  const deleteAllReadNotifications = async () => {
    const visibleNotifs = notifications.filter(n => {
      if (currentRole !== 'Business Owner') {
        return n.recipient_role === currentRole || n.recipient_role === 'All';
      }
      return true;
    });

    const readIds = visibleNotifs.filter(n => n.read_status).map(n => n.notification_id);
    if (readIds.length === 0) return;

    setNotifications((prev) => prev.filter((n) => !readIds.includes(n.notification_id)));

    const dbReadIds = Array.from(new Set(readIds.map(id => toDeterministicNotificationUuid(id))));
    try {
      const deletedStr = localStorage.getItem('erp_deleted_notifications');
      const deletedIds = deletedStr ? JSON.parse(deletedStr) : [];
      [...readIds, ...dbReadIds].forEach(id => {
        if (!deletedIds.includes(id)) {
          deletedIds.push(id);
        }
      });
      localStorage.setItem('erp_deleted_notifications', JSON.stringify(deletedIds));
    } catch (e) {
      console.warn("Failed to write deleted notifications to localStorage:", e);
    }

    if (!supabaseClient || isSystemHealthAdminUser(currentUser)) return;

    const { error } = await supabaseClient
      .from('notifications')
      .delete()
      .in('notification_id', dbReadIds);
    if (error) {
      console.warn("Failed to bulk delete notifications in Supabase:", error);
    }
  };

  const archiveNotification = async (notificationId: string, archiveStatus = true) => {
    const dbNotificationId = toDeterministicNotificationUuid(notificationId);
    setNotifications((prev) => prev.map((n) => (n.notification_id === notificationId || n.notification_id === dbNotificationId) ? { ...n, is_archived: archiveStatus } : n));

    if (!supabaseClient || shouldSkipNotificationWrites(currentUser, { hasStaffProfile: hasCurrentUserStaffProfile() })) return;

    const { error } = await supabaseClient
      .from('notifications')
      .update({ is_archived: archiveStatus })
      .eq('notification_id', dbNotificationId);
    if (error) {
      console.warn("Failed to archive notification in Supabase:", error);
    }
  };

  const addSpeciality = async (name: string) => {
    const id = `SPC-${Math.floor(100 + Math.random() * 900)}`;
    const newSpec: ProductionSpeciality = {
      speciality_id: id,
      name,
      active: true,
      created_at: new Date().toISOString()
    };
    setSpecialities(prev => [newSpec, ...prev]);
    await pushInsert('production_specialties', newSpec);
    logActivity(`Created Role Speciality: ${name}`, 'Production', id);
  };

  const updateSpeciality = async (id: string, name: string) => {
    setSpecialities(prev => prev.map(s => s.speciality_id === id ? { ...s, name } : s));
    await pushUpdate('production_specialties', 'speciality_id', id, { name });
    logActivity(`Updated Speciality to: ${name}`, 'Production', id);
  };

  const deactivateSpeciality = async (id: string, active: boolean) => {
    setSpecialities(prev => prev.map(s => s.speciality_id === id ? { ...s, active } : s));
    await pushUpdate('production_specialties', 'speciality_id', id, { active });
    logActivity(`${active ? 'Activated' : 'Deactivated'} Speciality: ${id}`, 'Production', id);
  };

  const deleteSpeciality = async (id: string) => {
    setSpecialities(prev => prev.filter(s => s.speciality_id !== id));
    await pushDelete('production_specialties', 'speciality_id', id);
    logActivity(`Deleted Speciality: ${id}`, 'Production', id);
  };

  const assignEditorToProject = async (assignment: Omit<EditorAssignment, 'assignment_id' | 'status' | 'assigned_date'>) => {
    const id = `EDR-${crypto.randomUUID()}`;
    const newAssign: EditorAssignment = {
      ...assignment,
      assignment_id: id,
      status: 'Assigned',
      assigned_date: new Date().toISOString().split('T')[0],
      created_at: new Date().toISOString()
    };
    setEditorAssignments(prev => [newAssign, ...prev]);
    logActivity(`Assigned Editor: ${assignment.staff_name} as ${assignment.speciality}`, 'Production', id);
    
    const prodProj = augmentedProduction.find(p => p.production_id === assignment.production_id);
    let prodPromise: Promise<any> = Promise.resolve();
    if (prodProj) {
      const currentAssigned = prodProj.assigned_staff ? prodProj.assigned_staff.split(', ') : [];
      if (!currentAssigned.includes(assignment.staff_name)) {
        currentAssigned.push(assignment.staff_name);
        const updatedStaff = currentAssigned.join(', ');
        prodPromise = updateProduction(assignment.production_id, {
          assigned_staff: updatedStaff,
          editor_assigned: assignment.staff_name, // keep the latest assigned as the main editor_assigned
          production_status: 'Editor Assigned'
        });
      }
    }

    await Promise.all([
      pushInsert('editor_assignments', newAssign),
      prodPromise
    ]);
  };

  const updateEditorAssignment = async (assignmentId: string, updates: Partial<Omit<EditorAssignment, 'assignment_id'>>) => {
    let targetAssignment: EditorAssignment | undefined;
    
    setEditorAssignments(prev => {
      const updated = prev.map(a => {
        if (a.assignment_id === assignmentId) {
          targetAssignment = { ...a, ...updates };
          return targetAssignment;
        }
        return a;
      });
      localStorage.setItem('erp_editor_assignments', JSON.stringify(updated));
      return updated;
    });

    await pushUpdate('editor_assignments', 'assignment_id', assignmentId, updates);
    logActivity(`Updated Editor Task ${assignmentId} fields: ${Object.keys(updates).join(', ')}`, 'Production', assignmentId);
  };

  const updateEditorAssignmentStatus = async (
    assignmentId: string,
    status: EditorAssignment['status'],
    extraUpdates?: Partial<Omit<EditorAssignment, 'assignment_id'>>,
    options?: { skipProductionSync?: boolean }
  ) => {
    let targetAssignment: EditorAssignment | undefined;
    let updatedList: EditorAssignment[] = [];
    
    setEditorAssignments(prev => {
      const updated = prev.map(a => {
        if (a.assignment_id === assignmentId) {
          targetAssignment = { ...a, status, ...(extraUpdates || {}) };
          return targetAssignment;
        }
        return a;
      });
      updatedList = updated;
      try {
        localStorage.setItem('erp_editor_assignments', JSON.stringify(updated));
      } catch (_) {}
      return updated;
    });

    const pushRes = await pushUpdate('editor_assignments', 'assignment_id', assignmentId, { status, ...(extraUpdates || {}) });
    
    // Reuse authoritative row returned by pushUpdate (.select()); only fall back to SELECT if no row was returned
    const returnedRow = Array.isArray(pushRes?.data) ? pushRes.data[0] : pushRes?.data;
    if (returnedRow && typeof returnedRow === 'object') {
      setEditorAssignments(prev => prev.map(a => a.assignment_id === assignmentId ? { ...a, ...returnedRow } : a));
    } else if (supabaseClient) {
      try {
        const { data } = await withTimeout(
          supabaseClient.from('editor_assignments').select('*').eq('assignment_id', assignmentId).single(),
          8000,
          'Editor assignment re-fetch'
        );
        if (data) {
          setEditorAssignments(prev => prev.map(a => a.assignment_id === assignmentId ? { ...a, ...data } : a));
        }
      } catch (_) {}
    }

    logActivity(`Updated Editor Task ${assignmentId} status to: ${status}`, 'Production', assignmentId);
    
    if (options?.skipProductionSync) {
      return pushRes;
    }

    // Immediately calculate and synchronize production status without detached timeout race conditions
    const assignment = updatedList.find(a => a.assignment_id === assignmentId) || targetAssignment;
    if (assignment) {
      const prodId = assignment.production_id;
      const orderId = assignment.order_id;
      const allTasks = updatedList.filter(t => 
        (prodId && t.production_id === prodId) ||
        (orderId && (t.order_id === orderId || t.production_id === orderId))
      );
      
      const completedTasks = allTasks.filter(t => t.status === 'Completed' || t.status === 'Editing Complete' || t.status === 'Editing Completed').length;
      const totalTasks = allTasks.length;
      const progressPercent = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;
      
      const prodObj = (production || []).find(p => 
        (prodId && p.production_id === prodId) ||
        (orderId && (p.order_id === orderId || p.tracking_id === orderId)) ||
        (prodId && (p.order_id === prodId || p.tracking_id === prodId))
      );
      let baseStatus = prodObj?.editing_status || (prodObj as any)?.production_status || (prodObj as any)?.current_status || 'Raw Footage Received';

      let nextEditingStatus: EditingStatus | undefined = undefined;
      
      const terminalStatuses = ['Completed', 'Closed', 'Client Acceptance', 'Project Closed', 'Order Closed', 'Final Approval'];
      const tgtOrder = augmentedOrders.find(o => 
        (orderId && o.order_id === orderId) || 
        (prodId && o.order_id === prodId) || 
        (prodObj && (o.order_id === (prodObj as any)?.order_id || o.order_id === prodObj?.tracking_id || o.lead_id === prodObj?.tracking_id))
      );
      const tgtLead = leads.find(l => 
        (orderId && l.lead_id === orderId) || 
        (prodId && l.lead_id === prodId) || 
        (prodObj && (l.lead_id === (prodObj as any)?.lead_id || l.lead_id === prodObj?.tracking_id))
      );
      if (tgtOrder && terminalStatuses.includes(tgtOrder.current_stage)) baseStatus = 'Order Closed';
      if (tgtLead && terminalStatuses.includes(tgtLead.status)) baseStatus = 'Order Closed';
      const isTerminal = (prodObj as any)?.current_status === 'Client Acceptance' ||
                         (prodObj as any)?.production_status === 'Client Acceptance' ||
                         prodObj?.editing_status === 'Client Acceptance' ||
                         terminalStatuses.includes(baseStatus) || 
                         terminalStatuses.includes(prodObj?.editing_status || '') ||
                         terminalStatuses.includes((prodObj as any)?.production_status || '') ||
                         terminalStatuses.includes((prodObj as any)?.current_status || '');

      // Do not override terminal or Client Acceptance statuses
      if (!isTerminal) {
        if (totalTasks > 0) {
          const getTaskStageRank = (st: string, driveLink?: string) => {
            const s = st || '';
            if (['Client Acceptance'].includes(s)) return 5;
            if (['Completed', 'Editing Completed', 'Editing Complete'].includes(s)) return 4;
            if (['Customer Review', 'Client Review', 'Client Review Sent'].includes(s) || (driveLink && driveLink.trim() !== '')) return 3;
            if (['Editing Started', 'Editing Start', 'In Progress', 'Editing In Progress'].includes(s)) return 2;
            if (['Assigned Editor', 'Editor Assigned', 'Assigned'].includes(s)) return 1;
            return 0;
          };

          const ranks = allTasks.map(t => getTaskStageRank(t.status, t.edited_drive_link));
          const minRank = Math.min(...ranks);

          if (minRank >= 5) {
            nextEditingStatus = 'Client Acceptance' as any;
          } else if (minRank >= 4) {
            nextEditingStatus = 'Editing Completed' as any;
          } else if (minRank >= 3) {
            nextEditingStatus = 'Customer Review' as any;
          } else if (minRank >= 2) {
            nextEditingStatus = 'Editing Started' as any;
          } else if (minRank >= 1) {
            nextEditingStatus = 'Assigned Editor' as any;
          }
        }
      }
      
      const updates: Partial<Omit<Production, 'production_id' | 'tracking_id'>> = {
        editing_progress: `${progressPercent}%`,
        remarks: `Task updated: ${assignment.staff_name} (${assignment.speciality}) marked status to ${status}. Total Project Tasks Progress: ${progressPercent}%.`
      };
      
      if (nextEditingStatus) {
        updates.editing_status = nextEditingStatus;
      }
      
      const targetProdIdToUpdate = prodObj?.production_id || prodId || orderId;
      if (targetProdIdToUpdate) {
        await updateProduction(targetProdIdToUpdate, updates);
      }
    }
    return pushRes;
  };

  const deleteEditorAssignment = async (assignmentId: string) => {
    setEditorAssignments(prev => prev.filter(a => a.assignment_id !== assignmentId));
    await pushDelete('editor_assignments', 'assignment_id', assignmentId);
    logActivity(`Removed Editor Task Assignment: ${assignmentId}`, 'Production', assignmentId);
  };

  const saveClientAcceptanceVerification = async (verification: ClientAcceptanceVerification): Promise<ClientAcceptanceVerification> => {
    const cleanOrderId = String(verification.order_id || '').trim();
    const cleanEventId = String(verification.event_id || 'default').trim();
    const preparedVerification: ClientAcceptanceVerification = {
      ...verification,
      order_id: cleanOrderId,
      event_id: cleanEventId,
      consent_proof_verified: verification.consent_proof_verified !== undefined ? Boolean(verification.consent_proof_verified) : true,
      updated_at: new Date().toISOString()
    };

    try {
      const res = await fetchWithTimeout('/api/client-acceptance/upsert', {
        method: 'POST',
        credentials: 'include',
        headers: await getAuthRequestHeaders(),
        body: JSON.stringify(preparedVerification)
      }, 15000);
      const parsed = await safeParseResponse(res);
      const saved: ClientAcceptanceVerification = (parsed.ok && parsed.isJson && parsed.data?.success && parsed.data?.data)
        ? parsed.data.data
        : preparedVerification;

      setClientAcceptanceVerifications(prev => {
        const oId = String(saved.order_id || '').trim().toLowerCase();
        const eId = String(saved.event_id || 'default').trim().toLowerCase();
        const sTaskId = String(saved.task_id || saved.assignment_id || '').trim().toLowerCase();
        const existingIdx = prev.findIndex(
          r => {
            const rTaskId = String(r.task_id || r.assignment_id || '').trim().toLowerCase();
            if (sTaskId && rTaskId) {
              return rTaskId === sTaskId && String(r.order_id || '').trim().toLowerCase() === oId;
            }
            return String(r.order_id || '').trim().toLowerCase() === oId &&
                 String(r.event_id || 'default').trim().toLowerCase() === eId;
          }
        );
        if (existingIdx >= 0) {
          const next = [...prev];
          next[existingIdx] = { ...next[existingIdx], ...saved };
          return next;
        }
        return [...prev, saved];
      });

      return saved;
    } catch (err) {
      console.warn('[RoleContext] Network save for CA verification failed, updating local state:', err);
      setClientAcceptanceVerifications(prev => {
        const oId = String(preparedVerification.order_id || '').trim().toLowerCase();
        const eId = String(preparedVerification.event_id || 'default').trim().toLowerCase();
        const sTaskId = String(preparedVerification.task_id || preparedVerification.assignment_id || '').trim().toLowerCase();
        const existingIdx = prev.findIndex(
          r => {
            const rTaskId = String(r.task_id || r.assignment_id || '').trim().toLowerCase();
            if (sTaskId && rTaskId) {
              return rTaskId === sTaskId && String(r.order_id || '').trim().toLowerCase() === oId;
            }
            return String(r.order_id || '').trim().toLowerCase() === oId &&
                 String(r.event_id || 'default').trim().toLowerCase() === eId;
          }
        );
        if (existingIdx >= 0) {
          const next = [...prev];
          next[existingIdx] = { ...next[existingIdx], ...preparedVerification };
          return next;
        }
        return [...prev, preparedVerification];
      });
      return preparedVerification;
    }
  };

  const addQuotation = async (newQuote: any): Promise<string> => {
    if (!supabaseClient) {
      setQuotations((prev) => {
        const next = [newQuote, ...prev];
        localStorage.setItem('erp_quotations', JSON.stringify(next));
        return next;
      });
      return newQuote.quotation_number;
    }

    // Verify logged-in user is authenticated
    const { data: userData, error: userErr } = await supabaseClient.auth.getUser();
    if (userErr || !userData?.user) {
      console.warn("User is not authenticated. Cannot insert quotation.");
      throw new Error("You must be logged in to generate a quotation.");
    }

    // 1. Try to invoke the database-side atomic upsert function
    try {
      const rpcPayload = {
        p_quotation_id: newQuote.quotation_id,
        p_lead_id: newQuote.lead_id,
        p_package_name: newQuote.package_name,
        p_package_price: Number(newQuote.package_price || 0),
        p_quotation_amount: Number(newQuote.quotation_amount || 0),
        p_discount_amount: Number(newQuote.discount_amount || 0),
        p_additional_services_cost: Number(newQuote.additional_services_cost || 0),
        p_final_amount: Number(newQuote.final_amount || 0),
        p_tax_amount: Number(newQuote.tax_amount || 0),
        p_quotation_status: newQuote.quotation_status,
        p_generated_date: newQuote.generated_date || new Date().toISOString().split('T')[0],
        p_created_by: newQuote.created_by || userData.user.email || 'Sales Team',
        p_terms_conditions: newQuote.terms_conditions || '',
        p_deliverables_description: newQuote.deliverables_description || '',
        p_notes_special_customizations: newQuote.notes_special_customizations || '',
        p_client_residence_address: newQuote.client_residence_address || '',
        p_city: newQuote.city || '',
        p_state: newQuote.state || '',
        p_pincode: newQuote.pincode || '',
        p_desired_event_shoot_type: newQuote.desired_event_shoot_type || '',
        p_customer_id: newQuote.customer_id || '',
        p_customer_name: newQuote.customer_name || '',
        p_order_id: newQuote.order_id || '',
        p_pdf_url: newQuote.pdf_url || '',
        p_whatsapp_sent_status: !!newQuote.whatsapp_sent_status,
        p_viewed_status: !!newQuote.viewed_status,
        p_sales_staff_name: newQuote.sales_staff_name || '',
        p_sales_staff_mobile: newQuote.sales_staff_mobile || '',
        p_editable_inclusions: newQuote.editableInclusions || null,
        p_editable_deliverables: newQuote.editableDeliverables || null
      };

      console.log("Invoking atomic database transaction: upsert_quotation RPC...", rpcPayload);
      const { data, error } = await supabaseClient.rpc('upsert_quotation', rpcPayload);

      if (!error && data && data.length > 0) {
        const result = data[0];
        const finalQuoteId = result.r_quotation_id || newQuote.quotation_id;
        const finalQuoteNum = result.r_quotation_number || newQuote.quotation_number;
        const action = result.r_action || 'INSERT';

        console.log(`✔ Database transaction succeeded via RPC [Action: ${action}]! Final Quote Number: ${finalQuoteNum}`);

        const finalQuoteObj = {
          ...newQuote,
          quotation_id: finalQuoteId,
          quotation_number: finalQuoteNum,
          updated_at: new Date().toISOString()
        };

        setQuotations((prev) => {
          let next;
          if (action === 'UPDATE') {
            next = prev.map((q) => q.quotation_id === finalQuoteId || q.lead_id === newQuote.lead_id ? finalQuoteObj : q);
          } else {
            next = [finalQuoteObj, ...prev.filter(q => q.lead_id !== newQuote.lead_id)];
          }
          localStorage.setItem('erp_quotations', JSON.stringify(next));
          return next;
        });

        logActivity(
          `${action === 'UPDATE' ? 'Updated' : 'Generated'} Quotation: ${finalQuoteNum}`, 
          'Sales', 
          newQuote.lead_id, 
          'N/A', 
          `Quotation ${action === 'UPDATE' ? 'Updated' : 'Generated'}`
        );

        return finalQuoteNum;
      } else if (error) {
        // If it's a 404 (method not found), we fall back gracefully to the safe client-side check. Otherwise log warning.
        if (error.code !== 'P0001' && !error.message.includes('function') && !error.message.includes('404')) {
          console.warn("RPC call failed with database-level error:", error);
          throw new Error(`Database transaction failed: ${error.message}`);
        }
        console.info("RPC upsert_quotation not found or not yet applied. Falling back to progressive enhancement client check...");
      }
    } catch (rpcErr: any) {
      if (rpcErr.message && rpcErr.message.includes('Database transaction failed')) {
        throw rpcErr;
      }
      console.warn("Exception during RPC check, falling back to safe local check:", rpcErr);
    }

    // 2. Safe Progressive Fallback: Retrieve existing quotation directly from DB
    console.log("Running safe fallback: checking for existing quotation for Lead ID:", newQuote.lead_id);
    const { data: dbExisting, error: checkErr } = await supabaseClient
      .from('quotations')
      .select('quotation_id, quotation_number')
      .eq('lead_id', newQuote.lead_id)
      .maybeSingle();

    if (checkErr) {
      console.warn("Error running safe db check:", checkErr.message);
    }

    const standardPayload = {
      lead_id: newQuote.lead_id,
      quotation_amount: newQuote.quotation_amount,
      discount_amount: newQuote.discount_amount,
      tax_amount: newQuote.tax_amount || 0,
      final_amount: newQuote.final_amount,
      quotation_status: newQuote.quotation_status,
      valid_until: newQuote.valid_until || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
      terms_conditions: newQuote.terms_conditions || '',
      updated_at: new Date().toISOString(),
      package_name: newQuote.package_name,
      package_price: newQuote.package_price,
      deliverables_description: newQuote.deliverables_description,
      notes_special_customizations: newQuote.notes_special_customizations,
      additional_services_cost: newQuote.additional_services_cost,
      client_residence_address: newQuote.client_residence_address,
      city: newQuote.city,
      state: newQuote.state,
      pincode: newQuote.pincode,
      desired_event_shoot_type: newQuote.desired_event_shoot_type,
      customer_id: newQuote.customer_id,
      customer_name: newQuote.customer_name,
      order_id: newQuote.order_id,
      pdf_url: newQuote.pdf_url,
      whatsapp_sent_status: !!newQuote.whatsapp_sent_status,
      viewed_status: !!newQuote.viewed_status,
      generated_date: newQuote.generated_date,
      sales_staff_name: newQuote.sales_staff_name || '',
      sales_staff_mobile: newQuote.sales_staff_mobile || '',
      editableInclusions: newQuote.editableInclusions || null,
      editableDeliverables: newQuote.editableDeliverables || null
    };

    if (dbExisting) {
      console.log(`Fallback Match: Found existing quotation ${dbExisting.quotation_number}. Performing UPDATE.`);
      
      const { error: updateErr } = await supabaseClient
        .from('quotations')
        .update(standardPayload)
        .eq('quotation_id', dbExisting.quotation_id);

      if (updateErr) {
        throw new Error(`Failed to update existing quotation in database: ${updateErr.message}`);
      }

      const finalQuoteObj = {
        ...newQuote,
        quotation_id: dbExisting.quotation_id,
        quotation_number: dbExisting.quotation_number,
        updated_at: new Date().toISOString()
      };

      setQuotations((prev) => {
        const next = prev.map((q) => q.quotation_id === dbExisting.quotation_id || q.lead_id === newQuote.lead_id ? finalQuoteObj : q);
        localStorage.setItem('erp_quotations', JSON.stringify(next));
        return next;
      });

      logActivity(`Updated Quotation: ${dbExisting.quotation_number}`, 'Sales', newQuote.lead_id, 'N/A', 'Quotation Updated');
      return dbExisting.quotation_number;
    } else {
      console.log(`Fallback Match: No existing quotation found. Performing INSERT.`);
      
      const insertPayload = {
        ...standardPayload,
        quotation_id: newQuote.quotation_id,
        quotation_number: newQuote.quotation_number, // Trigger will override if sequence is applied
        created_by: newQuote.created_by || userData.user.email || 'Sales Team',
        created_at: newQuote.created_at || new Date().toISOString()
      };

      const { error: insertErr } = await supabaseClient
        .from('quotations')
        .insert(insertPayload);

      if (insertErr) {
        // Double check if there was a duplicate race condition error on quotation_number
        if (insertErr.message.includes('unique constraint') || insertErr.code === '23505') {
          console.warn("Detected constraint race condition on insert. Fetching newly created quotation row...");
          const { data: dbFresh } = await supabaseClient
            .from('quotations')
            .select('quotation_id, quotation_number')
            .eq('lead_id', newQuote.lead_id)
            .maybeSingle();

          if (dbFresh) {
            const finalQuoteObj = {
              ...newQuote,
              quotation_id: dbFresh.quotation_id,
              quotation_number: dbFresh.quotation_number,
              updated_at: new Date().toISOString()
            };
            setQuotations((prev) => {
              const next = [finalQuoteObj, ...prev.filter(q => q.lead_id !== newQuote.lead_id)];
              localStorage.setItem('erp_quotations', JSON.stringify(next));
              return next;
            });
            return dbFresh.quotation_number;
          }
        }
        throw new Error(`Failed to save new quotation to database: ${insertErr.message}`);
      }

      setQuotations((prev) => {
        const next = [newQuote, ...prev.filter(q => q.lead_id !== newQuote.lead_id)];
        localStorage.setItem('erp_quotations', JSON.stringify(next));
        return next;
      });

      logActivity(`Generated Quotation: ${newQuote.quotation_number}`, 'Sales', newQuote.lead_id, 'N/A', 'Quotation Generated');
      return newQuote.quotation_number;
    }
  };

  const updateQuotation = async (quotationId: string, updates: Partial<any>) => {
    let updatedQuote: any = null;
    
    setQuotations((prev) => {
      const next = prev.map((q) => {
        if (q.quotation_id === quotationId) {
          updatedQuote = { ...q, ...updates, updated_at: new Date().toISOString() };
          return updatedQuote;
        }
        return q;
      });
      localStorage.setItem('erp_quotations', JSON.stringify(next));
      return next;
    });

    setTimeout(async () => {
      if (!updatedQuote) return;
      if (!supabaseClient) return;

      let cleanTerms = updatedQuote.terms_conditions || '';
      if (cleanTerms.includes('\n\nMETADATA:')) {
        cleanTerms = cleanTerms.split('\n\nMETADATA:')[0];
      } else if (cleanTerms.includes('METADATA:')) {
        cleanTerms = cleanTerms.split('METADATA:')[0];
      }
      
      const standardPayload = {
        quotation_status: updatedQuote.quotation_status,
        terms_conditions: cleanTerms,
        package_name: updatedQuote.package_name,
        package_price: updatedQuote.package_price,
        deliverables_description: updatedQuote.deliverables_description,
        notes_special_customizations: updatedQuote.notes_special_customizations,
        discount_amount: updatedQuote.discount_amount,
        additional_services_cost: updatedQuote.additional_services_cost,
        quotation_amount: updatedQuote.quotation_amount,
        tax_amount: updatedQuote.tax_amount || 0,
        final_amount: updatedQuote.final_amount,
        client_residence_address: updatedQuote.client_residence_address,
        city: updatedQuote.city,
        state: updatedQuote.state,
        pincode: updatedQuote.pincode,
        desired_event_shoot_type: updatedQuote.desired_event_shoot_type,
        updated_at: new Date().toISOString(),
        customer_id: updatedQuote.customer_id,
        customer_name: updatedQuote.customer_name,
        order_id: updatedQuote.order_id,
        pdf_url: updatedQuote.pdf_url,
        whatsapp_sent_status: updatedQuote.whatsapp_sent_status,
        viewed_status: updatedQuote.viewed_status,
        generated_date: updatedQuote.generated_date,
        sales_staff_name: updatedQuote.sales_staff_name || '',
        sales_staff_mobile: updatedQuote.sales_staff_mobile || '',
        editableInclusions: updatedQuote.editableInclusions || null,
        editableDeliverables: updatedQuote.editableDeliverables || null
      };

      try {
        const { error } = await supabaseClient.from('quotations').update(standardPayload).eq('quotation_id', quotationId);
        if (error) {
          console.warn('Supabase Update error for quotations table:', error.message);
        }
      } catch (err) {
        console.warn('Supabase Exception on updating quotation:', err);
      }
    }, 10);
  };

  const addEquipmentHandover = async (handover: Omit<EquipmentHandover, 'handover_id'>) => {
    const handoverId = `HND-${Math.floor(1000 + Math.random() * 9000)}`;
    const newHandover: EquipmentHandover = {
      ...handover,
      handover_id: handoverId,
      created_at: new Date().toISOString()
    };
    setEquipmentHandovers(prev => [newHandover, ...prev]);
    const leadEqHistItem: LeadEquipmentHistory = {
      id: `LEH-${Date.now()}-${Math.floor(Math.random()*1000)}`,
      lead_id: handover.order_id || 'UNKNOWN',
      order_id: handover.order_id,
      equipment_name: handover.equipment_name,
      equipment_status: handover.return_status,
      returned_by: handover.returned_by || 'Staff',
      returned_at: handover.return_date ? new Date(handover.return_date).toISOString() : new Date().toISOString(),
      remarks: handover.notes || `Equipment Handover: ${handover.equipment_name} - ${handover.return_status}`
    };
    setLeadEquipmentHistory(prev => [leadEqHistItem, ...prev]);
    await pushInsert('equipment_handovers', newHandover);
    logActivity(`Registered Equipment Handover status for ${handover.equipment_name}: ${handover.return_status}`, 'Operations', handover.order_id);
  };

  const addEquipmentHandovers = async (handovers: Omit<EquipmentHandover, 'handover_id'>[]) => {
    const newHandovers: EquipmentHandover[] = handovers.map((h, index) => ({
      ...h,
      handover_id: `HND-${Math.floor(1000 + Math.random() * 9000)}-${index}`,
      created_at: new Date().toISOString()
    }));
    setEquipmentHandovers(prev => [...newHandovers, ...prev]);
    const newHistItems: LeadEquipmentHistory[] = handovers.map(h => ({
      id: `LEH-${Date.now()}-${Math.floor(Math.random()*1000)}`,
      lead_id: h.order_id || 'UNKNOWN',
      order_id: h.order_id,
      equipment_name: h.equipment_name,
      equipment_status: h.return_status,
      returned_by: h.returned_by || 'Staff',
      returned_at: h.return_date ? new Date(h.return_date).toISOString() : new Date().toISOString(),
      remarks: h.notes || `Equipment Handover: ${h.equipment_name} - ${h.return_status}`
    }));
    setLeadEquipmentHistory(prev => [...newHistItems, ...prev]);
    for (const h of newHandovers) {
      await pushInsert('equipment_handovers', h);
      logActivity(`Registered Equipment Handover status for ${h.equipment_name}: ${h.return_status}`, 'Operations', h.order_id);
    }
  };

  const addLeadEquipmentHistory = async (history: Omit<LeadEquipmentHistory, 'id'>) => {
    const res = await pushInsert('lead_equipment_history', history);
    if (!res.success) {
      console.error('Error adding lead equipment history:', res.error);
      throw new Error(res.error || 'Failed to insert lead equipment history');
    }
    setLeadEquipmentHistory(prev => [{ ...history, id: `LEH-${Date.now()}-${Math.floor(Math.random()*1000)}` } as LeadEquipmentHistory, ...prev]);
  };

  const updateLead = async (leadId: string, updates: Partial<Lead>) => {
    if (!leadId || typeof leadId !== 'string' || leadId.trim() === '') {
      throw new Error('lead_id is missing or invalid.');
    }

    const prevLead = leads.find(l => l.lead_id === leadId);
    if (!prevLead) {
      console.warn(`Lead record with ID "${leadId}" was not found in local cache.`);
    }

    const timestamp = new Date().toISOString();
    const finalUpdates = { ...updates };

    const isExplicitStep3Save = (finalUpdates as any)._explicit_step3_save === true;
    delete (finalUpdates as any)._explicit_step3_save;

    // CRITICAL SAFETY GUARD: Prevent accidental overwrites of valuable fields with empty/default values
    // if the existing record already has valid data.
    if (prevLead && !isExplicitStep3Save) {
      if ('Add_Deliverable' in finalUpdates || 'deliverables_description' in finalUpdates) {
        const newVal = finalUpdates.Add_Deliverable ?? finalUpdates.deliverables_description;
        const prevVal = prevLead.Add_Deliverable ?? prevLead.deliverables_description;
        if ((!newVal || newVal === '[]' || newVal === '') && (prevVal && prevVal !== '[]' && prevVal !== '')) {
          console.warn(`[SAFETY] Prevented accidental overwrite of Add_Deliverable. Retaining existing data.`);
          delete finalUpdates.Add_Deliverable;
          delete finalUpdates.deliverables_description;
        } else if (newVal !== undefined) {
          finalUpdates.Add_Deliverable = newVal;
        }
      }

      if ('Team_Members' in finalUpdates || 'Team_member' in finalUpdates || 'team_members' in finalUpdates) {
        const newVal = (finalUpdates as any).Team_Members ?? (finalUpdates as any).Team_member ?? (finalUpdates as any).team_members;
        const prevVal = (prevLead as any).Team_Members || (prevLead as any).Team_member || (prevLead as any).team_members;
        if ((!newVal || newVal === '[]' || newVal === '') && (prevVal && prevVal !== '[]' && prevVal !== '')) {
          console.warn(`[SAFETY] Prevented accidental overwrite of Team_Members. Retaining existing data.`);
          delete (finalUpdates as any).Team_Members;
          delete (finalUpdates as any).Team_member;
          delete (finalUpdates as any).team_members;
        } else if (newVal !== undefined) {
          (finalUpdates as any).Team_Members = newVal;
        }
      }
      
      // Also check any possible alias used
      if ('Team_Members_Included' in finalUpdates) {
        const newVal = finalUpdates.Team_Members_Included;
        const prevVal = prevLead.Team_Members_Included;
        if ((!newVal || newVal === '[]' || newVal === '') && (prevVal && prevVal !== '[]' && prevVal !== '')) {
          console.warn(`[SAFETY] Prevented accidental overwrite of Team_Members_Included. Retaining existing data.`);
          delete finalUpdates.Team_Members_Included;
        }
      }
      
      if ('package_price' in finalUpdates) {
        const newVal = finalUpdates.package_price;
        const prevVal = prevLead.package_price;
        const discount = Number(finalUpdates.Quotation_Discount || finalUpdates.quotation_discount || prevLead.Quotation_Discount || prevLead.quotation_discount || 0);
        const finalAmt = Number(finalUpdates.Final_Quotation_Amount || finalUpdates.final_quotation_amount || 0);

        if ((newVal === null || newVal === undefined || newVal === 0 || (newVal as any) === '') && (prevVal !== null && prevVal !== undefined && prevVal !== 0 && (prevVal as any) !== '')) {
          console.warn(`[SAFETY] Prevented accidental overwrite of package_price. Retaining existing data.`);
          finalUpdates.package_price = prevVal;
          if ('budget' in finalUpdates) finalUpdates.budget = prevVal;
        } else if (discount > 0 && newVal && prevVal && Number(newVal) === finalAmt && Number(prevVal) > Number(newVal)) {
          console.warn(`[SAFETY] Blocked discounted final amount (${newVal}) from overwriting Package Base Price (${prevVal}). Retaining original base price.`);
          finalUpdates.package_price = prevVal;
          if ('budget' in finalUpdates) finalUpdates.budget = prevVal;
        }
      }

      if ('Final_Package_Amount' in finalUpdates || 'final_package_amount' in finalUpdates || 'Final_Quotation_Amount' in finalUpdates) {
        const newVal = (finalUpdates as any).Final_Package_Amount ?? (finalUpdates as any).final_package_amount ?? (finalUpdates as any).Final_Quotation_Amount;
        const prevVal = (prevLead as any).Final_Package_Amount ?? (prevLead as any).final_package_amount ?? (prevLead as any).Final_Quotation_Amount;
        if ((newVal === null || newVal === undefined || newVal === 0 || (newVal as any) === '') && (prevVal !== null && prevVal !== undefined && prevVal !== 0 && (prevVal as any) !== '')) {
          console.warn(`[SAFETY] Prevented accidental overwrite of Final_Package_Amount. Retaining existing data.`);
          finalUpdates.Final_Package_Amount = Number(prevVal);
          (finalUpdates as any).final_package_amount = Number(prevVal);
          finalUpdates.Final_Quotation_Amount = Number(prevVal);
        } else if (newVal !== undefined && newVal !== null && !isNaN(Number(newVal)) && Number(newVal) > 0) {
          finalUpdates.Final_Package_Amount = Number(newVal);
          (finalUpdates as any).final_package_amount = Number(newVal);
          finalUpdates.Final_Quotation_Amount = Number(newVal);
        }
      }
      if ('Additional_Services_Cost' in finalUpdates) {
        const newVal = finalUpdates.Additional_Services_Cost;
        const prevVal = prevLead.Additional_Services_Cost;
        if ((newVal === null || newVal === undefined || (newVal as any) === '') && (prevVal !== null && prevVal !== undefined && (prevVal as any) !== '')) {
          console.warn(`[SAFETY] Prevented accidental overwrite of Additional_Services_Cost. Retaining existing data.`);
          finalUpdates.Additional_Services_Cost = prevVal;
        }
      }
      if ('Quotation_Discount' in finalUpdates) {
        const newVal = finalUpdates.Quotation_Discount;
        const prevVal = prevLead.Quotation_Discount;
        if ((newVal === null || newVal === undefined || (newVal as any) === '') && (prevVal !== null && prevVal !== undefined && (prevVal as any) !== '')) {
          console.warn(`[SAFETY] Prevented accidental overwrite of Quotation_Discount. Retaining existing data.`);
          finalUpdates.Quotation_Discount = prevVal;
        }
      }
    }

    if (prevLead && isExplicitStep3Save) {
      if ('Final_Package_Amount' in finalUpdates || 'final_package_amount' in finalUpdates || 'Final_Quotation_Amount' in finalUpdates) {
        const newVal = (finalUpdates as any).Final_Package_Amount ?? (finalUpdates as any).final_package_amount ?? (finalUpdates as any).Final_Quotation_Amount;
        if (newVal !== undefined && newVal !== null && !isNaN(Number(newVal))) {
          finalUpdates.Final_Package_Amount = Number(newVal);
          (finalUpdates as any).final_package_amount = Number(newVal);
          finalUpdates.Final_Quotation_Amount = Number(newVal);
        }
      }
    }

    let updatedEvents: LeadEvent[] | undefined;
    if ('events' in finalUpdates) {
      updatedEvents = finalUpdates.events;
      const notesToUse = finalUpdates.notes_special_customizations !== undefined 
        ? finalUpdates.notes_special_customizations 
        : (prevLead?.notes_special_customizations || '');
      // Serialize events to notes_special_customizations to prevent losing them during local cache updates or db falls
      finalUpdates.notes_special_customizations = serializeLeadEvents(updatedEvents || [], deserializeLeadEvents(notesToUse).notes);
      delete finalUpdates.events;
    }
    
    // Ensure total_pax and reference_source are always included in the update payload to satisfy validation
    if (prevLead) {
      if (!('total_pax' in finalUpdates)) {
        finalUpdates.total_pax = prevLead.total_pax || 0;
      }
      if (!('reference_source' in finalUpdates)) {
        finalUpdates.reference_source = prevLead.reference_source || '';
      }
    } else {
      if (!('total_pax' in finalUpdates)) {
        finalUpdates.total_pax = 0;
      }
      if (!('reference_source' in finalUpdates)) {
        finalUpdates.reference_source = '';
      }
    }
    
    const oldStatus = prevLead ? (prevLead.current_status || prevLead.status || 'New Lead') : 'New Lead';
    
    const anyStatus = finalUpdates.status || finalUpdates.current_status;
    if (anyStatus) {
      finalUpdates.status = anyStatus as CurrentStage;
      finalUpdates.current_status = anyStatus;
    }
    const newStatus = finalUpdates.current_status;
    let statusHistoryPayload: any = null;
    if (newStatus && newStatus !== oldStatus) {
      const linkedOrder = orders.find(o => o.lead_id === leadId);
      const orderId = linkedOrder?.order_id || null;
      if (newStatus === 'Order Confirmed' && !orderId) {
        throw new Error(`"order_id" is required for "Order Confirmed" status, but it was not found or is missing.`);
      }
      const roleParts = (currentUserName && currentUserName.includes('|')) 
        ? currentUserName.split('|') 
        : [currentUserName || 'System', currentRole || 'System'];
      statusHistoryPayload = {
        lead_id: leadId,
        order_id: orderId,
        old_status: oldStatus,
        new_status: newStatus,
        changed_by: roleParts[0],
        changed_by_role: roleParts[1] || currentRole || 'System',
        remarks: finalUpdates.remarks || 'Status updated from CRM',
        created_at: timestamp
      };
    }

    // Stage 1: Update leads row in parallel with fetching existing lead_events IDs (when events changed)
    const [res, existingEventsRes] = await Promise.all([
      pushUpdate('leads', 'lead_id', leadId, { ...finalUpdates, updated_at: timestamp }),
      (updatedEvents && supabaseClient)
        ? withTimeout(supabaseClient.from('lead_events').select('id').eq('lead_id', leadId), 12000, 'Fetch existing lead_events')
        : Promise.resolve({ data: [], error: null })
    ]);
    if (!res?.success) {
      throw new Error(res?.error || "Failed to update lead in database.");
    }

    let persistedEvents: LeadEvent[] | undefined = undefined;
    const stage2Tasks: Promise<void>[] = [];

    if (updatedEvents) {
      if (existingEventsRes?.error) {
        throw new Error(`Failed to fetch existing lead events: ${existingEventsRes.error.message}`);
      }
      const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      const existingIds = (existingEventsRes?.data || []).map((e: any) => String(e.id));
      const incomingIds = updatedEvents
        .map(e => String(e.id || ''))
        .filter(id => id && uuidPattern.test(id));

      const idsToDelete = existingIds.filter(id => !incomingIds.includes(id));

      const eventsToInsert: { idx: number; ev: LeadEvent; payload: any }[] = [];
      const eventsToUpdate: { idx: number; ev: LeadEvent; id: string; payload: any }[] = [];

      updatedEvents.forEach((ev, idx) => {
        const evIdStr = ev.id ? String(ev.id) : '';
        const hasValidExistingUuid = Boolean(evIdStr && uuidPattern.test(evIdStr) && existingIds.includes(evIdStr));
        const eventPayload: any = {
          lead_id: leadId,
          event_type: ev.event_type || '',
          event_name: ev.event_name || '',
          event_shoot_type: ev.event_shoot_type || (ev as any).event_event_shoot_type || '',
          event_date: ev.event_date || '',
          event_start_time: ev.event_start_time || null,
          event_end_time: ev.event_end_time || null,
          event_end_date: ev.event_end_date || (ev as any).Event_End_Date || null,
          event_location: ev.event_location || '',
          google_maps_link: ev.google_maps_link || null,
          guest_pax: ev.guest_pax !== '' && ev.guest_pax != null && !isNaN(Number(ev.guest_pax)) ? Number(ev.guest_pax) : null,
          staff_pax: ev.staff_pax !== '' && ev.staff_pax != null && !isNaN(Number(ev.staff_pax)) ? Number(ev.staff_pax) : null,
          assigned_staff_names: ev.assigned_staff_names || '',
          assigned_staff_mobiles: ev.assigned_staff_mobiles || '',
          reporting_date: ev.reporting_date || (ev as any).Reporting_date || null,
          reporting_time: ev.reporting_time || null
        };
        if (hasValidExistingUuid) {
          eventsToUpdate.push({ idx, ev, id: evIdStr, payload: eventPayload });
        } else {
          eventsToInsert.push({ idx, ev, payload: eventPayload });
        }
      });

      const savedRowsByIdx: LeadEvent[] = new Array(updatedEvents.length);

      stage2Tasks.push((async () => {
        const evPromises: Promise<void>[] = [];

        // Parallel deletes for removed events
        for (const idToDelete of idsToDelete) {
          evPromises.push((async () => {
            const delRes = await pushDelete('lead_events', 'id', idToDelete);
            if (!delRes?.success) {
              throw new Error(`Failed to delete removed event (${idToDelete}): ${delRes?.error || 'Unknown error'}`);
            }
          })());
        }

        // Single batch insert for all new events
        if (eventsToInsert.length > 0) {
          evPromises.push((async () => {
            const payloads = eventsToInsert.map(item => item.payload);
            const insRes = await pushInsert('lead_events', payloads.length === 1 ? payloads[0] : payloads);
            if (!insRes?.success) {
              throw new Error(`Failed to save event to lead_events: ${insRes?.error || 'Unknown error'}`);
            }
            const insertedArr = Array.isArray(insRes.data) ? insRes.data : (insRes.data ? [insRes.data] : []);
            eventsToInsert.forEach((item, i) => {
              const insertedRow = insertedArr[i] || {};
              savedRowsByIdx[item.idx] = {
                ...item.ev,
                ...insertedRow,
                id: insertedRow?.id || item.ev.id,
                event_start_date: insertedRow?.event_date || item.ev.event_date || ''
              };
            });
          })());
        }

        // Parallel updates for existing events
        for (const item of eventsToUpdate) {
          evPromises.push((async () => {
            const updRes = await pushUpdate('lead_events', 'id', item.id, item.payload);
            if (!updRes?.success) {
              throw new Error(`Failed to update event in lead_events: ${updRes?.error || 'Unknown error'}`);
            }
            savedRowsByIdx[item.idx] = {
              ...item.ev,
              ...item.payload,
              id: item.id,
              event_start_date: item.payload.event_date || ''
            };
          })());
        }

        if (evPromises.length > 0) {
          await Promise.all(evPromises);
        }
        persistedEvents = savedRowsByIdx.filter(Boolean);
      })());
    }

    if (statusHistoryPayload) {
      stage2Tasks.push((async () => {
        const resHist = await pushInsert('lead_status_history', statusHistoryPayload);
        if (!resHist?.success) {
          throw new Error(`"lead_status_history" insert failed. Error: ${resHist?.error || "Unknown error"}`);
        }
        setStatusHistory(prev => [...prev, statusHistoryPayload]);
      })());
    }

    if (stage2Tasks.length > 0) {
      await Promise.all(stage2Tasks);
    }
    
    setLeads((prev) =>
      prev.map((ld) => {
        if (ld.lead_id === leadId) {
          const teamVal = (finalUpdates as any).Team_member ?? (finalUpdates as any).Team_Members ?? (finalUpdates as any).team_members ?? ld.Team_member ?? ld.Team_Members;
          const finalPkgVal = (finalUpdates as any).Final_Package_Amount ?? (finalUpdates as any).final_package_amount ?? (finalUpdates as any).Final_Quotation_Amount ?? ld.Final_Package_Amount ?? ld.final_package_amount ?? ld.Final_Quotation_Amount;
          const lostReasonVal = (finalUpdates as any).Lost_Reason ?? (finalUpdates as any).lost_reason ?? ld.Lost_Reason ?? ld.lost_reason;
          const lostNotesVal = (finalUpdates as any).Lost_Notes ?? (finalUpdates as any).lost_notes ?? ld.Lost_Notes ?? ld.lost_notes;
          const updated = {
            ...ld,
            ...finalUpdates,
            Lost_Reason: lostReasonVal,
            lost_reason: lostReasonVal,
            Lost_Notes: lostNotesVal,
            lost_notes: lostNotesVal,
            Final_Package_Amount: finalPkgVal !== undefined && finalPkgVal !== null && !isNaN(Number(finalPkgVal)) ? Number(finalPkgVal) : null,
            final_package_amount: finalPkgVal !== undefined && finalPkgVal !== null && !isNaN(Number(finalPkgVal)) ? Number(finalPkgVal) : undefined,
            Final_Quotation_Amount: finalPkgVal !== undefined && finalPkgVal !== null && !isNaN(Number(finalPkgVal)) ? Number(finalPkgVal) : null,
            Team_member: teamVal,
            Team_Members: teamVal,
            team_members: teamVal,
            updated_at: timestamp
          };
          if (persistedEvents !== undefined) {
            updated.events = persistedEvents;
          } else {
            const parsed = deserializeLeadEvents(updated.notes_special_customizations);
            updated.events = (parsed.events && parsed.events.length > 0) ? parsed.events : (ld.events || []);
          }
          return updated;
        }
        return ld;
      })
    );

    // Sync team members to linked orders in memory (orders table does not store team_members column directly)
    const incomingTeamVal = (finalUpdates as any).Team_member ?? (finalUpdates as any).Team_Members ?? (finalUpdates as any).team_members;
    if (incomingTeamVal !== undefined) {
      setOrders((prev) =>
        prev.map((o) => {
          if (o.lead_id === leadId) {
            return {
              ...o,
              team_members: incomingTeamVal,
              Team_Members: incomingTeamVal,
              Team_member: incomingTeamVal,
              updated_at: timestamp
            };
          }
          return o;
        })
      );
    }

    
    return res;
  };

  const [unlockedRecords, setUnlockedRecords] = useState<UnlockOverride[]>(() => {
    const saved = localStorage.getItem('erp_unlocked_records');
    return saved ? JSON.parse(saved) : [];
  });

  const getLeadCurrentStatus = (lead: Lead): string => {
    let rawStatus = lead.current_status || lead.status || 'Create Quote';

    if (rawStatus === 'New Lead') {
      return 'Create Quote';
    }

    if (rawStatus === 'Created Quotation' || rawStatus === 'Create Quote') {
      return 'Create Quote';
    }

    if (rawStatus === 'Lost Lead' || rawStatus === 'Lead Lost') {
      return 'Lead Lost';
    }

    if (rawStatus === 'Order Confirmed' || rawStatus === 'Confirm Order') {
      return 'Confirm Order';
    }

    // Automatically transition Quote Sent -> Quote Follow-up if follow-up date/time reached
    if (rawStatus === 'Quote Sent' || rawStatus === 'Quotation Sent') {
      if (isFollowUpDateTimeReached(lead)) {
        return 'Quote Follow-up';
      }
      return 'Quote Sent';
    }

    return rawStatus;
  };

  const getLeadCurrentStage = (lead: Lead): 'Sales' | 'Operations' | 'Production' | 'Completed' => {
    const status = getLeadCurrentStatus(lead);
    
    const salesStatuses = ['New Lead', 'Contacted', 'Follow Up', 'Follow-up', 'Quote Sent', 'Quotation Sent', 'Quote Follow-up', 'Negotiation'];
    const opsStatuses = ['Confirm Order', 'Order Confirmed', 'New Order Received', 'Operations Assigned', 'Assigned Crew', 'Staff Assigned', 'Event Scheduled', 'Event Started', 'Event Start', 'Event Ended', 'Event End', 'Event Completed', 'Event Complete', 'Footage Handover', 'Equipment Handover', 'Verified Footage', 'Footage Handover Verified', 'Raw Footage Received', 'Event Cancelled'];
    const prodStatuses = ['Assigned Editor', 'Editor Assigned', 'Editing Started', 'Editing In Progress', 'Internal QC Review', 'Customer Review', 'Client Review Sent', 'Internal Review', 'Client Review', 'Revision Required', 'Revision In Progress', 'Revision', 'Client Acceptance', 'Final Approval', 'Approved', 'Ready for Delivery'];
    
    if (status === 'Delivered' || status === 'Completed' || status === 'Closed' || status === 'Project Closed' || status === 'Project Delivered') return 'Completed';
    if (prodStatuses.includes(status)) return 'Production';
    if (opsStatuses.includes(status)) return 'Operations';
    return 'Sales';
  };

  // RBAC Helper: Define allowed statuses per department
  const getDepartmentForStage = (stage: CurrentStage): Department | undefined => {
    for (const [dept, stages] of Object.entries(DEPARTMENT_STAGES)) {
      if (stages.includes(stage)) return dept as Department;
    }
    return undefined;
  };

  const isDepartmentAllowedToEdit = (role: UserRole, stage: CurrentStage): boolean => {
    const userDepts = ROLE_DEPARTMENT_MAP[role] || [];
    return Object.entries(DEPARTMENT_STAGES).some(([dept, stages]) => {
      return stages.includes(stage) && userDepts.includes(dept as Department);
    });
  };

  const unlockRecord = (recordId: string, module: 'Sales' | 'Operations' | 'Production', reason: string) => {
    const newUnlock: UnlockOverride = {
      recordId,
      unlockedBy: currentUserName || 'Business Owner',
      unlockDate: new Date().toISOString(),
      reason,
      module
    };
    const updated = [...unlockedRecords, newUnlock];
    setUnlockedRecords(updated);
    localStorage.setItem('erp_unlocked_records', JSON.stringify(updated));

    logActivity(`Unlocked ${module} Record for ${recordId}. Reason: ${reason}`, 'UserManagement', recordId);
    
    // Add a specific log log entry to activity logs if needed, also can trigger refresh
    // fetchFromDb().catch(console.error); // Disabled to prevent full reload
  };

  const lockRecord = (recordId: string, module: 'Sales' | 'Operations' | 'Production') => {
    const updated = unlockedRecords.filter(r => !(r.recordId === recordId && r.module === module));
    setUnlockedRecords(updated);
    localStorage.setItem('erp_unlocked_records', JSON.stringify(updated));

    logActivity(`Locked ${module} Record for ${recordId}`, 'UserManagement', recordId);
  };

  const isRecordLocked = (recordId: string, module: 'Sales' | 'Operations' | 'Production'): boolean => {
    const override = unlockedRecords.find(r => r.recordId === recordId && r.module === module);
    if (override) {
      return false;
    }

    if (module === 'Sales') {
      const lead = leads.find(l => l.lead_id === recordId);
      if (!lead) return false;
      const salesStages = ['New Lead', 'Contacted', 'Follow Up', 'Follow-up', 'Quotation Sent', 'Negotiation', 'Lost Lead'];
      return !salesStages.includes(lead.status);
    }

    if (module === 'Operations') {
      let orderId = recordId;
      const op = operations.find(o => o.operation_id === recordId || o.order_id === recordId);
      if (op) {
        orderId = op.order_id;
      }
      const order = augmentedOrders.find(o => o.order_id === orderId);
      if (!order) {
        const lead = leads.find(l => l.lead_id === recordId);
        if (lead && lead.status === 'Raw Footage Received') return true;
        return false;
      }
      const preRawFootageStages = [
        'New Lead', 'Follow Up', 'Quotation Sent', 'Negotiation', 'Confirm Order', 'Order Confirmed',
        'New Order Received', 'Operations Assigned', 'Assigned Crew', 'Event Scheduled', 'Staff Assigned', 'Event Started', 'Event Completed',
        'Footage Handover Verified', 'Raw Footage Received'
      ];
      return !preRawFootageStages.includes(order.current_stage);
    }

    if (module === 'Production') {
      const prodItem = augmentedProduction.find(p => p.production_id === recordId || p.tracking_id === recordId);
      if (!prodItem) {
        const order = augmentedOrders.find(o => o.order_id === recordId);
        if (order) {
          return order.current_stage === 'Project Closed' || order.current_stage === 'Completed' || order.current_stage === 'Closed';
        }
        const lead = leads.find(l => l.lead_id === recordId);
        if (lead) {
          return lead.status === 'Project Closed' || lead.status === 'Completed' || lead.status === 'Closed';
        }
        return false;
      }
      return prodItem.production_status === 'Closed';
    }

    return false;
  };

  const deleteOrderCommon = async (orderId: string, showAlert: boolean): Promise<boolean> => {
    if (!supabaseClient) return false;
    try {
      // 1. Delete associated payments
      await supabaseClient.from('payments').delete().eq('order_id', orderId);
      // 2. Delete associated operations
      await supabaseClient.from('operations').delete().eq('order_id', orderId);
      // 3. Delete associated staff assignments
      await supabaseClient.from('staff_assignments').delete().eq('order_id', orderId);

      // 4. Delete associated raw footage & production & editor assignments
      const { data: linkedFootage } = await supabaseClient.from('raw_footage').select('tracking_id').eq('order_id', orderId);
      if (linkedFootage && linkedFootage.length > 0) {
        const trackingIds = linkedFootage.map(rf => rf.tracking_id);
        
        // Find production IDs
        const { data: linkedProduction } = await supabaseClient.from('production').select('production_id').in('tracking_id', trackingIds);
        if (linkedProduction && linkedProduction.length > 0) {
          const prodIds = linkedProduction.map(p => p.production_id);
          // Delete editor assignments
          await supabaseClient.from('editor_assignments').delete().in('production_id', prodIds);
          // Delete production rows
          await supabaseClient.from('production').delete().in('production_id', prodIds);
        }
        // Delete raw footage rows
        await supabaseClient.from('raw_footage').delete().eq('order_id', orderId);
      }

      // Delete order-related history
      await supabaseClient.from('lead_status_history').delete().eq('order_id', orderId);
      await supabaseClient.from('lead_staff_assignment_history').delete().eq('order_id', orderId);
      await supabaseClient.from('lead_equipment_history').delete().eq('order_id', orderId);
      await supabaseClient.from('lead_editor_assignment_history').delete().eq('order_id', orderId);

      // Delete the order itself
      const { error } = await supabaseClient.from('orders').delete().eq('order_id', orderId);
      if (error) throw error;

      // 2. Update React states
      setOrders(prev => prev.filter(o => o.order_id !== orderId));
      setPayments(prev => prev.filter(p => p.order_id !== orderId));
      setOperations(prev => prev.filter(op => op.order_id !== orderId));
      setStaffAssignments(prev => prev.filter(sa => sa.order_id !== orderId));
      
      if (linkedFootage && linkedFootage.length > 0) {
        const trackingIds = linkedFootage.map(rf => rf.tracking_id);
        setRawFootage(prev => prev.filter(rf => rf.order_id !== orderId));
        setProduction(prev => prev.filter(p => !trackingIds.includes(p.tracking_id)));
      }

      // Clean up local fallback storage
      const localKey = 'erp_local_orders';
      const existingLocalStr = localStorage.getItem(localKey);
      if (existingLocalStr) {
        const localRecords = JSON.parse(existingLocalStr);
        const filtered = localRecords.filter((r: any) => r.order_id !== orderId);
        localStorage.setItem(localKey, JSON.stringify(filtered));
      }

      if (showAlert) {
        alert('Order and all associated operational records deleted successfully!');
      }
      logActivity(`Deleted Order: ${orderId}`, 'Sales', orderId);
      // fetchFromDb().catch(console.error); // Disabled to prevent full reload
      return true;
    } catch (err: any) {
      console.error('Failed to delete order:', err);
      if (showAlert) {
        alert(`Error deleting order: ${err.message || err}`);
      }
      return false;
    }
  };

  const deleteLead = async (leadId: string): Promise<boolean> => {
    if (!supabaseClient) return false;
    try {
      // 1. Delete child tables in Supabase first to prevent constraint issues
      await pushDelete('lead_events', 'lead_id', leadId);
      await supabaseClient.from('lead_packages').delete().eq('lead_id', leadId);
      await supabaseClient.from('quotations').delete().eq('lead_id', leadId);
      await supabaseClient.from('follow_ups').delete().eq('lead_id', leadId);
      await supabaseClient.from('lead_status_history').delete().eq('lead_id', leadId);
      await supabaseClient.from('lead_staff_assignment_history').delete().eq('lead_id', leadId);
      await supabaseClient.from('lead_equipment_history').delete().eq('lead_id', leadId);
      await supabaseClient.from('lead_editor_assignment_history').delete().eq('lead_id', leadId);

      // Delete associated orders and their children
      const { data: linkedOrders } = await supabaseClient.from('orders').select('order_id').eq('lead_id', leadId);
      if (linkedOrders && linkedOrders.length > 0) {
        for (const o of linkedOrders) {
          await deleteOrderCommon(o.order_id, false);
        }
      }

      // Delete the lead itself
      const { error } = await supabaseClient.from('leads').delete().eq('lead_id', leadId);
      if (error) throw error;

      // 2. Update React States
      setLeads(prev => prev.filter(l => l.lead_id !== leadId));
      setQuotations(prev => prev.filter(q => q.lead_id !== leadId));
      setLeadPackages(prev => prev.filter(lp => lp.lead_id !== leadId));

      // Clean up local fallback storage
      const localKey = 'erp_local_leads';
      const existingLocalStr = localStorage.getItem(localKey);
      if (existingLocalStr) {
        const localRecords = JSON.parse(existingLocalStr);
        const filtered = localRecords.filter((r: any) => r.lead_id !== leadId);
        localStorage.setItem(localKey, JSON.stringify(filtered));
      }

      alert('Lead deleted successfully!');
      logActivity(`Deleted Lead: ${leadId}`, 'Sales', leadId);
      // fetchFromDb().catch(console.error); // Disabled to prevent full reload
      return true;
    } catch (err: any) {
      console.error('Failed to delete lead:', err);
      alert(`Error deleting lead: ${err.message || err}`);
      return false;
    }
  };

  const deleteOrder = (orderId: string) => deleteOrderCommon(orderId, true);

  const deleteFollowUp = async (followUpId: string): Promise<boolean> => {
    if (!supabaseClient) return false;
    try {
      const { error } = await supabaseClient.from('follow_ups').delete().eq('follow_up_id', followUpId);
      if (error) throw error;
      alert('Follow-up record deleted successfully!');
      logActivity(`Deleted Follow Up: ${followUpId}`, 'Sales', followUpId);
      // fetchFromDb().catch(console.error); // Disabled to prevent full reload
      return true;
    } catch (err: any) {
      console.error('Failed to delete follow up:', err);
      alert(`Error deleting follow up: ${err.message || err}`);
      return false;
    }
  };

  const deleteQuotation = async (quotationId: string): Promise<boolean> => {
    if (!supabaseClient) return false;
    try {
      const { error } = await supabaseClient.from('quotations').delete().eq('quotation_id', quotationId);
      if (error) throw error;
      setQuotations(prev => prev.filter(q => q.quotation_id !== quotationId));
      alert('Quotation deleted successfully!');
      logActivity(`Deleted Quotation: ${quotationId}`, 'Sales', quotationId);
      // fetchFromDb().catch(console.error); // Disabled to prevent full reload
      return true;
    } catch (err: any) {
      console.error('Failed to delete quotation:', err);
      alert(`Error deleting quotation: ${err.message || err}`);
      return false;
    }
  };

  const deletePayment = async (paymentId: string): Promise<boolean> => {
    if (!supabaseClient) return false;
    try {
      const { error } = await supabaseClient.from('payments').delete().eq('payment_id', paymentId);
      if (error) throw error;
      setPayments(prev => prev.filter(p => p.payment_id !== paymentId));
      alert('Payment record deleted successfully!');
      logActivity(`Deleted Payment: ${paymentId}`, 'Payments', paymentId);
      // fetchFromDb().catch(console.error); // Disabled to prevent full reload
      return true;
    } catch (err: any) {
      console.error('Failed to delete payment:', err);
      alert(`Error deleting payment: ${err.message || err}`);
      return false;
    }
  };

  const deleteOperation = async (operationId: string): Promise<boolean> => {
    if (!supabaseClient) return false;
    try {
      const { error } = await supabaseClient.from('operations').delete().eq('operation_id', operationId);
      if (error) throw error;
      setOperations(prev => prev.filter(o => o.operation_id !== operationId));
      alert('Operational record deleted successfully!');
      logActivity(`Deleted Operation: ${operationId}`, 'Operations', operationId);
      // fetchFromDb().catch(console.error); // Disabled to prevent full reload
      return true;
    } catch (err: any) {
      console.error('Failed to delete operation:', err);
      alert(`Error deleting operation: ${err.message || err}`);
      return false;
    }
  };

  const deleteProduction = async (productionId: string): Promise<boolean> => {
    if (!supabaseClient) return false;
    try {
      // Delete editor assignments first
      await supabaseClient.from('editor_assignments').delete().eq('production_id', productionId);
      const { error } = await supabaseClient.from('production').delete().eq('production_id', productionId);
      if (error) throw error;
      setProduction(prev => prev.filter(p => p.production_id !== productionId));
      setEditorAssignments(prev => prev.filter(ea => ea.production_id !== productionId));
      alert('Production record deleted successfully!');
      logActivity(`Deleted Production: ${productionId}`, 'Production', productionId);
      // fetchFromDb().catch(console.error); // Disabled to prevent full reload
      return true;
    } catch (err: any) {
      console.error('Failed to delete production:', err);
      alert(`Error deleting production: ${err.message || err}`);
      return false;
    }
  };

  const deleteStaffAssignment = async (assignmentId: string): Promise<boolean> => {
    if (!supabaseClient) return false;
    try {
      const { error } = await supabaseClient.from('staff_assignments').delete().eq('assignment_id', assignmentId);
      if (error) throw error;
      setStaffAssignments(prev => prev.filter(sa => sa.assignment_id !== assignmentId));
      alert('Staff assignment deleted successfully!');
      logActivity(`Deleted Staff Assignment: ${assignmentId}`, 'Operations', assignmentId);
      // fetchFromDb().catch(console.error); // Disabled to prevent full reload
      return true;
    } catch (err: any) {
      console.error('Failed to delete staff assignment:', err);
      alert(`Error deleting staff assignment: ${err.message || err}`);
      return false;
    }
  };

  const deleteRawFootage = async (trackingId: string): Promise<boolean> => {
    if (!supabaseClient) return false;
    try {
      // Find production IDs
      const { data: linkedProduction } = await supabaseClient.from('production').select('production_id').eq('tracking_id', trackingId);
      if (linkedProduction && linkedProduction.length > 0) {
        const prodIds = linkedProduction.map(p => p.production_id);
        // Delete editor assignments
        await supabaseClient.from('editor_assignments').delete().in('production_id', prodIds);
        // Delete production rows
        await supabaseClient.from('production').delete().in('production_id', prodIds);
        setProduction(prev => prev.filter(p => !prodIds.includes(p.production_id)));
        setEditorAssignments(prev => prev.filter(ea => !prodIds.includes(ea.production_id)));
      }
      const { error } = await supabaseClient.from('raw_footage').delete().eq('tracking_id', trackingId);
      if (error) throw error;
      setRawFootage(prev => prev.filter(rf => rf.tracking_id !== trackingId));
      alert('Raw footage record deleted successfully!');
      logActivity(`Deleted Raw Footage: ${trackingId}`, 'Production', trackingId);
      // fetchFromDb().catch(console.error); // Disabled to prevent full reload
      return true;
    } catch (err: any) {
      console.error('Failed to delete raw footage:', err);
      alert(`Error deleting raw footage: ${err.message || err}`);
      return false;
    }
  };

  const notificationsRef = useRef(notifications);
  useEffect(() => {
    notificationsRef.current = notifications;
  }, [notifications]);

  // Automatic Reminder Notifications for Event Dates & Target Delivery Dates
  useEffect(() => {
    if (isDataLoading) return;
    if (!currentUser) return;
    const staffProfilePresent = hasCurrentUserStaffProfile();
    if (shouldSkipNotificationWrites(currentUser, { hasStaffProfile: staffProfilePresent })) return;
    if (isCheckingRemindersRef.current) return;

    const checkAndGenerateReminders = async () => {
      isCheckingRemindersRef.current = true;
      try {
        const currentNotifications = notificationsRef.current;
        const existingNotifIds = new Set<string>();
        for (const n of currentNotifications) {
          if (n.notification_id) {
            existingNotifIds.add(n.notification_id);
            existingNotifIds.add(toDeterministicNotificationUuid(n.notification_id));
          }
          if ((n as any).logical_id) {
            existingNotifIds.add(String((n as any).logical_id));
            existingNotifIds.add(toDeterministicNotificationUuid(String((n as any).logical_id)));
          }
        }
        const todayStr = new Date().toISOString().split('T')[0];
        
        const getDaysDiff = (targetDateStr: string, todayDateStr: string) => {
          const d1 = new Date(targetDateStr);
          const d2 = new Date(todayDateStr);
          d1.setHours(0,0,0,0);
          d2.setHours(0,0,0,0);
          const diffTime = d1.getTime() - d2.getTime();
          return Math.ceil(diffTime / (1000 * 60 * 60 * 24));
        };

        // Load deleted notification IDs to avoid recreation
        const deletedIds = new Set<string>();
        try {
          const deletedStr = localStorage.getItem('erp_deleted_notifications');
          if (deletedStr) {
            const parsed = JSON.parse(deletedStr);
            if (Array.isArray(parsed)) {
              for (const rawDel of parsed) {
                if (rawDel) {
                  deletedIds.add(String(rawDel));
                  deletedIds.add(toDeterministicNotificationUuid(String(rawDel)));
                }
              }
            }
          }
        } catch (e) {
          console.warn("Error parsing deleted notifications:", e);
        }

        const newlyAddedIds = new Set<string>();
        const pendingReminders: any[] = [];
        const hasReminderAlready = (rawId: string): boolean => {
          const uuid = toDeterministicNotificationUuid(rawId);
          return (
            existingNotifIds.has(rawId) ||
            existingNotifIds.has(uuid) ||
            deletedIds.has(rawId) ||
            deletedIds.has(uuid) ||
            newlyAddedIds.has(rawId) ||
            newlyAddedIds.has(uuid)
          );
        };

        // A. EVENT REMINDERS (for Sales Team, Operations Team, Business Owner)
        for (const order of augmentedOrders) {
          const eventDateStr = order.event_date;
          if (!eventDateStr) continue;

          const cleanEventDateStr = eventDateStr.split('T')[0];
          const daysDiff = getDaysDiff(cleanEventDateStr, todayStr);

          const isEventCompleted = order.current_stage === 'Event Completed' || order.current_stage === 'Closed' || order.current_stage === 'Raw Footage Received';
          if (isEventCompleted) continue;

          const customerName = order.customer_name || 'Valued Client';
          const eventType = order.event_type || order.package_name || 'Event';
          const orderIdValue = order.order_id;

          // Reminder thresholds: 7 days, 3 days, 1 day, 0 days (Event Day)
          const thresholds = [
            { days: 7, label: '7 Days Before' },
            { days: 3, label: '3 Days Before' },
            { days: 1, label: '1 Day Before' },
            { days: 0, label: 'Event Day' }
          ];

          for (const t of thresholds) {
            if (daysDiff === t.days) {
              const roles = ['Sales Team', 'Operations Team', 'Business Owner'];
              for (const role of roles) {
                const prefix = role.replace(/\s+/g, '');
                const notifId = `NTF-rem-event-${orderIdValue}-${prefix}-${t.days}`;
                
                if (!hasReminderAlready(notifId)) {
                  newlyAddedIds.add(notifId);
                  newlyAddedIds.add(toDeterministicNotificationUuid(notifId));
                  let title = '';
                  let message = '';
                  
                  if (role === 'Sales Team' || role === 'Business Owner') {
                    title = `📅 Event Reminder (${t.label})`;
                    message = `Event scheduled for **${customerName}** (${eventType}) is coming up in ${t.days === 0 ? 'TODAY' : t.days + ' days'} (Date: ${cleanEventDateStr}).`;
                  } else if (role === 'Operations Team') {
                    title = `📅 Event Schedule Reminder (${t.label})`;
                    message = `Operations Reminder: Event for **${customerName}** is scheduled in ${t.days === 0 ? 'TODAY' : t.days + ' days'}. Please verify staff assignments and kit readiness!`;
                  }

                  pendingReminders.push({
                    notification_id: notifId,
                    title,
                    message,
                    recipient_role: role,
                    task_id: 'Event Reminder',
                    notification_type: role === 'Operations Team' ? 'Event Schedule Reminder' : 'Event Reminder',
                    project_id: orderIdValue,
                    priority: t.days <= 1 ? 'High' : 'Medium'
                  });
                }
              }
            }
          }
        }

        // B. PRODUCTION / DELIVERY REMINDERS (for Production Team)
        const ordersByIdOrLeadMap = new Map<string, any>();
        for (const o of augmentedOrders) {
          if (o.order_id) ordersByIdOrLeadMap.set(o.order_id, o);
          if (o.lead_id && !ordersByIdOrLeadMap.has(o.lead_id)) ordersByIdOrLeadMap.set(o.lead_id, o);
        }
        const leadsByIdMap = new Map<string, any>();
        for (const l of leads) {
          if (l.lead_id) leadsByIdMap.set(l.lead_id, l);
        }

        for (const p of augmentedProduction) {
          const targetDateStr = p.expected_delivery_date || p.target_delivery_date;
          if (!targetDateStr) continue;

          const cleanDateStr = targetDateStr.split('T')[0];
          const daysDiff = getDaysDiff(cleanDateStr, todayStr);

          // Find customer name using indexed Maps (O(1))
          const ord = p.tracking_id ? ordersByIdOrLeadMap.get(p.tracking_id) : undefined;
          const parentLead = (p.tracking_id ? leadsByIdMap.get(p.tracking_id) : undefined) || (ord?.lead_id ? leadsByIdMap.get(ord.lead_id) : undefined);
          const customerName = ord?.customer_name || parentLead?.customer_name || 'Customer';
          const orderIdValue = ord?.order_id || p.tracking_id || 'N/A';

          const isDelivered = p.editing_status === 'Delivered' || p.editing_status === 'Closed' || p.editing_status === 'Approved' || p.editing_status === 'Final Approval';
          if (isDelivered) continue;

          // Delivery reminder thresholds: 7 days, 3 days, 1 day, 0 days, overdue (daysDiff < 0)
          const deliveryThresholds = [
            { days: 7, label: '7 Days Before Delivery', title: 'Target Delivery Reminder', priority: 'Medium' },
            { days: 3, label: '3 Days Before Delivery', title: 'Target Delivery Reminder', priority: 'High' },
            { days: 1, label: '1 Day Before Delivery', title: 'Target Delivery Reminder', priority: 'High' },
            { days: 0, label: 'Delivery Due Today', title: 'Delivery Due Today', priority: 'Critical' }
          ];

          for (const t of deliveryThresholds) {
            if (daysDiff === t.days) {
              const notifId = `NTF-rem-prod-${p.production_id}-${t.days}`;
              
              if (!hasReminderAlready(notifId)) {
                newlyAddedIds.add(notifId);
                newlyAddedIds.add(toDeterministicNotificationUuid(notifId));
                pendingReminders.push({
                  notification_id: notifId,
                  title: t.title,
                  message: `Project for **${customerName}** is due for delivery ${t.days === 0 ? 'TODAY' : 'in ' + t.days + ' days'} (Date: ${cleanDateStr}).`,
                  recipient_role: 'Production Team',
                  task_id: 'Delivery Reminder',
                  notification_type: 'Target Delivery Reminder',
                  project_id: orderIdValue,
                  priority: t.priority
                });
              }
            }
          }

          // Overdue Delivery
          if (daysDiff < 0) {
            const notifId = `NTF-rem-prod-${p.production_id}-overdue`;
            
            if (!hasReminderAlready(notifId)) {
              newlyAddedIds.add(notifId);
              newlyAddedIds.add(toDeterministicNotificationUuid(notifId));
              pendingReminders.push({
                notification_id: notifId,
                title: 'Delivery Overdue',
                message: `Project for **${customerName}** is OVERDUE! The target delivery date was ${cleanDateStr}.`,
                recipient_role: 'Production Team',
                task_id: 'Delivery Reminder',
                notification_type: 'Delivery Overdue',
                project_id: orderIdValue,
                priority: 'Critical'
              });
            }
          }
        }

        // Bulk upsert all pending reminders using strict column allowlist + deterministic UUID primary keys
        if (pendingReminders.length > 0) {
          const nowIso = new Date().toISOString();
          const uiReminders = pendingReminders.map(rem => {
            const logicalId = rem.notification_id || `NTF-${6001 + Math.floor(Math.random() * 10000)}`;
            const uuid = toDeterministicNotificationUuid(logicalId);
            return {
              ...rem,
              notification_id: uuid,
              logical_id: logicalId,
              created_at: nowIso,
              read_status: false,
              is_read: false,
              is_archived: false
            };
          });

          // 1. Optimistic UI Update (deduplicated)
          setNotifications(prev => {
            const existingSet = new Set(prev.map(p => p.notification_id));
            const uniqueNew = uiReminders.filter(r => !existingSet.has(r.notification_id));
            return uniqueNew.length > 0 ? [...uniqueNew, ...prev] : prev;
          });

          // 2. Upsert sanitized rows with onConflict: 'notification_id' (never re-inserts unchanged reminders)
          if (supabaseClient) {
            try {
              const upsertRaw = pendingReminders.map(rem => ({
                ...rem,
                created_at: nowIso,
                is_read: false,
                is_archived: false,
              }));
              const res = await upsertSanitizedNotifications(supabaseClient, upsertRaw, {
                currentUser,
                hasStaffProfile: staffProfilePresent,
                ignoreDuplicates: true,
              });
              if (res.error) {
                console.warn("[Reminders]Sanitized bulk upsert warning:", res.error);
              }
            } catch (err) {
              console.warn("[Reminders] Bulk upsert error:", err);
            }
          }
        }
      } finally {
        isCheckingRemindersRef.current = false;
      }
    };

    checkAndGenerateReminders().catch(e => {
      console.warn("checkAndGenerateReminders error:", e);
      isCheckingRemindersRef.current = false;
    });
  }, [isDataLoading, currentUser, augmentedProduction, augmentedOrders, leads, staff, productionStaff]);

  const isTerminalStatusValue = (s?: string) => {
    const val = String(s || '').trim().toLowerCase();
    return val === 'order closed' || val === 'order close' || val === 'closed' || val === 'close' || val === 'project closed' || val === 'completed' || val === 'project completed';
  };

  const isTerminalRecord = (item: any, trackingId: string) => {
    if (!item) return false;
    if (isTerminalStatusValue(item.status) || 
        isTerminalStatusValue(item.current_status) || 
        isTerminalStatusValue(item.current_stage) || 
        isTerminalStatusValue(item.editing_status) || 
        isTerminalStatusValue(item.production_status)) {
      return true;
    }
    const p = augmentedProduction.find(
      prod => prod.tracking_id === trackingId || 
              prod.production_id === trackingId || 
              prod.order_id === trackingId || 
              prod.lead_id === trackingId
    );
    if (p) {
      if (isTerminalStatusValue(p.editing_status) || 
          isTerminalStatusValue(p.production_status) || 
          isTerminalStatusValue(p.current_status)) {
        return true;
      }
    }
    return false;
  };

  const eventSortLookupCtx = useMemo(
    () => buildEventSortLookupContext({ leads, orders: augmentedOrders }),
    [leads, augmentedOrders]
  );

  const sortedAllLeads = useMemo(
    () => sortRecordsByUpcomingEventDate(leads, eventSortLookupCtx),
    [leads, eventSortLookupCtx]
  );

  const sortedAllOrders = useMemo(
    () => sortRecordsByUpcomingEventDate(augmentedOrders, eventSortLookupCtx),
    [augmentedOrders, eventSortLookupCtx]
  );

  const visibleLeads = useMemo(() => {
    let baseLeads = sortedAllLeads;
    if (currentRole === 'Sales Team' && currentUser) {
      baseLeads = sortedAllLeads.filter(l => 
        l.sales_person === currentUserName || 
        l.created_by === currentUserName || 
        l.sales_staff_id === currentUser.id
      );
    }
    return baseLeads;
  }, [sortedAllLeads, currentRole, currentUser, currentUserName]);

  const visibleOrders = useMemo(() => {
    let baseOrders = sortedAllOrders;
    if (currentRole === 'Sales Team' && currentUser) {
      const allowedLeadIds = new Set(visibleLeads.map(l => l.lead_id));
      baseOrders = sortedAllOrders.filter(o => allowedLeadIds.has(o.lead_id));
    }
    return baseOrders;
  }, [sortedAllOrders, currentRole, visibleLeads, currentUser]);

  const visiblePayments = useMemo(() => {
    if (currentRole === 'Sales Team' && currentUser) {
      const allowedOrderIds = new Set(visibleOrders.map(o => o.order_id));
      return augmentedPayments.filter(p => allowedOrderIds.has(p.order_id));
    }
    return augmentedPayments;
  }, [augmentedPayments, currentRole, visibleOrders, currentUser]);

  const contextValue = useMemo(() => ({
    currentUser,
    currentRole,
    currentUserName,
    setCurrentRole,
    setCurrentUserName,
    isDataLoading,
    login,
    logout,
    users,
    leads: visibleLeads,
    allLeads: sortedAllLeads,
    orders: visibleOrders,
    allOrders: sortedAllOrders,
    operations: augmentedOperations,
    rawFootage,
    production: augmentedProduction,
    payments: visiblePayments,
    logs,
    staff,
    addStaff,
    updateStaff,
    deleteStaff,
    productionStaff,
    addProductionStaff,
    updateProductionStaff,
    deleteProductionStaff,
    equipment,
    addEquipment,
    updateEquipment,
    deleteEquipment,
    notifications,
    addNotification,
    markNotificationRead,
    markAllNotificationsRead,
    deleteNotification,
    deleteAllReadNotifications,
    archiveNotification,
    calendarMemos,
    addCalendarMemo,
    updateCalendarMemo,
    deleteCalendarMemo,
    leadPackages,
    packages,
    addPackage,
    updatePackage,
    deletePackage,
    quotations,
    addQuotation,
    updateQuotation,
    updateLead,
    saveLeadPackages,
    addLead,
    updateLeadFollowUp,
    confirmOrder,
    assignOperations,
    markEventCompleted,
    confirmRawFootageReceived,
    updateOrderStage,
    acceptRawFootage,
    updateProduction,
    markDelivered,
    recordPayment,
    resetAllData,
    refreshData,
    pushInsert,
    pushUpsert,
    pushUpdate,
    pushDelete,
    statusHistory,
    getLeadCurrentStatus,
    getLeadCurrentStage,
    addUser,
    signUpUser,
    editUser,
    deleteUser,
    toggleUserStatus,
    resetUserPassword,
    staffAssignments,
    leadStaffAssignmentHistory,
    leadEquipmentHistory,
    addLeadEquipmentHistory,
    saveStaffAssignments,
    specialities,
    addSpeciality,
    updateSpeciality,
    deactivateSpeciality,
    deleteSpeciality,
    editorAssignments: augmentedEditorAssignments,
    assignEditorToProject,
    updateEditorAssignmentStatus,
    updateEditorAssignment,
    deleteEditorAssignment,
    globalDateRange,
    setGlobalDateRange,
    resetGlobalDateRange,
    equipmentHandovers,
    addEquipmentHandover,
    addEquipmentHandovers,
    unlockedRecords,
    getDepartmentForStage,
    isDepartmentAllowedToEdit,
    unlockRecord,
    lockRecord,
    isRecordLocked,
    deleteLead,
    deleteOrder,
    deleteFollowUp,
    deleteQuotation,
    deletePayment,
    deleteOperation,
    deleteProduction,
    deleteStaffAssignment,
    deleteRawFootage,
    clientAcceptanceVerifications,
    saveClientAcceptanceVerification,
    isProductionDashboardActive,
    setIsProductionDashboardActive,
    getStaffCurrentPassword: (member: any) => getStaffCurrentPassword(member, users),
    fetchStaffCurrentPassword: (member: any, staffType?: 'production' | 'operations') => fetchStaffCurrentPassword(member, users, staffType),
    fetchStaffPasswordStatus: (member: any, staffType?: 'production' | 'operations') => fetchStaffPasswordStatus(member, users, staffType),
    paymentHistory,
    approvePayment,
    rejectPayment,
    syncStatusHistoryEntries,
  }), [
    currentUser,
    currentRole,
    currentUserName,
    isDataLoading,
    users,
    visibleLeads,
    leads,
    visibleOrders,
    augmentedOrders,
    augmentedOperations,
    rawFootage,
    augmentedProduction,
    visiblePayments,
    logs,
    staff,
    productionStaff,
    equipment,
    notifications,
    calendarMemos,
    leadPackages,
    packages,
    quotations,
    statusHistory,
    staffAssignments,
    leadStaffAssignmentHistory,
    leadEquipmentHistory,
    specialities,
    augmentedEditorAssignments,
    globalDateRange,
    equipmentHandovers,
    unlockedRecords,
    clientAcceptanceVerifications,
    isProductionDashboardActive,
    paymentHistory,
  ]);

  return (
    <RoleContext.Provider value={contextValue}>
      {children}
      
      {/* Premium responsive Custom Dialog popup replacing native browser alerts */}
      {globalModalAlert && (
        <GlobalToastPortal>
          <div className="fixed inset-0 z-[99999] pointer-events-auto flex items-center justify-center p-4 bg-black/80 backdrop-blur-[4px] animate-in fade-in duration-200">
            <div className="bg-zinc-950 border border-zinc-850 rounded-3xl p-6 w-full max-w-sm shadow-2xl relative overflow-hidden animate-in zoom-in-95 duration-200">
              {/* Top gold calibrator ribbon decorator */}
              <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-amber-500 via-orange-500 to-amber-600 animate-pulse" />
              
              <div className="space-y-4">
                <div className="flex items-center gap-3">
                  <div className={`p-2.5 rounded-xl ${
                    globalModalAlert.title === 'Operation Successful'
                      ? 'bg-emerald-500/10 border border-emerald-500/20 text-emerald-400'
                      : globalModalAlert.title === 'Action Required'
                      ? 'bg-rose-500/10 border border-rose-500/20 text-rose-400 font-bold'
                      : 'bg-amber-500/10 border border-amber-500/20 text-amber-500'
                  }`}>
                    {globalModalAlert.title === 'Operation Successful' ? (
                      <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                    ) : globalModalAlert.title === 'Action Required' ? (
                      <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                      </svg>
                    ) : (
                      <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                    )}
                  </div>
                  <div>
                    <h4 className="text-[11px] font-mono font-bold tracking-widest uppercase text-zinc-350">
                      {globalModalAlert.title}
                    </h4>
                    <p className="text-[9px] text-zinc-550 uppercase font-mono tracking-wider">
                      Studio Desk Feedback
                    </p>
                  </div>
                </div>
                
                <div className="h-px bg-zinc-900" />
                
                <p className="text-xs text-zinc-300 font-sans leading-relaxed break-words whitespace-pre-wrap">
                  {globalModalAlert.message}
                </p>
                
                <div className="pt-2 flex justify-end">
                  <button
                    type="button"
                    onClick={() => setGlobalModalAlert(null)}
                    className="w-full px-5 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-850 border border-zinc-800 hover:border-zinc-750 text-zinc-200 text-xs font-mono font-bold uppercase tracking-wider cursor-pointer text-center select-none duration-150"
                  >
                    Acknowledge
                  </button>
                </div>
              </div>
            </div>
          </div>
        </GlobalToastPortal>
      )}
    </RoleContext.Provider>
  );
};

export const useRole = () => {
  const context = useContext(RoleContext);
  if (!context) throw new Error('useRole must be used within a RoleProvider');
  return context;
};
