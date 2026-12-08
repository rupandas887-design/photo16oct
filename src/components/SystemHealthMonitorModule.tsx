import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  X,
} from 'lucide-react';
import { supabaseClient } from '../supabaseClient';
import { useRole } from './RoleContext';
import { getErpAuthHeaders } from '../utils/authHeaders';
import { cleanupRealtimeChannel } from '../utils/runtimeResilience';
import {
  isSystemHealthAdminUser,
  suggestPlainEnglishFix,
  SYSTEM_HEALTH_SLOW_THRESHOLD_MS,
  type SystemHealthLogEntry,
} from '../utils/systemHealthLogger';

type CategoryFilter = 'all' | 'errors' | 'slow' | 'auth' | 'storage';
type TimeWindowFilter = '7d' | '24h' | 'today';

function isStorageLog(entry: SystemHealthLogEntry): boolean {
  const mod = String(entry.module || '').toLowerCase();
  const act = String(entry.action_name || '').toLowerCase();
  const err = String(entry.error_message || '').toLowerCase();
  return (
    mod === 'storage' ||
    act.includes('upload') ||
    act.includes('storage') ||
    err.includes('storage') ||
    err.includes('upload')
  );
}

function formatIncidentTimestamp(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    });
  } catch {
    return iso;
  }
}

function formatDurationLabel(durationMs: number | null | undefined): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return '—';
  }
  if (durationMs >= 1000) {
    return `${(durationMs / 1000).toFixed(2)}s (${Math.round(durationMs).toLocaleString()} ms)`;
  }
  return `${Math.round(durationMs)} ms`;
}

function buildWhatHappenedSummary(entry: SystemHealthLogEntry): string {
  const action = entry.action_name || 'System action';
  const moduleName = entry.module || 'System';
  if (entry.severity === 'auth') {
    return `${action} dropped or failed to refresh in ${moduleName}`;
  }
  if (isStorageLog(entry)) {
    return `${action} failed while saving file in ${moduleName}`;
  }
  if (entry.severity === 'slow') {
    const sec =
      typeof entry.duration_ms === 'number'
        ? `${(entry.duration_ms / 1000).toFixed(2)}s`
        : 'over 2.5s';
    return `${action} in ${moduleName} responded slowly (${sec})`;
  }
  return `${action} failed in ${moduleName}`;
}

function buildWhyItHappenedSummary(entry: SystemHealthLogEntry): {
  headline: string;
  detail: string | null;
} {
  const rawErr = String(entry.error_message || '').trim();
  const lower = rawErr.toLowerCase();

  if (entry.severity === 'auth' || /401|jwt|token|session|expired|unauthorized/.test(lower)) {
    return {
      headline: 'Authentication token expired or session refresh could not complete.',
      detail: rawErr || null,
    };
  }
  if (isStorageLog(entry)) {
    return {
      headline: 'File upload did not complete before storage acknowledged the write.',
      detail: rawErr || null,
    };
  }
  if (/429|rate limit|too many/.test(lower)) {
    return {
      headline: 'Database or API rate limit was reached under concurrent traffic.',
      detail: rawErr || null,
    };
  }
  if (/timed out|timeout|aborted/.test(lower)) {
    return {
      headline: 'Network or database call exceeded the response timeout window.',
      detail: rawErr || null,
    };
  }
  if (entry.severity === 'slow') {
    return {
      headline: 'Query or screen load exceeded the 2,500 ms responsiveness target.',
      detail: rawErr || null,
    };
  }
  if (/403|rls|permission|forbidden/.test(lower)) {
    return {
      headline: 'Database security policy or role permission rejected the request.',
      detail: rawErr || null,
    };
  }
  return {
    headline: rawErr || 'An unexpected API or database error interrupted the request.',
    detail: null,
  };
}

function getStartOfLocalTodayMs(): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
}

