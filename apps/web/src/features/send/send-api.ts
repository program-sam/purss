import { queryOptions } from "@tanstack/react-query";
import type { AdminSendOverview, ReceivedCardDTO, SendBlockDTO, SendKind, SendPeopleDTO, SendPreviewDTO, SendReportDTO, SendStatusDTO, SendabilityDTO } from "@purss/domain";
import { api, get } from "../../api/client.ts";

/** Query keys and fetchers for Send: the sender's part, the cards a person received, and administration. */
export const skeys = {
  status: ["send", "status"] as const,
  sendability: (kind: SendKind, id: string) => ["send", "target", kind, id] as const,
  people: ["send", "people"] as const,
  cards: ["send", "cards"] as const,
  card: (id: string) => ["send", "cards", id] as const,
  blocks: ["send", "blocks"] as const,
  adminOverview: ["feature", "admin", "send"] as const,
  adminReports: (status: string) => ["feature", "admin", "send-reports", status] as const,
};

export const sendStatusQuery = queryOptions({ queryKey: skeys.status, queryFn: () => get<SendStatusDTO>("/api/sends/status"), staleTime: 0, gcTime: 0, retry: false });
/** What would be sent: always asked afresh, since the thing may have changed since it was last shown. */
export const sendabilityQuery = (kind: SendKind, id: string) => queryOptions({
  queryKey: skeys.sendability(kind, id),
  queryFn: () => get<SendabilityDTO>(`/api/sends/targets/${kind}/${encodeURIComponent(id)}`),
  staleTime: 0, gcTime: 0, retry: false,
});
export const sendPeopleQuery = queryOptions({ queryKey: skeys.people, queryFn: () => get<SendPeopleDTO>("/api/sends/people"), staleTime: 5_000 });
export const receivedCardQuery = (id: string) => queryOptions({ queryKey: skeys.card(id), queryFn: () => get<ReceivedCardDTO>(`/api/sends/cards/${encodeURIComponent(id)}`), staleTime: 0, gcTime: 0, retry: false });
export const sendBlocksQuery = queryOptions({ queryKey: skeys.blocks, queryFn: () => get<SendBlockDTO[]>("/api/sends/blocks"), staleTime: 5_000 });
export const adminSendQuery = queryOptions({ queryKey: skeys.adminOverview, queryFn: () => get<AdminSendOverview>("/api/admin/sends"), staleTime: 5_000 });
export const adminSendReportsQuery = (status: "open" | "all") => queryOptions({
  queryKey: skeys.adminReports(status),
  queryFn: () => get<SendReportDTO[]>("/api/admin/send-reports", { status }),
  staleTime: 5_000,
});

/** What the link in an email opens. Not cached and sends no referrer: the token is a bearer, and goes nowhere but this request's body. */
export const previewSend = (token: string) => api<SendPreviewDTO>("/api/sends/preview", { method: "POST", body: { token }, private: true });
