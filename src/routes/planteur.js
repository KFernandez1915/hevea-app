const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db-postgres');
const { exigerPlanteur } = require('../middleware/auth');
const { periodeCourante } = require('../utils/helpers');
const { recupererActualites } = require('../utils/actualites');
const { validateBody } = require('../middleware/validation');

const router = express.Router();
router.use(exigerPlanteur);

router.use(async (req, res, next) => {
  try {
    const resultat = await db.query('SELECT statut FROM planteurs WHERE id = $1', [req.session.planteurId]);
    const planteur = resultat.rows[0];
    if (!planteur || planteur.statut !== 'actif') {
      return req.session.destroy(() => {
        res.redirect('/planteur/connexion?erreur=' + encodeURIComponent('Votre session est inactive, veuillez contacter l\'administrateur.'));
      });
    }
    next();
  } catch (error) { next(error); }
});

router.use(async (req, res, next) => {
  try {
    const resultat = await db.query('SELECT mot_de_passe_temporaire FROM planteurs WHERE id = $1', [req.session.planteurId]);
    const planteur = resultat.rows[0];
    res.locals.mdpTemporaire = !!(planteur && planteur.mot_de_passe_temporaire);
    next();
  } catch (error) { next(error); }
});

router.use(async (req, res, next) => {
  try {
    const resultat = await db.query(`
      SELECT COUNT(*) AS n FROM informations
      WHERE cree_le > COALESCE(
        (SELECT dernier_vu_informations_le FROM planteurs WHERE id = $1),
        TIMESTAMP '1970-01-01 00:00:00'
      )
    `, [req.session.planteurId]);
    res.locals.informationsNonLues = Number(resultat.rows[0].n);
    next();
  } catch (error) { next(error); }
});

async function recapPourPlanteur(planteurId, periode) {
  const prixResultat = await db.query('SELECT prix_kg FROM prix_mois WHERE periode = $1', [periode]);
  const prixKg = prixResultat.rows[0] ? Number(prixResultat.rows[0].prix_kg) : null;
  const aggResultat = await db.query(`
    SELECT COUNT(*) AS nb_pesees, COALESCE(SUM(poids_kg), 0) AS poids_total
    FROM pesees WHERE planteur_id = $1 AND periode = $2
  `, [planteurId, periode]);
  const peseesResultat = await db.query(
    'SELECT * FROM pesees WHERE planteur_id = $1 AND periode = $2 ORDER BY date_pesee',
    [planteurId, periode]
  );
  const agg = aggResultat.rows[0];
  const poidsTotal = Number(agg.poids_total);
  return {
    prixKg,
    nbPesees: Number(agg.nb_pesees),
    poidsTotal,
    montant: prixKg ? poidsTotal * prixKg : 0,
    pesees: peseesResultat.rows,
  };
}

router.get('/', async (req, res, next) => {
  try {
    const periode = periodeCourante();
    const resultat = await db.query('SELECT * FROM planteurs WHERE id = $1', [req.session.planteurId]);
    const planteur = resultat.rows[0];
    if (!planteur) return res.redirect('/planteur/connexion');
    const recap = await recapPourPlanteur(planteur.id, periode);
    const informationsResultat = await db.query('SELECT * FROM informations ORDER BY cree_le DESC LIMIT 5');
    const peseesResultat = await db.query(`
      SELECT date_pesee, poids_kg FROM pesees WHERE planteur_id = $1 ORDER BY date_pesee ASC, id ASC
    `, [planteur.id]);
    res.render('planteur/dashboard', {
      planteur, periode, recap,
      informationsRecentes: informationsResultat.rows,
      mesPesees: peseesResultat.rows,
    });
  } catch (error) { next(error); }
});

router.get('/historique', async (req, res, next) => {
  try {
    const resultat = await db.query('SELECT * FROM planteurs WHERE id = $1', [req.session.planteurId]);
    const planteur = resultat.rows[0];
    if (!planteur) return res.redirect('/planteur/connexion');
    const periodesResultat = await db.query(
      'SELECT DISTINCT periode FROM pesees WHERE planteur_id = $1 ORDER BY periode DESC',
      [planteur.id]
    );
    const historique = [];
    for (const ligne of periodesResultat.rows) {
      historique.push({ periode: ligne.periode, ...await recapPourPlanteur(planteur.id, ligne.periode) });
    }
    res.render('planteur/historique', { planteur, historique });
  } catch (error) { next(error); }
});

router.post('/mot-de-passe', validateBody('planteurPassword'), async (req, res, next) => {
  try {
    const { mot_de_passe_actuel, nouveau_mot_de_passe } = req.body;
    const resultat = await db.query('SELECT * FROM planteurs WHERE id = $1', [req.session.planteurId]);
    const planteur = resultat.rows[0];
    if (!planteur || !bcrypt.compareSync(mot_de_passe_actuel || '', planteur.mot_de_passe_hash)) {
      return res.redirect('/planteur?erreur=mdp');
    }
    const hash = bcrypt.hashSync(nouveau_mot_de_passe, 10);
    await db.query(`
      UPDATE planteurs
      SET mot_de_passe_hash = $1, mot_de_passe_temporaire = 0, mdp_temp_expire_le = NULL
      WHERE id = $2
    `, [hash, planteur.id]);
    res.redirect('/planteur?message=mdp_modifie');
  } catch (error) { next(error); }
});

router.get('/informations', async (req, res, next) => {
  try {
    const planteurResultat = await db.query(
      'SELECT dernier_vu_informations_le FROM planteurs WHERE id = $1',
      [req.session.planteurId]
    );
    const planteur = planteurResultat.rows[0] || {};
    const seuil = planteur.dernier_vu_informations_le || new Date(0);
    const infosResultat = await db.query('SELECT * FROM informations ORDER BY cree_le DESC');
    const informations = infosResultat.rows.map((info) => ({
      ...info, estNouveau: new Date(info.cree_le) > new Date(seuil),
    }));
    await db.query('UPDATE planteurs SET dernier_vu_informations_le = CURRENT_TIMESTAMP WHERE id = $1', [req.session.planteurId]);
    res.locals.informationsNonLues = 0;
    res.render('planteur/informations', { informations });
  } catch (error) { next(error); }
});

router.get('/actualites', async (req, res) => {
  let actualites = [];
  let erreurChargement = null;
  try {
    actualites = await recupererActualites();
  } catch (err) {
    erreurChargement = 'Impossible de recuperer les actualites pour le moment.';
  }
  res.render('planteur/actualites', { actualites, erreurChargement });
});

module.exports = router;
