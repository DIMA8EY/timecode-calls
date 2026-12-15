import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import * as store from "./store.js";
import { UserError } from "./errors.js";
import { checkWebhookUrl, managerByCrmId } from "./integrations.js";
import type { User } from "./store.js";

const now = () => Date.now();
const KEY = () => {
  const raw = process.env.INTEGRATION_ENCRYPTION_KEY;
  if (!raw || raw.length < 32) throw new UserError("Подключение CRM пока не настроено на сервере. Напишите в поддержку.");
  return crypto.createHash("sha256").update(raw).digest();
};
function seal(value: string) {
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv("aes-256-gcm", KEY(), iv);
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}
function unseal(value: string) {
  try {
    const [iv, tag, body] = value.split(".");
    const d = crypto.createDecipheriv("aes-256-gcm", KEY(), Buffer.from(iv!, "base64url"));
    d.setAuthTag(Buffer.from(tag!, "base64url"));
    return Buffer.concat([d.update(Buffer.from(body!, "base64url")), d.final()]).toString("utf8");
  } catch { throw new UserError("Не удалось прочитать сохранённые настройки CRM. Переподключите интеграцию."); }
}
function row(companyId: number, source: string) {
  return store.db.prepare("SELECT config,status,last_sync,last_error FROM crm_connections WHERE company_id=? AND source=?")
    .get(companyId, source) as { config: string; status: string; last_sync: number | null; last_error: string | null } | undefined;
}
type BitrixOAuthConfig = {
  kind: "oauth"; portalDomain: string; memberId: string; clientEndpoint: string;
  accessToken: string; refreshToken: string; expiresAt: number; scope: string; applicationId?: number;
};
type BitrixWebhookConfig = { kind: "webhook"; url: string; portalDomain: string };
type BitrixConnectionConfig = BitrixOAuthConfig | BitrixWebhookConfig;
function parseBitrixConfig(raw: string): BitrixConnectionConfig {
  try {
    const parsed = JSON.parse(unseal(raw)) as { kind?: string; portalDomain?: string; accessToken?: string; url?: string };
    if (parsed.kind === "oauth" && typeof parsed.portalDomain === "string" && typeof parsed.accessToken === "string") return parsed as BitrixOAuthConfig;
    if (parsed.kind === "webhook" && typeof parsed.url === "string") return parsed as BitrixWebhookConfig;
  } catch { /* старые подключения содержат зашифрованный URL без JSON-обёртки */ }
  const url = unseal(raw);
  let portalDomain = "";
  try { portalDomain = new URL(url).hostname; } catch { /* старое повреждённое подключение покажем как отключённое */ }
  return { kind: "webhook", url, portalDomain };
}
function bitrixOAuthCredentials() {
  return { clientId: String(process.env.BITRIX24_CLIENT_ID || "").trim(), clientSecret: String(process.env.BITRIX24_CLIENT_SECRET || "").trim() };
}
function cleanBitrixPortal(input: string): string {
  const value = input.trim();
  if (!value || value.length > 255 || /[\r\n/@?#]/.test(value.replace(/^https:\/\//i, ""))) throw new UserError("Введите адрес портала Bitrix24, например company.bitrix24.ru");
  let host = value;
  if (/^https:\/\//i.test(value)) {
    let parsed: URL;
    try { parsed = new URL(value); } catch { throw new UserError("Проверьте адрес портала Bitrix24"); }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || parsed.pathname !== "/" || parsed.search || parsed.hash) throw new UserError("Укажите только HTTPS-адрес портала Bitrix24 без дополнительных путей");
    host = parsed.hostname;
  }
  host = host.toLowerCase().replace(/\.$/, "");
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+bitrix24\.(?:ru|com|de|kz|by|ua|eu|fr|es|it|pl|in|br|jp|cn)$/i.test(host)) throw new UserError("Пока поддерживаются облачные порталы вида company.bitrix24.ru");
  return host;
}
function oauthStateHash(state: string) { return crypto.createHash("sha256").update(state).digest("hex"); }
function tokenEndpoint(query: Record<string, string>, portalDomain: string) {
  const regional = /\.bitrix24\.(?:ru|by|kz)$/i.test(portalDomain);
  const url = new URL(regional ? "https://oauth.bitrix24.tech/oauth/token/" : "https://oauth.bitrix.info/oauth/token/");
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url;
}
async function exchangeBitrixToken(query: Record<string, string>, portalDomain: string) {
  const response = await fetch(tokenEndpoint(query, portalDomain), { method: "GET", headers: { accept: "application/json" }, signal: AbortSignal.timeout(20000) });
  const data = await response.json().catch(() => null) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string; scope?: string; client_endpoint?: string; member_id?: string } | null;
  if (!response.ok || !data?.access_token || !data.refresh_token) throw new UserError("Bitrix24 не завершил авторизацию. Проверьте настройки приложения и попробуйте ещё раз.");
  return data;
}
function saveBitrixOAuth(companyId: number, config: BitrixOAuthConfig) {
  const stamp = now();
  store.db.prepare(`INSERT INTO crm_connections(company_id,source,config,status,created,updated)
    VALUES(?,'bitrix24',?,'connected',?,?) ON CONFLICT(company_id,source) DO UPDATE SET config=excluded.config,status='connected',last_error=NULL,updated=excluded.updated`)
    .run(companyId, seal(JSON.stringify(config)), stamp, stamp);
}
function bitrixTokenHash(token: string) { return crypto.createHash("sha256").update(token).digest("hex"); }
function bitrixPairHash(code: string) { return crypto.createHash("sha256").update(code.trim().toUpperCase()).digest("hex"); }
export function createBitrixPairCode(user: User) {
  if (user.role === "mgr") throw new UserError("Подключение настраивает владелец или РОП");
  if (!store.isEmailVerified(user.id)) throw new UserError("Сначала подтвердите почту кабинета");
  const code = crypto.randomBytes(5).toString("hex").toUpperCase();
  const stamp = now();
  store.db.prepare("DELETE FROM bitrix_pair_codes WHERE expires<=?").run(stamp);
  store.db.prepare("INSERT INTO bitrix_pair_codes(code_hash,company_id,user_id,created,expires) VALUES(?,?,?,?,?)")
    .run(bitrixPairHash(code), user.company_id, user.id, stamp, stamp + 15 * 60 * 1000);
  return { code, expiresAt: stamp + 15 * 60 * 1000 };
}
export async function receiveBitrixInstallation(auth: Record<string, unknown>) {
  const clientId = bitrixOAuthCredentials().clientId;
  const accessToken = String(auth.access_token || "").trim();
  const refreshToken = String(auth.refresh_token || "").trim();
  const applicationToken = String(auth.application_token || "").trim();
  const memberId = String(auth.member_id || "").trim();
  const portalDomain = cleanBitrixPortal(String(auth.domain || ""));
  let endpoint: URL;
  try { endpoint = new URL(String(auth.client_endpoint || "")); }
  catch { throw new UserError("Bitrix24 не передал адрес REST API портала"); }
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.port || endpoint.pathname !== "/rest/" || endpoint.search || endpoint.hash || cleanBitrixPortal(endpoint.hostname) !== portalDomain) throw new UserError("Bitrix24 передал некорректный адрес портала");
  if (!clientId || !accessToken || !refreshToken || !memberId || memberId.length > 200 || applicationToken.length < 16 || applicationToken.length > 200) throw new UserError("Bitrix24 передал неполные данные установки");
  // Verify the token at the fixed authorization server before sending it to the portal.
  const authInfoUrl = new URL("app.info.json", /\.bitrix24\.(?:ru|by|kz)$/i.test(portalDomain) ? "https://oauth.bitrix24.tech/rest/" : "https://oauth.bitrix.info/rest/");
  authInfoUrl.searchParams.set("auth", accessToken);
  const authResponse = await fetch(authInfoUrl, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(20000) });
  const authInfo = await authResponse.json().catch(() => null) as { result?: { client_id?: string; install?: { installed?: boolean; member_id?: string } } } | null;
  if (!authResponse.ok || authInfo?.result?.client_id !== clientId || authInfo.result.install?.installed !== true || authInfo.result.install.member_id !== memberId) throw new UserError("Bitrix24 не подтвердил принадлежность установки порталу");
  // Verify the claimed portal is also the portal that issued the token.
  const appInfoUrl = new URL("app.info.json", endpoint);
  appInfoUrl.searchParams.set("auth", accessToken);
  const response = await fetch(appInfoUrl, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(20000) });
  const info = await response.json().catch(() => null) as { result?: { ID?: number | string; CODE?: string; INSTALLED?: boolean }; error?: string } | null;
  const expectedCode = String(process.env.BITRIX24_APP_CODE || "timecode.app1").trim();
  if (!response.ok || info?.result?.CODE !== expectedCode || info.result.INSTALLED !== true) throw new UserError("Bitrix24 не подтвердил установку приложения Таймкода");
  const localApplicationId = Number(info.result.ID);
  const config: BitrixOAuthConfig = { kind: "oauth", portalDomain, memberId, clientEndpoint: endpoint.toString(), accessToken, refreshToken,
    expiresAt: now() + Math.max(60, Number(auth.expires_in) || 3600) * 1000, scope: String(auth.scope || "").toLowerCase().split(/[ ,]+/).filter(Boolean).join(" "),
    ...(Number.isSafeInteger(localApplicationId) && localApplicationId > 0 ? { applicationId: localApplicationId } : {}) };
  const stamp = now();
  store.db.prepare("DELETE FROM bitrix_pending_installs WHERE expires<=?").run(stamp);
  store.db.prepare(`INSERT INTO bitrix_pending_installs(member_id,portal_domain,client_endpoint,credentials,application_token_hash,created,expires)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(member_id) DO UPDATE SET portal_domain=excluded.portal_domain,client_endpoint=excluded.client_endpoint,credentials=excluded.credentials,application_token_hash=excluded.application_token_hash,created=excluded.created,expires=excluded.expires`)
    .run(memberId, portalDomain, endpoint.toString(), seal(JSON.stringify(config)), bitrixTokenHash(applicationToken), stamp, stamp + 30 * 60 * 1000);
  return { received: true };
}
export async function bitrixInstallWizard(payload: Record<string, any>, baseUrl: string) {
  const event = String(payload.event || "");
  const auth = payload.auth && typeof payload.auth === "object" ? payload.auth as Record<string, unknown> : {};
  const memberId = String(auth.member_id || "").trim();
  const appToken = String(auth.application_token || "").trim();
  let pending = memberId ? store.db.prepare("SELECT application_token_hash,expires FROM bitrix_pending_installs WHERE member_id=?").get(memberId) as {application_token_hash:string;expires:number}|undefined : undefined;
  // Existing installations can open settings long after the install callback.
  // Revalidate the fresh OAuth credentials before restoring the pending session.
  if ((!pending || pending.expires <= now()) && (event === "OnAppSettingsDisplay" || event === "OnAppSettingsInstall") && memberId) {
    await receiveBitrixInstallation(auth);
    pending = store.db.prepare("SELECT application_token_hash,expires FROM bitrix_pending_installs WHERE member_id=?").get(memberId) as {application_token_hash:string;expires:number}|undefined;
  }
  if (!pending || pending.expires <= now() || !appToken || !crypto.timingSafeEqual(Buffer.from(pending.application_token_hash,"hex"),Buffer.from(bitrixTokenHash(appToken),"hex"))) throw new UserError("Сначала установите приложение Таймкода из Bitrix24");
  if (event === "OnAppSettingsInstall" || event === "OnAppSettingsDisplay" || event === "OnAppSettingsChange") {
    const config = { title: "Подключение Таймкода", version: "1", steps: [{ id: "link", title: "Связать с кабинетом Таймкода", description: "Создайте одноразовый код в Таймкоде и введите его здесь. Код подтверждает, к какой компании подключить портал.", fields: [{ id: "pair-code", name: "pair_code", type: "input", label: "Одноразовый код", placeholder: "Например, A1B2C3D4E5" }] }], form: { id: "timecode-link", action: baseUrl.replace(/\/$/, "") + "/api/integrations/bitrix24/install/confirm", clientId: bitrixOAuthCredentials().clientId, saveCaption: "Подключить Таймкод", cancelCaption: "Отмена" } };
    return config;
  }
  return null;
}
export async function confirmBitrixInstallation(payload: Record<string, any>) {
  const auth = payload.auth && typeof payload.auth === "object" ? payload.auth as Record<string, unknown> : {};
  const data = payload.data && typeof payload.data === "object" ? payload.data as Record<string, unknown> : {};
  const memberId = String(auth.member_id || "").trim(), appToken = String(auth.application_token || "").trim();
  const pending = memberId ? store.db.prepare("SELECT portal_domain,credentials,application_token_hash,expires FROM bitrix_pending_installs WHERE member_id=?").get(memberId) as {portal_domain:string;credentials:string;application_token_hash:string;expires:number}|undefined : undefined;
  if (!pending || pending.expires <= now() || appToken.length < 16 || !crypto.timingSafeEqual(Buffer.from(pending.application_token_hash,"hex"),Buffer.from(bitrixTokenHash(appToken),"hex"))) throw new UserError("Установка Bitrix24 устарела. Начните подключение заново.");
  const code = String(data.pair_code || "").trim().toUpperCase();
  if (!/^[A-F0-9]{10}$/.test(code)) throw new UserError("Введите одноразовый код из кабинета Таймкода");
  const pair = store.db.prepare(`SELECT p.company_id,p.user_id,u.id,u.company_id,u.email,u.name,u.role,u.active,c.blocked
    FROM bitrix_pair_codes p JOIN users u ON u.id=p.user_id AND u.company_id=p.company_id JOIN companies c ON c.id=p.company_id
    WHERE p.code_hash=? AND p.expires>?`).get(bitrixPairHash(code), now()) as (User & {active:number;blocked:number})|undefined;
  if (!pair || pair.role === "mgr" || !pair.active || pair.blocked || !store.isEmailVerified(pair.id) || store.companyIsBlocked(pair.company_id)) throw new UserError("Код устарел или кабинет недоступен. Создайте новый код в Таймкоде.");
  // Consume the linking code before network calls so parallel confirmations cannot reuse it.
  const consumed = store.db.prepare("DELETE FROM bitrix_pair_codes WHERE code_hash=? AND expires>? ").run(bitrixPairHash(code), now()).changes;
  if (!consumed) throw new UserError("Код уже использован. Создайте новый код в кабинете Таймкода.");
  const config = JSON.parse(unseal(pending.credentials)) as BitrixOAuthConfig;
  if (config.memberId !== memberId || config.portalDomain !== pending.portal_domain) throw new UserError("Не удалось подтвердить портал Bitrix24");
  const ownership = store.db.prepare("SELECT company_id,config FROM crm_connections WHERE source='bitrix24'").all() as {company_id:number;config:string}[];
  for (const saved of ownership) {
    try { if (parseBitrixConfig(saved.config).portalDomain === config.portalDomain && saved.company_id !== pair.company_id) throw new UserError("Этот портал Bitrix24 уже подключён к другому кабинету Таймкода"); }
    catch (error) { if (error instanceof UserError) throw error; }
  }
  const probe = await bitrixRequest(config.clientEndpoint, "voximplant.statistic.get", { FILTER: { ">=CALL_START_DATE": new Date(now() - 86400000).toISOString() }, SORT: "ID", ORDER: "DESC", start: 0, auth: config.accessToken });
  if (!probe || typeof probe !== "object") throw new UserError("Bitrix24 не подтвердил доступ к статистике телефонии");
  saveBitrixOAuth(pair.company_id, config);
  store.db.prepare("INSERT OR IGNORE INTO bitrix_event_endpoints(company_id,endpoint_id,created,updated) VALUES(?,?,?,?)").run(pair.company_id, crypto.randomUUID(), now(), now());
  store.db.prepare("DELETE FROM bitrix_pending_installs WHERE member_id=?").run(memberId);
  return { status: "success", portalDomain: config.portalDomain, companyId: pair.company_id };
}
export function connectionSummary(companyId: number, baseUrl = "") {
  const out: Record<string, unknown> = {};
  for (const source of ["bitrix24", "amocrm"]) {
    const r = row(companyId, source);
    const config = source === "bitrix24" && r ? parseBitrixConfig(r.config) : null;
    out[source] = r ? { connected: true, status: r.status, lastSync: r.last_sync, lastError: r.last_error,
      ...(config ? { authType: config.kind, portal: config.portalDomain } : {}) }
      : { connected: false, status: "disconnected", lastSync: null, lastError: null };
  }
  return { configured: !!process.env.INTEGRATION_ENCRYPTION_KEY && process.env.INTEGRATION_ENCRYPTION_KEY.length >= 32, connections: out,
    bitrixOAuth: { configured: !!bitrixOAuthCredentials().clientId && !!bitrixOAuthCredentials().clientSecret,
      callbackUrl: baseUrl.replace(/\/$/, "") + "/api/integrations/bitrix24/oauth/callback", requiredScopes: ["telephony", "user_brief"] },
    bitrixEvent: bitrixEventInfo(companyId, baseUrl) };
}
export async function bitrixApplicationUrl(companyId: number): Promise<string | null> {
  const saved = row(companyId, "bitrix24");
  if (!saved) return null;
  const current = parseBitrixConfig(saved.config);
  if (current.kind !== "oauth") return null;
  try {
    let config = await activeBitrixConfig(companyId);
    if (config.kind !== "oauth") return null;
    let applicationId = config.applicationId;
    if (!Number.isSafeInteger(applicationId) || !applicationId || applicationId < 1) {
      const response = await bitrixRequest(config.clientEndpoint, "app.info", { auth: config.accessToken });
      const info = response.result as { ID?: unknown; CODE?: unknown; INSTALLED?: unknown } | undefined;
      const expectedCode = String(process.env.BITRIX24_APP_CODE || "timecode.app1").trim();
      const id = Number(info?.ID);
      if (info?.CODE !== expectedCode || info.INSTALLED !== true || !Number.isSafeInteger(id) || id < 1) return null;
      applicationId = id;
      config = { ...config, applicationId };
      saveBitrixOAuth(companyId, config);
    }
    return new URL("/marketplace/app/" + applicationId + "/", "https://" + config.portalDomain).toString();
  } catch {
    return null;
  }
}
export function createBitrixOAuthAuthorization(user: User, portalInput: string, baseUrl: string) {
  if (user.role === "mgr") throw new UserError("Подключение настраивает владелец или РОП");
  if (!store.isEmailVerified(user.id)) throw new UserError("Сначала подтвердите почту кабинета");
  const { clientId, clientSecret } = bitrixOAuthCredentials();
  if (!clientId || !clientSecret) throw new UserError("Приложение OAuth для Bitrix24 ещё не зарегистрировано на сервере");
  const portalDomain = cleanBitrixPortal(portalInput);
  const state = crypto.randomBytes(32).toString("base64url");
  const stamp = now();
  store.db.prepare("DELETE FROM crm_oauth_states WHERE expires<=?").run(stamp);
  store.db.prepare("INSERT INTO crm_oauth_states(state_hash,source,company_id,user_id,portal_domain,created,expires) VALUES(?,'bitrix24',?,?,?,?,?)")
    .run(oauthStateHash(state), user.company_id, user.id, portalDomain, stamp, stamp + 10 * 60 * 1000);
  const authorize = new URL("/oauth/authorize/", "https://" + portalDomain);
  authorize.searchParams.set("client_id", clientId);
  authorize.searchParams.set("state", state);
  // redirect_uri задаётся в карточке OAuth-приложения Bitrix24 и должен совпасть с callbackUrl.
  return { authorizationUrl: authorize.toString(), callbackUrl: baseUrl.replace(/\/$/, "") + "/api/integrations/bitrix24/oauth/callback" };
}
export async function completeBitrixOAuth(codeRaw: string, stateRaw: string) {
  const code = codeRaw.trim(), state = stateRaw.trim();
  if (!code || code.length > 2048 || !/^[A-Za-z0-9_-]{32,100}$/.test(state)) throw new UserError("Ответ Bitrix24 неполный. Начните подключение ещё раз.");
  const pending = store.db.prepare("SELECT company_id,user_id,portal_domain,expires FROM crm_oauth_states WHERE state_hash=? AND source='bitrix24'")
    .get(oauthStateHash(state)) as { company_id: number; user_id: number; portal_domain: string; expires: number } | undefined;
  if (!pending || pending.expires <= now()) throw new UserError("Ссылка авторизации устарела. Начните подключение ещё раз.");
  store.db.prepare("DELETE FROM crm_oauth_states WHERE state_hash=?").run(oauthStateHash(state));
  const actor = store.db.prepare(`SELECT u.id,u.company_id,u.email,u.name,u.role,u.active,c.blocked
    FROM users u JOIN companies c ON c.id=u.company_id WHERE u.id=? AND u.company_id=?`).get(pending.user_id, pending.company_id) as (User & { active: number; blocked: number }) | undefined;
  if (!actor || !actor.active || actor.blocked || actor.role === "mgr" || !store.isEmailVerified(actor.id)) throw new UserError("Кабинет изменился во время подключения. Войдите и начните ещё раз.");
  const { clientId, clientSecret } = bitrixOAuthCredentials();
  if (!clientId || !clientSecret) throw new UserError("Приложение OAuth для Bitrix24 ещё не настроено на сервере");
  const exchanged = await exchangeBitrixToken({ grant_type: "authorization_code", client_id: clientId, client_secret: clientSecret, code }, pending.portal_domain);
  let endpoint: URL;
  try { endpoint = new URL(String(exchanged.client_endpoint || "")); }
  catch { throw new UserError("Bitrix24 не вернул адрес REST API. Начните подключение ещё раз."); }
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.port || endpoint.pathname !== "/rest/" || endpoint.search || endpoint.hash) throw new UserError("Bitrix24 вернул некорректный адрес портала.");
  const domain = cleanBitrixPortal(endpoint.hostname);
  const memberId = String(exchanged.member_id || "").trim();
  if (domain !== pending.portal_domain || !memberId || memberId.length > 200) throw new UserError("Bitrix24 вернул другой портал. Начните подключение ещё раз.");
  const scope = String(exchanged.scope || "").toLowerCase().split(/[ ,]+/).filter(Boolean);
  if (scope.length && !scope.includes("telephony")) console.warn("Bitrix24 OAuth scope does not list telephony; verifying the required statistics method", { portalDomain: domain, scope });
  const config: BitrixOAuthConfig = {
    kind: "oauth", portalDomain: domain, memberId, clientEndpoint: endpoint.toString(),
    accessToken: exchanged.access_token!, refreshToken: exchanged.refresh_token!,
    expiresAt: now() + Math.max(60, Number(exchanged.expires_in) || 3600) * 1000,
    scope: scope.join(" ")
  };
  // Не сохраняем подключение, пока не убедились, что разрешение на статистику телефонии работает.
  const probe = await bitrixRequest(config.clientEndpoint, "voximplant.statistic.get", { FILTER: { ">=CALL_START_DATE": new Date(now() - 86400000).toISOString() }, SORT: "ID", ORDER: "DESC", start: 0, auth: config.accessToken });
  if (!probe || typeof probe !== "object") throw new UserError("Не удалось проверить доступ к статистике телефонии Bitrix24");
  saveBitrixOAuth(actor.company_id, config);
  store.db.prepare("INSERT OR IGNORE INTO bitrix_event_endpoints(company_id,endpoint_id,created,updated) VALUES(?,?,?,?)")
    .run(actor.company_id, crypto.randomUUID(), now(), now());
  return { connected: true, portalDomain: domain };
}
export function bitrixEventInfo(companyId: number, baseUrl = "") {
  if(row(companyId,"bitrix24")) store.db.prepare("INSERT OR IGNORE INTO bitrix_event_endpoints(company_id,endpoint_id,created,updated) VALUES(?,?,?,?)").run(companyId,crypto.randomUUID(),now(),now());
  const event = store.db.prepare("SELECT endpoint_id,application_token_hash FROM bitrix_event_endpoints WHERE company_id=?").get(companyId) as {endpoint_id:string;application_token_hash:string|null}|undefined;
  return event ? { url: baseUrl.replace(/\/$/, "") + "/api/integrations/bitrix24/events/" + event.endpoint_id, configured: !!event.application_token_hash } : null;
}
export async function saveBitrixWebhook(user: User, value: string) {
  if (user.role === "mgr") throw new UserError("Подключение настраивает владелец или РОП");
  const raw = value.trim();
  let url: URL;
  try { url = new URL(raw); } catch { throw new UserError("Вставьте полный адрес входящего вебхука Битрикс24"); }
  if (!/^\/rest\/\d+\/[A-Za-z0-9]+\/?$/.test(url.pathname)) throw new UserError("В адресе должен быть входящий вебхук Битрикс24 из раздела разработчика");
  if (url.search || url.hash) throw new UserError("Удалите параметры после адреса входящего вебхука");
  await checkWebhookUrl(url.toString());
  await bitrixRequest(url.toString(), "voximplant.statistic.get", { FILTER: { ">=CALL_START_DATE": new Date(now() - 86400000).toISOString() }, SORT: "ID", ORDER: "DESC", start: 0 });
  await bitrixRequest(url.toString(), "voximplant.statistic.get", { FILTER: { ">=CALL_START_DATE": new Date(now() - 86400000).toISOString() }, SORT: "ID", ORDER: "DESC", start: 0 });
  await bitrixRequest(url.toString(), "voximplant.statistic.get", { FILTER: { ">=CALL_START_DATE": new Date(now() - 86400000).toISOString() }, SORT: "ID", ORDER: "DESC", start: 0 });
  const t = now();
  store.db.prepare(`INSERT INTO crm_connections(company_id,source,config,status,created,updated)
    VALUES(?,'bitrix24',?,'connected',?,?) ON CONFLICT(company_id,source) DO UPDATE SET config=excluded.config,status='connected',last_error=NULL,updated=excluded.updated`)
    .run(user.company_id, seal(url.toString()), t, t);
  store.db.prepare(`INSERT OR IGNORE INTO bitrix_event_endpoints(company_id,endpoint_id,created,updated) VALUES(?,?,?,?)`)
    .run(user.company_id, crypto.randomUUID(), t, t);
  return { connected: true };
}
export function setBitrixEventToken(user: User, token: string) {
  if (user.role === "mgr") throw new UserError("Настройку выполняет владелец или РОП");
  const value = token.trim();
  if (value.length < 16 || value.length > 200) throw new UserError("Вставьте Application token из настроек исходящего вебхука Bitrix24");
  const changed = store.db.prepare("UPDATE bitrix_event_endpoints SET application_token_hash=?,updated=? WHERE company_id=?")
    .run(crypto.createHash("sha256").update(value).digest("hex"), now(), user.company_id).changes;
  if (!changed) throw new UserError("Сначала подключите Битрикс24");
  return { configured: true };
}
export function verifyBitrixEvent(endpointId: string, token: string) {
  const row = store.db.prepare(`SELECT e.company_id,e.application_token_hash FROM bitrix_event_endpoints e
    JOIN crm_connections c ON c.company_id=e.company_id AND c.source='bitrix24' AND c.status IN ('connected','error')
    WHERE e.endpoint_id=?`).get(endpointId) as {company_id:number;application_token_hash:string|null}|undefined;
  if (!row?.application_token_hash || token.length < 16 || token.length > 200) return null;
  const expected=Buffer.from(row.application_token_hash,"hex"), actual=Buffer.from(crypto.createHash("sha256").update(token).digest("hex"),"hex");
  return expected.length===actual.length && crypto.timingSafeEqual(expected,actual) ? row.company_id : null;
}
export function connectedBitrixCompanyIds() {
  return (store.db.prepare("SELECT company_id FROM crm_connections WHERE source='bitrix24' AND status IN ('connected','error') ORDER BY company_id").all() as {company_id:number}[]).map(x=>x.company_id);
}
export function syncActor(companyId: number): User | null {
  if (store.companyIsBlocked(companyId) || !store.hasDataBasisAcknowledgement(companyId)) return null;
  if(store.companyAccess(companyId).state==="expired" || store.quota(companyId).left<=0) return null;
  const users=store.listUsers(companyId) as Array<User & {active:number}>;
  const actor=users.filter(u=>(u.role==="owner"||u.role==="rop")&&u.active&&store.isEmailVerified(u.id)).sort((a,b)=>(a.role==="owner"?-1:1)-(b.role==="owner"?-1:1))[0];
  return actor ? {id:actor.id,company_id:companyId,email:actor.email,name:actor.name,role:actor.role} : null;
}
function saveCrmEmployee(companyId:number, employeeId:string, displayName:string) {
  if (!employeeId) return;
  rememberCrmEmployee(companyId, "bitrix24", employeeId, displayName);
}
export function rememberCrmEmployee(companyId:number, source:string, employeeId:string, displayName:string) {
  if (!employeeId) return;
  const name=displayName.trim().replace(/\s+/g," ").slice(0,120) || "";
  store.db.prepare(`INSERT INTO crm_employees(company_id,source,employee_id,display_name,updated) VALUES(?,?,?,?,?)
    ON CONFLICT(company_id,source,employee_id) DO UPDATE SET display_name=CASE WHEN excluded.display_name!='' THEN excluded.display_name ELSE crm_employees.display_name END,updated=excluded.updated`)
    .run(companyId,source,employeeId,name,now());
}
export function listCrmEmployees(companyId:number) {
  return store.db.prepare(`SELECT c.crm_source source,c.crm_manager_id employeeId,
      COALESCE(NULLIF(e.display_name,''),c.crm_manager_id) name,COUNT(*) calls,
      l.manager_id managerId,u.name managerName
    FROM calls c LEFT JOIN crm_employees e ON e.company_id=c.company_id AND e.source=c.crm_source AND e.employee_id=c.crm_manager_id
    LEFT JOIN crm_manager_links l ON l.company_id=c.company_id AND l.crm_source=c.crm_source AND l.crm_manager_id=c.crm_manager_id
    LEFT JOIN users u ON u.id=l.manager_id AND u.company_id=c.company_id
    WHERE c.company_id=? AND c.crm_source IS NOT NULL AND c.crm_manager_id IS NOT NULL
    GROUP BY c.crm_source,c.crm_manager_id ORDER BY calls DESC LIMIT 200`).all(companyId);
}
export function disconnect(user: User, source: "bitrix24" | "amocrm") {
  if (user.role === "mgr") throw new UserError("Отключить интеграцию может владелец или РОП");
  store.db.prepare("DELETE FROM crm_connections WHERE company_id=? AND source=?").run(user.company_id, source);
  store.db.prepare("DELETE FROM crm_oauth_states WHERE company_id=? AND source=?").run(user.company_id, source);
}

