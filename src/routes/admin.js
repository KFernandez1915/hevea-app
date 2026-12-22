const express = require('express');
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const db = require('../db');
const { exigerAdmin } = require('../middleware/auth');
const { genererMotDePasseTemporaire, genererIdentifiant, periodeCourante, formaterPeriode } = require('../utils/helpers');
const { envoyerIdentifiantsParSms } = require('../utils/sms');
const { genererExcelRecap, genererExcelRecapSimplifie, genererExcelRecapNomPoids, genererPdfRecap, genererExcelHistorique, genererPdfHistorique } = require('../utils/export');
const { upload, typeDepuisMime, UPLOAD_DIR } = require('../utils/upload');
const { recupererActualites, etatSources } = require('../utils/actualites');
const { verifieToken } = require('../middleware/csrf');
const { validateBody, validateParamsId, validateQuery, validateMultipartBody } = require('../middleware/validation');

const router = express.Router();
router.use(exigerAdmin);
router.use(validateParamsId);
router.use(validateQuery);

// Validation explicite des données entrantes à la frontière de l'API.
// Les routes multipart sont validées après multer, lorsque req.body est disponible.
router.use((req, res, next) => {
  if (req.method === 'GET' || req.is('multipart/form-data')) return next();

  const pathName = req.path;
  let schema = null;
  if (req.method === 'POST') {
    if (pathName === '/planteurs') schema = 'planteurCreate';
    else if (/^\/planteurs\/\d+$/.test(pathName)) schema = 'planteurUpdate';
    else if (/^\/planteurs\/\d+\/(supprimer|reactiver|supprimer-definitivement)$/.test(pathName)) schema = 'csrfOnly';
    else if (pathName === '/mois/prix') schema = 'prix';
    else if (pathName === '/mois/pesee') schema = 'pesee';
    else if (/^\/pesees\/\d+\/supprimer$/.test(pathName)) schema = 'csrfOnly';
    else if (/^\/informations\/\d+\/supprimer$/.test(pathName)) schema = 'csrfOnly';
    else if (pathName === '/actualites/sources') schema = 'actualiteSource';
    else if (/^\/actualites\/sources\/\d+\/(toggle|supprimer)$/.test(pathName)) schema = 'csrfOnly';
    else if (pathName === '/actualites/manuelles') schema = 'actualiteManuelle';
    else if (/^\/actualites\/manuelles\/\d+\/supprimer$/.test(pathName)) schema = 'csrfOnly';
  }
  if (!schema) return next();
  return validateBody(schema)(req, res, next);
});

// Normalisation stricte des noms/prénoms : espaces propres + majuscules françaises.
function normaliserNom(valeur) {
  return String(valeur || '').trim().replace(/\s+/g, ' ').toLocaleUpperCase('fr-FR');
}

// Tri selon les règles de l'alphabet français, indépendant de la casse.
function trierPlanteursFrancais(planteurs) {
  return planteurs.sort((a, b) => {
    const nom = String(a.nom || '').localeCompare(String(b.nom || ''), 'fr', { sensitivity: 'base', ignorePunctuation: true });
    if (nom !== 0) return nom;
    return String(a.prenoms || '').localeCompare(String(b.prenoms || ''), 'fr', { sensitivity: 'base', ignorePunctuation: true });
  });
}

function nomCompletFrancais(a) {
  return `${a.nom || ''} ${a.prenoms || ''}`.trim();
}

function calculerRecap(periode) {
  const prixRow = db.prepare('SELECT prix_kg FROM prix_mois WHERE periode = ?').get(periode);
  const prixKg = prixRow ? prixRow.prix_kg : null;

  const lignes = db.prepare(`
    SELECT p.id AS planteur_id,
           (p.nom || ' ' || p.prenoms) AS nom_complet,
           p.contact AS contact,
           p.contact_paiement AS contact_paiement,
           p.moyen_paiement AS moyen_paiement,
           COUNT(pz.id) AS nb_pesees,
           COALESCE(SUM(pz.poids_kg), 0) AS poids_total
    FROM planteurs p
    JOIN pesees pz ON pz.planteur_id = p.id AND pz.periode = ?
    WHERE p.statut = 'actif'
    GROUP BY p.id
  `).all(periode).map((l) => ({
    ...l,
    montant: prixKg ? l.poids_total * prixKg : 0,
  }));

  lignes.sort((a, b) => String(a.nom_complet || '').localeCompare(String(b.nom_complet || ''), 'fr', { sensitivity: 'base', ignorePunctuation: true }));

  const totaux = lignes.reduce((acc, l) => ({
    nb_pesees: acc.nb_pesees + l.nb_pesees,
    poids_total: acc.poids_total + l.poids_total,
    montant: acc.montant + l.montant,
  }), { nb_pesees: 0, poids_total: 0, montant: 0 });

  return { prixKg, lignes, totaux };
}

