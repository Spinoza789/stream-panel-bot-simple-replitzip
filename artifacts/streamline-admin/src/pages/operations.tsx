import { useState } from "react";
import { Link } from "wouter";
import { AdminShell } from "@/components/admin/shell";
import { PageHeader, Panel, ErrorState, Bar } from "@/components/admin/bits";
import { Button } from "@/components/ui/button";
import { type Config, field, gb, useDesk, useSave } from "@/lib/desk";
import { formatDateTime as stamp } from "@/lib/format";

const hint = "text-xs text-muted-foreground";
const row =
  "flex flex-wrap items-center justify-between gap-2 border-b py-2 text-sm [overflow-wrap:anywhere]";
type Health = {
  checks: { name: string; state: string; at: number }[];
  issues: { id: string; kind: string; status: string; at: number }[];
  backup: string | null;
};
function Monitor() {
  const q = useDesk<Health>("health", {}, true),
    d = q.data;
  if (q.isError) return <ErrorState message={q.error.message} onRetry={() => q.refetch()} />;
  if (!d) return <Bar className="h-20" />;
  return (
    <>
      <Panel title="Service health">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {d.checks.map((c) => (
            <div key={c.name} className="rounded-lg bg-muted/60 p-3">
              <p className={hint}>{c.name}</p>
              <p
                className={
                  ["Unavailable", "Stale"].includes(c.state)
                    ? "font-semibold text-destructive"
                    : "font-semibold"
                }
              >
                {c.state}
              </p>
              {!!c.at && <p className={hint}>{stamp(c.at)}</p>}
            </div>
          ))}
          <div className="rounded-lg bg-muted/60 p-3">
            <p className={hint}>Last verified backup</p>
            <p className="font-semibold">{d.backup ? stamp(Number(d.backup)) : "No check recorded"}</p>
          </div>
        </div>
        <p className={"mt-3 " + hint}>
          Last observed activity on this server. Idle services can show stale data. Refreshes every minute.
        </p>
      </Panel>
      <Panel title="Payments and provisioning">
        <p className={hint}>Recent failed, delayed and review orders, including reseller operations.</p>
        {d.issues.length === 0 && <p className="pt-3 text-sm">No issues found.</p>}
        <div className="max-h-72 overflow-auto">
          {d.issues.map((i) => (
            <Link
              className={row + " hover:underline"}
              key={i.id}
              href={i.kind.startsWith("Reseller ") ? "/resellers" : "/orders/" + i.id}
            >
              <span>
                {i.kind} · {i.id}
              </span>
              <b>{i.status}</b>
              <span>{stamp(i.at)}</span>
            </Link>
          ))}
        </div>
      </Panel>
    </>
  );
}

function Automations({ config }: { config: Config }) {
  const save = useSave("settings", "Automation settings saved");
  const s = config.settings;
  return (
    <Panel title="Automatic messages and referrals">
      <form
        className="space-y-4 text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          save.mutate({
            alerts: f.has("alerts"),
            follow: f.has("follow"),
            days: f.getAll("days").map(Number),
            followText: f.get("followText"),
            winText: f.get("winText"),
            reward: Number(f.get("reward")),
            low: Number(f.get("low")),
          });
        }}
      >
        <p className={hint}>
          Reminders require alerts. Invitations at 7, 14 and 30 days also require deals opt-in. Leave the text
          blank for the default message and a link to plans.
        </p>
        <label className="block">
          <input type="checkbox" name="follow" defaultChecked={s.follow} /> Follow up one day after a trial
          expires
        </label>
        <textarea
          aria-label="Trial follow-up text"
          className={field + " h-16 w-full py-2"}
          name="followText"
          placeholder="Optional trial follow-up"
          defaultValue={s.followText}
          maxLength={500}
        />
        <fieldset className="flex gap-4">
          <legend className="mb-1">Invite customers back after expiry</legend>
          {[7, 14, 30].map((day) => (
            <label key={day}>
              <input name="days" type="checkbox" value={day} defaultChecked={s.days?.includes(day)} /> {day}{" "}
              days
            </label>
          ))}
        </fieldset>
        <textarea
          aria-label="Win-back text"
          className={field + " h-16 w-full py-2"}
          name="winText"
          placeholder="Optional invitation"
          defaultValue={s.winText}
          maxLength={500}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <label>
            Low credit threshold
            <input
              className={field + " block w-full"}
              name="low"
              type="number"
              defaultValue={s.low || 0}
              min="0"
              max="10000"
              required
            />
          </label>
          <label>
            Referral discount (%)
            <input
              className={field + " block w-full"}
              name="reward"
              type="number"
              min="0"
              max="90"
              defaultValue={s.reward || 0}
              required
            />
          </label>
        </div>
        <p className={hint}>
          Zero turns each feature off. Active resellers get one alert per day at or below the threshold.
          Customers use /refer for a link and their reward codes. Each new paying referral earns one code
          valid for 30 days. {config.referrals} rewarded so far.
        </p>
        <label className="block">
          <input type="checkbox" name="alerts" defaultChecked={s.alerts} /> Send new service and order alerts
          to the Telegram support administrator
        </label>
        <Button disabled={save.isPending}>Save settings</Button>
      </form>
    </Panel>
  );
}

