import { Router, type IRouter, type Request, type Response } from "express";
import {
  ConfirmTrialRecoveryBody, GetStreamTestCatchupBody, GetStreamTestCatchupResponse, GetStreamTestSimilarBody, GetStreamTestSimilarResponse, GetStreamLibraryResponse, ChangeStreamLibraryBody, ChangeStreamLibraryResponse, ResolveAdminOrderBody, ResolveAdminOrderResponse, AllowAnotherTrialResponse, CloseOrderOffPlatformResponse, ChangeOrderPlanBody, ChangeOrderPlanResponse, ConfirmOrderPaymentBody, ConfirmOrderPaymentResponse, GetTelegramAdminResponse, GetPanelAccountResponse, ListSiteLinesQueryParams, ListSiteLinesResponse, OpenStreamTestBody, OpenStreamTestResponse, GetStreamTestSeriesBody, GetStreamTestSeriesResponse, GetStreamTestEpgBody, GetStreamTestEpgResponse, GetStreamTestMovieBody, GetStreamTestMovieResponse, GetStreamTestShelvesBody, GetStreamTestShelvesResponse, GetSavedStreamLineResponse, SaveStreamLineBody, SaveStreamLineResponse, ForgetSavedStreamLineResponse, ListStreamTestBody, ListStreamTestResponse, ProbeStreamTestBody, ProbeStreamTestResponse, PlayStreamTestBody, PlayStreamTestResponse, SetTelegramAdminBody, SetTelegramAdminResponse, GetAdminAccessResponse, GetAdminOverviewResponse,
  ListAdminOrdersQueryParams, ListAdminOrdersResponse, GetAdminOrderResponse,
  GetAdminStatusResponse, PreviewTrialRecoveryResponse, ConfirmTrialRecoveryResponse,
  ListAdminResellersQueryParams, ListAdminResellersResponse, GetAdminResellerResponse,
  SetAdminResellerStatusBody, AdjustAdminResellerCreditsBody, GetAdminReportsQueryParams, GetAdminReportsResponse,
  GetAdminRateCardResponse, UpdateAdminRateCardBody, GetAdminFaqResponse, UpdateAdminFaqBody,
  ListAdminTicketsQueryParams, ListAdminTicketsResponse, GetAdminTicketResponse, ReplyAdminTicketBody, SetAdminTicketStatusBody,
  SetAdminResellerTrialLimitsBody, ListAdminSubscriptionsQueryParams, ListAdminSubscriptionsResponse,
  AddAdminSubscriptionBody, AddAdminSubscriptionResponse, DeleteAdminSubscriptionBody, DeleteAdminSubscriptionResponse,
  ListAdminActivityLogQueryParams, ListAdminActivityLogResponse, ListAdminCreditLogQueryParams, ListAdminCreditLogResponse,
  CreateAdminResellerBody, OpenAdminTicketBody, ListAdminSubscriptionGroupsQueryParams, ListAdminSubscriptionGroupsResponse,
} from "@workspace/api-zod";
import { authConfigured, sessionActor, ownerState, requireOwner } from "../lib/admin-auth";
import { adminRequest } from "../lib/python-bridge";
import { converterState, relayConverted, relayTracks, relaySubtitles, relayPicture, relayStream } from "../lib/stream-relay";
import {
  GetAdminNotificationsResponse, PreviewAdminNotificationBody, PreviewAdminNotificationResponse,
  SendAdminNotificationBody, SendAdminNotificationResponse, CancelAdminNotificationResponse,
  RequestAdminNotificationImageBody,
  SearchAdminNotificationRecipientsQueryParams, SearchAdminNotificationRecipientsResponse,
} from "@workspace/api-zod";
import { changeTvAppNotes, checkTvApp, listTvApp, requestTvAppUpload, tvAppAnswer, withdrawTvApp } from "../lib/tv-app";
import { requestNotificationUpload, completeNotificationUpload, requireNotificationImage } from "../lib/notification-images";

