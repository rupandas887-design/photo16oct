import React from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';

interface ModuleErrorBoundaryProps {
  children: React.ReactNode;
  moduleName?: string;
  onReset?: () => void;
}

interface ModuleErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

const DYNAMIC_CHUNK_RELOAD_KEY = 'erp_dynamic_chunk_reload_at';
const DYNAMIC_CHUNK_RELOAD_COOLDOWN_MS = 20_000;

function isDynamicChunkFetchError(message: string): boolean {
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk [\d\w-]+ failed|Unable to preload CSS/i.test(
    message
  );
}

export class ModuleErrorBoundary extends React.Component<
  ModuleErrorBoundaryProps,
  ModuleErrorBoundaryState
> {
  constructor(props: ModuleErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      errorMessage: '',
    };
  }

  static getDerivedStateFromError(error: unknown): ModuleErrorBoundaryState {
    const message =
      error instanceof Error
        ? error.message
        : 'An unexpected error occurred while rendering this section.';
    return {
      hasError: true,
      errorMessage: message,
    };
  }

  componentDidCatch(error: unknown, errorInfo: React.ErrorInfo): void {
    const rawMessage = error instanceof Error ? error.message : String(error ?? '');

    if (isDynamicChunkFetchError(rawMessage) && typeof window !== 'undefined') {
      try {
        const lastReload = Number(window.sessionStorage.getItem(DYNAMIC_CHUNK_RELOAD_KEY) || '0');
        const now = Date.now();
        if (!lastReload || now - lastReload > DYNAMIC_CHUNK_RELOAD_COOLDOWN_MS) {
          window.sessionStorage.setItem(DYNAMIC_CHUNK_RELOAD_KEY, String(now));
          window.location.reload();
          return;
        }
      } catch {
        // Ignore sessionStorage restrictions and fall through to manual recovery UI
      }
    }

    console.warn(
      `[ModuleErrorBoundary:${this.props.moduleName || 'Module'}] Render error caught:`,
      error,
      errorInfo?.componentStack
    );
  }

  componentDidUpdate(prevProps: ModuleErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.moduleName !== this.props.moduleName) {
      this.setState({ hasError: false, errorMessage: '' });
    }
  }

  handleRecover = (): void => {
    const isChunkError = isDynamicChunkFetchError(this.state.errorMessage);
    this.setState({ hasError: false, errorMessage: '' });
    if (this.props.onReset) {
      this.props.onReset();
    }
    if (isChunkError && typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  render() {
    if (this.state.hasError) {
      const isChunkError = isDynamicChunkFetchError(this.state.errorMessage);
      const displayMessage = isChunkError
        ? 'A temporary connection interruption occurred while loading this workspace view. Click Reload Section to continue—your saved data is safe.'
        : this.state.errorMessage ||
          'Something went wrong while displaying this view. Your saved data is safe.';

      return (
        <div
          role="alert"
          data-testid="module-error-boundary"
          className="min-h-[320px] w-full flex flex-col items-center justify-center p-6 bg-zinc-950/80 border border-zinc-800 rounded-2xl text-center my-4"
        >
          <div className="w-12 h-12 rounded-xl bg-rose-500/10 border border-rose-500/30 flex items-center justify-center mb-4">
            <AlertTriangle className="w-6 h-6 text-rose-400" />
          </div>
          <h3 className="text-lg font-bold text-white mb-1">
            {this.props.moduleName
              ? `${this.props.moduleName} encountered a temporary issue`
              : 'This section encountered a temporary issue'}
          </h3>
          <p className="text-sm text-zinc-400 max-w-md mb-5">
            {displayMessage}
          </p>
          <button
            type="button"
            onClick={this.handleRecover}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-sm transition-colors cursor-pointer"
          >
            <RefreshCw className="w-4 h-4" />
            Reload Section
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}
