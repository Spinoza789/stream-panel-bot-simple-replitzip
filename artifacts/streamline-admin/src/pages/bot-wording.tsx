import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bold, Copy, Italic, MessageSquareText, Plus, RotateCcw, Search, Send, Trash2, Underline } from "lucide-react";
import { AdminShell } from "@/components/admin/shell";
import { useAdminReady } from "@/components/admin/access";
import { Bar, EmptyState, ErrorState, PageHeader, Panel } from "@/components/admin/bits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { errorMessage } from "@/lib/format";
import { usePageMeta } from "@/lib/meta";
import { cn } from "@/lib/utils";

type Piece = { id: string; area: string; original: string; text: string; placeholders: string[]; tags: string[] };
type Listing = { areas: string[]; pieces: Piece[]; unused: { id: string; original: string; text: string }[]; changed: number };
type FireApp = { name: string; codes: string[] };
type LinkApp = { name: string; url: string };
type Guide = { firestick: { apps: FireApp[]; note: string }; apple: { site: string; urlCode: string }; android: { apps: LinkApp[] }; changed: boolean; message: string; own: string; automatic: string };

const WORDING = ["bot-wording"], GUIDE = ["bot-app-guide"];
const PAGE = 40;

async function ask<T>(path: string, body?: unknown): Promise<T> {
  const answer = await fetch(`/api/admin/${path}`, {
    method: body === undefined ? "GET" : "POST", credentials: "include",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const said = await answer.json().catch(() => null) as (T & { error?: string }) | null;
  if (!answer.ok || !said) throw new Error(said?.error || "The server did not answer. Try again.");
  return said;
}

const escaped = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const MARKS: Record<string, string> = { B: "b", STRONG: "b", I: "i", EM: "i", U: "u", INS: "u", CODE: "code" };

/** What is in the editor, as the message Telegram is sent: bold, italic, underline and tap-to-copy only, everything else as plain words. */
function telegram(node: Node): string {
  let out = "";
  node.childNodes.forEach((child) => {
    if (child.nodeType === Node.TEXT_NODE) { out += escaped(child.textContent ?? ""); return; }
    if (!(child instanceof HTMLElement)) return;
    if (child.tagName === "BR") { out += "\n"; return; }
    const mark = MARKS[child.tagName];
    const inner = mark === "code" ? escaped(child.textContent ?? "") : telegram(child);
    if (child.tagName === "DIV" || child.tagName === "P") { out += (out && !out.endsWith("\n") ? "\n" : "") + inner; return; }
    out += mark && inner.trim() ? `<${mark}>${inner}</${mark}>` : inner;
  });
  return out;
}
/** A message from the server made safe to show: read as a page, then written out again with only the marks above. */
function shown(html: string): string {
  const holder = document.createElement("template");
  holder.innerHTML = html;
  return telegram(holder.content).replace(/\n+$/, "");
}
const MARKED = "[&_b]:font-bold [&_strong]:font-bold [&_code]:rounded [&_code]:bg-primary/10 [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.92em] [&_code]:text-primary";

/** The message, written the way it will look: no tags to type. `version` changes when the message is replaced from outside. */
function MessageEditor({ html, version, onChange }: { html: string; version: number; onChange: (html: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (box.current) box.current.innerHTML = shown(html); }, [version]); // eslint-disable-line react-hooks/exhaustive-deps
  const changed = () => { if (box.current) onChange(telegram(box.current).replace(/\n+$/, "")); };
  const mark = (command: "bold" | "italic" | "underline") => { box.current?.focus(); document.execCommand("styleWithCSS", false, "false"); document.execCommand(command); changed(); };
  const code = () => {
    const el = box.current, picked = window.getSelection();
    if (!el || !picked || !picked.rangeCount) return;
    const range = picked.getRangeAt(0);
    if (!el.contains(range.commonAncestorContainer)) return;
    const at = range.commonAncestorContainer;
    const inside = (at instanceof HTMLElement ? at : at.parentElement)?.closest("code");
    if (inside && el.contains(inside)) inside.replaceWith(document.createTextNode(inside.textContent ?? ""));
    else if (!range.collapsed) {
      const made = document.createElement("code");
      made.textContent = range.toString();
      range.deleteContents(); range.insertNode(made);
      picked.removeAllRanges(); const after = document.createRange(); after.setStartAfter(made); after.collapse(true); picked.addRange(after);
    } else return;
    changed();
  };
  const tool = "inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs font-medium hover:bg-muted";
  return (
    <div className="rounded-lg border border-border">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border p-1.5" onMouseDown={(e) => e.preventDefault()}>
        <button type="button" className={tool} onClick={() => mark("bold")} title="Bold" data-testid="tool-bold"><Bold className="h-3.5 w-3.5" /> Bold</button>
        <button type="button" className={tool} onClick={() => mark("italic")} title="Italic" aria-label="Italic"><Italic className="h-3.5 w-3.5" /></button>
        <button type="button" className={tool} onClick={() => mark("underline")} title="Underline" aria-label="Underline"><Underline className="h-3.5 w-3.5" /></button>
        <button type="button" className={tool} onClick={code} title="The customer taps it and it is copied" data-testid="tool-code"><Copy className="h-3.5 w-3.5" /> Tap-to-copy code</button>
      </div>
      <div ref={box} contentEditable suppressContentEditableWarning role="textbox" aria-multiline aria-label="The message sent with every login" data-testid="input-guide-message"
        className={cn("max-h-[26rem] min-h-[14rem] overflow-auto whitespace-pre-wrap break-words p-3 text-sm leading-relaxed outline-none focus:ring-2 focus:ring-ring", MARKED)}
        onInput={changed}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); document.execCommand("insertLineBreak"); changed(); } }}
        onPaste={(e) => { e.preventDefault(); document.execCommand("insertText", false, e.clipboardData.getData("text/plain")); changed(); }} />
    </div>
  );
}

