/**
 * @author Thomas Perrot <thomas.perrot35@gmail.com>
 * @copyright Copyright (c) 2026 Thomas Perrot.
 * @license MIT
 *
 * Valide chaque skin dans `skins/<console>/<slug>/` et génère `catalog.json`
 * pour la galerie communautaire https://serom.app/skins (zéro dépendance externe).
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = process.cwd();
const SKINS_DIR = path.join(ROOT, 'skins');
const CATALOG_PATH = path.join(ROOT, 'catalog.json');
const RAW_BASE = 'https://raw.githubusercontent.com/uRl-WS/SeROM-Android-Skins/main';
const MAX_SKIN_BYTES = 15 * 1024 * 1024;
const ALLOWED_CONSOLES = new Set([
  'gb', 'gbc', 'gba', 'ds', 'nes', 'snes', 'md', 'gg', 'n64', 'ps1', 'psp',
]);
const ALLOWED_ARCHIVE_EXTS = new Set(['.seromskin', '.deltaskin', '.manicskin', '.gammaskin']);

const checkOnly = process.argv.includes('--check');

/** Lecteur minimal d'entrées ZIP (Central Directory, STORE + DEFLATE) sans dépendance */
function readZipEntries(buffer) {
  if (buffer.length < 22 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new Error('Signature ZIP invalide (entête PK absent).');
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Fin de répertoire central ZIP (EOCD) introuvable.');

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  const entries = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Entrée centrale ZIP corrompue.');
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compSize = buffer.readUInt32LE(cursor + 20);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    entries.push({
      name,
      method,
      compSize,
      localOffset,
      readData() {
        const lNameLen = buffer.readUInt16LE(localOffset + 26);
        const lExtraLen = buffer.readUInt16LE(localOffset + 28);
        const start = localOffset + 30 + lNameLen + lExtraLen;
        const slice = buffer.subarray(start, start + compSize);
        if (method === 0) return slice;
        if (method === 8) return zlib.inflateRawSync(slice);
        throw new Error(`Méthode de compression ZIP non prise en charge (${method}).`);
      },
    });
  }
  return entries;
}

function validateAndCollect() {
  if (!fs.existsSync(SKINS_DIR)) {
    return [];
  }
  const items = [];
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

      const archivePath = path.join(dir, archiveName);
      const archiveStat = fs.statSync(archivePath);
      if (archiveStat.size === 0 || archiveStat.size > MAX_SKIN_BYTES) {
        throw new Error(`${slug}: taille d'archive invalide (${archiveStat.size} octets, max 15 Mo).`);
      }

      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (!meta.name || !meta.author) {
        throw new Error(`${slug}: meta.json doit contenir "name" et "author".`);
      }
      if (meta.consoleId && meta.consoleId !== consoleId) {
        throw new Error(`${slug}: consoleId "${meta.consoleId}" différent du dossier "${consoleId}".`);
      }

      const zipBuf = fs.readFileSync(archivePath);
      const entries = readZipEntries(zipBuf);
      for (const e of entries) {
        if (e.name.startsWith('__MACOSX/') || e.name.includes('..')) {
          throw new Error(`${slug}: entrée ZIP interdite détectée (${e.name}).`);
        }
      }
      const infoEntry = entries.find((e) => /(^|\/)info\.json$/i.test(e.name));
      if (!infoEntry) {
        throw new Error(`${slug}: info.json introuvable dans ${archiveName}.`);
      }
      const infoJson = JSON.parse(infoEntry.readData().toString('utf8'));
      const reps = infoJson?.representations?.iphone ?? infoJson?.representations?.ipad ?? {};
      const hasPortrait = Boolean(
        reps?.edgeToEdge?.portrait || reps?.standard?.portrait
      );
      const hasLandscape = Boolean(
        reps?.edgeToEdge?.landscape || reps?.standard?.landscape
      );
      if (!hasPortrait && !hasLandscape) {
        throw new Error(`${slug}: aucune représentation portrait ou paysage dans info.json.`);
      }

      const relBase = `skins/${consoleId}/${slug}`;
      items.push({
        id: `${consoleId}-${slug}`,
        slug,
        name: String(meta.name).trim(),
        author: String(meta.author).trim(),
        authorUrl: typeof meta.authorUrl === 'string' ? meta.authorUrl.trim() : null,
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
        updatedAt: meta.updatedAt || new Date().toISOString().slice(0, 10),
      });
    }
  }

  items.sort((a, b) => {
    if (a.official !== b.official) return a.official ? -1 : 1;
    return a.name.localeCompare(b.name, 'fr');
  });

  return items;
}

const skins = validateAndCollect();
const catalog = {
  schemaVersion: 1,
  repository: 'https://github.com/uRl-WS/SeROM-Android-Skins',
  generatedAt: new Date().toISOString(),
  count: skins.length,
  skins,
};

if (checkOnly) {
  console.log(`[build-catalog] Validation OK : ${skins.length} skin(s) conforme(s).`);
} else {
  fs.writeFileSync(CATALOG_PATH, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  console.log(`[build-catalog] catalog.json généré (${skins.length} skin(s)).`);
}