type BitrixCall = {
  ID?: string; CALL_ID?: string; EXTERNAL_CALL_ID?: string | null; PORTAL_USER_ID?: string;
  CALL_START_DATE?: string; CALL_DURATION?: string; CALL_RECORD_URL?: string | null;
  CALL_CATEGORY?: string; CALL_FAILED_CODE?: string;
};
async function bitrixRequest(endpoint: string, method: string, params: Record<string, unknown>) {
  const url = new URL(method + ".json", endpoint.endsWith("/") ? endpoint : endpoint + "/");
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(params), signal: AbortSignal.timeout(20000) });
  const data = await response.json().catch(() => null) as { result?: unknown; error?: string; error_description?: string; next?: number } | null;
  if (!response.ok || !data || data.error) throw new UserError(`Битрикс24: ${data?.error_description || data?.error || `ошибка ${response.status}`}`);
  return data;
}
async function activeBitrixConfig(companyId: number): Promise<BitrixConnectionConfig> {
  const saved = row(companyId, "bitrix24");
  if (!saved) throw new UserError("Сначала подключите Битрикс24");
  const config = parseBitrixConfig(saved.config);
  if (config.kind !== "oauth" || config.expiresAt > now() + 60_000) return config;
  const { clientId, clientSecret } = bitrixOAuthCredentials();
  if (!clientId || !clientSecret) throw new UserError("Не настроены параметры OAuth-приложения Bitrix24. Переподключите портал через администратора.");
  try {
    const renewed = await exchangeBitrixToken({ grant_type: "refresh_token", client_id: clientId, client_secret: clientSecret, refresh_token: config.refreshToken }, config.portalDomain);
    const next: BitrixOAuthConfig = { ...config, accessToken: renewed.access_token!, refreshToken: renewed.refresh_token!, expiresAt: now() + Math.max(60, Number(renewed.expires_in) || 3600) * 1000 };
    saveBitrixOAuth(companyId, next);
    return next;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Bitrix24 не обновил авторизацию";
    store.db.prepare("UPDATE crm_connections SET status='error',last_error=?,updated=? WHERE company_id=? AND source='bitrix24'").run(message.slice(0, 250), now(), companyId);
    throw new UserError("Авторизация Bitrix24 устарела. Нажмите «Переподключить через Bitrix24».");
  }
}
async function bitrixApiRequest(companyId: number, config: BitrixConnectionConfig, method: string, params: Record<string, unknown>) {
  if (config.kind === "webhook") return bitrixRequest(config.url, method, params);
  const active = await activeBitrixConfig(companyId);
  if (active.kind !== "oauth") throw new UserError("Способ подключения Bitrix24 изменился. Повторите синхронизацию.");
  return bitrixRequest(active.clientEndpoint, method, { ...params, auth: active.accessToken });
}
function safeRecordingUrl(raw: string, portalHost: string) {
  let u: URL;
  try { u = new URL(raw); } catch { throw new UserError("Битрикс24 вернул некорректную ссылку на запись"); }
  const isPortalRecording = u.hostname.toLowerCase() === portalHost.toLowerCase();
  const isTimecodeSample = u.hostname.toLowerCase() === "timecode-calls.ru" && u.pathname === "/assets/example-call.wav";
  if (u.protocol !== "https:" || (!isPortalRecording && !isTimecodeSample) || u.username || u.password) throw new UserError("Битрикс24 вернул ссылку на запись с неожиданного адреса");
  return u;
}
function fileExtension(url: URL, contentType: string) {
  const pathExt = url.pathname.match(/\.(mp3|wav|ogg|m4a|aac|webm)$/i)?.[0]?.toLowerCase();
  if (pathExt) return pathExt;
  const type = contentType.split(";")[0]!.toLowerCase();
  return ({ "audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/ogg": ".ogg", "audio/mp4": ".m4a", "audio/aac": ".aac", "audio/webm": ".webm" } as Record<string, string>)[type] || ".mp3";
}
export type BitrixSyncProgress = { scanned: number; imported: number; skipped: number; duplicates: number };
export async function syncBitrix(user: User, days: number, importAudio: (stream: IncomingMessage, user: User, filename: string, managerId: number | null, externalId: string | undefined, crm: { source: string; employeeId: string; callId: string }) => Promise<number>, progress: (value: BitrixSyncProgress) => void = () => {}) {
  if (user.role === "mgr") throw new UserError("Синхронизацию запускает владелец или РОП");
  const saved = row(user.company_id, "bitrix24");
  if (!saved) throw new UserError("Сначала подключите Битрикс24");
  const config = parseBitrixConfig(saved.config), portalHost = config.portalDomain;
  const requestedDays = Number.isFinite(days) ? Math.floor(days) : 7;
  const historyDays = requestedDays === 0 ? 0 : Math.max(1, Math.min(30, requestedDays || 7));
  const filter: Record<string, string> = historyDays ? { ">=CALL_START_DATE": new Date(now() - historyDays * 86400000).toISOString() } : {};
  let start = 0, scanned = 0, imported = 0, skipped = 0, duplicates = 0;
  const lookedUpEmployees=new Set<string>();
  try {
    while (true) {
      const data = await bitrixApiRequest(user.company_id, config, "voximplant.statistic.get", { FILTER: filter, SORT: "ID", ORDER: "ASC", start });
      const calls = Array.isArray(data.result) ? data.result as BitrixCall[] : [];
      scanned += calls.length;
      progress({ scanned, imported, skipped, duplicates });
      for (const call of calls) {
        const crmEmployeeId=String(call.PORTAL_USER_ID || "");
        if (crmEmployeeId && !lookedUpEmployees.has(crmEmployeeId)) {
          lookedUpEmployees.add(crmEmployeeId);
          const known=store.db.prepare("SELECT display_name,updated FROM crm_employees WHERE company_id=? AND source='bitrix24' AND employee_id=?").get(user.company_id,crmEmployeeId) as {display_name:string;updated:number}|undefined;
          if(!known || !known.display_name && known.updated<now()-86400000) {
            try {
              const users=await bitrixApiRequest(user.company_id,config,"user.get",{FILTER:{ID:crmEmployeeId},SELECT:["ID","NAME","LAST_NAME","SECOND_NAME"]});
              const employee=Array.isArray(users.result)?(users.result as Array<{ID?:string;NAME?:string;LAST_NAME?:string;SECOND_NAME?:string}>)[0]:undefined;
              saveCrmEmployee(user.company_id,crmEmployeeId,employee?([employee.NAME,employee.LAST_NAME].filter(Boolean).join(" ") || [employee.LAST_NAME,employee.NAME,employee.SECOND_NAME].filter(Boolean).join(" ")):"");
            } catch { saveCrmEmployee(user.company_id,crmEmployeeId,""); /* ретраим user_brief не чаще раза в сутки */ }
          }
        }
        const callId = String(call.ID || call.CALL_ID || call.EXTERNAL_CALL_ID || "");
        if (!callId || !call.CALL_RECORD_URL || call.CALL_FAILED_CODE && call.CALL_FAILED_CODE !== "200") { skipped++; progress({ scanned, imported, skipped, duplicates }); continue; }
        if (store.db.prepare("SELECT 1 FROM calls WHERE company_id=? AND crm_source='bitrix24' AND external_id=?").get(user.company_id, callId)) { duplicates++; progress({ scanned, imported, skipped, duplicates }); continue; }
        const recording = safeRecordingUrl(call.CALL_RECORD_URL, portalHost);
        const response = await fetch(recording, { headers: { "user-agent": "TimecodeCalls/1.0", accept: "*/*", "accept-language": "ru-RU,ru;q=0.9,en;q=0.8", referer: "https://" + portalHost + "/" }, redirect: "manual", signal: AbortSignal.timeout(120000) });
        if (!response.ok || !response.body) { skipped++; progress({ scanned, imported, skipped, duplicates }); continue; }
        const length = Number(response.headers.get("content-length") || 0);
        if (length > 500 * 1048576) { skipped++; progress({ scanned, imported, skipped, duplicates }); continue; }
        const ext = fileExtension(recording, response.headers.get("content-type") || "");
        const stamp = String(call.CALL_START_DATE || "").replace(/[^0-9]/g, "").slice(0, 14);
        const filename = `bitrix24-${callId}-${stamp || Date.now()}${ext}`;
        const stream = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream) as unknown as IncomingMessage;
        const managerId = managerByCrmId(user.company_id, "bitrix24", crmEmployeeId);
        await importAudio(stream, user, filename, managerId, undefined, { source: "bitrix24", employeeId: crmEmployeeId, callId });
        imported++;
        progress({ scanned, imported, skipped, duplicates });
      }
      if (calls.length < 50 || !calls.length || data.next == null) break;
      const next = Number(data.next);
      if (!Number.isSafeInteger(next) || next <= start) throw new UserError("Битрикс24 вернул некорректную страницу истории звонков. Повторите импорт позже.");
      start = next;
    }
    store.db.prepare("UPDATE crm_connections SET last_sync=?,last_error=NULL,status='connected',updated=? WHERE company_id=? AND source='bitrix24'").run(now(), now(), user.company_id);
    return { scanned, imported, skipped, duplicates };
  } catch (e) {
    const message = (e instanceof Error ? e.message : "Ошибка синхронизации").replace(/https?:\/\/\S+/g, "[ссылка скрыта]").slice(0, 300);
    store.db.prepare("UPDATE crm_connections SET last_error=?,status='error',updated=? WHERE company_id=? AND source='bitrix24'").run(message, now(), user.company_id);
    throw new UserError(message);
  }
}
