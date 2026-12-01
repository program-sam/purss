import type { Ctx } from "../app.ts";
import type { Router } from "../http.ts";
import { accountEmailRouter } from "./account-email.ts";
import { adminRouter } from "./admin.ts";
import { appBundleRouter } from "./app-bundle.ts";
import { filtersRouter } from "./filters.ts";
import { annotationsRouter } from "./annotations.ts";
import { assistantRouter } from "./assistant.ts";
import { billingRouter } from "./billing.ts";
import { connectRouter } from "./connect.ts";
import { downloadsRouter } from "./downloads.ts";
import { frameCheckRouter } from "./frame-check.ts";
import { discoverRouter } from "./discover.ts";
import { capturesRouter } from "./captures.ts";
import { homeRouter } from "./home.ts";
import { itemRemindersRouter } from "./item-reminders.ts";
import { playbackRouter } from "./playback.ts";
import { keptLinksRouter } from "./kept-links.ts";
import { portabilityRouter } from "./portability.ts";
import { pushRouter } from "./push.ts";
import { reconcileRouter } from "./reconcile.ts";
import { onThisDayRouter } from "./on-this-day.ts";
import { publicPagesRouter, publicationsRouter } from "./publications.ts";
import { sendsRouter } from "./sends.ts";
import { statisticsRouter } from "./statistics.ts";

/** Feature route modules mounted after the core public router. */
export const extraRouters = {
  api: (): Router<Ctx>[] => [onThisDayRouter(), portabilityRouter(), publicationsRouter(), reconcileRouter(), adminRouter(), statisticsRouter(), assistantRouter(), capturesRouter(), homeRouter(), keptLinksRouter(), connectRouter(), playbackRouter(), annotationsRouter(), accountEmailRouter(), itemRemindersRouter(), discoverRouter(), filtersRouter(), downloadsRouter(), pushRouter(), appBundleRouter(), billingRouter(), frameCheckRouter(), sendsRouter()],
  pages: (): Router<Ctx> | undefined => publicPagesRouter(),
};