// --- Tableau de bord ---
router.get('/', (req, res) => {
  const periode = req.query.periode || periodeCourante();
  const { prixKg, lignes, totaux } = calculerRecap(periode);
  const nbPlanteursActifs = db.prepare("SELECT COUNT(*) AS n FROM planteurs WHERE statut = 'actif'").get().n;

  // Toutes les pesees de tous les planteurs actifs, chronologiquement, pour
  // tracer le graphique d'evolution du poids a chaque pesee.
  const toutesLesPesees = db.prepare(`
    SELECT pz.date_pesee, pz.poids_kg, (p.nom || ' ' || p.prenoms) AS nom_complet
    FROM pesees pz
    JOIN planteurs p ON p.id = pz.planteur_id
    WHERE p.statut = 'actif'
    ORDER BY pz.date_pesee ASC, pz.id ASC
  `).all();

  res.render('admin/dashboard', {
    adminNom: req.session.adminNom,
    periode, prixKg, lignes, totaux, nbPlanteursActifs, toutesLesPesees,
  });
});

// --- Gestion des planteurs ---
router.get('/planteurs', (req, res) => {
  const q = String(req.query.q || '').trim().toLocaleUpperCase('fr-FR');
  let planteurs;
  if (q) {
    const like = `%${q}%`;
    planteurs = db.prepare(`
      SELECT * FROM planteurs
      WHERE statut = 'actif' AND (nom LIKE ? OR prenoms LIKE ? OR identifiant LIKE ?)
    `).all(like, like, like);
  } else {
    planteurs = db.prepare("SELECT * FROM planteurs WHERE statut = 'actif'").all();
  }
  trierPlanteursFrancais(planteurs);
  const { n: nbCorbeille } = db.prepare("SELECT COUNT(*) AS n FROM planteurs WHERE statut = 'inactif'").get();
  res.render('admin/planteurs', { adminNom: req.session.adminNom, planteurs, q, message: req.query.message || null, nbCorbeille });
});

router.get('/planteurs/nouveau', (req, res) => {
  res.render('admin/planteur-form', { adminNom: req.session.adminNom, planteur: null, erreur: null });
});

