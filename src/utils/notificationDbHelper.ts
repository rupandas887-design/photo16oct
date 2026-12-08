import type { SupabaseClient } from '@supabase/supabase-js';
import { isSystemHealthAdminUser } from './systemHealthLogger';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Exact allowlist of valid columns in `public.notifications` (verified against PostgREST schema).
 * Non-existent legacy app fields (`user_id`, `project_id`, `task_id`, `read_status`, `read`)
 * are stripped and preserved inside `action_url` (`extra:{...}`) so PostgREST never returns HTTP 400.
 */
export interface SanitizedNotificationDbRow {
  notification_id: string;
  title: string;
  message: string;
  notification_type: string;
  priority: string;
  is_read: boolean;
  is_archived: boolean;
  created_at: string;
  recipient_role: string | null;
  recipient_user_id: string | null;
  recipient_email: string | null;
  sender_user_id: string | null;
  sender_name: string | null;
  related_table: string | null;
  related_record_id: string | null;
  action_url: string | null;
  read_at: string | null;
  expires_at: string | null;
}

const VALID_MANAGER_OR_DIVISION_ROLES = new Set<string>([
  'Business Owner',
  'Sales Team',
  'Operations Team',
  'Production Team',
]);

const savedNotificationSignatures = new Map<string, string>();

