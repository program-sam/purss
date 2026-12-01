import { Suspense, lazy } from "react";
import type { ReactNode } from "react";
import { app } from "@purss/translations/app";
import type { CatalogueCategory } from "@purss/domain";
import type { SendTarget, ShareTarget } from "./send/send-model.ts";

/** Feature pages load when first visited, so the everyday PURSS stays small. */
function Loading() {
  return <div className="col narrow"><p className="state" role="status" style={{ padding: "40px 0" }}><span className="spin" aria-hidden="true" />{app.words.loading}</p></div>;
}
const wrap = (node: ReactNode) => <Suspense fallback={<Loading />}>{node}</Suspense>;

const Data = lazy(() => import("./data/DataPage.tsx").then((m) => ({ default: m.DataPage })));
const Publications = lazy(() => import("./publishing/PublicationsPage.tsx").then((m) => ({ default: m.PublicationsPage })));
const Review = lazy(() => import("./review/ReviewPage.tsx").then((m) => ({ default: m.ReviewPage })));
const Discover = lazy(() => import("./discover/DiscoverPage.tsx").then((m) => ({ default: m.DiscoverPage })));
const DiscoverCategory = lazy(() => import("./discover/DiscoverPage.tsx").then((m) => ({ default: m.CatalogueCategoryPage })));
const Admin = lazy(() => import("./admin/AdminPage.tsx").then((m) => ({ default: m.AdminPage })));
const Publish = lazy(() => import("./publishing/PublishDialog.tsx").then((m) => ({ default: m.PublishDialog })));
const Share = lazy(() => import("./send/ShareDialog.tsx").then((m) => ({ default: m.ShareDialog })));
const Send = lazy(() => import("./send/SendDialog.tsx").then((m) => ({ default: m.SendDialog })));
const SentCard = lazy(() => import("./send/SentCardDialog.tsx").then((m) => ({ default: m.SentCardDialog })));
const OpmlFile = lazy(() => import("./data/OpmlDialog.tsx").then((m) => ({ default: m.OpenedOpmlFile })));

export const DataPageRoute = () => wrap(<Data />);
export const PublicationsPageRoute = () => wrap(<Publications />);
export const ReviewPageRoute = () => wrap(<Review />);
export const DiscoverPageRoute = () => wrap(<Discover />);
export const discoverCategoryRoute = (id: CatalogueCategory) => () => wrap(<DiscoverCategory id={id} />);
export const AdminPageRoute = () => wrap(<Admin />);
/** The Publish popup of a basket or collection, opened from its page or from the Published pages page. */
export const PublishRoute = (p: { kind: "basket" | "collection"; id: string; name: string; onClose: () => void }) => <Suspense fallback={null}><Publish {...p} /></Suspense>;
/** Share…, Send, and a card someone sent: popups that load when first opened. */
export const ShareRoute = (p: { target: ShareTarget }) => <Suspense fallback={null}><Share {...p} /></Suspense>;
export const SendRoute = (p: { target: SendTarget }) => <Suspense fallback={null}><Send {...p} /></Suspense>;
export const SentCardRoute = (p: { id: string }) => <Suspense fallback={null}><SentCard {...p} /></Suspense>;
/** An OPML file opened with the desktop app. */
export const OpmlFileRoute = (p: { name: string; text: string; onClose: () => void }) => <Suspense fallback={null}><OpmlFile {...p} /></Suspense>;