router.post('/planteurs', async (req, res) => {
  const { contact, contact_paiement, moyen_paiement } = req.body;
  const nom = normaliserNom(req.body.nom);
  const prenoms = normaliserNom(req.body.prenoms);
  if (!nom || !prenoms) {
    return res.render('admin/planteur-form', { adminNom: req.session.adminNom, planteur: { ...req.body, nom, prenoms }, erreur: 'Nom et prenoms sont obligatoires.' });
  }
  const existants = new Set(db.prepare('SELECT identifiant FROM planteurs').all().map((r) => r.identifiant));
  const identifiant = genererIdentifiant(nom, prenoms, existants);
  const motDePasse = genererMotDePasseTemporaire();
  const hash = bcrypt.hashSync(motDePasse, 10);

  db.prepare(`
    INSERT INTO planteurs (nom, prenoms, contact, contact_paiement, moyen_paiement, identifiant, mot_de_passe_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(nom, prenoms, contact || null, contact_paiement || null, moyen_paiement || null, identifiant, hash);

  if (contact) {
    await envoyerIdentifiantsParSms(contact, identifiant, motDePasse);
  }

  res.redirect(`/admin/planteurs?message=${encodeURIComponent(`Planteur cree. Identifiant: ${identifiant} / Mot de passe temporaire: ${motDePasse}`)}`);
});

router.get('/planteurs/:id/modifier', (req, res) => {
  const planteur = db.prepare('SELECT * FROM planteurs WHERE id = ?').get(req.params.id);
  if (!planteur) return res.redirect('/admin/planteurs');
  res.render('admin/planteur-form', { adminNom: req.session.adminNom, planteur, erreur: null });
});

router.post('/planteurs/:id', (req, res) => {
  const nom = normaliserNom(req.body.nom);
  const prenoms = normaliserNom(req.body.prenoms);
  const { contact, contact_paiement, moyen_paiement } = req.body;
  db.prepare(`
    UPDATE planteurs
    SET nom = ?, prenoms = ?, contact = ?, contact_paiement = ?, moyen_paiement = ?
    WHERE id = ?
  `).run(nom, prenoms, contact || null, contact_paiement || null, moyen_paiement || null, req.params.id);
  res.redirect('/admin/planteurs?message=Planteur mis a jour.');
});

// Suppression logique : le planteur est deplace vers la corbeille (statut
// inactif + horodatage) et disparait de la liste principale. L'historique
// des pesees est conserve, la reactivation reste possible depuis la corbeille.
router.post('/planteurs/:id/supprimer', (req, res) => {
  db.prepare("UPDATE planteurs SET statut = 'inactif', supprime_le = ? WHERE id = ?").run(new Date().toISOString(), req.params.id);
  res.redirect('/admin/planteurs?message=Planteur deplace vers la corbeille.');
});

router.post('/planteurs/:id/reactiver', (req, res) => {
  db.prepare("UPDATE planteurs SET statut = 'actif', supprime_le = NULL WHERE id = ?").run(req.params.id);
  res.redirect('/admin/corbeille?message=Planteur restaure.');
});

// --- Corbeille (planteurs supprimes) ---
router.get('/corbeille', (req, res) => {
  const planteurs = db.prepare("SELECT * FROM planteurs WHERE statut = 'inactif' ORDER BY supprime_le DESC").all();
  res.render('admin/corbeille', { adminNom: req.session.adminNom, planteurs, message: req.query.message || null, erreur: req.query.erreur || null });
});

// Suppression definitive : uniquement possible depuis la corbeille, et
// uniquement si le planteur n'a aucune pesee enregistree (pour ne jamais
// perdre un historique de paiement reel). Sinon on bloque avec un message clair.
router.post('/planteurs/:id/supprimer-definitivement', (req, res) => {
  const planteur = db.prepare('SELECT * FROM planteurs WHERE id = ?').get(req.params.id);
  if (!planteur || planteur.statut !== 'inactif') {
    return res.redirect('/admin/corbeille?erreur=' + encodeURIComponent('Ce planteur doit dabord etre dans la corbeille.'));
  }
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM pesees WHERE planteur_id = ?').get(req.params.id);
  if (n > 0) {
    return res.redirect('/admin/corbeille?erreur=' + encodeURIComponent('Suppression definitive impossible : ce planteur a un historique de pesees.'));
  }
  db.prepare('DELETE FROM planteurs WHERE id = ?').run(req.params.id);
  res.redirect('/admin/corbeille?message=' + encodeURIComponent('Planteur supprime definitivement.'));
});

// --- Saisie mensuelle (prix + pesees) ---
router.get('/mois', (req, res) => {
  const periode = req.query.periode || periodeCourante();
  const prixRow = db.prepare('SELECT prix_kg FROM prix_mois WHERE periode = ?').get(periode);
  const planteurs = trierPlanteursFrancais(db.prepare("SELECT * FROM planteurs WHERE statut = 'actif'").all());
  const pesees = db.prepare(`
    SELECT pz.*, (p.nom || ' ' || p.prenoms) AS nom_complet
    FROM pesees pz JOIN planteurs p ON p.id = pz.planteur_id
    WHERE pz.periode = ?
    ORDER BY pz.date_pesee DESC
  `).all(periode);
  const planteursPesesIds = new Set(pesees.map(pz => pz.planteur_id));
  res.render('admin/mois', {
    adminNom: req.session.adminNom,
    periode, prixKg: prixRow ? prixRow.prix_kg : '', planteurs, pesees, planteursPesesIds,
    message: req.query.message || null,
  });
});

router.post('/mois/prix', (req, res) => {
  const { periode, prix_kg } = req.body;
  db.prepare(`
    INSERT INTO prix_mois (periode, prix_kg) VALUES (?, ?)
    ON CONFLICT(periode) DO UPDATE SET prix_kg = excluded.prix_kg
  `).run(periode, parseFloat(prix_kg));
  res.redirect(`/admin/mois?periode=${encodeURIComponent(periode)}&message=${encodeURIComponent('Prix du kg enregistre.')}`);
});

router.post('/mois/pesee', (req, res) => {
  const { periode, planteur_id, date_pesee, poids_kg } = req.body;
  const poids = parseFloat(poids_kg);
  if (!planteur_id || !poids || poids <= 0) {
    return res.redirect(`/admin/mois?periode=${encodeURIComponent(periode)}&message=${encodeURIComponent('Poids invalide.')}`);
  }
  const existante = db.prepare('SELECT id FROM pesees WHERE planteur_id = ? AND periode = ?').get(planteur_id, periode);
  if (existante) {
    return res.redirect(`/admin/mois?periode=${encodeURIComponent(periode)}&message=${encodeURIComponent('Ce planteur a deja ete pese ce mois. Utilisez le bouton Modifier pour changer son poids.')}`);
  }
  db.prepare(`
    INSERT INTO pesees (planteur_id, periode, date_pesee, poids_kg) VALUES (?, ?, ?, ?)
  `).run(planteur_id, periode, date_pesee || new Date().toISOString().slice(0, 10), poids);
  res.redirect(`/admin/mois?periode=${encodeURIComponent(periode)}&message=${encodeURIComponent('Pesee enregistree.')}`);
});

router.post('/pesees/:id/supprimer', (req, res) => {
  const pesee = db.prepare('SELECT * FROM pesees WHERE id = ?').get(req.params.id);
  db.prepare('DELETE FROM pesees WHERE id = ?').run(req.params.id);
  res.redirect(`/admin/mois?periode=${encodeURIComponent(pesee ? pesee.periode : '')}&message=${encodeURIComponent('Pesee supprimee.')}`);
});

router.post('/pesees/:id/modifier', (req, res) => {
  const { poids_kg, date_pesee } = req.body;
  const poids = parseFloat(poids_kg);
  if (!poids || poids <= 0) {
    const pesee = db.prepare('SELECT * FROM pesees WHERE id = ?').get(req.params.id);
    return res.redirect(`/admin/mois?periode=${encodeURIComponent(pesee ? pesee.periode : '')}&message=${encodeURIComponent('Poids invalide.')}`);
  }
  db.prepare('UPDATE pesees SET poids_kg = ?, date_pesee = ? WHERE id = ?').run(poids, date_pesee, req.params.id);
  const pesee = db.prepare('SELECT * FROM pesees WHERE id = ?').get(req.params.id);
  res.redirect(`/admin/mois?periode=${encodeURIComponent(pesee ? pesee.periode : '')}&message=${encodeURIComponent('Pesee modifiee.')}`);
});

// --- Recapitulatif mensuel ---
router.get('/recap', (req, res) => {
  const periode = req.query.periode || periodeCourante();
  const { prixKg, lignes, totaux } = calculerRecap(periode);
  res.render('admin/recap', { adminNom: req.session.adminNom, periode, prixKg, lignes, totaux });
});

router.get('/recap/export/excel', async (req, res) => {
  const periode = req.query.periode || periodeCourante();
  const { prixKg, lignes, totaux } = calculerRecap(periode);
  const buffer = await genererExcelRecap(periode, prixKg || 0, lignes, totaux);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="recap-${periode}.xlsx"`);
  res.send(Buffer.from(buffer));
});

