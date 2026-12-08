export const SYSTEM_HEALTH_ADMIN_EMAIL = 'system@admin.com';
export const SYSTEM_HEALTH_SLOW_THRESHOLD_MS = 2500;

export type SystemHealthSeverity = 'error' | 'slow' | 'auth';

export interface SystemHealthLogEntry {
  id: string;
  created_at: string;
  severity: SystemHealthSeverity;
  module: string;
  action_name: string;
  duration_ms: number | null;
  error_message: string | null;
  suggested_fix: string | null;
  user_id?: string | null;
  user_role?: string | null;
}

export interface RecordSystemHealthInput {
  severity: SystemHealthSeverity;
  module: string;
  actionName: string;
  durationMs?: number | null;
  errorMessage?: string | null;
  suggestedFix?: string | null;
  statusCode?: number | null;
  isStorageUpload?: boolean;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEDUPE_WINDOW_MS = 10_000;
const recentFingerprints = new Map<string, number>();

export function isSystemHealthAdminEmail(email?: string | null): boolean {
  try {
    return String(email ?? '').trim().toLowerCase() === SYSTEM_HEALTH_ADMIN_EMAIL;
  } catch {
    return false;
  }
}

export function isSystemHealthAdminUser(user?: { email?: string | null } | null): boolean {
  try {
    return isSystemHealthAdminEmail(user?.email);
  } catch {
    return false;
  }
}

export function isSystemHealthTelemetryUrl(url?: string | null): boolean {
  try {
    if (!url) return false;
    const lower = String(url).toLowerCase();
    return (
      lower.includes('/api/system-health/') ||
      lower.includes('/rest/v1/system_health_logs') ||
      lower.includes('system_health_logs')
    );
  } catch {
    return false;
  }
}

export function scrubClientDiagnosticMessage(raw?: unknown, maxLen: number = 900): string {
  try {
    if (raw === null || raw === undefined) return '';
    const text =
      raw instanceof Error
        ? raw.message || String(raw)
        : typeof raw === 'string'
          ? raw
          : JSON.stringify(raw);
    return text
      .trim()
      .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
      .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[JWT_REDACTED]')
      .replace(/sb_(secret|publishable)_[A-Za-z0-9_-]+/gi, '[SUPABASE_KEY_REDACTED]')
      .replace(
        /(password|passwd|pwd|secret|apikey|api_key|token)\s*[:=]\s*(['"]?)[^\s"',&]+(\2)/gi,
        '$1=[REDACTED]'
      )
      .slice(0, maxLen);
  } catch {
    return 'Unexpected operation error';
  }
}

export function suggestPlainEnglishFix(opts: {
  severity: SystemHealthSeverity;
  errorMessage?: string | null;
  statusCode?: number | null;
  durationMs?: number | null;
  isStorageUpload?: boolean;
  module?: string;
}): string {
  try {
    const msg = String(opts.errorMessage || '').toLowerCase();
    const code = opts.statusCode ?? null;

    if (opts.severity === 'auth' || code === 401 || /jwt|token|session|refresh|unauthorized/.test(msg)) {
      return 'The user login session expired after idle time or token refresh failed. Ask the user to refresh the tab or sign in again if automatic recovery did not reconnect.';
    }

    if (opts.isStorageUpload || opts.module === 'Storage' || /storage|bucket|upload|base64|mime/.test(msg)) {
      return 'File upload failed before reaching storage. Verify the file is a valid image/PDF under the size limit, confirm internet stability, and retry the upload.';
    }

    if (code === 429 || /rate limit|too many requests/.test(msg)) {
      return 'Too many requests hit the server simultaneously. Wait 10 to 15 seconds and try again, avoiding rapid repeated button clicks.';
    }

    if (/timed out|timeout|aborted|aborterror/.test(msg)) {
      return 'The connection timed out waiting for a server response. Check Wi-Fi or mobile data stability and submit again—entered form data is kept intact.';
    }

    if (code === 403 || /row-level security|rls|permission|not authorized|forbidden|deactivated/.test(msg)) {
      return 'This request was blocked by role permissions or account status. Confirm the user is active and assigned to the right workspace role.';
    }

    if (
      code === 400 ||
      code === 409 ||
      code === 422 ||
      /duplicate|unique|constraint|violates|invalid input/.test(msg)
    ) {
      return 'The database rejected duplicate or invalid input values. Check for duplicate phone/email entries or missing required fields and retry.';
    }

    if (
      opts.severity === 'slow' ||
      (typeof opts.durationMs === 'number' && opts.durationMs > SYSTEM_HEALTH_SLOW_THRESHOLD_MS && !msg)
    ) {
      return 'This screen or query took longer than 2.5 seconds. Narrow broad date ranges, check the user network speed, or inspect peak database load.';
    }

    if ((code && code >= 500) || /failed to fetch|networkerror|offline|502|503|504/.test(msg)) {
      return 'A temporary network drop or backend interruption occurred. Check internet connectivity and retry in a few seconds.';
    }

    return 'Retry the action once on a stable connection. If the same error repeats, copy the diagnostic report and inspect the affected database table or endpoint.';
  } catch {
    return 'Retry the action on a stable connection and verify user session permissions.';
  }
}

const TABLE_TO_MODULE_MAP: Record<string, string> = {
  orders: 'Orders',
  order_events: 'Orders',
  leads: 'Leads & Sales',
  lead_events: 'Leads & Sales',
  quotations: 'Leads & Sales',
  packages: 'Leads & Sales',
  custom_package_items: 'Leads & Sales',
  operations: 'Operations',
  staff_assignments: 'Operations',
  operations_staff: 'Operations',
  equipment: 'Equipment',
  equipment_tracking: 'Equipment',
  production: 'Production',
  editor_assignments: 'Production',
  production_staff: 'Production',
  payments: 'Payments',
  payment_history: 'Payments',
  notes: 'Notes',
  users: 'User Accounts',
  notifications: 'Notifications',
  unlock_requests: 'Approvals',
  activity_logs: 'Activity Audit',
};

const METHOD_VERB_MAP: Record<string, string> = {
  GET: 'Load',
  POST: 'Save',
  PUT: 'Update',
  PATCH: 'Update',
  DELETE: 'Delete',
};

export function classifyEndpointModuleAndAction(
  url: string,
  method: string = 'GET',
  bodyHint?: unknown
): { module: string; actionName: string; isStorageUpload: boolean } {
  try {
    const upperMethod = String(method || 'GET').toUpperCase();
    const verb = METHOD_VERB_MAP[upperMethod] || upperMethod;
    const cleanPath = String(url || '').split('?')[0];

    let parsedBodyTable = '';
    if (typeof bodyHint === 'string' && bodyHint.startsWith('{') && bodyHint.length < 4000) {
      try {
        const parsed = JSON.parse(bodyHint);
        if (typeof parsed?.table === 'string') {
          parsedBodyTable = parsed.table.trim().toLowerCase();
        } else if (Array.isArray(parsed?.tables) && parsed.tables.length > 0) {
          parsedBodyTable = String(parsed.tables[0]).trim().toLowerCase();
        }
      } catch {
        // ignore JSON parse failure
      }
    }

    if (cleanPath.includes('/storage/v1/') || cleanPath.includes('/api/upload-proof')) {
      return {
        module: 'Storage',
        actionName: upperMethod === 'DELETE' ? 'Delete Storage File' : 'Upload File to Storage',
        isStorageUpload: upperMethod !== 'GET',
      };
    }

    if (cleanPath.includes('/auth/v1/') || cleanPath.includes('/api/auth/')) {
      const segment = cleanPath.split('/').filter(Boolean).pop() || 'session';
      const readableAuth =
        segment === 'token' || segment === 'verify-session' || segment === 'manager-session'
          ? 'Refresh Auth Session'
          : segment === 'login'
            ? 'User Sign-In'
            : `Auth ${segment.replace(/[-_]/g, ' ')}`;
      return {
        module: 'Authentication',
        actionName: readableAuth,
        isStorageUpload: false,
      };
    }

    const restMatch = cleanPath.match(/\/rest\/v1\/([a-zA-Z0-9_]+)/);
    if (restMatch?.[1]) {
      const table = restMatch[1].toLowerCase();
      if (table === 'rpc') {
        const rpcName = cleanPath.split('/rest/v1/rpc/')[1] || 'procedure';
        return {
          module: 'Database',
          actionName: `Run ${rpcName.replace(/_/g, ' ')}`,
          isStorageUpload: false,
        };
      }
      const mappedModule = TABLE_TO_MODULE_MAP[table] || 'Database';
      const readableTable = table.replace(/_/g, ' ');
      return {
        module: mappedModule,
        actionName: `${verb} ${readableTable}`,
        isStorageUpload: false,
      };
    }

    if (cleanPath.startsWith('/api/equipment/')) {
      return {
        module: 'Equipment',
        actionName: `${verb} equipment record`,
        isStorageUpload: false,
      };
    }

    if (cleanPath.startsWith('/api/notes/')) {
      return {
        module: 'Notes',
        actionName: 'Save note update',
        isStorageUpload: false,
      };
    }

    if (cleanPath === '/api/db/select-all') {
      return {
        module: parsedBodyTable ? TABLE_TO_MODULE_MAP[parsedBodyTable] || 'Workspace Sync' : 'Workspace Sync',
        actionName: parsedBodyTable ? `Load ${parsedBodyTable.replace(/_/g, ' ')}` : 'Load Workspace Data',
        isStorageUpload: false,
      };
    }

    if (cleanPath.startsWith('/api/db/')) {
      const dbOp = cleanPath.replace('/api/db/', '');
      const opVerb =
        dbOp === 'select'
          ? 'Query'
          : dbOp === 'insert'
            ? 'Insert'
            : dbOp === 'update' || dbOp === 'upsert'
              ? 'Update'
              : dbOp === 'delete'
                ? 'Delete'
                : 'Database';
      const mappedModule = parsedBodyTable
        ? TABLE_TO_MODULE_MAP[parsedBodyTable] || 'Database'
        : 'Database';
      const targetLabel = parsedBodyTable ? parsedBodyTable.replace(/_/g, ' ') : 'records';
      return {
        module: mappedModule,
        actionName: `${opVerb} ${targetLabel}`,
        isStorageUpload: false,
      };
    }

    if (cleanPath.startsWith('/api/')) {
      const label = cleanPath
        .replace(/^\/api\//, '')
        .replace(/[/_-]+/g, ' ')
        .trim();
      return {
        module: 'API Server',
        actionName: `${verb} ${label || 'endpoint'}`,
        isStorageUpload: false,
      };
    }

    return {
      module: 'System',
      actionName: `${verb} request`,
      isStorageUpload: false,
    };
  } catch {
    return {
      module: 'System',
      actionName: 'Background request',
      isStorageUpload: false,
    };
  }
}

function readCurrentUserMetadata(): {
  userId: string | null;
  userRole: string | null;
  managerToken: string | null;
} {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { userId: null, userRole: null, managerToken: null };
    }
    const managerToken = window.localStorage.getItem('erp_manager_token');
    const explicitRole = window.localStorage.getItem('erp_role');
    const rawUser = window.localStorage.getItem('erp_current_user');
    let userId: string | null = null;
    let userRole: string | null = explicitRole && explicitRole.trim() ? explicitRole.trim() : null;

    if (rawUser) {
      const parsed = JSON.parse(rawUser);
      if (parsed?.id && UUID_REGEX.test(String(parsed.id).trim())) {
        userId = String(parsed.id).trim();
      }
      if (!userRole && parsed?.role) {
        userRole = String(parsed.role).trim();
      }
    }

    return {
      userId,
      userRole,
      managerToken: managerToken && managerToken.trim() ? managerToken.trim() : null,
    };
  } catch {
    return { userId: null, userRole: null, managerToken: null };
  }
}

function shouldSkipDuplicate(fingerprint: string): boolean {
  try {
    const now = Date.now();
    const prev = recentFingerprints.get(fingerprint);
    if (prev && now - prev < DEDUPE_WINDOW_MS) {
      return true;
    }
    recentFingerprints.set(fingerprint, now);
    if (recentFingerprints.size > 200) {
      for (const [k, ts] of recentFingerprints.entries()) {
        if (now - ts > DEDUPE_WINDOW_MS * 2) {
          recentFingerprints.delete(k);
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

function getUnderlyingSafeFetch(): typeof fetch | null {
  try {
    const current = globalThis.fetch as any;
    if (typeof current !== 'function') return null;
    const raw = current.__erpRawFetch || current;
    return raw.bind(globalThis);
  } catch {
    return null;
  }
}

/**
 * Fire-and-forget silent background logger that writes to `public.system_health_logs`
 * ONLY when a call fails, an auth refresh fails, a storage upload fails, or an action
 * exceeds 2,500 ms. Wrapped completely in try/catch so logging failures can never
 * interrupt or slow down normal staff actions.
 */
export function recordSystemHealthEvent(input: RecordSystemHealthInput): void {
  try {
    const durationMs =
      typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
        ? Math.max(0, Math.round(input.durationMs))
        : null;

    const cleanError = scrubClientDiagnosticMessage(input.errorMessage);
    const isSlow = durationMs !== null && durationMs > SYSTEM_HEALTH_SLOW_THRESHOLD_MS;
    const isFailure = input.severity === 'error' || input.severity === 'auth' || Boolean(cleanError);

    // Strictly enforce logging rule: ONLY log failures or actions > 2,500 ms
    if (!isFailure && !isSlow) {
      return;
    }

    const moduleName = String(input.module || 'System').trim().slice(0, 120) || 'System';
    const actionName = String(input.actionName || 'Operation').trim().slice(0, 180) || 'Operation';
    if (
      moduleName.toLowerCase().includes('system health') ||
      actionName.toLowerCase().includes('system_health_logs') ||
      actionName.toLowerCase().includes('system health')
    ) {
      return;
    }

    const effectiveError =
      cleanError ||
      (isSlow
        ? `Completed slowly in ${(durationMs! / 1000).toFixed(2)}s (exceeded 2.5s target)`
        : 'Operation failed');

    const fingerprint = `${input.severity}|${moduleName}|${actionName}|${effectiveError.slice(0, 80)}`;
    if (shouldSkipDuplicate(fingerprint)) {
      return;
    }

    const suggestedFix =
      (input.suggestedFix && String(input.suggestedFix).trim()) ||
      suggestPlainEnglishFix({
        severity: input.severity,
        errorMessage: effectiveError,
        statusCode: input.statusCode,
        durationMs,
        isStorageUpload: input.isStorageUpload,
        module: moduleName,
      });

    const { userId, userRole, managerToken } = readCurrentUserMetadata();
    const safeFetch = getUnderlyingSafeFetch();
    if (!safeFetch) return;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (managerToken) {
      headers['X-ERP-Session'] = managerToken;
    }

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 5_000) : null;

    Promise.resolve()
      .then(() =>
        safeFetch('/api/system-health/log', {
          method: 'POST',
          credentials: 'include',
          headers,
          body: JSON.stringify({
            severity: input.severity,
            module: moduleName,
            action_name: actionName,
            duration_ms: durationMs,
            error_message: effectiveError,
            suggested_fix: suggestedFix,
            user_id: userId,
            user_role: userRole,
          }),
          ...(controller ? { signal: controller.signal } : {}),
        })
      )
      .catch(() => {
        // Silently swallow any logging error so normal staff actions are never affected
      })
      .finally(() => {
        if (timer !== null) clearTimeout(timer);
      });
  } catch {
    // Silent catch-all guard
  }
}

export function recordSlowScreenOrQuery(
  module: string,
  actionName: string,
  durationMs: number,
  detailMessage?: string
): void {
  try {
    if (!Number.isFinite(durationMs) || durationMs <= SYSTEM_HEALTH_SLOW_THRESHOLD_MS) {
      return;
    }
    recordSystemHealthEvent({
      severity: 'slow',
      module,
      actionName,
      durationMs,
      errorMessage:
        detailMessage ||
        `${actionName} took ${(durationMs / 1000).toFixed(2)}s (threshold: 2.50s)`,
    });
  } catch {
    // Silent guard
  }
}

export function recordAuthRefreshFailure(
  actionName: string,
  errorMessage: string,
  durationMs?: number | null,
  statusCode?: number | null
): void {
  try {
    recordSystemHealthEvent({
      severity: 'auth',
      module: 'Authentication',
      actionName,
      durationMs: durationMs ?? null,
      errorMessage,
      statusCode: statusCode ?? 401,
    });
  } catch {
    // Silent guard
  }
}

export function recordStorageUploadFailure(
  actionName: string,
  errorMessage: string,
  durationMs?: number | null,
  statusCode?: number | null
): void {
  try {
    recordSystemHealthEvent({
      severity: 'error',
      module: 'Storage',
      actionName,
      durationMs: durationMs ?? null,
      errorMessage,
      statusCode: statusCode ?? null,
      isStorageUpload: true,
    });
  } catch {
    // Silent guard
  }
}