const router: IRouter = Router();
router.use((_req, res, next) => {
  res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  next();
});
router.get("/access", async (req, res) => {
  try {
    const actor = sessionActor(req);
    const state = actor ? await ownerState(actor) : { claimed: false, matches: false };
    res.json(GetAdminAccessResponse.parse({
      authenticated: req.isAuthenticated(),
      authorized: state.matches,
      ownerConfigured: state.claimed,
      authConfigured: authConfigured(),
      canClaimOwner: false,
    }));
  } catch { res.status(503).json({ error: "Sign-in status is temporarily unavailable." }); }
});
router.use((req, res, next) => {
  if (req.method === "POST") {
    const origin = req.get("origin");
    // Browser requests must be same-origin and JSON; no credentialed wildcard CORS.
    let matches = false;
    try {
      const url = new URL(origin ?? "");
      matches = ["http:", "https:"].includes(url.protocol) && url.host === req.get("host");
    } catch { /* deny */ }
    if (!matches || req.get("sec-fetch-site") === "cross-site" || !req.is("application/json")) {
      res.status(403).json({ error: "A same-origin JSON request is required." }); return;
    }
  }
  next();
});
router.use(requireOwner);

const deskActions = new Set(["customers", "profile", "note", "sales", "partner", "terms", "health", "deliveries", "config", "settings", "template", "offer", "disable", "history"]);
router.post("/desk/:action", async (req, res) => {
  const action = req.params.action;
  if (!deskActions.has(action)) { res.sendStatus(404); return; }
  const upstream = await adminRequest(res.locals.adminActor, "POST", "/api/_admin/desk/" + action, req.body);
  res.status(upstream.status).json(await upstream.json());
});
// The stream tester's player: relays one stream the tester has just opened. The address comes from the
// ticket, which only the tester can issue; the browser never names a target.
router.get("/stream-test/watch/:ticket", async (req, res) => {
  const ticket = req.params.ticket;
  if (!/^[0-9a-f]{32}$/.test(ticket)) { res.sendStatus(404); return; }
  try {
    const found = await adminRequest(res.locals.adminActor, "GET", "/api/_admin/stream-test/ticket/" + ticket);
    const data = await found.json() as { url?: unknown; error?: unknown };
    if (!found.ok || typeof data.url !== "string") {
      res.status(404).json({ error: typeof data.error === "string" ? data.error : "This player link has expired. Press Play again." }); return;
    }
    // ?convert=live|film|sound|dub: the browser cannot decode this one, so it is converted on the way through.
    const convert = req.query.convert;
    const from = typeof req.query.from === "string" && /^\d{1,5}$/.test(req.query.from) ? Number(req.query.from) : 0;
    // ?tracks=1: which sound tracks and subtitles a film has. ?subtitles=<n>: one of them, as text. &audio=<n>: the sound track to play.
    const voice = typeof req.query.audio === "string" && /^\d{1,2}$/.test(req.query.audio) ? Number(req.query.audio) : 0;
    if (req.query.tracks === "1") await relayTracks(data.url, res);
    else if (typeof req.query.subtitles === "string" && /^\d{1,2}$/.test(req.query.subtitles)) await relaySubtitles(data.url, Number(req.query.subtitles), res);
    else if (convert === "live" || convert === "film" || convert === "sound" || convert === "dub") await relayConverted(data.url, convert, res, undefined, from, voice);
    else {
      // ?paced=<seconds>: a recording this long, sent at the speed it plays and not all at once.
      const paced = typeof req.query.paced === "string" && /^\d{1,6}$/.test(req.query.paced) ? Number(req.query.paced) : 0;
      await relayStream(data.url, req, res, undefined, paced);
    }
  } catch {
    if (res.headersSent) res.destroy(); else res.status(502).json({ error: "The stream could not be relayed." });
  }
});
// The TV app: the owner uploads each new version here and the site keeps the log of them.
router.get("/tv-app", tvAppAnswer(req => listTvApp(req)));
router.post("/tv-app/upload", tvAppAnswer(req => requestTvAppUpload(req.body?.size)));
router.post("/tv-app/check", tvAppAnswer(req => checkTvApp(req.body?.uploadId, "", false)));
router.post("/tv-app/publish", tvAppAnswer(req => checkTvApp(req.body?.uploadId, req.body?.notes, true)));
router.post("/tv-app/notes", tvAppAnswer(req => changeTvAppNotes(req.body?.versionCode, req.body?.notes)));
router.post("/tv-app/withdraw", tvAppAnswer(req => withdrawTvApp(req.body?.versionCode)));
// Whether this server can convert streams, and what went wrong the last time it tried.
router.get("/stream-test/converter", async (_req, res) => { res.json(await converterState()); });
// Posters and channel logos for the stream tester. They sit on other people's servers, often over plain http,
// so the gateway fetches them: only pictures, only from public hosts, and only up to a few megabytes.
router.get("/stream-test/picture", async (req, res) => {
  const address = typeof req.query.u === "string" ? req.query.u : "";
  if (!address || address.length > 500) { res.sendStatus(404); return; }
  try { await relayPicture(address, res); }
  catch { if (res.headersSent) res.destroy(); else res.sendStatus(502); }
});
router.post("/notifications/test", async (req, res) => {
  const parsed = SendAdminNotificationBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Preview the message first." }); return; }
  const upstream = await adminRequest(res.locals.adminActor, "POST", "/api/_admin/notifications/test", parsed.data);
  res.status(upstream.status).json(await upstream.json());
});