function AppsPanel() {
  const ready = useAdminReady();
  const qc = useQueryClient();
  const { toast } = useToast();
  const guide = useQuery({ queryKey: GUIDE, queryFn: () => ask<Guide>("app-guide"), enabled: ready });
  const [draft, setDraft] = useState<Guide | null>(null);
  const [codes, setCodes] = useState<string[]>([]);   // each Fire Stick app's codes as typed: "123, 456"
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [message, setMessage] = useState("");          // the whole message, as it is being written
  const [version, setVersion] = useState(0);           // goes up when the editor is to be filled again
  const [testing, setTesting] = useState(false);
  const [writing, setWriting] = useState(false);
  const [messageBusy, setMessageBusy] = useState(false);
  const [messageProblem, setMessageProblem] = useState("");
  const take = (g: Guide) => { setDraft(g); setCodes(g.firestick.apps.map((app) => app.codes.join(", "))); setDirty(false); setProblem(""); };
  useEffect(() => { if (guide.data && !dirty) take(guide.data); }, [guide.data]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (guide.data && !writing) { setMessage(guide.data.own || guide.data.automatic); setVersion((old) => old + 1); } }, [guide.data, writing]);
  if (guide.isError) return <Panel title="Apps, codes and links"><ErrorState message={errorMessage(guide.error)} onRetry={() => guide.refetch()} /></Panel>;
  if (!draft) return <Panel title="Apps, codes and links"><Bar className="h-40" /></Panel>;

  const change = (next: Guide) => { setDraft(next); setDirty(true); };
  const fire = (apps: FireApp[]) => change({ ...draft, firestick: { ...draft.firestick, apps } });
  const android = (apps: LinkApp[]) => change({ ...draft, android: { apps } });
  const send = async (body: unknown, done: string) => {
    setBusy(true); setProblem("");
    try { const saved = await ask<Guide>("app-guide", body); qc.setQueryData(GUIDE, saved); take(saved); toast({ title: done, description: "The bot uses it within half a minute." }); }
    catch (error) { setProblem(errorMessage(error)); }
    finally { setBusy(false); }
  };
  const save = () => send({
    firestick: { apps: draft.firestick.apps.map((app, i) => ({ name: app.name, codes: (codes[i] ?? "").split(/[\s,•]+/).filter(Boolean) })), note: draft.firestick.note },
    apple: draft.apple, android: draft.android,
  }, "Apps and codes saved");
  const sendMessage = async (value: string, done: string) => {
    setMessageBusy(true); setMessageProblem("");
    try { const saved = await ask<Guide>("app-guide", { message: value }); qc.setQueryData(GUIDE, saved); if (!dirty) take(saved); else setDraft({ ...draft, own: saved.own, automatic: saved.automatic, message: saved.message }); setWriting(false); toast({ title: done, description: "The bot uses it within half a minute." }); }
    catch (error) { setMessageProblem(errorMessage(error)); }
    finally { setMessageBusy(false); }
  };
  const test = async () => {
    setTesting(true); setMessageProblem("");
    try { await ask<{ sent: boolean }>("app-guide/test", { message }); toast({ title: "Test sent", description: "Look in your Telegram chat with the bot. Nothing was saved." }); }
    catch (error) { setMessageProblem(errorMessage(error)); }
    finally { setTesting(false); }
  };
  const heading = "text-xs font-semibold uppercase tracking-wide text-muted-foreground";

  return (
    <Panel title="Apps, codes and links" aside={<span className="text-xs text-muted-foreground">{draft.changed ? "Your own list" : "The built-in list"}</span>}>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
        <div className="space-y-5 text-sm">
          <p className="text-xs text-muted-foreground">Sent with every trial and subscription login, shown under How to watch in the bot, and on the public install page. Any one code is enough for a customer, so list the best one first.</p>
          <section className="space-y-2">
            <h3 className={heading}>Fire Stick: Downloader codes</h3>
            {draft.firestick.apps.map((app, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2" data-testid={`fire-app-${i}`}>
                <Input value={app.name} maxLength={40} onChange={(e) => fire(draft.firestick.apps.map((each, n) => (n === i ? { ...each, name: e.target.value } : each)))} placeholder="App name" className="h-9 w-40" aria-label={`Fire Stick app ${i + 1} name`} />
                <Input value={codes[i] ?? ""} onChange={(e) => { setCodes(codes.map((each, n) => (n === i ? e.target.value : each))); setDirty(true); }} placeholder="Codes, separated by commas" className="h-9 min-w-[12rem] flex-1 font-mono" aria-label={`Fire Stick app ${i + 1} codes`} data-testid={`input-fire-codes-${i}`} />
                <Button type="button" size="icon" variant="ghost" className="h-8 w-8 shrink-0 text-destructive" disabled={draft.firestick.apps.length <= 1} onClick={() => { fire(draft.firestick.apps.filter((_, n) => n !== i)); setCodes(codes.filter((_, n) => n !== i)); }} aria-label="Remove app"><Trash2 className="h-4 w-4" /></Button>
              </div>
            ))}
            <Button type="button" size="sm" variant="outline" disabled={draft.firestick.apps.length >= 12} onClick={() => { fire([...draft.firestick.apps, { name: "", codes: [] }]); setCodes([...codes, ""]); }} data-testid="button-fire-add"><Plus className="mr-1 h-4 w-4" />Add app</Button>
            <Input value={draft.firestick.note} maxLength={300} onChange={(e) => change({ ...draft, firestick: { ...draft.firestick, note: e.target.value } })} placeholder="Note under the codes (optional)" className="h-9" aria-label="Note under the codes" />
          </section>
          <section className="space-y-2">
            <h3 className={heading}>iPhone, iPad and Apple TV</h3>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2 text-xs text-muted-foreground">App page<Input value={draft.apple.site} maxLength={100} onChange={(e) => change({ ...draft, apple: { ...draft.apple, site: e.target.value } })} className="h-9 w-56" data-testid="input-apple-site" /></label>
              <label className="flex items-center gap-2 text-xs text-muted-foreground">URL code<Input value={draft.apple.urlCode} maxLength={20} onChange={(e) => change({ ...draft, apple: { ...draft.apple, urlCode: e.target.value } })} className="h-9 w-40 font-mono" data-testid="input-apple-code" /></label>
            </div>
          </section>
          <section className="space-y-2">
            <h3 className={heading}>Android: download links</h3>
            {draft.android.apps.map((app, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2" data-testid={`android-app-${i}`}>
                <Input value={app.name} maxLength={40} onChange={(e) => android(draft.android.apps.map((each, n) => (n === i ? { ...each, name: e.target.value } : each)))} placeholder="App name" className="h-9 w-40" aria-label={`Android app ${i + 1} name`} />
                <Input value={app.url} maxLength={200} onChange={(e) => android(draft.android.apps.map((each, n) => (n === i ? { ...each, url: e.target.value } : each)))} placeholder="https://…" className="h-9 min-w-[12rem] flex-1 font-mono" aria-label={`Android app ${i + 1} link`} />
                <Button type="button" size="icon" variant="ghost" className="h-8 w-8 shrink-0 text-destructive" disabled={draft.android.apps.length <= 1} onClick={() => android(draft.android.apps.filter((_, n) => n !== i))} aria-label="Remove app"><Trash2 className="h-4 w-4" /></Button>
              </div>
            ))}
            <Button type="button" size="sm" variant="outline" disabled={draft.android.apps.length >= 12} onClick={() => android([...draft.android.apps, { name: "", url: "" }])} data-testid="button-android-add"><Plus className="mr-1 h-4 w-4" />Add app</Button>
          </section>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={!dirty || busy} onClick={save} data-testid="button-guide-save">{busy ? "Saving…" : "Save apps and codes"}</Button>
            {dirty && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => guide.data && take(guide.data)}>Discard changes</Button>}
            {draft.changed && !dirty && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { if (window.confirm("Go back to the built-in apps, codes and links? Your own list is removed.")) void send({ reset: true }, "Back to the built-in list"); }} data-testid="button-guide-reset"><RotateCcw className="mr-1 h-3.5 w-3.5" />Use the built-in list</Button>}
          </div>
          {problem && <p className="text-xs text-destructive" role="alert">{problem}</p>}
        </div>
        <div className="space-y-2 text-sm">
          <h3 className={heading}>The message sent with every login</h3>
          <p className="text-xs text-muted-foreground">{draft.own ? "This is your own message. The lists on the left no longer change it; they still fill How to watch in the bot and the install page." : "Made from the lists on the left. Type here to write the whole message yourself."}</p>
          <MessageEditor html={message} version={version} onChange={(html) => { setMessage(html); setWriting(true); }} />
          <p className="text-[11px] text-muted-foreground">Type the message as you want it read. To make words bold, or a code the customer can tap to copy, select them and press the button. <span className={cn("tabular-nums", message.length > 3000 && "text-destructive")}>{message.length} / 3000</span></p>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={!writing || messageBusy || !message.trim() || message.length > 3000} onClick={() => void sendMessage(message, "Message saved")} data-testid="button-message-save">{messageBusy ? "Saving…" : "Save message"}</Button>
            <Button type="button" size="sm" variant="outline" disabled={testing || !message.trim() || message.length > 3000} onClick={() => void test()} data-testid="button-message-test"><Send className="mr-1 h-3.5 w-3.5" />{testing ? "Sending…" : "Send me a test"}</Button>
            {writing && <Button type="button" size="sm" variant="ghost" disabled={messageBusy} onClick={() => { setWriting(false); setMessageProblem(""); }}>Discard changes</Button>}
            {draft.own && !writing && <Button type="button" size="sm" variant="ghost" disabled={messageBusy} onClick={() => { if (window.confirm("Go back to the message made from the lists? Your own message is removed.")) void sendMessage("", "Back to the automatic message"); }} data-testid="button-message-reset"><RotateCcw className="mr-1 h-3.5 w-3.5" />Use the automatic message</Button>}
          </div>
          {messageProblem && <p className="text-xs text-destructive" role="alert" data-testid="text-message-problem">{messageProblem}</p>}
          <h3 className={cn(heading, "pt-2")}>Preview: how the customer sees it</h3>
          <div className="rounded-xl bg-[#0e1621] p-3" data-testid="preview-guide-message">
            <div className="max-h-[24rem] overflow-auto rounded-2xl rounded-bl-sm bg-[#182533] p-3 text-[13px] leading-relaxed text-[#f5f5f5]">
              <div className="mb-2 rounded-md border-l-[3px] border-[#6ab3f3] bg-[#6ab3f3]/10 px-2.5 py-1.5"><u>24 Hour Trial</u><br /><br /><b>Username: example-user</b><br /><b>Password: example-pass</b></div>
              <div className="whitespace-pre-wrap break-words [&_b]:font-bold [&_code]:font-mono [&_code]:text-[#6ab3f3]" data-testid="text-guide-message" dangerouslySetInnerHTML={{ __html: shown(writing ? message : draft.message) }} />
            </div>
          </div>
          <p className="text-[11px] text-muted-foreground">The login above is an example. "Send me a test" sends exactly this to your own Telegram, saved or not.</p>
        </div>
      </div>
    </Panel>
  );
}