function Promotions({ config }: { config: Config }) {
  const save = useSave("offer", "Discount created"),
    disable = useSave("disable", "Discount disabled");
  const [fixed, setFixed] = useState(false);
  return (
    <Panel title="Membership discounts">
      <form
        className="grid gap-3 text-sm sm:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget,
            f = new FormData(form);
          save.mutate(
            {
              code: f.get("code"),
              kind: fixed ? "fixed" : "percent",
              value: Math.round(Number(f.get("value")) * (fixed ? 100 : 1)),
              limit: Number(f.get("limit")),
              until: Math.floor(new Date(String(f.get("until"))).getTime() / 1000),
            },
            {
              onSuccess: () => {
                form.reset();
                setFixed(false);
              },
            },
          );
        }}
      >
        <label>
          Code
          <input
            className={field + " block w-full uppercase"}
            name="code"
            required
            pattern="[a-zA-Z0-9\x2D]{3,32}"
            maxLength={32}
          />
        </label>
        <label>
          Discount type
          <select
            className={field + " block w-full"}
            value={fixed ? "fixed" : "percent"}
            onChange={(e) => setFixed(e.target.value === "fixed")}
          >
            <option value="percent">Percentage</option>
            <option value="fixed">Fixed amount</option>
          </select>
        </label>
        <label>
          Amount ({fixed ? "£" : "%"})
          <input
            className={field + " block w-full"}
            type="number"
            name="value"
            min={fixed ? 0.01 : 1}
            max={fixed ? 1000 : 90}
            step={fixed ? 0.01 : 1}
            required
          />
        </label>
        <label>
          Maximum uses
          <input
            className={field + " block w-full"}
            type="number"
            name="limit"
            min={1}
            max={100000}
            required
          />
        </label>
        <label className="sm:col-span-2">
          Expires in your local time
          <input className={field + " block w-full"} type="datetime-local" name="until" required />
        </label>
        <p className={hint + " sm:col-span-2"}>
          Customers enter /discount CODE in Telegram. Each new discounted invoice uses one slot, even if
          unpaid. Minimum price £1.
        </p>
        <Button disabled={save.isPending}>Create discount</Button>
      </form>
      {config.offers.map((o) => (
        <div key={o.code} className={row}>
          <span>
            <b>{o.code}</b> · {o.kind === "fixed" ? gb(o.value) : o.value + "%"} · {o.used}/{o.limit} used
            <p className={hint}>Expires {stamp(o.until)}</p>
          </span>
          {!o.enabled ? (
            "Disabled"
          ) : o.until * 1000 < Date.now() ? (
            "Expired"
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={disable.isPending}
              onClick={() => disable.mutate({ code: o.code })}
            >
              Disable
            </Button>
          )}
        </div>
      ))}
    </Panel>
  );
}

function Sessions() {
  const q = useDesk<{
      items: { id: string; device: string; current: boolean; started?: number; expires: number }[];
    }>("sessions"),
    revoke = useSave("sessions", "Session ended");
  const history = useDesk<{ items: { at: number; device: string }[] }>("history");
  return (
    <Panel title="Owner sessions">
      {q.error?.message}
      {q.data?.items.map((s) => (
        <div className={row} key={s.id}>
          <div className="min-w-0 flex-1">
            {s.device}
            <p className={hint}>
              {s.started && "Started " + stamp(s.started) + " · "}Expires {stamp(s.expires)}
            </p>
          </div>
          {s.current ? (
            "This device"
          ) : (
            <Button
              size="sm"
              disabled={revoke.isPending}
              variant="outline"
              onClick={() => revoke.mutate({ revoke: s.id })}
            >
              Sign out
            </Button>
          )}
        </div>
      ))}
      <details className="mt-4">
        <summary className="cursor-pointer text-sm font-medium">Recent successful logins</summary>
        {history.error?.message}
        {history.data?.items.length === 0 && <p className={hint}>No logins recorded yet.</p>}
        {history.data?.items.map((s, i) => (
          <div className={row} key={i}>
            {stamp(s.at)} · {s.device}
          </div>
        ))}
      </details>
    </Panel>
  );
}
function Desk() {
  const q = useDesk<Config>("config");
  return (
    <>
      <PageHeader title="Operations" description="Monitor services, manage offers and review owner access." />
      <div className="space-y-4">
        <Monitor />
        {q.isError ? (
          <ErrorState message={q.error.message} onRetry={() => q.refetch()} />
        ) : (
          q.data && (
            <div className="grid gap-4 xl:grid-cols-2">
              <Automations config={q.data} />
              <Promotions config={q.data} />
            </div>
          )
        )}
        <Sessions />
      </div>
    </>
  );
}
export default function Operations() {
  return (
    <AdminShell>
      <Desk />
    </AdminShell>
  );
}
