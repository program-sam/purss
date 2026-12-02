import { queryOptions } from "@tanstack/react-query";
import type { AdminAccountDTO, AdminHealth, AdminJob, AuditEventDTO, CatalogueCategory, CatalogueResponse, DiscoverResponse, ReconcileList, PublicationDTO, PublicationReportDTO, PublicationTarget } from "@purss/domain";
import { get } from "../../api/client.ts";

/** Query keys and fetchers for the feature pages (data, publishing, review, admin). */
export const fkeys = {
  publications: ["feature", "publications"] as const,
  publicationFor: (kind: PublicationTarget, id: string) => ["feature", "publications", "for", kind, id] as const,
  reconcile: ["feature", "reconcile"] as const,
  reconcileBadge: ["feature", "reconcile-badge"] as const,
  adminHealth: ["feature", "admin", "health"] as const,
  adminJobs: (status: string) => ["feature", "admin", "jobs", status] as const,
  adminAudit: ["feature", "admin", "audit"] as const,
  adminAccounts: ["feature", "admin", "accounts"] as const,
  adminReports: (status: string) => ["feature", "admin", "reports", status] as const,
  suggestions: ["feature", "suggestions"] as const,
  catalogue: (category?: CatalogueCategory) => ["feature", "catalogue", category ?? "all"] as const,
};

export const suggestionsQuery = queryOptions({ queryKey: fkeys.suggestions, queryFn: () => get<DiscoverResponse>("/api/suggestions"), staleTime: 60_000 });
/** Discovery's popular sources: every category's top ones, or all of one category's, in the order the server drew. Asked anew on each visit and not while the page is open, so the order holds until then. */
export const catalogueQuery = (category?: CatalogueCategory) => queryOptions({
  queryKey: fkeys.catalogue(category),
  queryFn: () => get<CatalogueResponse>(category ? `/api/suggestions/catalogue/${category}` : "/api/suggestions/catalogue"),
  staleTime: Infinity,
  gcTime: 0,
});

export const publicationsQuery = queryOptions({ queryKey: fkeys.publications, queryFn: () => get<PublicationDTO[]>("/api/publications"), staleTime: 10_000 });
export const reconcileQuery = queryOptions({ queryKey: fkeys.reconcile, queryFn: () => get<ReconcileList>("/api/reconcile", { limit: 100 }), staleTime: 5_000 });
/** One entry is enough to know whether anything is waiting. */
export const reconcileBadgeQuery = queryOptions({ queryKey: fkeys.reconcileBadge, queryFn: () => get<ReconcileList>("/api/reconcile", { limit: 1 }), staleTime: 60_000, retry: false });

export const adminHealthQuery = queryOptions({ queryKey: fkeys.adminHealth, queryFn: () => get<AdminHealth>("/api/admin/health"), staleTime: 5_000 });
export type JobFilter = "all" | "failed" | "queued" | "leased";
export const adminJobsQuery = (status: JobFilter) => queryOptions({
  queryKey: fkeys.adminJobs(status),
  queryFn: () => get<AdminJob[]>("/api/admin/jobs", { status: status === "all" ? undefined : status, limit: 100 }),
  staleTime: 5_000,
});
export const adminAuditQuery = queryOptions({ queryKey: fkeys.adminAudit, queryFn: () => get<{ events: AuditEventDTO[]; nextBefore: string | null }>("/api/admin/audit", { limit: 100 }), staleTime: 5_000 });
/** A basket's or collection's publication, and why it can't be published when it can't. */
export const publicationForQuery = (kind: PublicationTarget, id: string) => queryOptions({
  queryKey: fkeys.publicationFor(kind, id),
  queryFn: () => get<{ publication: PublicationDTO | null; blocked: string | null }>(`/api/publications/for/${kind}/${encodeURIComponent(id)}`),
  staleTime: 5_000,
});
export type ReportFilter = "open" | "taken_down" | "all";
export const adminReportsQuery = (status: ReportFilter) => queryOptions({
  queryKey: fkeys.adminReports(status),
  queryFn: () => get<PublicationReportDTO[]>("/api/admin/reports", { status }),
  staleTime: 5_000,
});
export const adminAccountsQuery = queryOptions({ queryKey: fkeys.adminAccounts, queryFn: () => get<AdminAccountDTO[]>("/api/admin/accounts"), staleTime: 5_000 });
