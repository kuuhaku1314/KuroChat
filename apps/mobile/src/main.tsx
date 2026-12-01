import { createRoot } from "react-dom/client";
import "katex/dist/katex.min.css";
import "./styles.css";
import App from "./App";

// The Markdown renderer uses the ES2022 helper even on older Android WebViews.
if (typeof Object.hasOwn !== "function") {
  Object.defineProperty(Object, "hasOwn", {
    value: (object: object, property: PropertyKey) => Object.prototype.hasOwnProperty.call(object, property),
    writable: true,
    configurable: true,
  });
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root");
createRoot(root).render(<App />);