// What the Telegram bot says, and the apps, codes and links it gives out: the owner's own in place of the code's.
// The bot's side checks every value; here only the shape is checked, and only its own errors are passed on.
const wordingAnswer = (path: string, body: (req: Request) => unknown | null) => async (req: Request, res: Response) => {
  try {
    const sent = req.method === "POST" ? body(req) : undefined;
    if (sent === null) { res.status(400).json({ error: "Nothing was sent to save." }); return; }
    const upstream = await adminRequest(res.locals.adminActor, req.method, "/api/_admin" + path, sent);
    const data: unknown = await upstream.json();
    if (!upstream.ok) {
      const error = data && typeof data === "object" && "error" in data ? (data as { error: unknown }).error : null;
      res.status(upstream.status).json({ error: typeof error === "string" ? error : "Operation unavailable." }); return;
    }
    res.json(data);
  } catch { res.status(503).json({ error: "Authentication or operations are temporarily unavailable." }); }
};
const wordingChange = (req: Request) => {
  const { id, text } = (req.body ?? {}) as { id?: unknown; text?: unknown };
  return typeof id === "string" && /^[a-f0-9]{12}$/.test(id) && typeof text === "string" && text.length <= 4000 ? { id, text } : null;
};
const guideChange = (req: Request) => (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body as unknown : null);
router.get("/wording", wordingAnswer("/wording", () => undefined));
router.post("/wording", wordingAnswer("/wording", wordingChange));
router.get("/app-guide", wordingAnswer("/app-guide", () => undefined));
router.post("/app-guide", wordingAnswer("/app-guide", guideChange));
router.post("/app-guide/test", wordingAnswer("/app-guide/test", guideChange));

