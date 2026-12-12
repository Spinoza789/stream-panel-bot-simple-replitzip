import { useState } from "react";
import { Link } from "wouter";
import { field, gb, useDesk } from "@/lib/desk";
import { Panel, ErrorState, Bar } from "./bits";
import { Button } from "@/components/ui/button";

type Sales = {
  daily: { day: string; newBuyers: number; retail: number; packs: number; orders: number }[];
  today: number;
  priorBuyers: number;
  retained: number;
  total: number;
  previous: number;
  orders: number;
  buyers: number;
  repeat: number;
  active: number;
  trials: number;
  due: number;
  lapsed: number;
  converted: number;
  trialsStarted: number;
  renewed: number;
  returning: number;
  types: Record<string, number>;
  channels: Record<string, number>;
  products: { name: string; amount: number; count: number }[];
  partners: { id: string; name: string; sold: number; used: number; spend: number }[];
};

export function Metrics({ items }: { items: [string, string | number][] }) {
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
      {items.map(([name, value]) => (
        <div key={name} className="min-w-0 rounded-lg bg-muted/60 p-3">
          <p className="text-xs text-muted-foreground">{name}</p>
          <p className="num mt-1 break-words text-lg font-semibold">{value}</p>
        </div>
      ))}
    </div>
  );
}

