import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { Panel } from "./panel/Panel";
import { MainWindow } from "./main/MainWindow";
import { WebApp } from "./web/WebApp";

// One page for three places. In the Mac app the preload script has set window.api, and the
// hash says which window this is; without it, this is a browser and the assistant is on a
// server.
const view = !window.api ? "web" : window.location.hash === "#panel" ? "panel" : "main";
document.documentElement.dataset.view = view === "panel" ? "panel" : "main";
if (view === "web") document.documentElement.dataset.web = "";

createRoot(document.getElementById("root")!).render(
  <StrictMode>{view === "panel" ? <Panel /> : view === "web" ? <WebApp /> : <MainWindow />}</StrictMode>
);
