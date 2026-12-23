/**
 * @author Thomas Perrot <thomas.perrot35@gmail.com>
 * @copyright Copyright (c) 2026 Thomas Perrot. All rights reserved.
 * @license MIT
 *
 * Validateur sécurité strict + détecteur anti-plagiat (SHA-256 & empreinte
 * perceptuelle PNG dHash) + générateur `catalog.json` pour https://serom.app/skins
 * (100 % Node.js natif, zéro dépendance externe).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = process.cwd();
const SKINS_DIR = path.join(ROOT, 'skins');
const CATALOG_PATH = path.join(ROOT, 'catalog.json');
const REPORT_PATH = path.join(ROOT, '.moderation-summary.md');
const RAW_BASE = 'https://raw.githubusercontent.com/uRl-WS/SeROM-Android-Skins/main';

const MAX_SKIN_BYTES = 15 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 64;
const MAX_PREVIEW_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_DIM = 4096;

const ALLOWED_CONSOLES = new Set([
  'gb', 'gbc', 'gba', 'ds', 'nes', 'snes', 'md', 'gg', 'n64', 'ps1', 'psp',
]);
const ALLOWED_ARCHIVE_EXTS = new Set(['.seromskin', '.deltaskin', '.manicskin', '.gammaskin']);
const ALLOWED_INNER_EXTS = new Set(['.json', '.png', '.jpg', '.jpeg', '.webp', '.pdf']);
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const checkOnly = process.argv.includes('--check');
const writeReport = process.argv.includes('--report');

function assertSafeJsonObject(value, ctxLabel, depth = 0) {
  if (depth > 24) throw new Error(`${ctxLabel}: profondeur JSON excessive.`);
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) assertSafeJsonObject(item, ctxLabel, depth + 1);
    return;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      throw new Error(`${ctxLabel}: clé JSON interdite détectée (${key}).`);
    }
    assertSafeJsonObject(value[key], ctxLabel, depth + 1);
  }
}

function parseSafeJson(rawText, ctxLabel) {
  if (rawText.length > 2 * 1024 * 1024) {
    throw new Error(`${ctxLabel}: fichier JSON trop volumineux (> 2 Mo).`);
  }
  const parsed = JSON.parse(rawText);
  assertSafeJsonObject(parsed, ctxLabel);
  return parsed;
}

function isPng(buf) {
  return (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

function isJpeg(buf) {
  return buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function isWebp(buf) {
  return (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  );
}

function isSafePdf(buf) {
  if (buf.length < 8 || buf.toString('ascii', 0, 5) !== '%PDF-') return false;
  // Rejet de tout PDF contenant du scripting ou lancement externe
  const probe = buf.toString('latin1');
  if (/\/(JavaScript|JS|Launch|OpenAction|AA|RichMedia)\b/i.test(probe)) {
    return false;
  }
  return true;
}

/**
 * Décode minimalement un PNG 8 bits (Grayscale, RGB, RGBA) pour calculer une
 * empreinte perceptuelle dHash 64 bits (9x8) sans aucune dépendance externe.
 */
