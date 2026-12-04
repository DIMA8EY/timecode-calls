import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PDFDocument, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import QRCode from "qrcode";
import { db, partnerDashboardFor } from "./store.js";
import { AcademyError } from "./academy.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../academy-content");
const certificateToken = () => crypto.randomBytes(32).toString("base64url");
const certificateId = () => `TCA-${crypto.randomBytes(8).toString("hex").toUpperCase()}`;

export function issueCertificate(partnerId: number, examAttemptId: string, score: number, version: string) {
  if (score < 90 || score > 100 || !Number.isInteger(score) || process.env.ACADEMY_CERTIFICATION_ENABLED !== "1") throw new AcademyError("Выдача сертификатов пока закрыта до пилотной проверки", 503);
  const existing = db.prepare("SELECT id,issued_at FROM academy_certificates WHERE partner_id=? AND exam_attempt_id=?").get(partnerId, examAttemptId) as { id: string; issued_at: number } | undefined;
  if (existing) return { id: existing.id, issuedAt: existing.issued_at };
  const token = certificateToken(), certId = certificateId(), stamp = Date.now();
  db.prepare("INSERT INTO academy_certificates(id,partner_id,exam_attempt_id,score,content_version,issued_at,public_token) VALUES(?,?,?,?,?,?,?)").run(certId, partnerId, examAttemptId, score, version, stamp, token);
  db.prepare("INSERT OR IGNORE INTO academy_achievements(partner_id,code,earned_at,details_json) VALUES(?,?,?,?)").run(partnerId, "certified_partner", stamp, JSON.stringify({ certificateId: certId }));
  return { id: certId, issuedAt: stamp };
}

export function setCertificatePublic(partnerId: number, certificateIdValue: string, visible: unknown, explicitConsent: unknown) {
  const cert = db.prepare("SELECT id,public_opt_in_at,revoked_at FROM academy_certificates WHERE partner_id=? AND id=?").get(partnerId, certificateIdValue) as { id: string; public_opt_in_at: number | null; revoked_at: number | null } | undefined;
  if (!cert) throw new AcademyError("Сертификат не найден", 404);
  if (visible === true) {
    if (explicitConsent !== true) throw new AcademyError("Подтвердите публикацию имени, результата экзамена и даты сертификата");
    const token = cert.public_opt_in_at && !cert.revoked_at
      ? (db.prepare("SELECT public_token FROM academy_certificates WHERE id=?").get(cert.id) as { public_token: string | null }).public_token
      : certificateToken();
    db.prepare("UPDATE academy_certificates SET public_token=?,public_opt_in_at=?,revoked_at=NULL WHERE id=? AND partner_id=?").run(token, Date.now(), cert.id, partnerId);
    db.prepare("INSERT INTO academy_events(partner_id,event,created,details_json) VALUES(?,?,?,?)").run(partnerId, "certificate_public_enabled", Date.now(), JSON.stringify({ certificateId: cert.id }));
    return { public: true, url: `/partner/certificate/${encodeURIComponent(token!)}` };
  }
  if (visible === false) {
    db.prepare("UPDATE academy_certificates SET public_opt_in_at=NULL,revoked_at=? WHERE id=? AND partner_id=?").run(Date.now(), cert.id, partnerId);
    db.prepare("INSERT INTO academy_events(partner_id,event,created,details_json) VALUES(?,?,?,?)").run(partnerId, "certificate_public_revoked", Date.now(), JSON.stringify({ certificateId: cert.id }));
    return { public: false, url: null };
  }
  throw new AcademyError("Укажите, публиковать или отозвать ссылку");
}

export function publicCertificate(token: string) {
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
  return db.prepare(`SELECT c.id,c.score,c.content_version,c.issued_at,a.name
    FROM academy_certificates c JOIN partners p ON p.id=c.partner_id
    JOIN partner_applications a ON a.id=p.application_id
    WHERE c.public_token=? AND c.public_opt_in_at IS NOT NULL AND c.revoked_at IS NULL AND p.status='active'`).get(token) as { id: string; score: number; content_version: string; issued_at: number; name: string } | undefined ?? null;
}

