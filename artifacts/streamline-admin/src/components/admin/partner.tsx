import { useState } from "react";
import { Link } from "wouter";
import { Panel, ErrorState, Bar } from "./bits";
import { Metrics } from "./sales";
import { Button } from "@/components/ui/button";
import { gb, field, useDesk, useSave } from "@/lib/desk";

type PartnerData = {
  statement: { opening: number; closing: number; sales: number; used: number; bought: number; spend: number };
  packs: { id: string; price_pence: number; credits: number }[];
  terms: { discount?: number; prices?: Record<string, number> };
};
export function Partner({ id }: { id: string }) {
  const [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const q = useDesk<PartnerData>("partner", { id, month }),
    save = useSave("terms", "Pack pricing saved");
  const d = q.data,
    s = d?.statement;
  return (
    <Panel
      title="Monthly statement"
      aside={
        <Link href={"/customers/" + id} className="text-sm underline">
          Customer profile
        </Link>
      }
    >
      <input
        type="month"
        className={field + " mb-3"}
        aria-label="Statement month UTC"
        value={month}
        onChange={(e) => {
          if (e.target.value) setMonth(e.target.value);
        }}
      />
      {q.isError ? (
        <ErrorState message={q.error.message} onRetry={() => q.refetch()} />
      ) : !s || !d ? (
        <Bar className="h-20" />
      ) : (
        <>
          <Metrics
            items={[
              ["Sales", s.sales],
              ["Credits used", s.used],
              ["Credits bought", s.bought],
              ["Pack spend", gb(s.spend)],
            ]}
          />
          <p className="mt-2 text-sm">
            Opening balance {s.opening} credits · Closing balance {s.closing} credits · UTC
          </p>
          <details className="mt-4">
            <summary className="cursor-pointer text-sm font-medium">Custom credit pack prices</summary>
            <form
              key={id}
              className="mt-3 space-y-3 text-sm"
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                const prices = Object.fromEntries(
                  d.packs
                    .filter((p) => f.get("pack" + p.id))
                    .map((p) => [p.id, Math.round(Number(f.get("pack" + p.id)) * 100)]),
                );
                save.mutate({ id, prices, discount: Number(f.get("discount")), reason: f.get("reason") });
              }}
            >
              <p className="text-xs text-muted-foreground">
                Blank prices use the standard pack price. The discount applies to all prices, including custom
                ones. Minimum £1. Only new invoices change.
              </p>
              <div className="grid gap-3 sm:grid-cols-3">
                {d.packs.map((p) => (
                  <label key={p.id}>
                    {p.credits} credits (£)
                    <input
                      type="number"
                      step="0.01"
                      min="1"
                      max="1000000"
                      name={"pack" + p.id}
                      className={field + " block w-full"}
                      placeholder={gb(p.price_pence)}
                      defaultValue={d.terms.prices?.[p.id] ? Number(d.terms.prices[p.id]) / 100 : ""}
                    />
                  </label>
                ))}
                <label>
                  Discount (%)
                  <input
                    type="number"
                    min="0"
                    max="90"
                    name="discount"
                    className={field + " block w-full"}
                    defaultValue={d.terms.discount || 0}
                    required
                  />
                </label>
              </div>
              <input
                className={field + " w-full"}
                name="reason"
                placeholder="Reason for this price change"
                aria-label="Reason"
                minLength={3}
                maxLength={300}
                required
              />
              <Button disabled={save.isPending} size="sm">
                Save pricing
              </Button>
            </form>
          </details>
        </>
      )}
    </Panel>
  );
}
