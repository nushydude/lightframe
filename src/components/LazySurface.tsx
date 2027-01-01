import {
  Component,
  createElement,
  lazy,
  Suspense,
  useMemo,
  useState,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import { logClientError } from '../services/clientLogger';

type SurfaceLoader<Props> = () => Promise<{ default: ComponentType<Props> }>;

type LazySurfaceProps<Props> = {
  label: string;
  loader: SurfaceLoader<Props>;
  props: Props;
  fallback?: ReactNode;
};

type ErrorBoundaryProps = {
  label: string;
  onRetry: () => void;
  children: ReactNode;
};

type ErrorBoundaryState = { error: Error | null };

class SurfaceErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    logClientError(`LazySurface:${this.props.label}`, error, errorInfo.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="lazy-surface-error" role="alert">
          <span>Could not load {this.props.label}.</span>
          <button
            type="button"
            onClick={() => {
              this.setState({ error: null });
              this.props.onRetry();
            }}
          >
            Retry
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}

const lazySurfaceCache = new WeakMap<
  SurfaceLoader<never>,
  ComponentType<Record<string, unknown>>
>();

function getOrCreateLazySurface<Props>(
  loader: SurfaceLoader<Props>
): ComponentType<Record<string, unknown>> {
  const key = loader as unknown as SurfaceLoader<never>;
  const cached = lazySurfaceCache.get(key);
  if (cached) {
    return cached;
  }

  const created = lazy(() =>
    loader().catch((error) => {
      lazySurfaceCache.delete(key);
      throw error;
    })
  ) as unknown as ComponentType<Record<string, unknown>>;
  lazySurfaceCache.set(key, created);
  return created;
}

export function LazySurface<Props>({ label, loader, props, fallback }: LazySurfaceProps<Props>) {
  const [retryVersion, setRetryVersion] = useState(0);
  const SurfaceComponent = useMemo(() => {
    void retryVersion;
    return getOrCreateLazySurface(loader);
  }, [loader, retryVersion]);

  const handleRetry = () => {
    lazySurfaceCache.delete(loader as unknown as SurfaceLoader<never>);
    setRetryVersion((version) => version + 1);
  };

  return (
    <SurfaceErrorBoundary key={`${label}:${retryVersion}`} label={label} onRetry={handleRetry}>
      <SuspenseFallback fallback={fallback}>
        {createElement(SurfaceComponent, props as Record<string, unknown>)}
      </SuspenseFallback>
    </SurfaceErrorBoundary>
  );
}

function SuspenseFallback({ fallback, children }: { fallback?: ReactNode; children: ReactNode }) {
  // Keeping the boundary local prevents a secondary chunk from replacing the viewer shell.
  const fallbackContent = fallback ?? <div className="lazy-surface-loading" role="status" />;
  return <Suspense fallback={fallbackContent}>{children}</Suspense>;
}
