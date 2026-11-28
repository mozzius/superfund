import { readFileSync } from "node:fs";

/** The dashboard page; plain HTML so its script can use template literals freely. */
export const dashboardHtml = readFileSync(new URL("./dashboard.html", import.meta.url), "utf8");