function computePngDHash(buf) {
  if (!isPng(buf)) return null;
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatParts = [];

  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) break;

    if (type === 'IHDR' && len >= 13) {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
      if (width <= 0 || height <= 0 || width > MAX_IMAGE_DIM || height > MAX_IMAGE_DIM) {
        throw new Error(`Dimensions PNG invalides (${width}x${height}).`);
      }
    } else if (type === 'IDAT') {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  // dHash sur PNG 8-bit non entrelacés (types 0=G, 2=RGB, 4=GA, 6=RGBA)
  if (bitDepth !== 8 || interlace !== 0 || ![0, 2, 4, 6].includes(colorType)) {
    return null;
  }
  const bpp = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const stride = width * bpp;
  const expectedBytes = (stride + 1) * height;
  if (expectedBytes > 80 * 1024 * 1024) return null;

  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatParts));
  } catch {
    return null;
  }
  if (raw.length < expectedBytes) return null;

  const pixels = new Uint8Array(width * height * bpp);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const byte = raw[srcOff + x];
      const left = x >= bpp ? pixels[dstOff + x - bpp] : 0;
      const up = y > 0 ? pixels[dstOff - stride + x] : 0;
      const upLeft = y > 0 && x >= bpp ? pixels[dstOff - stride + x - bpp] : 0;
      let val = byte;
      if (filter === 1) val = (byte + left) & 0xff;
      else if (filter === 2) val = (byte + up) & 0xff;
      else if (filter === 3) val = (byte + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (byte + paeth(left, up, upLeft)) & 0xff;
      pixels[dstOff + x] = val;
    }
  }

  // Échantillonnage grille 9x8 en luminance
  const grid = new Float64Array(9 * 8);
  for (let gy = 0; gy < 8; gy++) {
    const py = Math.min(height - 1, Math.floor(((gy + 0.5) / 8) * height));
    for (let gx = 0; gx < 9; gx++) {
      const px = Math.min(width - 1, Math.floor(((gx + 0.5) / 9) * width));
      const idx = (py * width + px) * bpp;
      const lum =
        bpp === 1 || bpp === 2
          ? pixels[idx]
          : 0.299 * pixels[idx] + 0.587 * pixels[idx + 1] + 0.114 * pixels[idx + 2];
      grid[gy * 9 + gx] = lum;
    }
  }

  let bits = 0n;
  for (let gy = 0; gy < 8; gy++) {
    for (let gx = 0; gx < 8; gx++) {
      bits <<= 1n;
      if (grid[gy * 9 + gx] > grid[gy * 9 + gx + 1]) bits |= 1n;
    }
  }
  return bits;
}

function dHashSimilarity(a, b) {
  let diff = a ^ b;
  let dist = 0;
  while (diff > 0n) {
    dist += Number(diff & 1n);
    diff >>= 1n;
  }
  return Math.round(((64 - dist) / 64) * 100);
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** Lecteur ZIP sécurisé (STORE + DEFLATE, limites anti-bombe & anti Zip-Slip) */
function readZipEntriesSafe(buffer, slug) {
  if (buffer.length < 22 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new Error(`${slug}: signature ZIP invalide.`);
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error(`${slug}: fin de répertoire central ZIP introuvable.`);

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  if (totalEntries === 0 || totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`${slug}: nombre de fichiers ZIP hors limites (${totalEntries}, max ${MAX_ZIP_ENTRIES}).`);
  }

  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  const entries = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`${slug}: entrée centrale ZIP corrompue.`);
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compSize = buffer.readUInt32LE(cursor + 20);
    const uncompSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (
      !name ||
      name.startsWith('/') ||
      name.includes('\\') ||
      name.includes('..') ||
      name.includes('\0') ||
      name.startsWith('__MACOSX/') ||
      name.split('/').some((seg) => seg.startsWith('.'))
    ) {
      throw new Error(`${slug}: chemin ZIP non autorisé (${name}).`);
    }
    if (name.endsWith('/')) continue;

    const ext = path.extname(name).toLowerCase();
    if (!ALLOWED_INNER_EXTS.has(ext)) {
      throw new Error(
        `${slug}: extension de fichier interdite dans l'archive (${name} — autorisées : .json, .png, .jpg, .webp, .pdf).`
      );
    }

    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw new Error(`${slug}: taille décompressée excessive (> 32 Mo, protection anti-bombe ZIP).`);
    }

    const lNameLen = buffer.readUInt16LE(localOffset + 26);
    const lExtraLen = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    if (start + compSize > buffer.length) {
      throw new Error(`${slug}: entrée ZIP tronquée (${name}).`);
    }
    const slice = buffer.subarray(start, start + compSize);
    let data;
    if (method === 0) {
      data = slice;
    } else if (method === 8) {
      data = zlib.inflateRawSync(slice, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
    } else {
      throw new Error(`${slug}: méthode ZIP non supportée (${method}).`);
    }

    entries.push({ name, ext, data });
  }
  return entries;
}

