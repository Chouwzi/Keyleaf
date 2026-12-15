import { Component, type ErrorInfo, type ReactNode } from 'react';
import { CustomButton, Icon } from '../ui';

export interface ErrorBoundaryProps {
  children: ReactNode;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Handled gracefully by the fallback UI; avoid leaking sensitive session data to logs.
  }

  private readonly handleReset = () => {
    this.setState({ hasError: false });
    this.props.onReset?.();
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div
        role="alert"
        className="flex min-h-dvh items-center justify-center p-6"
        style={{ backgroundColor: 'var(--bg-sidebar)', color: 'var(--text-primary)' }}
      >
        <div
          className="w-full max-w-[440px] rounded-[12px] p-6"
          style={{
            backgroundColor: 'var(--bg-card)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="flex items-center gap-2.5" style={{ color: 'var(--danger-text)' }}>
            <Icon name="alert-triangle" size={20} />
            <h1 className="m-0 text-[17px] font-semibold">Something went wrong</h1>
          </div>
          <p
            className="m-0 mt-2.5 text-[13.5px] leading-[1.5]"
            style={{ color: 'var(--text-secondary)' }}
          >
            Operations Studio hit an unexpected display problem. Return to the main view to continue.
          </p>
          <div className="mt-5 flex justify-end">
            <CustomButton variant="primary" onClick={this.handleReset}>
              Return to Overview
            </CustomButton>
          </div>
        </div>
      </div>
    );
  }
}