function hashChunk32(input: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Deterministically maps any logical notification key (e.g. `NTF-rem-prod-PRD-101-overdue`)
 * to a stable RFC-4122 v4-formatted UUID so repeated reminder checks always resolve to the
 * exact same primary key (`notification_id`) and upsert cleanly without duplicate inserts.
 */
export function toDeterministicNotificationUuid(rawId?: string | null): string {
  const trimmed = String(rawId ?? '').trim();
  if (UUID_REGEX.test(trimmed)) {
    return trimmed.toLowerCase();
  }

  const source = trimmed || `ntf-${Date.now()}-${Math.random()}`;
  const p1 = hashChunk32(source, 0x811c9dc5).toString(16).padStart(8, '0');
  const p2 = hashChunk32(`a:${source}`, 0x9e3779b9).toString(16).padStart(8, '0');
  const p3 = hashChunk32(`b:${source}`, 0x85ebca6b).toString(16).padStart(8, '0');
  const p4 = hashChunk32(`c:${source}`, 0xc2b2ae35).toString(16).padStart(8, '0');

  const hex = `${p1}${p2}${p3}${p4}`;
  const variantNibble = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variantNibble}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function isValidUuid(value?: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

function normalizeIsoTimestamp(value?: unknown, fallbackNow: boolean = false): string | null {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return fallbackNow ? new Date().toISOString() : null;
}

/**
 * Returns true when background/client notification writes should be skipped:
 * - No authenticated user session
 * - Signed-in user is `system@admin.com`
 * - Staff-role account lacks a matching active staff profile row
 */
export function shouldSkipNotificationWrites(
  currentUser: any,
  opts?: { hasStaffProfile?: boolean }
): boolean {
  if (!currentUser) return true;
  if (isSystemHealthAdminUser(currentUser)) return true;

  const role = String(currentUser.role ?? '').trim();
  if (!role) return true;

  if (!VALID_MANAGER_OR_DIVISION_ROLES.has(role)) {
    if (opts && opts.hasStaffProfile === false) {
      return true;
    }
  }

  return false;
}

export function extractLogicalNotificationId(dbRow: any): string | null {
  if (!dbRow) return null;
  const actionUrl = typeof dbRow.action_url === 'string' ? dbRow.action_url : '';
  if (actionUrl.startsWith('extra:')) {
    try {
      const parsed = JSON.parse(actionUrl.slice(6));
      if (typeof parsed?.logical_id === 'string' && parsed.logical_id.trim()) {
        return parsed.logical_id.trim();
      }
    } catch {
      // ignore malformed extra payload
    }
  }
  return null;
}

export function buildSanitizedNotificationRow(input: Record<string, any>): SanitizedNotificationDbRow {
  const rawLogicalId = String(input.notification_id ?? '').trim();
  const notificationId = toDeterministicNotificationUuid(rawLogicalId || undefined);

  const title =
    String(input.title ?? 'System Notification')
      .trim()
      .slice(0, 255) || 'System Notification';
  const message =
    String(input.message ?? title).trim() || title;
  const notificationType =
    String(input.notification_type ?? 'System Notification')
      .trim()
      .slice(0, 100) || 'System Notification';
  const priority =
    String(input.priority ?? 'Medium')
      .trim()
      .slice(0, 20) || 'Medium';

  const isRead = Boolean(
    input.is_read !== undefined
      ? input.is_read
      : input.read_status !== undefined
        ? input.read_status
        : false
  );
  const isArchived = Boolean(input.is_archived ?? false);
  const createdAt = normalizeIsoTimestamp(input.created_at, true)!;

  const recipientRole =
    input.recipient_role !== undefined && input.recipient_role !== null && String(input.recipient_role).trim()
      ? String(input.recipient_role).trim().slice(0, 50)
      : 'All';

  const recipientUserId = isValidUuid(input.recipient_user_id)
    ? input.recipient_user_id.trim().toLowerCase()
    : isValidUuid(input.user_id)
      ? input.user_id.trim().toLowerCase()
      : null;

  const recipientEmail =
    typeof input.recipient_email === 'string' && input.recipient_email.trim()
      ? input.recipient_email.trim().slice(0, 255)
      : null;

  const senderUserId = isValidUuid(input.sender_user_id)
    ? input.sender_user_id.trim().toLowerCase()
    : null;

  const senderName =
    typeof input.sender_name === 'string' && input.sender_name.trim()
      ? input.sender_name.trim().slice(0, 150)
      : null;

  const relatedTable =
    typeof input.related_table === 'string' && input.related_table.trim()
      ? input.related_table.trim().slice(0, 100)
      : null;

  const rawRelatedRecord = input.related_record_id ?? input.project_id ?? null;
  const relatedRecordId =
    rawRelatedRecord !== null && rawRelatedRecord !== undefined && String(rawRelatedRecord).trim()
      ? String(rawRelatedRecord).trim().slice(0, 100)
      : null;

  let actionUrl: string | null =
    typeof input.action_url === 'string' && input.action_url.trim()
      ? input.action_url.trim()
      : null;

  const hasExtraMetadata = Boolean(
    (rawLogicalId && !UUID_REGEX.test(rawLogicalId)) ||
      input.project_id ||
      input.task_id ||
      (input.user_id && !isValidUuid(input.user_id))
  );

  if (!actionUrl && hasExtraMetadata) {
    const extraObj: Record<string, any> = {};
    if (rawLogicalId) extraObj.logical_id = rawLogicalId;
    if (input.project_id) extraObj.project_id = String(input.project_id);
    if (input.task_id) extraObj.task_id = String(input.task_id);
    if (input.user_id) extraObj.user_id = String(input.user_id);
    actionUrl = `extra:${JSON.stringify(extraObj)}`;
  }

  return {
    notification_id: notificationId,
    title,
    message,
    notification_type: notificationType,
    priority,
    is_read: isRead,
    is_archived: isArchived,
    created_at: createdAt,
    recipient_role: recipientRole,
    recipient_user_id: recipientUserId,
    recipient_email: recipientEmail,
    sender_user_id: senderUserId,
    sender_name: senderName,
    related_table: relatedTable,
    related_record_id: relatedRecordId,
    action_url: actionUrl,
    read_at: normalizeIsoTimestamp(input.read_at, false),
    expires_at: normalizeIsoTimestamp(input.expires_at, false),
  };
}

function computeRowSignature(row: SanitizedNotificationDbRow): string {
  return `${row.notification_id}|${row.title}|${row.message}|${row.recipient_role || ''}|${row.is_read}|${row.is_archived}`;
}

export function registerLoadedNotificationsInSignatureCache(rows: any[]): void {
  if (!Array.isArray(rows)) return;
  for (const raw of rows) {
    if (!raw) continue;
    try {
      const sanitized = buildSanitizedNotificationRow(raw);
      savedNotificationSignatures.set(sanitized.notification_id, computeRowSignature(sanitized));
    } catch {
      // ignore invalid legacy entry
    }
  }
}

export function clearNotificationSignatureCache(): void {
  savedNotificationSignatures.clear();
}

/**
 * Sanitizes notifications strictly to allowlisted `public.notifications` columns,
 * skips writes when signed in as `system@admin.com` or when rows are unchanged,
 * and upserts with `onConflict: 'notification_id'` so identical reminders are never re-inserted.
 */
export async function upsertSanitizedNotifications(
  client: SupabaseClient | null | undefined,
  rawNotifications: Record<string, any>[],
  opts?: {
    currentUser?: any;
    hasStaffProfile?: boolean;
    ignoreDuplicates?: boolean;
  }
): Promise<{ skipped: boolean; savedCount: number; error?: string }> {
  if (!client || !Array.isArray(rawNotifications) || rawNotifications.length === 0) {
    return { skipped: true, savedCount: 0 };
  }

  if (opts?.currentUser !== undefined && shouldSkipNotificationWrites(opts.currentUser, { hasStaffProfile: opts.hasStaffProfile })) {
    return { skipped: true, savedCount: 0 };
  }

  const deduplicatedById = new Map<string, SanitizedNotificationDbRow>();
  for (const item of rawNotifications) {
    if (!item) continue;
    const sanitized = buildSanitizedNotificationRow(item);
    const sig = computeRowSignature(sanitized);
    if (savedNotificationSignatures.get(sanitized.notification_id) === sig) {
      continue;
    }
    deduplicatedById.set(sanitized.notification_id, sanitized);
  }

  const rowsToUpsert = Array.from(deduplicatedById.values());
  if (rowsToUpsert.length === 0) {
    return { skipped: true, savedCount: 0 };
  }

  const { error } = await client.from('notifications').upsert(rowsToUpsert, {
    onConflict: 'notification_id',
    ignoreDuplicates: opts?.ignoreDuplicates ?? true,
  });

  if (error) {
    return { skipped: false, savedCount: 0, error: error.message };
  }

  for (const row of rowsToUpsert) {
    savedNotificationSignatures.set(row.notification_id, computeRowSignature(row));
  }

  return { skipped: false, savedCount: rowsToUpsert.length };
}