router.get('/recap/export/excel-simplifie', async (req, res) => {
  const periode = req.query.periode || periodeCourante();
  const { lignes } = calculerRecap(periode);
  const buffer = await genererExcelRecapSimplifie(periode, lignes);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="contacts-planteurs-${periode}.xlsx"`);
  res.send(Buffer.from(buffer));
});

router.get('/recap/export/excel-nom-poids', async (req, res) => {
  const periode = req.query.periode || periodeCourante();
  const { prixKg, lignes } = calculerRecap(periode);
  const buffer = await genererExcelRecapNomPoids(periode, prixKg || 0, lignes);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="noms-poids-planteurs-${periode}.xlsx"`);
  res.send(Buffer.from(buffer));
});

router.get('/recap/export/pdf', async (req, res) => {
  const periode = req.query.periode || periodeCourante();
  const { prixKg, lignes, totaux } = calculerRecap(periode);
  const buffer = await genererPdfRecap(periode, prixKg || 0, lignes, totaux);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="recap-${periode}.pdf"`);
  res.send(buffer);
});

// --- Historique des mois ---
function construireHistorique() {
  const periodes = db.prepare('SELECT DISTINCT periode FROM pesees ORDER BY periode DESC').all().map((r) => r.periode);

  const lignesHistorique = periodes.map((periode) => {
    const { prixKg, lignes, totaux } = calculerRecap(periode);
    return {
      periode,
      libellePeriode: formaterPeriode(periode),
      prixKg,
      nbPlanteurs: lignes.length,
      nbPesees: totaux.nb_pesees,
      poidsTotal: totaux.poids_total,
      montantTotal: totaux.montant,
    };
  });

  const totauxGeneraux = lignesHistorique.reduce((acc, l) => ({
    nbPesees: acc.nbPesees + l.nbPesees,
    poidsTotal: acc.poidsTotal + l.poidsTotal,
    montantTotal: acc.montantTotal + l.montantTotal,
  }), { nbPesees: 0, poidsTotal: 0, montantTotal: 0 });

  return { periodes, lignesHistorique, totauxGeneraux };
}

router.get('/historique', (req, res) => {
  const { periodes, lignesHistorique, totauxGeneraux } = construireHistorique();
  res.render('admin/historique', { adminNom: req.session.adminNom, periodes, lignesHistorique, totauxGeneraux });
});

router.get('/historique/export/excel', async (req, res) => {
  const { lignesHistorique, totauxGeneraux } = construireHistorique();
  const buffer = await genererExcelHistorique(lignesHistorique, totauxGeneraux);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="historique-hevea.xlsx"');
  res.send(Buffer.from(buffer));
});

router.get('/historique/export/pdf', async (req, res) => {
  const { lignesHistorique, totauxGeneraux } = construireHistorique();
  const buffer = await genererPdfHistorique(lignesHistorique, totauxGeneraux);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'attachment; filename="historique-hevea.pdf"');
  res.send(buffer);
});

// --- Informations (annonces avec texte + image/video/audio) ---
router.get('/informations', (req, res) => {
  const informations = db.prepare('SELECT * FROM informations ORDER BY cree_le DESC').all();
  res.render('admin/informations', {
    adminNom: req.session.adminNom,
    informations,
    message: req.query.message || null,
    erreur: req.query.erreur || null,
  });
});

router.post('/informations', (req, res, next) => {
  upload.single('fichier')(req, res, (err) => {
    if (err) {
      return res.redirect(`/admin/informations?erreur=${encodeURIComponent(err.message)}`);
    }
    // Le middleware CSRF global ignore les requetes multipart/form-data (le
    // corps n'est pas encore parse a ce stade-la) : on verifie donc le jeton
    // manuellement ici, une fois que multer l'a extrait dans req.body.
    if (!verifieToken(req)) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(403).send('Session invalide ou expiree. Veuillez recharger la page et reessayer.');
    }
    validateMultipartBody(req, res, next);
  });
}, (req, res) => {
  const { titre, contenu } = req.body;
  if (!titre || !titre.trim()) {
    return res.redirect(`/admin/informations?erreur=${encodeURIComponent('Le titre est obligatoire.')}`);
  }
  const fichier = req.file;
  const fichierType = fichier ? typeDepuisMime(fichier.mimetype) : null;

  db.prepare(`
    INSERT INTO informations (titre, contenu, fichier_nom, fichier_type, fichier_mime)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    titre.trim(),
    contenu ? contenu.trim() : null,
    fichier ? fichier.filename : null,
    fichierType,
    fichier ? fichier.mimetype : null
  );

  res.redirect(`/admin/informations?message=${encodeURIComponent('Information publiee.')}`);
});

