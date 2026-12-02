import { Component, type ErrorInfo, type ReactNode } from 'react';
import { tr } from './i18n';

interface Props {
  children: ReactNode;
  /** 换值时自动清掉错误（比如切换页面后重新渲染）。 */
  resetKey?: unknown;
  /** 整窗口兜底时占满窗口高度。 */
  full?: boolean;
}

interface State {
  error: Error | null;
}

/** 渲染出错时显示错误和重试，不让整个窗口白屏。 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(error, info.componentStack);
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="empty" style={this.props.full ? { height: '100vh' } : undefined}>
        <b>{tr('页面出错了')}</b>
        <p className="mono">{error.message || String(error)}</p>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn" onClick={() => this.setState({ error: null })}>
            {tr('重试')}
          </button>
          <button className="btn ghost" onClick={() => window.location.reload()}>
            {tr('重新加载窗口')}
          </button>
        </div>
      </div>
    );
  }
}