function validateAndCollect() {
  if (!fs.existsSync(SKINS_DIR)) {
    return { items: [], similarityAlerts: [] };
  }
  const items = [];
  const fingerprints = [];
  const seenSlugs = new Set();

  for (const consoleEntry of fs.readdirSync(SKINS_DIR, { withFileTypes: true })) {
    if (!consoleEntry.isDirectory()) continue;
    const consoleId = consoleEntry.name.toLowerCase();
    if (!ALLOWED_CONSOLES.has(consoleId)) {
      throw new Error(`Dossier console inconnu : skins/${consoleEntry.name}`);
    }

    const consoleDir = path.join(SKINS_DIR, consoleEntry.name);
    for (const skinEntry of fs.readdirSync(consoleDir, { withFileTypes: true })) {
      if (!skinEntry.isDirectory()) continue;
      const slug = skinEntry.name;
      if (!/^[a-z0-9][a-z0-9-_]{1,63}$/.test(slug)) {
        throw new Error(`Slug invalide : ${slug} (autorisé : a-z, 0-9, -, _)`);
      }
      if (seenSlugs.has(slug)) {
        throw new Error(`Slug en double : ${slug}`);
      }
      seenSlugs.add(slug);

      const dir = path.join(consoleDir, slug);
      const files = fs.readdirSync(dir);
      const metaPath = path.join(dir, 'meta.json');
      const previewPath = path.join(dir, 'preview.png');
      const archiveName = files.find((f) =>
        ALLOWED_ARCHIVE_EXTS.has(path.extname(f).toLowerCase())
      );

      if (!fs.existsSync(metaPath)) throw new Error(`${slug}: meta.json manquant.`);
      if (!fs.existsSync(previewPath)) throw new Error(`${slug}: preview.png manquant.`);
      if (!archiveName) throw new Error(`${slug}: fichier .seromskin introuvable.`);

      // 1. Validation stricte de preview.png (magic bytes PNG + taille)
      const previewBuf = fs.readFileSync(previewPath);
      if (previewBuf.length === 0 || previewBuf.length > MAX_PREVIEW_BYTES) {
        throw new Error(`${slug}: preview.png hors limites (> 4 Mo).`);
      }
      if (!isPng(previewBuf)) {
        throw new Error(`${slug}: preview.png doit être un véritable fichier PNG (magic bytes invalides).`);
      }
      const previewDHash = computePngDHash(previewBuf);

      // 2. Validation stricte de l'archive skin
      const archivePath = path.join(dir, archiveName);
      const archiveStat = fs.statSync(archivePath);
      if (archiveStat.size === 0 || archiveStat.size > MAX_SKIN_BYTES) {
        throw new Error(`${slug}: taille d'archive invalide (${archiveStat.size} octets, max 15 Mo).`);
      }

      const meta = parseSafeJson(fs.readFileSync(metaPath, 'utf8'), `${slug}/meta.json`);
      if (!meta.name || !meta.author) {
        throw new Error(`${slug}: meta.json doit contenir "name" et "author".`);
      }
      if (meta.consoleId && meta.consoleId !== consoleId) {
        throw new Error(`${slug}: consoleId "${meta.consoleId}" différent du dossier "${consoleId}".`);
      }

      const zipBuf = fs.readFileSync(archivePath);
      const entries = readZipEntriesSafe(zipBuf, slug);

      const infoEntry = entries.find((e) => /(^|\/)info\.json$/i.test(e.name));
      if (!infoEntry) {
        throw new Error(`${slug}: info.json introuvable dans ${archiveName}.`);
      }
      const infoJson = parseSafeJson(infoEntry.data.toString('utf8'), `${slug}/info.json`);
      const reps = infoJson?.representations?.iphone ?? infoJson?.representations?.ipad ?? {};
      const portraitRep = reps?.edgeToEdge?.portrait || reps?.standard?.portrait || null;
      const landscapeRep = reps?.edgeToEdge?.landscape || reps?.standard?.landscape || null;
      const hasPortrait = Boolean(portraitRep);
      const hasLandscape = Boolean(landscapeRep);
      if (!hasPortrait && !hasLandscape) {
        throw new Error(`${slug}: aucune représentation portrait ou paysage dans info.json.`);
      }

      // Vérifie la présence obligatoire du bouton MENU dans chaque représentation .seromskin
      if (path.extname(archiveName).toLowerCase() === '.seromskin') {
        for (const [oriLabel, repObj] of [['portrait', portraitRep], ['landscape', landscapeRep]]) {
          if (!repObj) continue;
          const repItems = Array.isArray(repObj.items) ? repObj.items : [];
          const hasMenu = repItems.some(
            (it) =>
              Array.isArray(it?.inputs) &&
              it.inputs.some((inp) => /^(menu|pause)$/i.test(String(inp)))
          );
          if (!hasMenu) {
            throw new Error(`${slug}: bouton obligatoire "menu" manquant dans la vue ${oriLabel}.`);
          }
        }
      }

      // 3. Validation magic bytes de chaque asset + calcul empreintes anti-plagiat
      const assetHashes = new Set();
      const assetDHashes = [];
      let studioDerivedFrom = null;

      for (const e of entries) {
        if (e.ext === '.json') {
          const parsed = parseSafeJson(e.data.toString('utf8'), `${slug}/${e.name}`);
          if (/(^|\/)studio\.json$/i.test(e.name) && parsed?.derivedFrom) {
            studioDerivedFrom = parsed.derivedFrom;
          }
        } else if (e.ext === '.png') {
          if (!isPng(e.data)) {
            throw new Error(`${slug}: ${e.name} n'est pas un véritable PNG (magic bytes invalides).`);
          }
          assetHashes.add(sha256Hex(e.data));
          const dh = computePngDHash(e.data);
          if (dh !== null) assetDHashes.push({ name: e.name, hash: dh });
        } else if (e.ext === '.jpg' || e.ext === '.jpeg') {
          if (!isJpeg(e.data)) {
            throw new Error(`${slug}: ${e.name} n'est pas un véritable JPEG.`);
          }
          assetHashes.add(sha256Hex(e.data));
        } else if (e.ext === '.webp') {
          if (!isWebp(e.data)) {
            throw new Error(`${slug}: ${e.name} n'est pas un véritable WebP.`);
          }
          assetHashes.add(sha256Hex(e.data));
        } else if (e.ext === '.pdf') {
          if (!isSafePdf(e.data)) {
            throw new Error(`${slug}: ${e.name} PDF invalide ou contenant des scripts interdits.`);
          }
          assetHashes.add(sha256Hex(e.data));
        }
      }

      const derivedFrom =
        meta.derivedFrom || infoJson.derivedFrom || studioDerivedFrom || null;
      const cleanDerivedFrom =
        derivedFrom && typeof derivedFrom === 'object'
          ? {
              skinId: String(derivedFrom.skinId || '').slice(0, 80),
              name: String(derivedFrom.name || '').slice(0, 80),
              author: String(derivedFrom.author || '').slice(0, 60),
            }
          : null;

      const relBase = `skins/${consoleId}/${slug}`;
      const id = `${consoleId}-${slug}`;
      const entryObj = {
        id,
        slug,
        name: String(meta.name).trim(),
        author: String(meta.author).trim(),
        authorUrl:
          typeof meta.authorUrl === 'string' && /^https:\/\//i.test(meta.authorUrl.trim())
            ? meta.authorUrl.trim()
            : null,
        consoleId,
        version: String(meta.version || '1.0.0'),
        license: String(meta.license || 'CC-BY-4.0'),
        descriptionFr: String(meta.descriptionFr || meta.description || '').trim(),
        descriptionEn: String(meta.descriptionEn || meta.description || '').trim(),
        tags: Array.isArray(meta.tags) ? meta.tags.map(String).slice(0, 6) : [],
        hasPortrait,
        hasLandscape,
        fileName: archiveName,
        sizeBytes: archiveStat.size,
        downloadUrl: `${RAW_BASE}/${relBase}/${encodeURIComponent(archiveName)}`,
        previewUrl: `${RAW_BASE}/${relBase}/preview.png`,
        official: Boolean(meta.official),
        derivedFrom: cleanDerivedFrom,
        updatedAt: meta.updatedAt || new Date().toISOString().slice(0, 10),
      };

      items.push(entryObj);
      fingerprints.push({
        id,
        name: entryObj.name,
        author: entryObj.author,
        consoleId,
        derivedFrom: cleanDerivedFrom,
        assetHashes,
        assetDHashes,
        previewDHash,
      });
    }
  }

  // 4. Contrôle anti-plagiat croisé (SHA-256 exact + dHash perceptuel >= 88 %)
  const similarityAlerts = [];
  for (let i = 0; i < fingerprints.length; i++) {
    for (let j = i + 1; j < fingerprints.length; j++) {
      const a = fingerprints[i];
      const b = fingerprints[j];
      let maxSim = 0;
      let reason = '';

      for (const h of a.assetHashes) {
        if (b.assetHashes.has(h)) {
          maxSim = 100;
          reason = 'asset binaire identique (SHA-256)';
          break;
        }
      }
      if (maxSim < 100 && a.consoleId === b.consoleId) {
        for (const da of a.assetDHashes) {
          for (const db of b.assetDHashes) {
            if (da.name.includes('thumbstick') || db.name.includes('thumbstick')) continue;
            const sim = dHashSimilarity(da.hash, db.hash);
            if (sim > maxSim) {
              maxSim = sim;
              reason = `ressemblance visuelle dHash (${da.name} vs ${db.name})`;
            }
          }
        }
      }

      if (maxSim >= 88) {
        const declared =
          a.derivedFrom?.skinId === b.id || b.derivedFrom?.skinId === a.id;
        similarityAlerts.push({
          skinA: `${a.id} (${a.author})`,
          skinB: `${b.id} (${b.author})`,
          similarity: maxSim,
          reason,
          declaredRemix: declared,
        });
      }
    }
  }

  items.sort((a, b) => {
    if (a.official !== b.official) return a.official ? -1 : 1;
    return a.name.localeCompare(b.name, 'fr');
  });

  return { items, similarityAlerts };
}