router.post('/informations/:id/supprimer', (req, res) => {
  const info = db.prepare('SELECT * FROM informations WHERE id = ?').get(req.params.id);
  if (info && info.fichier_nom) {
    // path.basename() retire tout segment ../ ou / avant la jointure, pour
    // empecher une traversee de repertoire meme si fichier_nom etait corrompu.
    const nomSecurise = path.basename(info.fichier_nom);
    const filePath = path.join(UPLOAD_DIR, nomSecurise);
    if (filePath.startsWith(UPLOAD_DIR)) {
      fs.unlink(filePath, () => {});
    }
  }
  db.prepare('DELETE FROM informations WHERE id = ?').run(req.params.id);
  res.redirect(`/admin/informations?message=${encodeURIComponent('Information supprimee.')}`);
});

// --- Actualites hevea (RSS + publications manuelles) ---
router.get('/actualites', async (req, res) => {
  let actualites = [];
  let erreurChargement = null;
  try {
    actualites = await recupererActualites({ forcerRafraichissement: req.query.rafraichir === '1' });
  } catch (err) {
    erreurChargement = 'Impossible de recuperer les actualites pour le moment.';
  }
  const sources = etatSources();
  res.render('admin/actualites', {
    adminNom: req.session.adminNom,
    actualites,
    sources,
    erreurChargement,
    message: req.query.message || null,
    erreur: req.query.erreur || null,
  });
});

