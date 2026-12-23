# Proposer un skin communautaire / Submit a Community Skin

Merci de contribuer à la galerie officielle **[serom.app/skins](https://serom.app/skins)** !

## 1. Règles obligatoires (Modération)

Pour protéger la communauté et l’application SéROM, chaque soumission doit respecter ces règles :
- **Œuvre 100 % originale** dont vous êtes l’auteur (ou sous licence libre compatible CC BY 4.0 / CC0).
- **Zéro logo officiel** (Nintendo, Sony, PlayStation, PSP, Sega, Game Boy, etc.).
- **Zéro personnage, mascotte ou artwork sous copyright** (Mario, Pokémon, Zelda, Final Fantasy, etc.).
- **Archive propre** : poids maximal **15 Mo**, pas de dossier `__MACOSX/`, `info.json` valide, et **trou d’écran transparent** dans les PNG/PDF.
- **Consoles acceptées** : `gb`, `gbc`, `gba`, `ds`, `nes`, `snes`, `md`, `gg`, `n64`, `ps1`, `psp`.

---

## 2. Voie rapide (sans Git) — Recommandée

1. Créez votre skin sur **[serom.app/skins](https://serom.app/skins)** (onglet *Studio créateur*).
2. Téléchargez le fichier **`.seromskin`** et l’image **`preview.png`**.
3. Ouvrez le formulaire [**Proposer un skin**](https://github.com/uRl-WS/SeROM-Android-Skins/issues/new?template=submit-skin.yml), glissez-y vos fichiers et validez.
4. Une fois validé, votre skin est ajouté au dépôt et apparaît automatiquement sur **serom.app/skins** avec votre crédit d’auteur !

---

## 3. Voie développeur (Pull Request)

Ajoutez un dossier `skins/<console>/<slug>/` contenant exactement 3 fichiers :

```text
skins/
  psp/
    mon-skin-psp/
      mon-skin-psp.seromskin
      preview.png
      meta.json
```

### Format de `meta.json`

```json
{
  "slug": "mon-skin-psp",
  "name": "Mon Skin PSP",
  "author": "VotrePseudo",
  "authorUrl": "https://github.com/VotrePseudo",
  "consoleId": "psp",
  "version": "1.0.0",
  "license": "CC-BY-4.0",
  "descriptionFr": "Description courte en français.",
  "descriptionEn": "Short description in English.",
  "tags": ["dark", "minimal", "16:9"]
}
```

La GitHub Action valide automatiquement votre PR (`node scripts/build-catalog.mjs --check`).
Ne modifiez pas `catalog.json` à la main : il est régénéré automatiquement à chaque merge sur `main`.