function PieceRow({ piece, onSaved }: { piece: Piece; onSaved: (listing: Listing) => void }) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(piece.text || piece.original);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  useEffect(() => { if (!open) setText(piece.text || piece.original); }, [piece.text, piece.original, open]);
  const send = async (value: string, done: string) => {
    setBusy(true); setProblem("");
    try { onSaved(await ask<Listing>("wording", { id: piece.id, text: value })); setOpen(false); toast({ title: done, description: "The bot uses it within half a minute." }); }
    catch (error) { setProblem(errorMessage(error)); }
    finally { setBusy(false); }
  };
  const rules = [...piece.placeholders, ...piece.tags];
  return (
    <li className="px-4 py-3" data-testid={`piece-${piece.id}`}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className={cn("whitespace-pre-wrap break-words text-sm", piece.text && "text-muted-foreground line-through decoration-muted-foreground/40")}>{piece.original}</p>
          {piece.text && !open && <p className="mt-1 whitespace-pre-wrap break-words text-sm font-medium" data-testid={`piece-own-${piece.id}`}>{piece.text}</p>}
          <p className="mt-1 text-[11px] text-muted-foreground">{piece.area}{piece.text ? " · changed" : ""}</p>
        </div>
        {!open && <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)} data-testid={`button-edit-${piece.id}`}>Edit</Button>}
      </div>
      {open && (
        <div className="mt-2 space-y-2">
          <Textarea value={text} maxLength={2000} rows={Math.min(12, Math.max(2, text.split("\n").length + 1))} onChange={(e) => setText(e.target.value)} aria-label="Your wording" data-testid={`input-piece-${piece.id}`} />
          {rules.length > 0 && <p className="text-[11px] text-muted-foreground">Keep these exactly as they are, in this order: {rules.map((each, i) => <code key={i} className="mx-0.5 rounded bg-muted px-1 py-0.5">{each}</code>)}{piece.placeholders.length > 0 ? " The bot fills the % ones in (a name, a number, a date)." : ""}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={busy || !text.trim() || text.trim() === (piece.text || piece.original)} onClick={() => void send(text, "Wording saved")} data-testid={`button-save-${piece.id}`}>{busy ? "Saving…" : "Save"}</Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setOpen(false); setProblem(""); }}>Cancel</Button>
            {piece.text && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void send("", "Back to the original wording")} data-testid={`button-reset-${piece.id}`}><RotateCcw className="mr-1 h-3.5 w-3.5" />Use the original</Button>}
          </div>
          {problem && <p className="text-xs text-destructive" role="alert">{problem}</p>}
        </div>
      )}
    </li>
  );
}

