import { useState } from "react";
import { Link, useParams, useSearch, useLocation } from "wouter";
import { AdminShell } from "@/components/admin/shell";
import { PageHeader, Panel, ErrorState, Bar } from "@/components/admin/bits";
import { Metrics } from "@/components/admin/sales";
import { Button } from "@/components/ui/button";
import { field, gb, useDesk, useSave } from "@/lib/desk";
import { formatDateTime as stamp } from "@/lib/format";

type Person = {
  id: string;
  name: string;
  role: string;
  orders: number;
  tickets: number;
  paid: number;
  last: number;
  blocked: boolean;
};
type Profile = {
  person: Person;
  note: string;
  orders: {
    id: string;
    at: number;
    plan: string;
    status: string;
    amount: number;
    network: string;
    txid: string;
    expiry: number;
  }[];
  tickets: { id: string; topic: string; status: string; at: number }[];
  managed: { id: string; reference: string; kind: string; expiry: number }[];
  messages: { source: string; body: string; at: number }[];
};
const row = "flex flex-wrap justify-between gap-2 border-b py-3 text-sm [overflow-wrap:anywhere]";
function Directory({ query }: { query: string }) {
  const [page, setPage] = useState(0),
    [, go] = useLocation();
  const q = useDesk<{ items: Person[]; total: number }>("customers", { q: query, page });
  return (
    <>
      <PageHeader
        title="Customers"
        description="Find contacts, orders, transactions, support tickets and reseller accounts."
      />
      <Panel>
        <form
          className="mb-3 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            go(
              "/customers?q=" + encodeURIComponent(String(new FormData(e.currentTarget).get("query")).trim()),
            );
          }}
        >
          <input
            className={field + " flex-1"}
            type="search"
            name="query"
            placeholder="Telegram ID, username or reference"
            aria-label="Find customer"
            defaultValue={query}
            maxLength={100}
          />
          <Button>Search</Button>
        </form>
        {query && (
          <Link className="text-sm underline" href={"/orders?q=" + encodeURIComponent(query)}>
            Search orders including unlinked checkouts
          </Link>
        )}
        {q.isError ? (
          <ErrorState message={q.error.message} onRetry={() => q.refetch()} />
        ) : !q.data ? (
          <Bar className="h-20" />
        ) : (
          <>
            {q.data.items.map((p) => (
              <Link className={row + " hover:bg-muted"} key={p.id} href={"/customers/" + p.id}>
                <div>
                  <b>{p.name ? "@" + p.name : p.id}</b> {p.name && p.id}
                  <p className="text-xs text-muted-foreground">
                    {p.role}
                    {p.blocked && " · Blocked"} · {stamp(p.last)}
                  </p>
                </div>
                <div className="text-right">
                  {gb(p.paid)}
                  <p className="text-xs text-muted-foreground">
                    {p.orders} orders · {p.tickets} tickets
                  </p>
                </div>
              </Link>
            ))}
            <div className="mt-4 flex items-center justify-between text-sm">
              <Button size="sm" variant="outline" disabled={!page} onClick={() => setPage(page - 1)}>
                Previous
              </Button>
              {q.data.total} results
              <Button
                size="sm"
                variant="outline"
                disabled={(page + 1) * 30 >= q.data.total}
                onClick={() => setPage(page + 1)}
              >
                Next
              </Button>
            </div>
          </>
        )}
      </Panel>
    </>
  );
}

function Details({ id }: { id: string }) {
  const q = useDesk<Profile>("profile", { id }),
    save = useSave("note", "Private note saved");
  const d = q.data;
  if (q.isError) return <ErrorState message={q.error.message} onRetry={() => q.refetch()} />;
  if (!d) return <Bar className="h-20" />;
  const p = d.person;
  return (
    <>
      <PageHeader
        eyebrow={<Link href="/customers">← Customers</Link>}
        title={p.name ? "@" + p.name : p.id}
        description={p.role + " · " + id + (p.blocked ? " · Blocked" : "")}
        actions={
          p.role.startsWith("Reseller") && (
            <Link className="underline" href={"/resellers/" + p.id}>
              Manage reseller
            </Link>
          )
        }
      />
      <div className="space-y-4">
        <Metrics
          items={[
            ["Lifetime sales", gb(p.paid)],
            ["Orders", p.orders],
            ["Tickets", p.tickets],
            ["Managed accounts", d.managed.length],
          ]}
        />
        <Panel title="Private owner note">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate({ id, note: new FormData(e.currentTarget).get("note") });
            }}
          >
            <textarea
              className={field + " h-20 w-full py-2"}
              name="note"
              maxLength={900}
              defaultValue={d.note}
              aria-label="Private owner note"
            />
            <Button disabled={save.isPending} size="sm">
              Save note
            </Button>
          </form>
        </Panel>
        <Panel title="Subscriptions and payments">
          {!d.orders.length && "No orders."}
          {d.orders.map((o) => (
            <Link className={row + " hover:bg-muted"} key={o.id} href={"/orders/" + o.id}>
              <div>
                <b>{o.plan}</b> · {stamp(o.at)}
                <p className="text-xs text-muted-foreground">
                  {o.id} {o.network} {o.txid}
                </p>
              </div>
              <span>
                {o.status} · {gb(o.amount)} {!!o.expiry && " · Expiry " + stamp(o.expiry)}
              </span>
            </Link>
          ))}
          {d.managed.map((m) => (
            <div key={m.id} className={row}>
              {m.reference} · {m.kind} · {stamp(m.expiry)}
            </div>
          ))}
        </Panel>
        <Panel title="Support tickets">
          {!d.tickets.length && "No tickets."}
          {d.tickets.map((t) => (
            <Link
              className={row + " hover:underline"}
              key={t.id}
              href={"/tickets?ticket=" + encodeURIComponent(t.id)}
            >
              {t.topic} · {t.status} · {stamp(t.at)}
            </Link>
          ))}
        </Panel>
        <Panel title="Recent support messages and broadcasts">
          {!d.messages.length && "No messages."}
          {d.messages.map((m, i) => (
            <div key={i} className="border-b py-3 text-sm">
              <p className="text-xs text-muted-foreground">
                {m.source} · {stamp(m.at)}
              </p>
              <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{m.body}</p>
            </div>
          ))}
        </Panel>
      </div>
    </>
  );
}
export default function Customers() {
  const { id } = useParams<{ id?: string }>(),
    query = new URLSearchParams(useSearch()).get("q") || "";
  return (
    <AdminShell>{id ? <Details key={id} id={id} /> : <Directory key={query} query={query} />}</AdminShell>
  );
}
