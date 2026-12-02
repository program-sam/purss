import { queryOptions } from "@tanstack/react-query";
import type { AdminSendOverview, ReceivedCardDTO, SendBlockDTO, SendKind, SendPeopleDTO, SendPreviewDTO, SendReportDTO, SendStatusDTO, SendabilityDTO } from "@purss/domain";
import { api, get } from "../../api/client.ts";
import { useSession } from "../../api/hooks.ts";

/*
 * Query keys and fetchers for Send: the sender's part, the cards a person received, and administration. Every key starts with the account it is
 * for, so what was fetched for one account is never what another account's page finds (and is dropped when the account changes: SessionWatcher).
 */
export const skeys = {
  /** Everything Send fetched, for every account: to ask again or to drop. */
  all: ["send"] as const,
  status: (account: string) => ["send", account, "status"] as const,
  sendability: (account: string, kind: SendKind, id: string) => ["send", account, "target", kind, id] as const,
  people: (account: string) => ["send", account, "people"] as const,
  card: (account: string, id: string) => ["send", account, "cards", id] as const,
  blocks: (account: string) => ["send", account, "blocks"] as const,
  /** The administration's Send data, for every account. */
  admin: ["feature", "admin"] as const,
  adminOverview: (account: string) => ["feature", "admin", "send", account] as const,
  adminReports: (account: string, status: string) => ["feature", "admin", "send-reports", account, status] as const,
};

/** The account this page is signed in as, which every Send query is keyed by ("" before it is known, when nothing is asked). */
export function useSendAccount(): string {
  return useSession().data?.account?.id ?? "";
}

export const sendStatusQuery = (account: string) => queryOptions({ queryKey: skeys.status(account), queryFn: () => get<SendStatusDTO>("/api/sends/status"), staleTime: 0, gcTime: 0, retry: false });
/** What would be sent: always asked afresh, since the thing may have changed since it was last shown. */
export const sendabilityQuery = (account: string, kind: SendKind, id: string) => queryOptions({
  queryKey: skeys.sendability(account, kind, id),
  queryFn: () => get<SendabilityDTO>(`/api/sends/targets/${kind}/${encodeURIComponent(id)}`),
  staleTime: 0, gcTime: 0, retry: false,
});
export const sendPeopleQuery = (account: string) => queryOptions({ queryKey: skeys.people(account), queryFn: () => get<SendPeopleDTO>("/api/sends/people"), staleTime: 5_000 });
export const receivedCardQuery = (account: string, id: string) => queryOptions({ queryKey: skeys.card(account, id), queryFn: () => get<ReceivedCardDTO>(`/api/sends/cards/${encodeURIComponent(id)}`), staleTime: 0, gcTime: 0, retry: false });
export const sendBlocksQuery = (account: string) => queryOptions({ queryKey: skeys.blocks(account), queryFn: () => get<SendBlockDTO[]>("/api/sends/blocks"), staleTime: 5_000 });
export const adminSendQuery = (account: string) => queryOptions({ queryKey: skeys.adminOverview(account), queryFn: () => get<AdminSendOverview>("/api/admin/sends"), staleTime: 5_000 });
export const adminSendReportsQuery = (account: string, status: "open" | "all") => queryOptions({
  queryKey: skeys.adminReports(account, status),
  queryFn: () => get<SendReportDTO[]>("/api/admin/send-reports", { status }),
  staleTime: 5_000,
});

/** What the link in an email opens. Not cached and sends no referrer: the token is a bearer, and goes nowhere but this request's body. */
export const previewSend = (token: string) => api<SendPreviewDTO>("/api/sends/preview", { method: "POST", body: { token }, private: true });