router.post('/actualites/sources', (req, res) => {
  const { nom, url } = req.body;
  if (!nom || !nom.trim() || !url || !url.trim()) {
    return res.redirect('/admin/actualites?erreur=' + encodeURIComponent('Le nom et l\'URL du flux sont obligatoires.'));
  }
  let urlValide;
  try {
    urlValide = new URL(url.trim());
    if (!['http:', 'https:'].includes(urlValide.protocol)) throw new Error('protocole invalide');
  } catch {
    return res.redirect('/admin/actualites?erreur=' + encodeURIComponent('URL de flux invalide.'));
  }
  db.prepare('INSERT INTO actualites_sources (nom, url) VALUES (?, ?)').run(nom.trim(), urlValide.toString());
  res.redirect('/admin/actualites?message=' + encodeURIComponent('Source ajoutee.'));
});

router.post('/actualites/sources/:id/toggle', (req, res) => {
  const source = db.prepare('SELECT * FROM actualites_sources WHERE id = ?').get(req.params.id);
  if (source) {
    db.prepare('UPDATE actualites_sources SET actif = ? WHERE id = ?').run(source.actif ? 0 : 1, source.id);
  }
  res.redirect('/admin/actualites');
});

router.post('/actualites/sources/:id/supprimer', (req, res) => {
  db.prepare('DELETE FROM actualites_sources WHERE id = ?').run(req.params.id);
  res.redirect('/admin/actualites?message=' + encodeURIComponent('Source supprimee.'));
});

router.post('/actualites/manuelles', (req, res) => {
  const { titre, resume, lien } = req.body;
  if (!titre || !titre.trim()) {
    return res.redirect('/admin/actualites?erreur=' + encodeURIComponent('Le titre est obligatoire.'));
  }
  let lienValide = null;
  if (lien && lien.trim()) {
    try {
      const u = new URL(lien.trim());
      if (['http:', 'https:'].includes(u.protocol)) lienValide = u.toString();
    } catch {
      return res.redirect('/admin/actualites?erreur=' + encodeURIComponent('Lien invalide.'));
    }
  }
  db.prepare('INSERT INTO actualites_manuelles (titre, resume, lien) VALUES (?, ?, ?)')
    .run(titre.trim(), resume ? resume.trim() : null, lienValide);
  res.redirect('/admin/actualites?message=' + encodeURIComponent('Actualite publiee.'));
});

router.post('/actualites/manuelles/:id/supprimer', (req, res) => {
  db.prepare('DELETE FROM actualites_manuelles WHERE id = ?').run(req.params.id);
  res.redirect('/admin/actualites?message=' + encodeURIComponent('Actualite supprimee.'));
});



// --- Importation temporaire de la sauvegarde SQLite vers Neon (branche dev uniquement) ---
const multer = require('multer');
const migrationUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
const { Pool } = require('pg');
const migrationPool = process.env.NEON_MIGRATION_DATABASE_URL
  ? new Pool({ connectionString: process.env.NEON_MIGRATION_DATABASE_URL, max: 1, connectionTimeoutMillis: 10000, ssl: { rejectUnauthorized: true } })
  : null;