function WordingPanel() {
  const ready = useAdminReady();
  const qc = useQueryClient();
  const { toast } = useToast();
  const list = useQuery({ queryKey: WORDING, queryFn: () => ask<Listing>("wording"), enabled: ready });
  const [area, setArea] = useState("");
  const [find, setFind] = useState("");
  const [own, setOwn] = useState(false);
  const [shown, setShown] = useState(PAGE);
  useEffect(() => { setShown(PAGE); }, [area, find, own]);
  const matches = useMemo(() => {
    const q = find.trim().toLowerCase();
    return (list.data?.pieces ?? []).filter((piece) => (!area || piece.area === area) && (!own || piece.text) && (!q || piece.original.toLowerCase().includes(q) || piece.text.toLowerCase().includes(q)));
  }, [list.data, area, find, own]);
  const saved = (listing: Listing) => { qc.setQueryData(WORDING, listing); void qc.invalidateQueries({ queryKey: GUIDE }); };   // the message shown above is reworded too
  const drop = async (id: string) => {
    try { saved(await ask<Listing>("wording", { id, text: "" })); } catch (error) { toast({ title: "Could not remove it", description: errorMessage(error), variant: "destructive" }); }
  };
  const chip = (on: boolean) => cn("rounded-full border px-3 py-1 text-xs font-medium transition-colors", on ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground hover:text-foreground");

  return (
    <Panel flush title={<span className="px-4">Everything the bot says</span>} aside={<span className="pr-4 text-xs text-muted-foreground">{list.data ? `${list.data.changed} changed of ${list.data.pieces.length}` : ""}</span>}>
      {list.isError ? <div className="p-4"><ErrorState message={errorMessage(list.error)} onRetry={() => list.refetch()} /></div> : !list.data ? <div className="p-4"><Bar className="h-40" /></div> : (
        <>
          <div className="space-y-3 border-b border-border px-4 pb-3 text-sm">
            <p className="text-xs text-muted-foreground">Search for words you have seen in the bot, press Edit and type your own. Long messages are made of several pieces, so a message may appear here as more than one entry. Buttons are here too.</p>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input value={find} onChange={(e) => setFind(e.target.value)} placeholder="Search the bot's wording, for example: trial" className="h-9 pl-9" data-testid="input-wording-search" />
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button type="button" className={chip(!area)} onClick={() => setArea("")}>All</button>
              {list.data.areas.map((each) => <button key={each} type="button" className={chip(area === each)} onClick={() => setArea(area === each ? "" : each)}>{each}</button>)}
              <button type="button" className={chip(own)} onClick={() => setOwn(!own)} aria-pressed={own} data-testid="button-wording-own">Only what I changed</button>
            </div>
          </div>
          {matches.length === 0 ? <div className="p-4"><EmptyState icon={<MessageSquareText className="h-5 w-5" />} title={own ? "Nothing changed yet" : "No wording matches"}>{own ? "Everything the bot says is still its original wording." : "Try fewer words, or one word that is in the message."}</EmptyState></div> : (
            <ul className="divide-y divide-border" data-testid="list-wording">
              {matches.slice(0, shown).map((piece) => <PieceRow key={piece.id} piece={piece} onSaved={saved} />)}
            </ul>
          )}
          {matches.length > shown && <div className="border-t border-border p-3 text-center"><Button type="button" size="sm" variant="outline" onClick={() => setShown(shown + PAGE)} data-testid="button-wording-more">Show more ({matches.length - shown} left)</Button></div>}
          {list.data.unused.length > 0 && (
            <div className="border-t border-border px-4 py-3 text-sm" data-testid="wording-unused">
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">No longer used</p>
              <p className="mt-1 text-xs text-muted-foreground">The bot's own wording here was changed in an update, so your version is no longer sent. Find the new wording above and change it again.</p>
              <ul className="mt-2 space-y-2">
                {list.data.unused.map((each) => (
                  <li key={each.id} className="flex items-start gap-3 rounded-lg border border-border p-2">
                    <div className="min-w-0 flex-1"><p className="whitespace-pre-wrap break-words text-xs text-muted-foreground line-through">{each.original}</p><p className="mt-1 whitespace-pre-wrap break-words text-sm">{each.text}</p></div>
                    <Button type="button" size="sm" variant="ghost" className="text-destructive" onClick={() => void drop(each.id)}>Remove</Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </Panel>
  );
}

function BotWording() {
  usePageMeta("Bot wording", "Change what the Telegram bot says, and the apps, codes and links it gives out.");
  return (
    <AdminShell>
      <PageHeader title="Bot wording" description="Change what the Telegram bot says to customers and resellers, and the apps, download codes and links it gives out. Changes reach the bot within half a minute; nothing needs publishing again." />
      <div className="space-y-6">
        <AppsPanel />
        <WordingPanel />
      </div>
    </AdminShell>
  );
}

export default BotWording;
