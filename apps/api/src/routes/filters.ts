import { aiFilterRuleSchema, aiFilterSaveSchema, basicFilterRuleSchema, basicFilterSaveSchema } from "@purss/domain";
import type { AiFilterScope } from "@purss/domain";
import type { Ctx } from "../app.ts";
import { requirePrincipal } from "../app.ts";
import { Router, parse, rateLimit } from "../http.ts";
import { aiSettings } from "../services/ai-access.ts";
import { getFilter, listFilters, previewFilter, saveFilter } from "../services/ai-filters.ts";
import { filterValues, getBasicFilter, previewBasicFilter, saveBasicFilter } from "../services/basic-filters.ts";
import { deleteFilter } from "../services/filters.ts";

/** Smart filters (whether they can run) and Basic filters: those of each source and collection. */
export function filtersRouter(): Router<Ctx> {
  const r = new Router<Ctx>();
  r.get("/api/ai", (_req, ctx) => aiSettings(ctx.app, requirePrincipal(ctx)));
  r.get("/api/ai/filters", (_req, ctx) => ({ filters: listFilters(ctx.app, requirePrincipal(ctx)) }));

  for (const [of, scopeOf] of [
    ["/api/sources/:id", (id: string): AiFilterScope => ({ sourceId: id })],
    ["/api/collections/:id", (id: string): AiFilterScope => ({ collectionId: id })],
  ] as const) {
    const base = `${of}/ai-filter`;
    r.get(base, (req, ctx) => ({ filter: getFilter(ctx.app, requirePrincipal(ctx), scopeOf(req.params.id!)) }));
    r.put(base, (req, ctx) => ({ filter: saveFilter(ctx.app, requirePrincipal(ctx), scopeOf(req.params.id!), parse(aiFilterSaveSchema, req.body)) }));
    r.delete(base, (req, ctx) => {
      deleteFilter(ctx.app, requirePrincipal(ctx), "smart", scopeOf(req.params.id!));
      return { ok: true };
    });
    r.post(`${base}/preview`, async (req, ctx) => {
      const p = requirePrincipal(ctx);
      // Each preview is 20 requests to Jev on the server's key.
      rateLimit(`ai-preview:${p.accountId}`, 40, 10 * 60_000);
      return previewFilter(ctx.app, p, scopeOf(req.params.id!), parse(aiFilterRuleSchema, req.body));
    });

    const basic = `${of}/basic-filter`;
    r.get(basic, (req, ctx) => ({ filter: getBasicFilter(ctx.app, requirePrincipal(ctx), scopeOf(req.params.id!)) }));
    r.put(basic, (req, ctx) => ({ filter: saveBasicFilter(ctx.app, requirePrincipal(ctx), scopeOf(req.params.id!), parse(basicFilterSaveSchema, req.body)) }));
    r.delete(basic, (req, ctx) => {
      deleteFilter(ctx.app, requirePrincipal(ctx), "basic", scopeOf(req.params.id!));
      return { ok: true };
    });
    r.get(`${basic}/values`, (req, ctx) => filterValues(ctx.app, requirePrincipal(ctx), scopeOf(req.params.id!)));
    r.post(`${basic}/preview`, (req, ctx) => previewBasicFilter(ctx.app, requirePrincipal(ctx), scopeOf(req.params.id!), parse(basicFilterRuleSchema, req.body)));
  }
  return r;
}