// All downstream paths are fixed allowlisted routes; no caller controls a target URL.
router.use(async (req, res) => {
  try {
    let target = "";
    let schema: { parse: (value: unknown) => unknown };
    let body: unknown = undefined;
    let slow = false; // reads the panel before answering
    if (req.method === "GET" && req.path === "/overview") {
      target = "/overview"; schema = GetAdminOverviewResponse;
    } else if (req.method === "GET" && req.path === "/status") {
      target = "/status"; schema = GetAdminStatusResponse;
    } else if (req.method === "GET" && req.path === "/orders") {
      const parsed = ListAdminOrdersQueryParams.safeParse(req.query);
      if (!parsed.success) { res.status(400).json({ error: "Invalid order filters." }); return; }
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(parsed.data)) if (value !== undefined) params.set(key, String(value));
      target = "/orders?" + params.toString(); schema = ListAdminOrdersResponse;
    } else if (req.method === "GET" && /^\/orders\/[a-f0-9]{24}$/.test(req.path)) {
      target = req.path; schema = GetAdminOrderResponse;
    } else if (req.method === "POST" && /^\/orders\/[a-f0-9]{24}\/recovery$/.test(req.path)) {
      if (!req.body || Object.keys(req.body).length) { res.status(400).json({ error: "Invalid preview." }); return; }
      target = req.path; schema = PreviewTrialRecoveryResponse; body = {};
    } else if (req.method === "POST" && /^\/orders\/[a-f0-9]{24}\/confirm-payment$/.test(req.path)) {
      const parsed = ConfirmOrderPaymentBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Paste the transaction ID." }); return; }
      target = req.path; schema = ConfirmOrderPaymentResponse; body = parsed.data; slow = true;
    } else if (req.method === "POST" && /^\/orders\/[a-f0-9]{24}\/plan$/.test(req.path)) {
      const parsed = ChangeOrderPlanBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Choose a plan." }); return; }
      target = req.path; schema = ChangeOrderPlanResponse; body = parsed.data;
    } else if (req.method === "POST" && /^\/orders\/[a-f0-9]{24}\/close$/.test(req.path)) {
      if (!req.body || Object.keys(req.body).length) { res.status(400).json({ error: "Invalid request." }); return; }
      target = req.path; schema = CloseOrderOffPlatformResponse; body = {};
    } else if (req.method === "POST" && /^\/orders\/[a-f0-9]{24}\/resolve$/.test(req.path)) {
      const parsed = ResolveAdminOrderBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Invalid go-ahead request." }); return; }
      target = req.path; schema = ResolveAdminOrderResponse; body = parsed.data; slow = true;
    } else if (req.method === "POST" && /^\/customers\/[1-9][0-9]{0,18}\/trial-grant$/.test(req.path)) {
      if (!req.body || Object.keys(req.body).length) { res.status(400).json({ error: "Invalid request." }); return; }
      target = req.path; schema = AllowAnotherTrialResponse; body = {};
    } else if (req.method === "GET" && req.path === "/lines") {
      const parsed = ListSiteLinesQueryParams.safeParse(req.query);
      if (!parsed.success) { res.status(400).json({ error: "Invalid filter." }); return; }
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(parsed.data)) if (value !== undefined) params.set(key, String(value));
      target = "/lines?" + params.toString(); schema = ListSiteLinesResponse;
    } else if (req.method === "GET" && req.path === "/stream-test/saved") {
      target = req.path; schema = GetSavedStreamLineResponse;
    } else if (req.method === "POST" && req.path === "/stream-test/saved") {
      const parsed = SaveStreamLineBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Invalid stream test request." }); return; }
      target = req.path; schema = SaveStreamLineResponse; body = parsed.data;
    } else if (req.method === "GET" && req.path === "/stream-test/library") {
      target = req.path; schema = GetStreamLibraryResponse;
    } else if (req.method === "POST" && req.path === "/stream-test/library") {
      const parsed = ChangeStreamLibraryBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Invalid request." }); return; }
      target = req.path; schema = ChangeStreamLibraryResponse; body = parsed.data;
    } else if (req.method === "POST" && req.path === "/stream-test/saved/forget") {
      if (!req.body || Object.keys(req.body).length) { res.status(400).json({ error: "Invalid request." }); return; }
      target = req.path; schema = ForgetSavedStreamLineResponse; body = {};
    } else if (req.method === "POST" && req.path === "/stream-test/series") {
      const parsed = GetStreamTestSeriesBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Invalid stream test request." }); return; }
      target = req.path; schema = GetStreamTestSeriesResponse; body = parsed.data; slow = true;
    } else if (req.method === "POST" && req.path === "/stream-test/movie") {
      const parsed = GetStreamTestMovieBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Invalid stream test request." }); return; }
      target = req.path; schema = GetStreamTestMovieResponse; body = parsed.data; slow = true;
    } else if (req.method === "POST" && req.path === "/stream-test/shelves") {
      const parsed = GetStreamTestShelvesBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Invalid stream test request." }); return; }
      target = req.path; schema = GetStreamTestShelvesResponse; body = parsed.data; slow = true;
    } else if (req.method === "POST" && req.path === "/stream-test/catchup") {
      const parsed = GetStreamTestCatchupBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Choose a channel." }); return; }
      target = req.path; schema = GetStreamTestCatchupResponse; body = parsed.data; slow = true;
    } else if (req.method === "POST" && req.path === "/stream-test/similar") {
      const parsed = GetStreamTestSimilarBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Choose a title." }); return; }
      target = req.path; schema = GetStreamTestSimilarResponse; body = parsed.data; slow = true;
    } else if (req.method === "POST" && req.path === "/stream-test/epg") {
      const parsed = GetStreamTestEpgBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Invalid stream test request." }); return; }
      target = req.path; schema = GetStreamTestEpgResponse; body = parsed.data; slow = true;
    } else if (req.method === "POST" && req.path === "/stream-test/open") {
      const parsed = OpenStreamTestBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Paste an M3U or stream link, or enter the server, username and password." }); return; }
      target = req.path; schema = OpenStreamTestResponse; body = parsed.data; slow = true;
    } else if (req.method === "POST" && req.path === "/stream-test/list") {
      const parsed = ListStreamTestBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Invalid search." }); return; }
      target = req.path; schema = ListStreamTestResponse; body = parsed.data; slow = true;
    } else if (req.method === "POST" && req.path === "/stream-test/probe") {
      const parsed = ProbeStreamTestBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Invalid test request." }); return; }
      target = req.path; schema = ProbeStreamTestResponse; body = parsed.data; slow = true;
    } else if (req.method === "POST" && req.path === "/stream-test/play") {
      const parsed = PlayStreamTestBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Invalid play request." }); return; }
      target = req.path; schema = PlayStreamTestResponse; body = parsed.data; slow = true;
    } else if (req.method === "GET" && req.path === "/panel-account") {
      target = req.path; schema = GetPanelAccountResponse;
    } else if (req.method === "GET" && req.path === "/telegram-admin") {
      target = req.path; schema = GetTelegramAdminResponse;
    } else if (req.method === "POST" && req.path === "/telegram-admin") {
      const parsed = SetTelegramAdminBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Enter the numeric Telegram ID, digits only." }); return; }
      target = req.path; schema = SetTelegramAdminResponse; body = parsed.data; slow = true;
    } else if (req.method === "POST" && req.path === "/recovery/confirm") {
      const parsed = ConfirmTrialRecoveryBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Invalid recovery confirmation." }); return; }
      target = req.path; schema = ConfirmTrialRecoveryResponse; body = parsed.data;
    } else if (req.method === "GET" && req.path === "/resellers") {
      const parsed = ListAdminResellersQueryParams.safeParse(req.query);
      if (!parsed.success) { res.status(400).json({ error: "Invalid reseller filters." }); return; }
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(parsed.data)) if (value !== undefined) params.set(key, String(value));
      target = "/resellers?" + params.toString(); schema = ListAdminResellersResponse;
    } else if (req.method === "POST" && req.path === "/resellers") {
      const parsed = CreateAdminResellerBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Enter a numeric Telegram ID, whole starting credits and a reason." }); return; }
      target = "/resellers"; schema = GetAdminResellerResponse; body = parsed.data;
    } else if (req.method === "POST" && req.path === "/tickets") {
      const parsed = OpenAdminTicketBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Enter a numeric Telegram ID, choose a topic and write a message of up to 2000 characters." }); return; }
      target = "/tickets"; schema = GetAdminTicketResponse; body = parsed.data;
    } else if (req.method === "GET" && /^\/resellers\/[1-9][0-9]{0,18}$/.test(req.path)) {
      target = req.path; schema = GetAdminResellerResponse;
    } else if (req.method === "POST" && /^\/resellers\/[1-9][0-9]{0,18}\/status$/.test(req.path)) {
      const parsed = SetAdminResellerStatusBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Choose active or suspended and give a reason." }); return; }
      target = req.path; schema = GetAdminResellerResponse; body = parsed.data;
    } else if (req.method === "POST" && /^\/resellers\/[1-9][0-9]{0,18}\/credits$/.test(req.path)) {
      const parsed = AdjustAdminResellerCreditsBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Enter whole credits, a reason and a request key." }); return; }
      target = req.path; schema = GetAdminResellerResponse; body = parsed.data;
    } else if (req.method === "POST" && /^\/resellers\/[1-9][0-9]{0,18}\/trial-limits$/.test(req.path)) {
      const parsed = SetAdminResellerTrialLimitsBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Each limit is a whole number, -1 for unlimited or empty for the default, with a reason." }); return; }
      target = req.path; schema = GetAdminResellerResponse; body = parsed.data;
    } else if (req.method === "GET" && req.path === "/subscriptions") {
      const parsed = ListAdminSubscriptionsQueryParams.safeParse(req.query);
      if (!parsed.success) { res.status(400).json({ error: "Invalid subscription filters." }); return; }
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(parsed.data)) if (value !== undefined) params.set(key, String(value));
      target = "/subscriptions?" + params.toString(); schema = ListAdminSubscriptionsResponse;
    } else if (req.method === "GET" && req.path === "/subscriptions/groups") {
      const parsed = ListAdminSubscriptionGroupsQueryParams.safeParse(req.query);
      if (!parsed.success) { res.status(400).json({ error: "Invalid subscription filters." }); return; }
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(parsed.data)) if (value !== undefined) params.set(key, String(value));
      target = "/subscriptions/groups?" + params.toString(); schema = ListAdminSubscriptionGroupsResponse;
    } else if (req.method === "POST" && req.path === "/subscriptions") {
      const parsed = AddAdminSubscriptionBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Enter the customer and choose a plan." }); return; }
      target = "/subscriptions"; schema = AddAdminSubscriptionResponse; body = parsed.data;
    } else if (req.method === "POST" && /^\/subscriptions\/(retail|reseller)\/[a-f0-9]{24}\/delete$/.test(req.path)) {
      const parsed = DeleteAdminSubscriptionBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Confirm the deletion and give a reason." }); return; }
      target = req.path; schema = DeleteAdminSubscriptionResponse; body = parsed.data;
    } else if (req.method === "GET" && (req.path === "/logs/activity" || req.path === "/logs/credits")) {
      const activity = req.path === "/logs/activity";
      const parsed = (activity ? ListAdminActivityLogQueryParams : ListAdminCreditLogQueryParams).safeParse(req.query);
      if (!parsed.success) { res.status(400).json({ error: "Invalid log filters." }); return; }
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(parsed.data)) if (value !== undefined) params.set(key, String(value));
      target = req.path + "?" + params.toString(); schema = activity ? ListAdminActivityLogResponse : ListAdminCreditLogResponse;
    } else if (req.method === "GET" && req.path === "/reports") {
      const parsed = GetAdminReportsQueryParams.safeParse(req.query);
      if (!parsed.success) { res.status(400).json({ error: "Invalid report range." }); return; }
      target = "/reports?months=" + String(parsed.data.months ?? 12); schema = GetAdminReportsResponse;
    } else if (req.method === "GET" && req.path === "/tickets") {
      const parsed = ListAdminTicketsQueryParams.safeParse(req.query);
      if (!parsed.success) { res.status(400).json({ error: "Invalid ticket filters." }); return; }
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(parsed.data)) if (value !== undefined) params.set(key, String(value));
      target = "/tickets?" + params.toString(); schema = ListAdminTicketsResponse;
    } else if (req.method === "GET" && /^\/tickets\/T[A-HJ-NP-Z2-9]{6}$/.test(req.path)) {
      target = req.path; schema = GetAdminTicketResponse;
    } else if (req.method === "POST" && /^\/tickets\/T[A-HJ-NP-Z2-9]{6}\/reply$/.test(req.path)) {
      const parsed = ReplyAdminTicketBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Write a reply of up to 2000 characters." }); return; }
      target = req.path; schema = GetAdminTicketResponse; body = parsed.data;
    } else if (req.method === "POST" && /^\/tickets\/T[A-HJ-NP-Z2-9]{6}\/status$/.test(req.path)) {
      const parsed = SetAdminTicketStatusBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Status must be open or closed." }); return; }
      target = req.path; schema = GetAdminTicketResponse; body = parsed.data;
    } else if (req.method === "GET" && req.path === "/faq") {
      target = "/faq"; schema = GetAdminFaqResponse;
    } else if (req.method === "POST" && req.path === "/faq") {
      const parsed = UpdateAdminFaqBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Each FAQ entry needs a question (up to 120 characters) and an answer (up to 1500)." }); return; }
      target = "/faq"; schema = GetAdminFaqResponse; body = parsed.data;
    } else if (req.method === "GET" && req.path === "/notifications") {
      target = req.path; schema = GetAdminNotificationsResponse;
    } else if (req.method === "GET" && req.path === "/notifications/recipients") {
      const parsed = SearchAdminNotificationRecipientsQueryParams.safeParse(req.query);
      if (!parsed.success) { res.status(400).json({ error: "Invalid recipient search." }); return; }
      const params = new URLSearchParams({ q: parsed.data.q || "", page: String(parsed.data.page || 0) });
      if (parsed.data.subscriptionFilter) params.set("subscriptionFilter", parsed.data.subscriptionFilter);
      if (parsed.data.subscriptionGroups) params.set("subscriptionGroups", parsed.data.subscriptionGroups);
      target = req.path + "?" + params; schema = SearchAdminNotificationRecipientsResponse;
    } else if (req.method === "POST" && req.path === "/notifications/images/upload") {
      const parsed = RequestAdminNotificationImageBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Choose a JPEG or PNG up to 8 MB." }); return; }
      res.json(await requestNotificationUpload(res.locals.adminActor)); return;
    } else if (req.method === "POST" && /^\/notifications\/images\/[^/]+\/complete$/.test(req.path)) {
      try { res.json(await completeNotificationUpload(res.locals.adminActor, req.path.split("/")[3])); }
      catch { res.status(400).json({ error: "Image could not be verified. Upload a JPEG or PNG up to 8 MB again." }); }
      return;
    } else if (req.method === "POST" && req.path === "/notifications/preview") {
      const parsed = PreviewAdminNotificationBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Choose an audience and a message up to 20,000 characters." }); return; }
      if (parsed.data.imageId) {
        try { await requireNotificationImage(parsed.data.imageId); }
        catch { res.status(400).json({ error: "Finish uploading the image before previewing." }); return; }
      }
      target = req.path; schema = PreviewAdminNotificationResponse; body = parsed.data;
    } else if (req.method === "POST" && req.path === "/notifications/send") {
      const parsed = SendAdminNotificationBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Preview the announcement first." }); return; }
      target = req.path; schema = SendAdminNotificationResponse; body = parsed.data;
    } else if (req.method === "POST" && /^\/notifications\/[a-f0-9]{16,32}\/cancel$/.test(req.path)) {
      target = req.path; schema = CancelAdminNotificationResponse;
    } else if (req.method === "GET" && req.path === "/ratecard") {
      target = "/ratecard"; schema = GetAdminRateCardResponse;
    } else if (req.method === "POST" && req.path === "/ratecard") {
      const parsed = UpdateAdminRateCardBody.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: "Invalid rate card change." }); return; }
      target = "/ratecard"; schema = GetAdminRateCardResponse; body = parsed.data;
    } else { res.status(404).json({ error: "Admin operation not found." }); return; }
    const upstream = await adminRequest(res.locals.adminActor, req.method, "/api/_admin" + target, body, slow ? 60000 : undefined);
    const data = await upstream.json();
    if (!upstream.ok) {
      // Only our internal safe CheckoutError strings, never raw provider errors.
      const error = data && typeof data === "object" && "error" in data ? data.error : null;
      res.status(upstream.status).json({ error: typeof error === "string" ? error : "Operation unavailable." }); return;
    }
    res.json(schema.parse(data));
  } catch {
    res.status(503).json({ error: "The operations service is unavailable. No automatic retry was submitted." });
  }
});
export default router;