export function SalesPanel({ compact = false }: { compact?: boolean }) {
  const [days, setDays] = useState(30);
  const [growth, setGrowth] = useState(false);
  const [day, setDay] = useState("");
  const q = useDesk<Sales>("sales", { days }, true);
  const d = q.data;
  if (q.isError) return <ErrorState message={q.error.message} onRetry={() => q.refetch()} />;
  if (!d) return <Bar className="mb-4 h-24" />;
  const peak = Math.max(1, ...d.daily.map((v) => (growth ? v.newBuyers : v.retail + v.packs)));
  const focus = d.daily.find((x) => x.day === day) ?? d.daily[d.daily.length - 1];
  const csv = [
    "Day UTC,Retail GBP,Credit packs GBP,Sales,New buyers",
    ...d.daily.map((x) =>
      [x.day, (x.retail / 100).toFixed(2), (x.packs / 100).toFixed(2), x.orders, x.newBuyers].join(","),
    ),
  ].join("\n");
  if (compact)
    return (
      <Panel
        className="mb-4"
        title="Today and upcoming renewals"
        aside={
          <Link href="/reports" className="text-xs underline">
            Sales analytics
          </Link>
        }
      >
        <Metrics
          items={[
            ["Sales today · UTC", gb(d.today)],
            ["Active paid customers", d.active],
            ["Active trials", d.trials],
            ["Expiring in 7 days", d.due],
          ]}
        />
        <p className="mt-2 text-xs text-muted-foreground">
          Direct customers by saved service expiry. Sales include credit packs.
        </p>
      </Panel>
    );
  return (
    <div className="mb-5 space-y-4">
      <Panel
        title="Sales analytics"
        aside={
          <select
            aria-label="Sales period"
            className={field}
            value={days}
            onChange={(e) => {
              setDays(Number(e.target.value));
              setDay("");
            }}
          >
            {[7, 30, 90, 365].map((n) => (
              <option key={n} value={n}>
                Last {n} days
              </option>
            ))}
          </select>
        }
      >
        <Metrics
          items={[
            ["Sales", gb(d.total)],
            ["Orders", d.orders],
            ["Average sale", d.orders ? gb(d.total / d.orders) : "—"],
            ["Unique buyers", d.buyers],
          ]}
        />
        <div className="my-4 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span>
            Previous {days} days · {gb(d.previous)}{" "}
            {d.previous > 0 && <b>({((d.total / d.previous - 1) * 100).toFixed(1)}%)</b>}
          </span>
          <Button asChild size="sm" variant="outline">
            <a download="daily-sales.csv" href={"data:text/csv;charset=utf-8," + encodeURIComponent(csv)}>
              Daily CSV
            </a>
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <select
            aria-label="Chart metric"
            className={field}
            value={growth ? "growth" : "sales"}
            onChange={(e) => setGrowth(e.target.value === "growth")}
          >
            <option value="sales">Daily sales</option>
            <option value="growth">First-time buyers</option>
          </select>
          {!growth && (
            <>
              <span className="font-medium text-emerald-700 dark:text-emerald-300">● Memberships</span>
              <span className="font-medium text-indigo-600 dark:text-indigo-300">● Credit packs</span>
            </>
          )}
        </div>
        <div
          className="mt-3 flex h-40 items-end border-b bg-muted/20"
          aria-label={growth ? "Daily new buyers" : "Daily sales"}
        >
          {d.daily.map((v) => (
            <button
              key={v.day}
              className="flex h-full min-w-0 flex-1 flex-col justify-end hover:bg-muted focus:bg-muted"
              aria-label={v.day + " " + (growth ? v.newBuyers + " new buyers" : gb(v.retail + v.packs))}
              onMouseEnter={() => setDay(v.day)}
              onClick={() => setDay(v.day)}
              onFocus={() => setDay(v.day)}
            >
              {growth ? (
                <span className="w-full bg-sky-600" style={{ height: (100 * v.newBuyers) / peak + "%" }} />
              ) : (
                <>
                  <span className="w-full bg-indigo-400" style={{ height: (100 * v.packs) / peak + "%" }} />
                  <span className="w-full bg-emerald-600" style={{ height: (100 * v.retail) / peak + "%" }} />
                </>
              )}
            </button>
          ))}
        </div>
        <div className="mt-1 flex justify-between text-xs text-muted-foreground">
          <span>{d.daily[0].day}</span>
          <span>{d.daily.at(-1)?.day}</span>
        </div>
        <p className="my-2 text-sm">
          {focus.day} · {focus.orders} sales · {focus.newBuyers} new buyers · {gb(focus.retail)} memberships ·{" "}
          {gb(focus.packs)} packs
        </p>
        <p className="text-xs text-muted-foreground">
          Verified retail orders and granted credit packs at their recorded GBP price, by order date in UTC.
          Today is still in progress. Buyer counts require a linked Telegram ID.
        </p>
      </Panel>
      <Panel title="Customer growth and retention">
        <Metrics
          items={[
            ["First-time buyers", d.daily.reduce((sum, row) => sum + row.newBuyers, 0)],
            ["Previous buyers", d.priorBuyers],
            ["Bought again", d.retained],
            ["Buyer retention", d.priorBuyers ? Math.round((d.retained * 100) / d.priorBuyers) + "%" : "—"],
            ["Repeat buyers", d.repeat],
            ["Renewed", d.renewed],
            ["Returned after expiry", d.returning],
            ["Lapsed paid customers", d.lapsed],
            ["Trial starts", d.trialsStarted],
            ["Converted", d.converted],
            [
              "Trial conversion",
              d.trialsStarted ? Math.round((d.converted * 100) / d.trialsStarted) + "%" : "—",
            ],
            ["Current paid customers", d.active],
          ]}
        />
        <p className="mt-2 text-xs text-muted-foreground">
          Retention is the share of buyers from the previous period who bought again in this period. Repeat
          buyers made two or more purchases in the period. Conversion tracks trial starters who then paid.
          Lapsed and active counts use current saved expiries.
        </p>
      </Panel>
      <div className="grid gap-4 md:grid-cols-2">
        <Panel title="Best-selling plans">
          {!d.products.length && <p>No sales in this period.</p>}
          {d.products.map((p) => (
            <div key={p.name} className="flex justify-between gap-2 border-b py-2 text-sm">
              <span>
                {p.name} × {p.count}
              </span>
              <b>{gb(p.amount)}</b>
            </div>
          ))}
        </Panel>
        <Panel title="Sales breakdown">
          {Object.entries(d.types).map(([k, v]) => (
            <p key={k} className="flex justify-between border-b py-2">
              {k}
              <b>{v}</b>
            </p>
          ))}
          {Object.entries(d.channels).map(([k, v]) => (
            <p key={k} className="flex justify-between py-2 capitalize">
              {k}
              <b>{gb(v)}</b>
            </p>
          ))}
          {!d.orders && "No payments in this period."}
        </Panel>
      </div>
      <Panel title="Reseller ranking">
        <p className="mb-2 text-xs text-muted-foreground">
          Completed paid activations and extensions · credits used · pack purchases
        </p>
        {d.partners.map((p, i) => (
          <Link
            key={p.id}
            href={"/resellers/" + p.id}
            className="flex flex-wrap justify-between gap-2 border-b py-2 hover:underline"
          >
            <span>
              {i + 1}. {p.name || p.id}
            </span>
            <span>
              {p.sold} sales · {p.used} credits · {gb(p.spend)}
            </span>
          </Link>
        ))}
        {!d.partners.length && "No reseller activity in this period."}
      </Panel>
    </div>
  );
}