const MIGRATION_TABLES = Object.freeze({
  admins: ['id','nom','identifiant','mot_de_passe_hash','cree_le'],
  planteurs: ['id','nom','prenoms','contact','contact_paiement','moyen_paiement','identifiant','mot_de_passe_hash','mot_de_passe_temporaire','statut','cree_le','reset_code_hash','reset_expire_le','reset_tentatives','reset_demande_le','mdp_temp_expire_le','supprime_le','dernier_vu_informations_le'],
  pesees: ['id','planteur_id','periode','date_pesee','poids_kg','cree_le'],
  prix_mois: ['id','periode','prix_kg','defini_le'],
  informations: ['id','titre','contenu','fichier_nom','fichier_type','fichier_mime','cree_le'],
  actualites_sources: ['id','nom','url','actif','cree_le'],
  actualites_manuelles: ['id','titre','resume','lien','cree_le'],
  actualites: ['id','titre','contenu','lien','cree_le'],
  sources_rss: ['id','nom','url','actif','cree_le'],
});
const ORDRE_IMPORT = ['admins','planteurs','pesees','prix_mois','informations','actualites_sources','actualites_manuelles','actualites','sources_rss'];

router.get('/importer-neon', (req, res) => {
  if (!migrationPool) return res.status(503).send('Configuration temporaire de migration absente.');
  res.setHeader('Cache-Control', 'no-store, private');
  const token = String(req.session.csrfToken || '');
  return res.type('html').send('<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Import sécurisé</title><body style="font-family:Arial,sans-serif;max-width:680px;margin:48px auto;padding:20px;line-height:1.6"><h1>Importation de la sauvegarde Hévéa</h1><p>Copie vers la branche de développement Neon uniquement. Refus automatique si une des neuf tables contient déjà des lignes.</p><form method="post" enctype="multipart/form-data"><input type="hidden" name="_csrf" value="' + token + '"><label>Fichier JSON de sauvegarde<br><input type="file" name="sauvegarde" accept=".json,application/json" required></label><p><button type="submit">Importer la sauvegarde</button></p></form><p>Ce fichier contient des données personnelles et des empreintes de mots de passe. Ne le partagez pas.</p></body></html>');
});

