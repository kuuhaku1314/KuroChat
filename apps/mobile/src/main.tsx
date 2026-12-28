import { createRoot } from "react-dom/client";
import { Component, type ReactNode } from "react";
import "katex/dist/katex.min.css";
import "./styles.css";
import App from "./App";

// The Markdown renderer uses ES2022 helpers even on older Android WebViews.
if (typeof Array.prototype.at !== "function") {
  Object.defineProperty(Array.prototype, "at", {
    value(this: unknown[], index: number) {
      const offset = Math.trunc(index) || 0;
      const at = offset < 0 ? this.length + offset : offset;
      return at < 0 || at >= this.length ? undefined : this[at];
    },
    writable: true,
    configurable: true,
  });
}
if (typeof Object.hasOwn !== "function") {
  Object.defineProperty(Object, "hasOwn", {
    value: (object: object, property: PropertyKey) => Object.prototype.hasOwnProperty.call(object, property),
    writable: true,
    configurable: true,
  });
}

class AppBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <main className="startup" role="alert">
      <p>页面显示遇到问题，请重新打开。</p>
      <button type="button" className="primary-button" onClick={() => location.reload()}>重新加载</button>
    </main>;
  }
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root");
createRoot(root).render(<AppBoundary><App /></AppBoundary>);
