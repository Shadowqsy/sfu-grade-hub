import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import "./index.css";
import { App } from "./App";
import { DataProvider } from "./lib";
import { ShareProvider } from "./share";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <DataProvider>
        <ShareProvider>
          <App />
        </ShareProvider>
      </DataProvider>
    </BrowserRouter>
  </StrictMode>,
);