router.post('/importer-neon', (req, res) => {
  migrationUpload.single('sauvegarde')(req, res, async (err) => {
    if (err) return res.status(400).send('Fichier refusé (10 Mo maximum).');
    if (!verifieToken(req)) return res.status(403).send('Session invalide. Rechargez la page.');
    if (!migrationPool) return res.status(503).send('Configuration temporaire de migration absente.');
    if (!req.file || req.file.mimetype !== 'application/json') return res.status(400).send('Choisissez le fichier JSON de sauvegarde.');
    let backup;
    try { backup = JSON.parse(req.file.buffer.toString('utf8')); }
    catch { return res.status(400).send('Le fichier JSON est illisible.'); }
    if (!backup || backup.format !== 'hevea-sqlite-export' || backup.version !== 1 || !backup.tables || typeof backup.tables !== 'object' || Array.isArray(backup.tables)) {
      return res.status(400).send('Format de sauvegarde non reconnu.');
    }
    for (const table of ORDRE_IMPORT) {
      const rows = backup.tables[table];
      if (!Array.isArray(rows) || rows.length > 50000 || !backup.comptages || backup.comptages[table] !== rows.length) {
        return res.status(400).send('Structure ou comptage invalide.');
      }
      for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row) || !Object.hasOwn(row, 'id') ||
            Object.keys(row).some((key) => !MIGRATION_TABLES[table].includes(key))) {
          return res.status(400).send('Une ligne contient des champs inattendus ou incomplets.');
        }
      }
    }
    if (Object.keys(backup.tables).some((name) => !Object.hasOwn(MIGRATION_TABLES, name))) {
      return res.status(400).send('La sauvegarde contient une table inconnue.');
    }
    const client = await migrationPool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'");
      const existingNames = new Set(existing.rows.map((r) => r.table_name));
      if (ORDRE_IMPORT.some((name) => !existingNames.has(name))) throw new Error('SCHEMA_INCOMPLET');
      const counts = await client.query('SELECT ' + ORDRE_IMPORT.map((name) => '(SELECT COUNT(*)::int FROM public."' + name + '") AS "' + name + '"').join(', '));
      if (ORDRE_IMPORT.some((name) => counts.rows[0][name] !== 0)) throw new Error('BASE_NON_VIDE');
      const resultCounts = {};
      for (const table of ORDRE_IMPORT) {
        for (const row of backup.tables[table]) {
          const columns = Object.keys(row);
          const values = columns.map((column) => row[column]);
          const placeholders = values.map((_, index) => '
// Cette route est protegee par router.use(exigerAdmin), defini plus haut.
// Elle exporte les donnees et les identifiants/hachages necessaires a la migration.
// Ne jamais exposer ce fichier publiquement : il contient des donnees personnelles.
router.get('/sauvegarde-complete', (req, res) => {
  const tables = [
    'admins',
    'planteurs',
    'pesees',
    'prix_mois',
    'informations',
    'actualites_sources',
    'actualites_manuelles',
    'actualites',
    'sources_rss',
  ];

  try {
    const donnees = {};
    const comptages = {};
    for (const table of tables) {
      // Les noms de tables proviennent exclusivement de la liste fixe ci-dessus.
      donnees[table] = db.prepare('SELECT * FROM "' + table + '" ORDER BY id').all();
      comptages[table] = donnees[table].length;
    }

    const sauvegarde = {
      format: 'hevea-sqlite-export',
      version: 1,
      genere_le: new Date().toISOString(),
      tables: donnees,
      comptages,
    };

    const date = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="hevea-sauvegarde-' + date + '.json"');
    res.setHeader('Cache-Control', 'no-store, private, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.status(200).send(JSON.stringify(sauvegarde));
  } catch (err) {
    console.error('[hevea-app] Echec de la sauvegarde complete:', err.message);
    return res.status(500).send('Impossible de generer la sauvegarde complete.');
  }
});

module.exports = router;
 + (index + 1));
          await client.query('INSERT INTO public."' + table + '" (' + columns.map((c) => '"' + c + '"').join(', ') + ') VALUES (' + placeholders.join(', ') + ')', values);
        }
        resultCounts[table] = backup.tables[table].length;
      }
      for (const table of ORDRE_IMPORT) {
        const seq = await client.query('SELECT pg_get_serial_sequence($1, $2) AS seq', ['public.' + table, 'id']);
        if (seq.rows[0].seq) {
          await client.query('SELECT setval($1::regclass, GREATEST(COALESCE((SELECT MAX(id) FROM public."' + table + '"), 1), 1), COALESCE((SELECT MAX(id) FROM public."' + table + '"), 0) > 0)', [seq.rows[0].seq]);
        }
      }
      await client.query('COMMIT');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).type('text').send('Importation terminée. Comptages :\n' + ORDRE_IMPORT.map((name) => name + ': ' + resultCounts[name]).join('\n'));
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      const message = error.message === 'BASE_NON_VIDE' ? 'Importation refusée : la base cible contient déjà des données.' :
        error.message === 'SCHEMA_INCOMPLET' ? 'Importation annulée : schéma cible incomplet.' :
        'Importation annulée : une contrainte ou une vérification a échoué. Aucune donnée n’a été validée.';
      console.error('[hevea-app] Import Neon annulé:', error.message);
      return res.status(409).type('text').send(message);
    } finally { client.release(); }
  });
});


// --- Sauvegarde complete temporaire pour migration SQLite -> PostgreSQL ---
// Cette route est protegee par router.use(exigerAdmin), defini plus haut.
// Elle exporte les donnees et les identifiants/hachages necessaires a la migration.
// Ne jamais exposer ce fichier publiquement : il contient des donnees personnelles.
router.get('/sauvegarde-complete', (req, res) => {
  const tables = [
    'admins',
    'planteurs',
    'pesees',
    'prix_mois',
    'informations',
    'actualites_sources',
    'actualites_manuelles',
    'actualites',
    'sources_rss',
  ];

  try {
    const donnees = {};
    const comptages = {};
    for (const table of tables) {
      // Les noms de tables proviennent exclusivement de la liste fixe ci-dessus.
      donnees[table] = db.prepare('SELECT * FROM "' + table + '" ORDER BY id').all();
      comptages[table] = donnees[table].length;
    }

    const sauvegarde = {
      format: 'hevea-sqlite-export',
      version: 1,
      genere_le: new Date().toISOString(),
      tables: donnees,
      comptages,
    };

    const date = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="hevea-sauvegarde-' + date + '.json"');
    res.setHeader('Cache-Control', 'no-store, private, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.status(200).send(JSON.stringify(sauvegarde));
  } catch (err) {
    console.error('[hevea-app] Echec de la sauvegarde complete:', err.message);
    return res.status(500).send('Impossible de generer la sauvegarde complete.');
  }
});

module.exports = router;