export function certificateForPartner(partnerId: number) {
  if (!partnerDashboardFor(partnerId)) throw new AcademyError("Кабинет партнёра недоступен", 401);
  return db.prepare("SELECT c.id,c.score,c.content_version,c.issued_at,c.public_opt_in_at,c.revoked_at,c.public_token,a.name FROM academy_certificates c JOIN partners p ON p.id=c.partner_id JOIN partner_applications a ON a.id=p.application_id WHERE c.partner_id=? ORDER BY c.issued_at DESC LIMIT 1").get(partnerId) as { id: string; score: number; content_version: string; issued_at: number; public_opt_in_at: number | null; revoked_at: number | null; public_token: string; name: string } | undefined ?? null;
}

export async function certificatePdf(partnerId: number, origin: string) {
  const cert = certificateForPartner(partnerId);
  if (!cert) throw new AcademyError("Сертификат пока не выдан", 404);
  const publicUrl = cert.public_opt_in_at && !cert.revoked_at ? `${origin.replace(/\/$/, "")}/partner/certificate/${encodeURIComponent(cert.public_token)}` : null;
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const fontBytes = fs.readFileSync(path.join(root, "NotoSans-Cyrillic.woff"));
  const font = await pdf.embedFont(fontBytes, { subset: false });
  const page = pdf.addPage([842, 595]);
  const ink = rgb(0.10, 0.09, 0.08), muted = rgb(0.45, 0.42, 0.39), orange = rgb(0.88, 0.28, 0.08), cream = rgb(0.98, 0.965, 0.94);
  page.drawRectangle({ x: 0, y: 0, width: 842, height: 595, color: cream });
  page.drawRectangle({ x: 22, y: 22, width: 798, height: 551, borderColor: orange, borderWidth: 1.5 });
  page.drawText("TIMECODE ACADEMY", { x: 64, y: 505, size: 14, font, color: orange });
  page.drawText("СЕРТИФИКАТ", { x: 64, y: 435, size: 35, font, color: ink });
  page.drawText("добровольного обучения партнёров", { x: 64, y: 399, size: 15, font, color: muted });
  page.drawText("Настоящим подтверждается, что", { x: 64, y: 335, size: 16, font, color: muted });
  page.drawText(cert.name.slice(0, 100), { x: 64, y: 286, size: 27, font, color: ink, maxWidth: publicUrl ? 560 : 700 });
  page.drawText("успешно прошёл(а) внутреннюю итоговую аттестацию", { x: 64, y: 240, size: 16, font, color: ink });
  page.drawText(`Результат: ${cert.score} из 100`, { x: 64, y: 200, size: 15, font, color: ink });
  page.drawText(`Программа: версия ${cert.content_version}`, { x: 64, y: 173, size: 12, font, color: muted });
  page.drawText(`Выдан: ${new Date(cert.issued_at).toLocaleDateString("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "long", year: "numeric" })}`, { x: 64, y: 148, size: 12, font, color: muted });
  page.drawText(`Идентификатор: ${cert.id}`, { x: 64, y: 122, size: 10, font, color: muted });
  page.drawText("Внутреннее подтверждение обучения; не является государственной квалификацией.", { x: 64, y: 68, size: 9, font, color: muted });
  if (publicUrl) {
    const qr = await QRCode.toBuffer(publicUrl, { type: "png", width: 150, margin: 1, errorCorrectionLevel: "M" });
    const image = await pdf.embedPng(qr);
    page.drawImage(image, { x: 656, y: 130, width: 122, height: 122 });
    page.drawText("Проверить", { x: 688, y: 112, size: 9, font, color: muted });
  } else {
    page.drawText("Публичная проверка не включена", { x: 650, y: 160, size: 9, font, color: muted, maxWidth: 145 });
  }
  pdf.setTitle(`Сертификат Timecode Academy ${cert.id}`);
  pdf.setSubject("Добровольная партнёрская программа обучения");
  pdf.setCreator("Timecode Calls");
  return { id: cert.id, bytes: Buffer.from(await pdf.save()), public: Boolean(publicUrl) };
}
