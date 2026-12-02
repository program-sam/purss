import { installCapture, sentTokens } from "./features/send/sent-capture.ts";

/*
 * The first code the page runs. It does one thing before the app exists: if this is /app/sent, it takes the link's token out of the
 * address (see sent-capture.ts). Only then is the app loaded, so no other module, and not the router, ever sees the fragment.
 */
const base = import.meta.env.BASE_URL.replace(/\/$/, "");
installCapture(window, { sentPath: `${base}/sent`, holder: sentTokens, start: () => { void import("./main.tsx"); } });
