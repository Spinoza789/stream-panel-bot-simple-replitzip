import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useGetTelegramAdmin, getGetTelegramAdminQueryKey, useSetTelegramAdmin } from "@workspace/api-client-react";
import { useAdminReady } from "@/components/admin/access";
import { Bar, ErrorState, Panel } from "@/components/admin/bits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { errorMessage } from "@/lib/format";

/** The Telegram account that receives tickets and alerts from the bot and may use its admin commands. */
export function TelegramAdminPanel() {
  const ready = useAdminReady();
  const qc = useQueryClient();
  const { toast } = useToast();
  const q = useGetTelegramAdmin({ query: { enabled: ready, queryKey: getGetTelegramAdminQueryKey() } });
  const save = useSetTelegramAdmin();
  const [value, setValue] = useState("");
  const id = value.trim();
  const valid = /^[1-9][0-9]{0,18}$/.test(id);
  const d = q.data;

  const submit = () => {
    if (!valid) return;
    save.mutate({ data: { telegramId: id } }, {
      onSuccess: (r) => {
        qc.setQueryData(getGetTelegramAdminQueryKey(), r);
        setValue("");
        toast({ title: "Telegram admin changed", description: r.message });
      },
    });
  };

  return (
    <Panel title="Telegram admin">
      {q.isError ? <ErrorState message={errorMessage(q.error)} onRetry={() => q.refetch()} /> : !d ? <Bar className="h-20" /> : (
        <div className="space-y-3 text-sm">
          <div className="flex items-center justify-between gap-3">
            <span className="text-muted-foreground">Current admin</span>
            <span className="text-right" data-testid="text-telegram-admin">
              {d.telegramId ? <>{d.username && <span className="font-medium">@{d.username} </span>}<span className="font-mono text-xs">{d.telegramId}</span></> : <span className="text-muted-foreground">Not set</span>}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            This account gets tickets and alerts from the bot and can use its admin commands.
            {d.source === "environment" && " It currently comes from the server configuration; saving here replaces it."}
          </p>
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); submit(); }}>
            <Input value={value} onChange={(e) => setValue(e.target.value)} inputMode="numeric" placeholder="New numeric Telegram ID" aria-label="New numeric Telegram ID" data-testid="input-telegram-admin" />
            <Button type="submit" disabled={!valid || save.isPending} data-testid="button-save-telegram-admin">{save.isPending ? "Checking…" : "Change"}</Button>
          </form>
          <p className="text-xs leading-relaxed text-muted-foreground">
            First open the bot from the new account and press Start. To find its numeric ID, message @userinfobot from that account. The bot sends the new account a confirmation; if it cannot, nothing is changed.
          </p>
          {save.isError && <ErrorState title="Not changed" message={errorMessage(save.error)} />}
        </div>
      )}
    </Panel>
  );
}