export const SystemHealthMonitorModule: React.FC = () => {
  const { currentUser } = useRole();
  const isAuthorizedAdmin = isSystemHealthAdminUser(currentUser);

  const [logs, setLogs] = useState<SystemHealthLogEntry[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cleanedCount, setCleanedCount] = useState<number | null>(null);
  const [copiedReport, setCopiedReport] = useState<boolean>(false);

  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');
  const [moduleFilter, setModuleFilter] = useState<string>('all');
  const [timeWindow, setTimeWindow] = useState<TimeWindowFilter>('7d');
  const [searchQuery, setSearchQuery] = useState<string>('');

  const hasRunCleanupRef = useRef<boolean>(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fetchHealthLogs = useCallback(
    async (showSpinner: boolean = false) => {
      if (!isAuthorizedAdmin) return;
      if (showSpinner) setIsRefreshing(true);
      setLoadError(null);

      try {
        const headers = await getErpAuthHeaders();
        const res = await fetch('/api/system-health/logs?limit=500', {
          method: 'GET',
          credentials: 'include',
          headers,
        });

        if (res.ok) {
          const payload = await res.json().catch(() => null);
          if (payload?.success && Array.isArray(payload.logs)) {
            setLogs(payload.logs);
            return;
          }
        }

        // Fallback to direct Supabase query if server endpoint is temporarily unreachable
        const sevenDaysAgoIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
        const { data, error } = await supabaseClient
          .from('system_health_logs')
          .select(
            'id, created_at, severity, module, action_name, duration_ms, error_message, suggested_fix, user_id, user_role'
          )
          .gte('created_at', sevenDaysAgoIso)
          .order('created_at', { ascending: false })
          .limit(500);

        if (error) {
          setLoadError('Unable to load recent health logs right now.');
        } else {
          setLogs((data as SystemHealthLogEntry[]) || []);
        }
      } catch {
        setLoadError('Unable to connect to the health log store right now.');
      } finally {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    },
    [isAuthorizedAdmin]
  );

  // Automatic 7-day log cleanup + initial fetch + live Realtime subscription when system@admin.com opens the dashboard
  useEffect(() => {
    if (!isAuthorizedAdmin) {
      setIsLoading(false);
      return;
    }

    let cancelled = false;

    const initializeDashboard = async () => {
      if (!hasRunCleanupRef.current) {
        hasRunCleanupRef.current = true;
        try {
          const headers = await getErpAuthHeaders({ 'Content-Type': 'application/json' });
          const cleanupRes = await fetch('/api/system-health/cleanup', {
            method: 'POST',
            credentials: 'include',
            headers,
            body: JSON.stringify({ retentionDays: 7 }),
          });
          if (cleanupRes.ok) {
            const cleanupData = await cleanupRes.json().catch(() => null);
            if (!cancelled && typeof cleanupData?.deletedCount === 'number' && cleanupData.deletedCount > 0) {
              setCleanedCount(cleanupData.deletedCount);
            }
          } else {
            const cutoffIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
            await supabaseClient.from('system_health_logs').delete().lt('created_at', cutoffIso);
          }
        } catch {
          // Silent cleanup fallback so opening the dashboard never breaks
        }
      }

      if (!cancelled) {
        await fetchHealthLogs(false);
      }
    };

    initializeDashboard();

    const channel = supabaseClient
      .channel('private-system-health-monitor')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'system_health_logs' },
        (payload) => {
          const incoming = payload?.new as SystemHealthLogEntry | undefined;
          if (!incoming?.id) return;
          setLogs((prev) => {
            if (prev.some((item) => item.id === incoming.id)) return prev;
            return [incoming, ...prev].slice(0, 500);
          });
        }
      )
      .on(
        'postgres_changes',
        { event: 'DELETE', schema: 'public', table: 'system_health_logs' },
        (payload) => {
          const deletedId = (payload?.old as { id?: string } | undefined)?.id;
          if (!deletedId) return;
          setLogs((prev) => prev.filter((item) => item.id !== deletedId));
        }
      )
      .subscribe();

    return () => {
      cancelled = true;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      cleanupRealtimeChannel(supabaseClient, channel);
    };
  }, [isAuthorizedAdmin, fetchHealthLogs]);

  const summaryMetrics = useMemo(() => {
    const startOfTodayMs = getStartOfLocalTodayMs();

    let errorsToday = 0;
    let slowActions = 0;
    let authDrops = 0;
    let durationSum = 0;
    let durationCount = 0;

    for (const entry of logs) {
      const createdMs = new Date(entry.created_at).getTime();
      const isToday = Number.isFinite(createdMs) && createdMs >= startOfTodayMs;
      const isSlow =
        entry.severity === 'slow' ||
        (typeof entry.duration_ms === 'number' && entry.duration_ms > SYSTEM_HEALTH_SLOW_THRESHOLD_MS);

      if (entry.severity === 'error' && isToday) {
        errorsToday += 1;
      }
      if (isSlow) {
        slowActions += 1;
      }
      if (entry.severity === 'auth') {
        authDrops += 1;
      }
      if (typeof entry.duration_ms === 'number' && Number.isFinite(entry.duration_ms) && entry.duration_ms > 0) {
        durationSum += entry.duration_ms;
        durationCount += 1;
      }
    }

    const avgResponseMs = durationCount > 0 ? Math.round(durationSum / durationCount) : null;

    return {
      errorsToday,
      slowActions,
      authDrops,
      avgResponseMs,
      timedSampleCount: durationCount,
    };
  }, [logs]);

  const availableModules = useMemo(() => {
    const set = new Set<string>();
    for (const entry of logs) {
      if (entry.module && entry.module.trim()) {
        set.add(entry.module.trim());
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [logs]);

  const filteredLogs = useMemo(() => {
    const now = Date.now();
    const startOfTodayMs = getStartOfLocalTodayMs();
    const last24hMs = now - 24 * 60 * 60 * 1000;
    const last7dMs = now - 7 * 24 * 60 * 60 * 1000;
    const q = searchQuery.trim().toLowerCase();

    return logs.filter((entry) => {
      const createdMs = new Date(entry.created_at).getTime();
      if (Number.isFinite(createdMs)) {
        if (timeWindow === 'today' && createdMs < startOfTodayMs) return false;
        if (timeWindow === '24h' && createdMs < last24hMs) return false;
        if (timeWindow === '7d' && createdMs < last7dMs) return false;
      }

      if (categoryFilter === 'errors' && entry.severity !== 'error') return false;
      if (
        categoryFilter === 'slow' &&
        entry.severity !== 'slow' &&
        !(typeof entry.duration_ms === 'number' && entry.duration_ms > SYSTEM_HEALTH_SLOW_THRESHOLD_MS)
      ) {
        return false;
      }
      if (categoryFilter === 'auth' && entry.severity !== 'auth') return false;
      if (categoryFilter === 'storage' && !isStorageLog(entry)) return false;

      if (moduleFilter !== 'all' && entry.module !== moduleFilter) return false;

      if (q) {
        const whatText = buildWhatHappenedSummary(entry).toLowerCase();
        const haystack = [
          entry.module || '',
          entry.action_name || '',
          entry.error_message || '',
          entry.suggested_fix || '',
          entry.user_role || '',
          whatText,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }

      return true;
    });
  }, [logs, categoryFilter, moduleFilter, timeWindow, searchQuery]);

  const hasActiveFilters =
    categoryFilter !== 'all' || moduleFilter !== 'all' || timeWindow !== '7d' || searchQuery.trim() !== '';

  const resetFilters = () => {
    setCategoryFilter('all');
    setModuleFilter('all');
    setTimeWindow('7d');
    setSearchQuery('');
  };

  const handleCopyDiagnosticReport = async () => {
    const generatedAt = new Date().toLocaleString('en-IN', {
      dateStyle: 'medium',
      timeStyle: 'medium',
    });
    const avgSpeedText =
      summaryMetrics.avgResponseMs !== null
        ? `${summaryMetrics.avgResponseMs.toLocaleString()} ms (across ${summaryMetrics.timedSampleCount} logged incidents)`
        : 'Healthy (< 2,500 ms; 0 slow incidents)';

    const lines: string[] = [
      'SYSTEM HEALTH & ERROR MONITOR — DIAGNOSTIC REPORT',
      `Generated: ${generatedAt}`,
      'Retention Policy: Last 7 days (older logs auto-purged)',
      '',
      'SUMMARY METRICS',
      `- Errors Today: ${summaryMetrics.errorsToday}`,
      `- Slow Actions (>2.5s): ${summaryMetrics.slowActions}`,
      `- Auth/Session Drops: ${summaryMetrics.authDrops}`,
      `- Avg Incident Response Speed: ${avgSpeedText}`,
      `- Matching Log Entries Shown: ${filteredLogs.length} of ${logs.length}`,
      '',
      'RECENT INCIDENTS (UP TO 25)',
    ];

    if (filteredLogs.length === 0) {
      lines.push('No errors, auth/session drops, storage failures, or slow queries (>2.5s) recorded.');
    } else {
      filteredLogs.slice(0, 25).forEach((entry, index) => {
        const whatHappened = buildWhatHappenedSummary(entry);
        const whyInfo = buildWhyItHappenedSummary(entry);
        const fixText =
          entry.suggested_fix ||
          suggestPlainEnglishFix({
            severity: entry.severity,
            errorMessage: entry.error_message,
            durationMs: entry.duration_ms,
            isStorageUpload: isStorageLog(entry),
            module: entry.module,
          });
        lines.push(
          `${index + 1}. [${formatIncidentTimestamp(entry.created_at)}] ${entry.module} — ${entry.action_name} (${formatDurationLabel(entry.duration_ms)})`
        );
        lines.push(`   What Happened: ${whatHappened}`);
        lines.push(
          `   Why It Slowed/Failed: ${whyInfo.headline}${whyInfo.detail && whyInfo.detail !== whyInfo.headline ? ` | ${whyInfo.detail}` : ''}`
        );
        lines.push(`   How to Fix: ${fixText}`);
        lines.push('');
      });
    }

    const reportText = lines.join('\n');

    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(reportText);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = reportText;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      setCopiedReport(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedReport(false), 2600);
    } catch {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = reportText;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
        setCopiedReport(true);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopiedReport(false), 2600);
      } catch {
        // ignore clipboard restriction
      }
    }
  };

  if (!isAuthorizedAdmin) {
    return (
      <div className="bg-zinc-950 border border-zinc-800 rounded-xl p-10 text-center max-w-lg mx-auto my-12">
        <Shield className="w-8 h-8 text-rose-400 mx-auto mb-4" />
        <h2 className="text-lg font-semibold text-zinc-100">Restricted Developer Console</h2>
        <p className="text-sm text-zinc-400 mt-2">
          This monitor is private and only accessible when signed in as system@admin.com.
        </p>
      </div>
    );
  }

  return (
    <div className="w-full space-y-6 pb-10">
      {/* Header Bar */}
      <div className="bg-zinc-950 border border-zinc-800 rounded-xl p-6 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="space-y-1.5 max-w-2xl">
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
            <span>Private Developer Console</span>
            <span aria-hidden="true">·</span>
            <span>system@admin.com</span>
            <span aria-hidden="true">·</span>
            <span>7-day auto-retention active</span>
            {cleanedCount !== null && cleanedCount > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-emerald-400 tabular-nums">
                  Purged {cleanedCount} expired {cleanedCount === 1 ? 'entry' : 'entries'}
                </span>
              </>
            )}
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-zinc-100">
            System Health &amp; Error Monitor
          </h1>
          <p className="text-sm text-zinc-400 leading-relaxed">
            Captures failed API or database requests, auth session drops, failed storage uploads, and screens or queries slower than 2,500 ms. Fast, healthy staff actions are never logged.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => fetchHealthLogs(true)}
            disabled={isRefreshing}
            className="px-4 py-2 text-xs font-medium rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 hover:text-white transition-colors cursor-pointer inline-flex items-center gap-2 whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            <span>Refresh Logs</span>
          </button>

          <button
            type="button"
            onClick={handleCopyDiagnosticReport}
            className="px-4 py-2 text-xs font-semibold rounded-lg bg-amber-500 text-zinc-950 hover:bg-amber-400 transition-colors cursor-pointer inline-flex items-center gap-2 whitespace-nowrap shrink-0"
          >
            {copiedReport ? (
              <>
                <Check className="w-3.5 h-3.5" />
                <span>Copied Diagnostic Report</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                <span>Copy Diagnostic Report</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* 4 Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-zinc-950 border border-zinc-800 rounded-xl p-5 space-y-2">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>Errors Today</span>
            <AlertTriangle
              className={`w-4 h-4 ${summaryMetrics.errorsToday > 0 ? 'text-rose-400' : 'text-zinc-500'}`}
            />
          </div>
          <div
            className={`text-3xl font-semibold font-mono tabular-nums ${
              summaryMetrics.errorsToday > 0 ? 'text-rose-400' : 'text-zinc-100'
            }`}
          >
            {summaryMetrics.errorsToday.toLocaleString()}
          </div>
          <p className="text-xs text-zinc-500">
            API, database, and storage failures since midnight
          </p>
        </div>

        <div className="bg-zinc-950 border border-zinc-800 rounded-xl p-5 space-y-2">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>Slow Actions &gt;2.5s</span>
            <Clock
              className={`w-4 h-4 ${summaryMetrics.slowActions > 0 ? 'text-amber-400' : 'text-zinc-500'}`}
            />
          </div>
          <div
            className={`text-3xl font-semibold font-mono tabular-nums ${
              summaryMetrics.slowActions > 0 ? 'text-amber-400' : 'text-zinc-100'
            }`}
          >
            {summaryMetrics.slowActions.toLocaleString()}
          </div>
          <p className="text-xs text-zinc-500">
            Queries or screens exceeding 2,500 ms in last 7 days
          </p>
        </div>

        <div className="bg-zinc-950 border border-zinc-800 rounded-xl p-5 space-y-2">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>Auth/Session Drops</span>
            <ShieldAlert
              className={`w-4 h-4 ${summaryMetrics.authDrops > 0 ? 'text-orange-400' : 'text-zinc-500'}`}
            />
          </div>
          <div
            className={`text-3xl font-semibold font-mono tabular-nums ${
              summaryMetrics.authDrops > 0 ? 'text-orange-400' : 'text-zinc-100'
            }`}
          >
            {summaryMetrics.authDrops.toLocaleString()}
          </div>
          <p className="text-xs text-zinc-500">
            Failed session refreshes or expired token rejections
          </p>
        </div>

        <div className="bg-zinc-950 border border-zinc-800 rounded-xl p-5 space-y-2">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>Avg Response Speed</span>
            <Check
              className={`w-4 h-4 ${
                summaryMetrics.avgResponseMs === null || summaryMetrics.avgResponseMs <= 2500
                  ? 'text-emerald-400'
                  : 'text-amber-400'
              }`}
            />
          </div>
          <div className="text-3xl font-semibold font-mono tabular-nums text-zinc-100">
            {summaryMetrics.avgResponseMs !== null
              ? `${summaryMetrics.avgResponseMs.toLocaleString()} ms`
              : '< 2,500 ms'}
          </div>
          <p className="text-xs text-zinc-500">
            {summaryMetrics.timedSampleCount > 0
              ? `Measured across ${summaryMetrics.timedSampleCount} logged ${
                  summaryMetrics.timedSampleCount === 1 ? 'incident' : 'incidents'
                }`
              : 'All monitored calls completed under 2.5s threshold'}
          </p>
        </div>
      </div>

      {/* Filter Bar & Live Table */}
      <div className="bg-zinc-950 border border-zinc-800 rounded-xl overflow-hidden">
        <div className="p-4 border-b border-zinc-800 flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3">
          {/* Segmented Category Filter Controls */}
          <div className="flex flex-wrap items-center gap-1 p-1 bg-zinc-900 rounded-lg border border-zinc-800">
            {(
              [
                { id: 'all', label: 'All Incidents' },
                { id: 'errors', label: 'Errors' },
                { id: 'slow', label: 'Slow >2.5s' },
                { id: 'auth', label: 'Auth Drops' },
                { id: 'storage', label: 'Storage Uploads' },
              ] as Array<{ id: CategoryFilter; label: string }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setCategoryFilter(tab.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  categoryFilter === tab.id
                    ? 'bg-zinc-800 text-white'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Search, Module & Time Window Controls */}
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative flex-1 sm:flex-initial sm:w-64">
              <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search module, error, or fix..."
                className="w-full bg-zinc-900 border border-zinc-800 rounded-lg pl-8 pr-8 py-1.5 text-xs text-zinc-200 placeholder:text-zinc-500 focus:outline-none focus:border-amber-500"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300 cursor-pointer"
                  title="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <select
              value={moduleFilter}
              onChange={(e) => setModuleFilter(e.target.value)}
              aria-label="Filter by module"
              className="bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-amber-500 cursor-pointer"
            >
              <option value="all">All Modules</option>
              {availableModules.map((mod) => (
                <option key={mod} value={mod}>
                  {mod}
                </option>
              ))}
            </select>

            <select
              value={timeWindow}
              onChange={(e) => setTimeWindow(e.target.value as TimeWindowFilter)}
              aria-label="Filter by time window"
              className="bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-amber-500 cursor-pointer"
            >
              <option value="today">Today</option>
              <option value="24h">Last 24 Hours</option>
              <option value="7d">Last 7 Days</option>
            </select>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={resetFilters}
                className="px-3 py-1.5 text-xs font-medium text-zinc-300 hover:text-white bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                Reset Filters
              </button>
            )}
          </div>
        </div>

        {loadError && (
          <div className="px-5 py-3 bg-rose-950/30 border-b border-zinc-800 text-xs text-rose-300 flex items-center justify-between gap-3">
            <span>{loadError}</span>
            <button
              type="button"
              onClick={() => fetchHealthLogs(true)}
              className="underline hover:text-white cursor-pointer whitespace-nowrap shrink-0"
            >
              Retry
            </button>
          </div>
        )}

        {isLoading ? (
          <div className="p-6 space-y-3">
            {[0, 1, 2, 3].map((row) => (
              <div
                key={row}
                className="h-14 w-full rounded-lg bg-zinc-900/70 animate-pulse border border-zinc-800/60"
              />
            ))}
          </div>
        ) : filteredLogs.length === 0 ? (
          <div className="p-12 text-center space-y-2">
            <h3 className="text-sm font-semibold text-zinc-200">
              {logs.length === 0
                ? 'All Workspace Operations Running Cleanly'
                : 'No Incidents Match Current Filters'}
            </h3>
            <p className="text-xs text-zinc-500 max-w-md mx-auto leading-relaxed">
              {logs.length === 0
                ? 'No failed API/database calls, auth session drops, storage upload failures, or slow queries (>2.5s) have been recorded in the last 7 days.'
                : 'Try broadening your search query, module selector, or time range to inspect older entries.'}
            </p>
            {hasActiveFilters && (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={resetFilters}
                  className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 transition-colors cursor-pointer"
                >
                  Show All Recent Logs
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-zinc-800 bg-zinc-900/50 text-xs font-medium text-zinc-400">
                  <th className="py-3 px-5 w-[28%]">What Happened</th>
                  <th className="py-3 px-5 w-[36%]">Why It Slowed/Failed</th>
                  <th className="py-3 px-5 w-[36%]">How to Fix</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/80 text-sm">
                {filteredLogs.map((entry) => {
                  const whatHappened = buildWhatHappenedSummary(entry);
                  const whyInfo = buildWhyItHappenedSummary(entry);
                  const fixText =
                    entry.suggested_fix ||
                    suggestPlainEnglishFix({
                      severity: entry.severity,
                      errorMessage: entry.error_message,
                      durationMs: entry.duration_ms,
                      isStorageUpload: isStorageLog(entry),
                      module: entry.module,
                    });

                  const severityText =
                    entry.severity === 'auth'
                      ? 'Auth Drop'
                      : isStorageLog(entry)
                        ? 'Upload Failure'
                        : entry.severity === 'slow'
                          ? 'Slow >2.5s'
                          : 'Error';

                  const severityTone =
                    entry.severity === 'auth'
                      ? 'text-orange-400'
                      : entry.severity === 'slow'
                        ? 'text-amber-400'
                        : 'text-rose-400';

                  return (
                    <tr
                      key={entry.id}
                      className="hover:bg-zinc-900/40 transition-colors align-top"
                    >
                      {/* Column 1: What Happened */}
                      <td className="py-4 px-5 space-y-1.5">
                        <div className="font-medium text-zinc-100 leading-snug">
                          {whatHappened}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-zinc-400">
                          <span className={`font-medium ${severityTone}`}>{severityText}</span>
                          <span aria-hidden="true">·</span>
                          <span>{entry.module}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">
                            {formatDurationLabel(entry.duration_ms)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-zinc-500 font-mono tabular-nums">
                          <span>{formatIncidentTimestamp(entry.created_at)}</span>
                          {entry.user_role && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-sans">{entry.user_role}</span>
                            </>
                          )}
                        </div>
                      </td>

                      {/* Column 2: Why It Slowed/Failed */}
                      <td className="py-4 px-5 space-y-1.5">
                        <div className="text-zinc-200 leading-relaxed">
                          {whyInfo.headline}
                        </div>
                        {whyInfo.detail && whyInfo.detail !== whyInfo.headline && (
                          <div className="text-xs font-mono text-zinc-400 break-words leading-relaxed">
                            {whyInfo.detail}
                          </div>
                        )}
                      </td>

                      {/* Column 3: How to Fix */}
                      <td className="py-4 px-5">
                        <div className="text-zinc-300 leading-relaxed">{fixText}</div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="px-5 py-3 border-t border-zinc-800 bg-zinc-900/30 flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-500">
          <span className="tabular-nums">
            Showing {filteredLogs.length.toLocaleString()} of {logs.length.toLocaleString()} logged{' '}
            {logs.length === 1 ? 'incident' : 'incidents'} (last 7 days)
          </span>
          <span>Live updates active via Supabase Realtime</span>
        </div>
      </div>
    </div>
  );
};

export default SystemHealthMonitorModule;
