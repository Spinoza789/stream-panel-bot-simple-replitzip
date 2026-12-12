import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";

export async function desk<T>(action: string, data: object = {}): Promise<T> {
  const path =
    action === "sessions"
      ? "/api/auth/sessions"
      : action === "test"
        ? "/api/admin/notifications/test"
        : "/api/admin/desk/" + action;
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Could not complete the request.");
  return result;
}
export function useDesk<T>(action: string, data: object = {}, interval = false) {
  return useQuery({
    queryKey: ["desk", action, data],
    queryFn: () => desk<T>(action, data),
    refetchInterval: interval ? 60000 : false,
    staleTime: 15000,
  });
}
export function useSave(action: string, success = "Saved") {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: (data: object) => desk(action, data),
    retry: false,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["desk"] });
      toast({ title: success });
    },
    onError: (e: Error) => toast({ title: e.message, variant: "destructive" }),
  });
}
export type Options = {
  days: number[];
  reward: number;
  low: number;
  follow: boolean;
  alerts: boolean;
  followText: string;
  winText: string;
};
export type Config = {
  settings: Partial<Options>;
  referrals: number;
  ownerTest: boolean;
  offers: {
    code: string;
    kind: string;
    value: number;
    used: number;
    limit: number;
    until: number;
    enabled: boolean;
  }[];
  templates: { name: string; body: string }[];
};
export const gb = (pence: number) =>
  new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" }).format(pence / 100);
export const field = "h-9 min-w-0 rounded-lg border border-input bg-background px-2 text-sm";
