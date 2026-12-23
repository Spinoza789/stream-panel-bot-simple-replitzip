import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { useOpenStreamTest, type StreamTestOpened, type StreamTestSource } from "@workspace/api-client-react";
import { Loader2 } from "lucide-react";
import { StreamGuide, SKY } from "@/components/admin/stream-guide";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/format";
import { heldLine } from "@/lib/stream-handoff";
import { usePageMeta } from "@/lib/meta";

/** The stream tester's guide on a page of its own, edge to edge. Opens the line handed over, or the saved line. */
export default function StreamTvPage() {
  usePageMeta("TV", "The saved line, full page.");
  const [, navigate] = useLocation();
  const open = useOpenStreamTest();
  const [line, setLine] = useState<{ source: StreamTestSource; opened: StreamTestOpened } | null>(heldLine);

  useEffect(() => {
    if (line) return;
    const source = { saved: true };
    open.mutate({ data: source }, { onSuccess: (opened) => setLine({ source, opened }) });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const back = () => navigate("/stream-tester");
  if (line && line.opened.mode !== "stream") return <StreamGuide source={line.source} opened={line.opened} full onExit={back} />;
  return (
    <div className="grid min-h-[100dvh] place-items-center p-6 text-white" style={{ background: SKY }}>
      {open.isError || line ? (
        <div className="max-w-sm text-center">
          <p className="text-lg font-semibold">No line to show</p>
          <p className="mt-2 text-sm text-white/70">{open.isError ? errorMessage(open.error) : "A single stream link has no guide."} Open a line in the stream player and save it, and it will open here by itself.</p>
          <Button className="mt-4" variant="secondary" onClick={back} data-testid="button-back-tester">Back to the stream player</Button>
        </div>
      ) : <p className="flex items-center gap-2 text-sm text-white/80"><Loader2 className="h-5 w-5 animate-spin" /> Opening your saved line…</p>}
    </div>
  );
}
