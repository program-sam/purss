import { Fragment, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PLAN_LABELS, PLAN_LIMITS, PLAN_NAMES, planHasSmartFilters } from "@purss/domain";
import type { AdminAccountDTO, PlanUsage, Plan } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Button, Dialog, Field, Icon, SelectInput, TextInput } from "@purss/ui";
import { del, get, messageOf, patch, post } from "../../api/client.ts";
import { useSession } from "../../api/hooks.ts";
import { bytesLabel, formatCount, shortDate, timeAgo } from "../../lib/format.ts";
import { useToasts } from "../../state/toasts.tsx";
import { adminAccountsQuery, fkeys } from "../shared/api.ts";
import { CopyButton, Loading, LoadFailed, Note } from "../shared/bits.tsx";
import { useStepUp } from "../shared/step-up.tsx";
import { PagePanel } from "../../shell/page-panel.tsx";
import { inviteLink, parseAllowance, shortId, splitAllowance } from "./admin-model.ts";
import type { Unit } from "./admin-model.ts";

const t = app.admin.adminAccounts;

function AllowanceDialog({ account, onClose }: { account: AdminAccountDTO; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToasts();
  const stepUp = useStepUp();
  const start = splitAllowance(account.allowanceBytes);
  const [text, setText] = useState(start.text);
  const [unit, setUnit] = useState<Unit>(start.unit);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const parsed = parseAllowance(text, unit);
  const changed = text !== start.text || unit !== start.unit;

  async function save() {
    if (parsed === undefined) return;
    setBusy(true); setError("");
    try {
      const out = await stepUp.run(() => patch<AdminAccountDTO>(`/api/admin/accounts/${encodeURIComponent(account.id)}`, { allowanceBytes: parsed }));
      if (out) { void qc.invalidateQueries({ queryKey: fkeys.adminAccounts }); onClose(); toast(t.allowance.saved); }
    } catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  return (
    <>
      <Dialog title={t.allowance.title} size="sm" onClose={onClose} initialFocus="#al-n"
        footer={<><Button onClick={onClose}>{app.words.cancel}</Button><Button variant="primary" disabled={busy || parsed === undefined || !changed} onClick={() => void save()}>{app.words.save}</Button></>}>
        <p className="hint">{t.allowance.hint(account.displayName ?? account.email ?? t.accountOfLower(shortId(account.id)), bytesLabel(account.usedBytes))}</p>
        <Field label={t.allowance.label} htmlFor="al-n" hint={t.allowance.fieldHint}>
          <div className="fx-inline">
            <TextInput id="al-n" inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} style={{ width: 120 }} aria-invalid={parsed === undefined} />
            <SelectInput aria-label="Unit" value={unit} onChange={(e) => setUnit(e.target.value as Unit)} style={{ width: 84 }}><option>MB</option><option>GB</option></SelectInput>
          </div>
          {parsed === undefined ? <p className="fine" role="alert" style={{ color: "var(--amber)" }}>{t.allowance.invalid}</p> : null}
        </Field>
        {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      </Dialog>
      {stepUp.dialog}
    </>
  );
}

const limitText = (n: number | null, what: string) => (n === null ? t.plan.unlimited(what) : t.plan.counted(formatCount(n, "en"), what));

/** "Free · 37 of 100 sources, 2 of 5 collections" */
function planLine(c: PlanUsage): string {
  const part = (used: number, limit: number | null, what: string) => (limit === null ? t.plan.counted(formatCount(used, "en"), what) : t.plan.countedOf(formatCount(used, "en"), formatCount(limit, "en"), what));
  return `${c.plan ? `${PLAN_LABELS[c.plan]} · ` : ""}${part(c.sources.used, c.sources.limit, app.words.sourcesLower)}, ${part(c.collections.used, c.collections.limit, app.words.collectionsLower)}`;
}

function PlanDialog({ account, onClose }: { account: AdminAccountDTO; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToasts();
  const stepUp = useStepUp();
  const [plan, setPlan] = useState<Plan>(account.plan ?? "free");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const limits = PLAN_LIMITS[plan];
  const over = !account.isAdmin && ((limits.sources !== null && account.planUsage.sources.used > limits.sources) || (limits.collections !== null && account.planUsage.collections.used > limits.collections));

  async function save() {
    setBusy(true); setError("");
    try {
      const out = await stepUp.run(() => patch<AdminAccountDTO>(`/api/admin/accounts/${encodeURIComponent(account.id)}`, { plan }));
      if (out) { void qc.invalidateQueries({ queryKey: fkeys.adminAccounts }); onClose(); toast(t.plan.saved); }
    } catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  return (
    <>
      <Dialog title={t.plan.title} size="sm" onClose={onClose} initialFocus="#pl-s"
        footer={<><Button onClick={onClose}>{app.words.cancel}</Button><Button variant="primary" disabled={busy || plan === account.plan} onClick={() => void save()}>{app.words.save}</Button></>}>
        <p className="hint">{t.plan.hint(account.displayName ?? account.email ?? t.accountOfLower(shortId(account.id)), planLine(account.planUsage))}</p>
        <Field label={app.words.plan} htmlFor="pl-s" hint={t.plan.fieldHint(PLAN_LABELS[plan], limitText(limits.sources, app.words.sourcesLower), limitText(limits.collections, app.words.collectionsLower), planHasSmartFilters(plan))}>
          <SelectInput id="pl-s" value={plan} onChange={(e) => setPlan(e.target.value as Plan)}>{PLAN_NAMES.map((n) => <option key={n} value={n}>{PLAN_LABELS[n]}</option>)}</SelectInput>
        </Field>
        {account.isAdmin ? <p className="fine">{t.plan.adminsNoLimits}</p> : null}
        {over ? <p className="state note"><Icon name="info" /><span>{t.plan.over}</span></p> : null}
        {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      </Dialog>
      {stepUp.dialog}
    </>
  );
}

function RoleDialog({ account, onClose }: { account: AdminAccountDTO; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToasts();
  const stepUp = useStepUp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const granting = !account.isAdmin;
  async function go() {
    setBusy(true); setError("");
    try {
      const out = await stepUp.run(() => patch<AdminAccountDTO>(`/api/admin/accounts/${encodeURIComponent(account.id)}`, { isAdmin: granting }));
      if (out) { void qc.invalidateQueries({ queryKey: fkeys.adminAccounts }); onClose(); toast(granting ? t.role.made : t.role.removed); }
    } catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  return (
    <>
      <Dialog title={granting ? t.role.makeTitle : t.role.removeTitle} size="sm" onClose={onClose} initialFocus=".dlg-f .btn:last-child"
        footer={<><Button onClick={onClose}>{app.words.cancel}</Button><Button variant={granting ? "primary" : "danger"} disabled={busy} onClick={() => void go()}>{granting ? t.role.makeButton : t.role.removeButton}</Button></>}>
        <p className="hint">{account.displayName ?? account.email ?? t.accountOf(shortId(account.id))}</p>
        <p className="fine">{granting
          ? t.role.makeNote
          : t.role.removeNote}</p>
        {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      </Dialog>
      {stepUp.dialog}
    </>
  );
}

function StatusDialog({ account, onClose }: { account: AdminAccountDTO; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToasts();
  const stepUp = useStepUp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const suspending = account.status === "active";
  async function go() {
    setBusy(true); setError("");
    try {
      const out = await stepUp.run(() => patch<AdminAccountDTO>(`/api/admin/accounts/${encodeURIComponent(account.id)}`, { status: suspending ? "suspended" : "active" }));
      if (out) { void qc.invalidateQueries({ queryKey: fkeys.adminAccounts }); onClose(); toast(suspending ? t.status.suspended : t.status.reactivated); }
    } catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  return (
    <>
      <Dialog title={suspending ? t.status.suspendTitle : t.status.reactivateTitle} size="sm" onClose={onClose} initialFocus=".dlg-f .btn:last-child"
        footer={<><Button onClick={onClose}>{app.words.cancel}</Button><Button variant={suspending ? "danger" : "primary"} disabled={busy} onClick={() => void go()}>{suspending ? t.status.suspendButton : t.status.reactivateButton}</Button></>}>
        <p className="hint">{account.displayName ?? account.email ?? t.accountOf(shortId(account.id))}</p>
        {suspending
          ? <p className="fine">{t.status.suspendNote}</p>
          : <p className="fine">{t.status.reactivateNote}</p>}
        {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      </Dialog>
      {stepUp.dialog}
    </>
  );
}

/** The deletion's engine step found the engine user gone after an unconfirmed attempt: an administrator confirms. */
function EngineReviewDialog({ account, onClose }: { account: AdminAccountDTO; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToasts();
  const stepUp = useStepUp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function go() {
    setBusy(true); setError("");
    try {
      const out = await stepUp.run(() => post(`/api/admin/accounts/${encodeURIComponent(account.id)}/deletion/engine-removed`));
      if (out) { void qc.invalidateQueries({ queryKey: fkeys.adminAccounts }); onClose(); toast(t.engineReview.confirmed); }
    } catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  return (
    <>
      <Dialog title={t.engineReview.title} size="sm" onClose={onClose} initialFocus=".dlg-f .btn:last-child"
        footer={<><Button onClick={onClose}>{app.words.cancel}</Button><Button variant="danger" disabled={busy} onClick={() => void go()}>{t.engineReview.button}</Button></>}>
        <p className="hint">{account.displayName ?? account.email ?? t.accountOf(shortId(account.id))}</p>
        <p className="fine">{t.engineReview.noteBefore}<code>data/users</code>{t.engineReview.noteAfter}</p>
        {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      </Dialog>
      {stepUp.dialog}
    </>
  );
}

const nameOf = (a: AdminAccountDTO) => a.displayName ?? a.email ?? t.accountOf(shortId(a.id));
const compactCount = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const ofLimit = (used: number, limit: number | null) => (limit === null ? formatCount(used, "en") : t.panel.ofLimit(formatCount(used, "en"), formatCount(limit, "en")));
/** The plan that applies (Unlimited for an administrator); empty when self-hosted. */
const planApplied = (a: AdminAccountDTO) => { const p = a.planUsage.plan ?? a.plan; return p ? PLAN_LABELS[p] : ""; };
const deletionText = (d: NonNullable<AdminAccountDTO["deletion"]>) => (d.state === "pending" ? t.panel.deletingOn(shortDate(d.dueAt)) : t.panel.beingDeleted);

type DialogKind = "plan" | "alloc" | "status" | "role" | "engine";

/** Only a state that needs attention shows beside the name. */
function StateTag({ a }: { a: AdminAccountDTO }) {
  if (a.deletion) return <span className="tag fx-status failed">{deletionText(a.deletion)}</span>;
  if (a.status === "suspended") return <span className="tag fx-status failed">{t.panel.suspended}</span>;
  return null;
}

function AccountDetails({ a, hosted, me, act }: { a: AdminAccountDTO; hosted: boolean; me: boolean; act: (kind: DialogKind) => void }) {
  const rows: [string, string][] = [
    [t.panel.email, a.email ?? ""],
    [t.panel.lastActive, a.lastActiveAt ? timeAgo(a.lastActiveAt) : t.panel.never],
    [t.panel.status, a.deletion ? deletionText(a.deletion) : a.status === "active" ? t.panel.active : t.panel.suspended],
    [t.panel.role, a.isAdmin ? t.panel.administrator : t.panel.member],
  ];
  if (hosted) rows.push([app.words.plan, a.plan && a.planUsage.plan && a.planUsage.plan !== a.plan ? t.panel.adminPlan(PLAN_LABELS[a.planUsage.plan], PLAN_LABELS[a.plan]) : planApplied(a)]);
  rows.push([app.words.sources, ofLimit(a.planUsage.sources.used, a.planUsage.sources.limit)], [app.words.collections, ofLimit(a.planUsage.collections.used, a.planUsage.collections.limit)]);
  rows.push([t.panel.storage, hosted ? t.panel.ofLimit(bytesLabel(a.usedBytes), a.allowanceBytes === null ? t.panel.noLimit : bytesLabel(a.allowanceBytes)) : bytesLabel(a.usedBytes)]);
  if (a.smartFilterTokens !== null) rows.push([t.panel.smartFilters, a.smartFilterTokens ? t.panel.tokensThisWeek(a.smartFilterTokens.toLocaleString("en")) : t.panel.noneThisWeek]);
  rows.push([t.panel.joined, shortDate(a.createdAt)]);
  return (
    <>
      <dl className="fx-dl">{rows.map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>)}</dl>
      {a.deletion ? (a.deletion.engineReview ? <div className="fx-acts-col"><Button onClick={() => act("engine")}>{t.panel.confirmEngineRemoval}</Button></div> : null) : (
        <div className="fx-acts-col">
          {hosted ? <Button onClick={() => act("plan")}>{t.panel.changePlan}</Button> : null}
          {hosted ? <Button onClick={() => act("alloc")}>{t.panel.changeAllowance}</Button> : null}
          {me ? null : <>
            <Button onClick={() => act("role")}>{a.isAdmin ? t.panel.removeAdmin : t.panel.makeAdmin}</Button>
            <Button variant={a.status === "active" ? "danger" : undefined} onClick={() => act("status")}>{a.status === "active" ? t.panel.suspend : t.panel.reactivate}</Button>
          </>}
        </div>
      )}
    </>
  );
}

/** Accounts as a table of what tells them apart; a row opens its details and actions in the side panel. */
export function AdminAccountsPanel({ hosted }: { hosted: boolean }) {
  const q = useQuery(adminAccountsQuery);
  const myId = useSession().data?.account?.id;
  const [openId, setOpenId] = useState<string | null>(null);
  const [dlg, setDlg] = useState<{ kind: DialogKind; account: AdminAccountDTO } | null>(null);
  const list = q.data ?? [];
  const open = list.find((a) => a.id === openId) ?? null;
  const close = () => {
    const id = openId;
    setOpenId(null);
    // Focus goes back to the account's row when it was in the panel.
    if (id && (document.activeElement === document.body || document.activeElement?.closest(".panel"))) document.querySelector<HTMLElement>(`[data-account="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
  };
  return (
    <div className="fx-stack">
      {q.isPending ? <Loading /> : null}
      {q.isError ? <LoadFailed error={q.error} what={t.panel.accountsName} onRetry={() => void q.refetch()} /> : null}
      {list.length ? (
        <div className="fx-tbl-box">
          <table className="fx-tbl fx-accts" aria-label={t.panel.tableLabel}>
            <thead><tr><th>{app.words.name}</th>{hosted ? <th>{app.words.plan}</th> : null}<th className="num">{app.words.sources}</th><th className="num">{app.words.collections}</th>{hosted ? <th className="num">{t.panel.tokens}</th> : null}</tr></thead>
            <tbody>
              {list.map((a) => (
                <tr key={a.id} className={`${a.id === openId ? "sel" : ""}${a.status !== "active" || a.deletion ? " off" : ""}`} onClick={() => setOpenId(a.id === openId ? null : a.id)}>
                  <th scope="row"><button type="button" className="fx-acct-name" data-account={a.id} aria-expanded={a.id === openId} onClick={(e) => { e.stopPropagation(); setOpenId(a.id === openId ? null : a.id); }}>{nameOf(a)}</button><StateTag a={a} /></th>
                  {hosted ? <td>{planApplied(a)}</td> : null}
                  <td className="num">{formatCount(a.planUsage.sources.used, "en")}</td>
                  <td className="num">{formatCount(a.planUsage.collections.used, "en")}</td>
                  {hosted ? <td className="num">{a.smartFilterTokens ? compactCount.format(a.smartFilterTokens) : ""}</td> : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {open ? (
        <PagePanel title={<>{nameOf(open)}{open.id === myId ? <span className="tag">{t.panel.you}</span> : null}</>} label={t.panel.detailsOf(nameOf(open))} onClose={close}>
          <AccountDetails a={open} hosted={hosted} me={open.id === myId} act={(kind) => setDlg({ kind, account: open })} />
        </PagePanel>
      ) : null}
      {dlg?.kind === "plan" ? <PlanDialog account={dlg.account} onClose={() => setDlg(null)} /> : null}
      {dlg?.kind === "alloc" ? <AllowanceDialog account={dlg.account} onClose={() => setDlg(null)} /> : null}
      {dlg?.kind === "status" ? <StatusDialog account={dlg.account} onClose={() => setDlg(null)} /> : null}
      {dlg?.kind === "role" ? <RoleDialog account={dlg.account} onClose={() => setDlg(null)} /> : null}
      {dlg?.kind === "engine" ? <EngineReviewDialog account={dlg.account} onClose={() => setDlg(null)} /> : null}
    </div>
  );
}

function InviteDialog({ onClose, hosted, mail }: { onClose: () => void; hosted: boolean; mail: boolean }) {
  const stepUp = useStepUp();
  const qc = useQueryClient();
  const [note, setNote] = useState("");
  const [email, setEmail] = useState("");
  const [days, setDays] = useState("14");
  const [alloc, setAlloc] = useState("");
  const [unit, setUnit] = useState<Unit>("GB");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // `code` is null where the server emailed it: then only that address ever gets it.
  const [made, setMade] = useState<{ code: string | null; expiresInDays: number } | null>(null);
  const address = email.trim();
  const parsed = parseAllowance(alloc, unit);
  const d = /^\d{1,2}$/.test(days.trim()) ? Number(days) : NaN;
  const validDays = d >= 1 && d <= 60;

  async function create() {
    if (parsed === undefined || !validDays || !address) return;
    setBusy(true); setError("");
    try {
      const out = await stepUp.run(() => post<{ code: string | null; expiresInDays: number }>("/api/admin/invites", { note: note.trim() || null, allowanceBytes: hosted ? parsed : null, days: d, email: address }));
      if (out) { setMade(out); void qc.invalidateQueries({ queryKey: ["admin-invites"] }); }
    } catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }

  const lasts = made ? t.invite.lasts(made.expiresInDays) : "";
  if (made && made.code === null) {
    return (
      <Dialog title={t.invite.sentTitle} size="md" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>{app.words.done}</Button>}>
        <p className="state"><Icon name="check" /><span>{t.invite.sentText(address, lasts)}</span></p>
      </Dialog>
    );
  }
  if (made && made.code !== null) {
    const link = inviteLink(location.origin, made.code, address);
    return (
      <Dialog title={t.invite.createdTitle} size="md" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>{app.words.done}</Button>}>
        <p className="p-warn"><Icon name="alert" /><span><b>{t.invite.shownOnce}</b>{t.invite.shareIt(lasts, address)}</span></p>
        <div className="fx-link"><span className="fx-link-l">{app.words.code}</span><code className="fx-url fx-code">{made.code}</code><CopyButton value={made.code} what={app.words.invitationCode} /></div>
        <div className="fx-link"><span className="fx-link-l">{app.words.link}</span><code className="fx-url">{link}</code><CopyButton value={link} what={t.invite.linkWhat} /></div>
      </Dialog>
    );
  }
  return (
    <>
      <Dialog title={t.invite.title} size="md" onClose={onClose} initialFocus="#iv-email"
        footer={<><Button onClick={onClose}>{app.words.cancel}</Button><Button variant="primary" disabled={busy || parsed === undefined || !validDays || !address} onClick={() => void create()}>{t.invite.createButton}</Button></>}>
        <Field label={app.words.emailAddress} htmlFor="iv-email" hint={mail ? t.invite.emailHintMail : t.invite.emailHintLink}>
          <TextInput id="iv-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={254} autoComplete="off" spellCheck={false} autoCapitalize="none" />
        </Field>
        <Field label={app.words.noteOptional} htmlFor="iv-note" hint={app.words.onlyYouSeeIt}>
          <TextInput id="iv-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={120} autoComplete="off" />
        </Field>
        <Field label={t.invite.validFor} htmlFor="iv-days">
          <div className="fx-inline"><TextInput id="iv-days" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} style={{ width: 84 }} aria-invalid={!validDays} /><span>{t.invite.daysRange}</span></div>
        </Field>
        {hosted ? (
          <Field label={t.invite.allowanceLabel} htmlFor="iv-alloc" hint={t.invite.allowanceHint}>
            <div className="fx-inline">
              <TextInput id="iv-alloc" inputMode="decimal" value={alloc} onChange={(e) => setAlloc(e.target.value)} style={{ width: 120 }} aria-invalid={parsed === undefined} />
              <SelectInput aria-label="Unit" value={unit} onChange={(e) => setUnit(e.target.value as Unit)} style={{ width: 84 }}><option>MB</option><option>GB</option></SelectInput>
            </div>
          </Field>
        ) : null}
        {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      </Dialog>
      {stepUp.dialog}
    </>
  );
}

type InviteRow = { id: string; email: string | null; note: string | null; createdAt: string; expiresAt: string; usedAt: string | null; status: "pending" | "used" | "expired" };

export function AdminInvitesPanel({ hosted, openSignup, mail }: { hosted: boolean; openSignup: boolean; mail: boolean }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const { toast } = useToasts();
  const stepUp = useStepUp();
  const q = useQuery({ queryKey: ["admin-invites"], queryFn: ({ signal }) => get<InviteRow[]>("/api/admin/invites", undefined, signal) });
  async function revoke(id: string) {
    try {
      const out = await stepUp.run(() => del(`/api/admin/invites/${encodeURIComponent(id)}`));
      if (out) { void qc.invalidateQueries({ queryKey: ["admin-invites"] }); toast(t.invites.revoked); }
    } catch (err) { toast(messageOf(err), { tone: "error" }); }
  }
  return (
    <div className="fx-stack">
      <p>{t.invites.intro}</p>
      <div className="fx-acts-row"><Button variant="primary" onClick={() => setOpen(true)}><Icon name="plus" size="sm" />{t.invites.inviteSomeone}</Button></div>
      {q.isError ? <LoadFailed error={q.error} what={t.invites.invitationsName} onRetry={() => void q.refetch()} /> : null}
      {q.data?.length ? (
        <ul className="fx-rows">
          {q.data.map((i) => (
            <li key={i.id} className="fx-row wrap">
              <div className="fx-grow"><b>{i.email ?? i.note ?? t.invites.invitation}</b><span className="fine">{t.invites.detail(i.email && i.note ? i.note : null, shortDate(i.createdAt), i.status === "pending" ? t.invites.expires(shortDate(i.expiresAt)) : i.status === "used" ? t.invites.used(shortDate(i.usedAt!)) : t.invites.expired)}</span></div>
              <div className="fx-end">
                <span className={`tag fx-status ${i.status === "used" ? "ok" : i.status === "pending" ? "" : "failed"}`}>{i.status === "pending" ? app.words.waiting : i.status === "used" ? t.invites.usedTag : t.invites.expiredTag}</span>
                {i.status === "pending" ? <Button onClick={() => void revoke(i.id)}>{app.words.revoke}</Button> : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      <Note icon="lock">{openSignup ? t.invites.openSignup : hosted ? t.invites.invitationOnly : t.invites.selfHosted}</Note>
      {open ? <InviteDialog hosted={hosted} mail={mail} onClose={() => setOpen(false)} /> : null}
      {stepUp.dialog}
    </div>
  );
}
