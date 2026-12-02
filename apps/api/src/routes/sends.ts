import { z } from "zod";
import { SEND_KINDS, sendCardKeepSchema, sendPauseSchema, sendPreviewSchema, sendRememberSchema, sendReportSchema } from "@purss/domain";
import type { Ctx } from "../app.ts";
import { requireAdmin, requirePrincipal } from "../app.ts";
import { Router, clientAddress, parse, rateLimit } from "../http.ts";
import { blockSender, getCard, handleCard, keepCard, listBlocks, listCards, removeCard, reportCard, unblock } from "../services/send-cards.ts";
import { clearHold, dismissSendReport, listSendReports, pauseSender, resumeSender, sendOverview } from "../services/send-admin.ts";
import { previewSend } from "../services/send-public.ts";
import { acceptSend, forgetAllPeople, forgetPerson, listPeople, sendStatus, sendabilityOf, setRemember } from "../services/sends.ts";

/**
 * Send. The sender's part: whether sending is open to them and what a thing would send, then Send itself and the addresses they
 * remember. The recipient's part: the cards they received, and the preview a link in an email opens (which needs no account). The
 * administrator's part: reports, a count per sender, pausing a sender and clearing a hold. The opt-out and report pages an email
 * links to are not here: they live outside /api (routes/send-pages.ts).
 */
export function sendsRouter(): Router<Ctx> {
  const r = new Router<Ctx>();

  // ---- the sender
  r.get("/api/sends/status", (_req, ctx) => sendStatus(ctx.app, requirePrincipal(ctx)));
  r.get("/api/sends/targets/:kind/:id", (req, ctx) => {
    const p = requirePrincipal(ctx);
    parse(z.enum(SEND_KINDS), req.params.kind);
    return sendabilityOf(ctx.app, p, req.params.id!);
  });
  r.post("/api/sends", (req, ctx) => acceptSend(ctx.app, requirePrincipal(ctx), req.body));
  r.get("/api/sends/people", (_req, ctx) => listPeople(ctx.app, requirePrincipal(ctx)));
  r.put("/api/sends/people/remember", (req, ctx) => setRemember(ctx.app, requirePrincipal(ctx), parse(sendRememberSchema, req.body).remember));
  r.delete("/api/sends/people", (_req, ctx) => forgetAllPeople(ctx.app, requirePrincipal(ctx)));
  r.delete("/api/sends/people/:id", (req, ctx) => forgetPerson(ctx.app, requirePrincipal(ctx), req.params.id!));

  // ---- the link in an email: anyone who has it may read it, signed in or not
  r.post("/api/sends/preview", (req, ctx) => {
    rateLimit(`send-preview:${clientAddress(req.raw, ctx.app.config.trustProxy)}`, 60, 600_000);
    return previewSend(ctx.app, parse(sendPreviewSchema, req.body).token);
  });

  // ---- the recipient
  r.get("/api/sends/cards", (req, ctx) => listCards(ctx.app, requirePrincipal(ctx), { all: req.query.get("all") === "1" }));
  r.get("/api/sends/cards/:id", (req, ctx) => getCard(ctx.app, requirePrincipal(ctx), req.params.id!));
  r.post("/api/sends/cards/:id/keep", (req, ctx) => keepCard(ctx.app, requirePrincipal(ctx), req.params.id!, parse(sendCardKeepSchema, req.body)));
  r.post("/api/sends/cards/:id/handle", (req, ctx) => handleCard(ctx.app, requirePrincipal(ctx), req.params.id!));
  r.post("/api/sends/cards/:id/block", (req, ctx) => blockSender(ctx.app, requirePrincipal(ctx), req.params.id!));
  r.post("/api/sends/cards/:id/report", (req, ctx) => reportCard(ctx.app, requirePrincipal(ctx), req.params.id!, parse(sendReportSchema, req.body)));
  r.delete("/api/sends/cards/:id", (req, ctx) => removeCard(ctx.app, requirePrincipal(ctx), req.params.id!));
  r.get("/api/sends/blocks", (_req, ctx) => listBlocks(ctx.app, requirePrincipal(ctx)));
  r.delete("/api/sends/blocks/:id", (req, ctx) => unblock(ctx.app, requirePrincipal(ctx), req.params.id!));

  // ---- administrators
  r.get("/api/admin/sends", (_req, ctx) => { requireAdmin(ctx); return sendOverview(ctx.app); });
  r.get("/api/admin/send-reports", (req, ctx) => {
    requireAdmin(ctx);
    return listSendReports(ctx.app, parse(z.object({ status: z.enum(["open", "all"]).default("open") }), Object.fromEntries(req.query)).status);
  });
  r.post("/api/admin/send-reports/:id/dismiss", (req, ctx) => dismissSendReport(ctx.app, requireAdmin(ctx), req.params.id!));
  r.post("/api/admin/sends/senders/:accountId/pause", (req, ctx) => pauseSender(ctx.app, requireAdmin(ctx, { stepUp: true }), req.params.accountId!, parse(sendPauseSchema, req.body).reason));
  r.post("/api/admin/sends/senders/:accountId/resume", (req, ctx) => resumeSender(ctx.app, requireAdmin(ctx, { stepUp: true }), req.params.accountId!));
  r.post("/api/admin/sends/hold/clear", (_req, ctx) => clearHold(ctx.app, requireAdmin(ctx, { stepUp: true })));
  return r;
}
