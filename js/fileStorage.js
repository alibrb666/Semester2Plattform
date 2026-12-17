import { supabase, isSupabaseFallback, supabaseUrlForCsp } from './supabase.js';
import { isSafePdfUrl } from './util.js';

const BUCKET = 'materials';
export const MAX_PDF_BYTES = 15 * 1024 * 1024;   // also enforce on the bucket (file_size_limit)

function safeSegment(v) {
  return String(v || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

function safeFileName(name) {
  const clean = String(name || 'Dokument.pdf').replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').slice(0, 120);
  return clean.toLowerCase().endsWith('.pdf') ? clean : `${clean}.pdf`;
}

/**
 * Validates a user-selected PDF: size limit, declared type and the "%PDF-" magic
 * bytes (the browser-reported MIME type alone is not trustworthy).
 */
export async function validatePdfFile(file, maxBytes = MAX_PDF_BYTES) {
  if (!file) throw new Error('Datei fehlt.');
  if (!file.size) throw new Error('Die Datei ist leer.');
  if (file.size > maxBytes) throw new Error(`Die Datei ist zu groß (max. ${Math.round(maxBytes / 1024 / 1024)} MB).`);
  if (file.type && file.type !== 'application/pdf') throw new Error('Nur PDF-Dateien sind erlaubt.');
  const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
  const magic = String.fromCharCode(...head);
  if (magic !== '%PDF-') throw new Error('Die Datei ist kein gültiges PDF.');
}

async function fileToDataUrl(file) {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Datei konnte nicht gelesen werden.'));
    reader.readAsDataURL(file);
  });
}

/** Reads a validated PDF as base64 data URL with a normalised MIME type. */
export async function readPdfAsDataUrl(file, maxBytes) {
  await validatePdfFile(file, maxBytes);
  const url = await fileToDataUrl(file);
  return url.replace(/^data:[^;,]*;base64,/, 'data:application/pdf;base64,');
}

export async function uploadPdfFile({ subjectId = 'general', file }) {
  await validatePdfFile(file);
  const name = safeFileName(file.name);
  if (isSupabaseFallback) {
    return { name, dataUrl: await readPdfAsDataUrl(file), mimeType: 'application/pdf', size: Number(file.size || 0), uploadedAt: new Date().toISOString() };
  }
  // The storage path MUST start with the auth uid – the bucket policies check it.
  const { data, error: authError } = await supabase.auth.getUser();
  if (authError) throw authError;
  const uid = data?.user?.id;
  if (!uid) throw new Error('Nicht angemeldet.');
  const path = `${uid}/${safeSegment(subjectId) || 'general'}/${crypto.randomUUID()}.pdf`;
  const { error } = await supabase.storage.from(BUCKET).upload(path, file, {
    cacheControl: '3600',
    upsert: false,
    contentType: 'application/pdf'
  });
  if (error) throw error;
  return { name, storagePath: path, mimeType: 'application/pdf', size: Number(file.size || 0), uploadedAt: new Date().toISOString() };
}

export async function getPdfPreviewUrl(attachment) {
  if (!attachment) return null;
  if (attachment.dataUrl) return isSafePdfUrl(attachment.dataUrl) ? attachment.dataUrl : null;
  if (!attachment.storagePath || isSupabaseFallback) return null;
  const { data, error } = await supabase.storage
    .from(BUCKET)
    .createSignedUrl(String(attachment.storagePath), 60 * 10);
  if (error) throw error;
  const url = data?.signedUrl || null;
  return url && isSafePdfUrl(url, supabaseUrlForCsp) ? url : null;
}