const { items: skins, similarityAlerts } = validateAndCollect();
const catalog = {
  schemaVersion: 1,
  repository: 'https://github.com/uRl-WS/SeROM-Android-Skins',
  generatedAt: new Date().toISOString(),
  count: skins.length,
  skins,
};

if (writeReport) {
  const lines = [
    '## Rapport automatique de sécurité & anti-plagiat SéROM',
    '',
    `- **Skins validés** : ${skins.length}`,
    '- **Contrôles sécurité** : ✅ ZIP valide (≤ 15 Mo / ≤ 32 Mo décompressé / ≤ 64 fichiers), ✅ zéro SVG/script/HTML/JS, ✅ magic bytes PNG/JPG/WebP vérifiés, ✅ anti-pollution JSON, ✅ bouton `MENU` obligatoire présent.',
    '',
  ];
  if (similarityAlerts.length === 0) {
    lines.push('- **Contrôle anti-plagiat (SHA-256 + dHash visuel)** : ✅ Aucune copie suspecte détectée.');
  } else {
    lines.push('### ⚠️ Alertes de similarité détectées');
    for (const al of similarityAlerts) {
      const badge = al.declaredRemix ? 'ℹ️ Remix déclaré' : '🚨 Copie non déclarée à vérifier';
      lines.push(`- **${badge} (${al.similarity} %)** : \`${al.skinA}\` ↔ \`${al.skinB}\` — ${al.reason}`);
    }
  }
  lines.push('');
  lines.push('### Catalogue actuel');
  for (const s of skins) {
    const deriv = s.derivedFrom ? ` · *Remix de \`${s.derivedFrom.skinId}\` (${s.derivedFrom.author})*` : '';
    lines.push(`- **${s.name}** (\`${s.consoleId}\`) par **${s.author}** — ${(s.sizeBytes / 1024).toFixed(0)} Ko${deriv}`);
  }
  fs.writeFileSync(REPORT_PATH, `${lines.join('\n')}\n`, 'utf8');
}

if (similarityAlerts.length > 0) {
  for (const al of similarityAlerts) {
    console.warn(
      `[anti-plagiat] ${al.declaredRemix ? 'Remix déclaré' : 'ALERTE COPIE'} (${al.similarity} %) : ${al.skinA} <-> ${al.skinB} (${al.reason})`
    );
  }
}

if (checkOnly) {
  console.log(`[build-catalog] Validation sécurité OK : ${skins.length} skin(s) conforme(s).`);
} else {
  fs.writeFileSync(CATALOG_PATH, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  console.log(`[build-catalog] catalog.json généré (${skins.length} skin(s)).`);
}
