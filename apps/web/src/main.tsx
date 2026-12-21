import { exchangeBootstrap, sessionExpiredMessage } from "./lib/api.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/workspace.css";
import { App } from "./App.tsx";

const root = createRoot(document.getElementById("root")!);
window.addEventListener("myai-session-expired",()=>root.render(<p role="alert">{sessionExpiredMessage}</p>));
void exchangeBootstrap()
  .then(()=>root.render(<StrictMode><App /></StrictMode>))
  .catch(error=>root.render(<p role="alert">{String(error)}</p>));
