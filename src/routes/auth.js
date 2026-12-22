const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db-postgres');
const { genererMotDePasseTemporaireSecurise } = require('../utils/helpers');
const { limiterParIp } = require('../utils/rateLimit');
const { validateBody } = require('../middleware/validation');

const router = express.Router();

const MDP_TEMP_TTL_MS = 15 * 60 * 1000;
const RESET_MIN_INTERVAL_MS = 30 * 1000;
const RESET_MAX_TENTATIVES = 5;
const RESET_LOCKOUT_MS = 15 * 60 * 1000;

router.get('/admin/connexion', (req, res) => {
  res.render('login-admin', { erreur: null });
});

router.post('/admin/connexion', validateBody('auth'), async (req, res, next) => {
  try {
    const ip = req.ip || req.connection.remoteAddress;
    const { bloque } = limiterParIp('admin-connexion', ip, 10, 15 * 60 * 1000);
    if (bloque) return res.status(429).render('login-admin', { erreur: 'Trop de tentatives. Merci de réessayer plus tard.' });

    const { identifiant, mot_de_passe } = req.body;
    const resultat = await db.query('SELECT * FROM admins WHERE identifiant = $1 LIMIT 1', [identifiant]);
    const admin = resultat.rows[0];
    if (!admin || !bcrypt.compareSync(mot_de_passe || '', admin.mot_de_passe_hash)) {
      return res.render('login-admin', { erreur: 'Identifiant ou mot de passe incorrect.' });
    }

    req.session.regenerate((err) => {
      if (err) return res.status(500).send('Impossible de créer la session.');
      req.session.adminId = admin.id;
      req.session.adminNom = admin.nom;
      req.session.csrfToken = require('crypto').randomBytes(32).toString('hex');
      req.session.save(() => res.redirect('/admin'));
    });
  } catch (error) {
    next(error);
  }
});

router.post('/admin/deconnexion', (req, res) => {
  req.session.destroy(() => res.redirect('/admin/connexion'));
});

router.get('/planteur/connexion', (req, res) => {
  res.render('login-planteur', { erreur: req.query.erreur || null, message: req.query.message || null });
});

router.post('/planteur/connexion', validateBody('auth'), async (req, res, next) => {
  try {
    const { identifiant, mot_de_passe } = req.body;
    const MESSAGE_COMPTE_BLOQUE = 'Votre session est inactive, veuillez contacter l\'administrateur.';

    const resultat = await db.query('SELECT * FROM planteurs WHERE identifiant = $1 LIMIT 1', [identifiant]);
    const planteur = resultat.rows[0];
    if (!planteur || !bcrypt.compareSync(mot_de_passe || '', planteur.mot_de_passe_hash)) {
      return res.render('login-planteur', { erreur: 'Identifiant ou mot de passe incorrect.' });
    }
    if (planteur.statut !== 'actif') {
      return res.render('login-planteur', { erreur: MESSAGE_COMPTE_BLOQUE });
    }
    if (planteur.mot_de_passe_temporaire && planteur.mdp_temp_expire_le) {
      if (new Date(planteur.mdp_temp_expire_le).getTime() < Date.now()) {
        return res.render('login-planteur', { erreur: 'Ce mot de passe temporaire a expire. Merci d\'en redemander un nouveau.' });
      }
    }

    req.session.regenerate((err) => {
      if (err) return res.status(500).send('Impossible de créer la session.');
      req.session.planteurId = planteur.id;
      req.session.planteurNom = `${planteur.nom} ${planteur.prenoms}`;
      req.session.csrfToken = require('crypto').randomBytes(32).toString('hex');
      req.session.save(() => res.redirect('/planteur'));
    });
  } catch (error) {
    next(error);
  }
});

router.post('/planteur/deconnexion', (req, res) => {
  req.session.destroy(() => res.redirect('/planteur/connexion'));
});

router.get('/planteur/mot-de-passe-oublie', (req, res) => {
  res.render('planteur/mot-de-passe-oublie', { erreur: null });
});

router.post('/planteur/mot-de-passe-oublie', validateBody('passwordReset'), async (req, res, next) => {
  try {
    const ip = req.ip || req.connection.remoteAddress;
    const { bloque } = limiterParIp('mdp-oublie', ip, 20, 15 * 60 * 1000);
    if (bloque) {
      return res.render('planteur/mot-de-passe-oublie', {
        erreur: 'Trop de tentatives depuis cet appareil. Merci de reessayer dans quelques minutes.',
      });
    }

    const identifiant = (req.body.identifiant || '').trim();
    const telephoneSaisi = (req.body.telephone || '').replace(/\D/g, '');
    const erreurGenerique = 'Identifiant ou numero de telephone incorrect.';

    if (!identifiant || !telephoneSaisi) {
      return res.render('planteur/mot-de-passe-oublie', { erreur: 'Veuillez remplir tous les champs.' });
    }

    const resultat = await db.query("SELECT * FROM planteurs WHERE identifiant = $1 AND statut = 'actif' LIMIT 1", [identifiant]);
    const planteur = resultat.rows[0];
    const maintenant = Date.now();

    if (planteur && planteur.reset_tentatives >= RESET_MAX_TENTATIVES && planteur.reset_demande_le) {
      const depuisDernierEchec = maintenant - new Date(planteur.reset_demande_le).getTime();
      if (depuisDernierEchec < RESET_LOCKOUT_MS) {
        return res.render('planteur/mot-de-passe-oublie', { erreur: erreurGenerique });
      }
      await db.query('UPDATE planteurs SET reset_tentatives = 0 WHERE id = $1', [planteur.id]);
      planteur.reset_tentatives = 0;
    }

    const telephoneEnregistre = planteur && planteur.contact ? planteur.contact.replace(/\D/g, '') : null;
    const correspond = planteur && telephoneEnregistre && telephoneEnregistre.length >= 6 && telephoneEnregistre === telephoneSaisi;

    if (!correspond) {
      if (planteur) {
        await db.query(
          'UPDATE planteurs SET reset_tentatives = reset_tentatives + 1, reset_demande_le = $1 WHERE id = $2',
          [new Date(maintenant).toISOString(), planteur.id]
        );
      }
      return res.render('planteur/mot-de-passe-oublie', { erreur: erreurGenerique });
    }

    const derniereReussite = planteur.reset_demande_le ? new Date(planteur.reset_demande_le).getTime() : 0;
    if (planteur.reset_tentatives === 0 && maintenant - derniereReussite < RESET_MIN_INTERVAL_MS) {
      return res.render('planteur/mot-de-passe-oublie', {
        erreur: 'Une demande vient deja d\'etre traitee. Merci de patienter quelques secondes avant de reessayer.',
      });
    }

    const motDePasseTemporaire = genererMotDePasseTemporaireSecurise();
    const hash = bcrypt.hashSync(motDePasseTemporaire, 10);
    const expireLe = new Date(maintenant + MDP_TEMP_TTL_MS).toISOString();

    await db.query(`
      UPDATE planteurs
      SET mot_de_passe_hash = $1, mot_de_passe_temporaire = 1, mdp_temp_expire_le = $2,
          reset_tentatives = 0, reset_demande_le = $3
      WHERE id = $4
    `, [hash, expireLe, new Date(maintenant).toISOString(), planteur.id]);

    res.render('planteur/mot-de-passe-genere', {
      identifiant: planteur.identifiant,
      motDePasseTemporaire,
      dureeAffichageSecondes: 30,
      dureeValiditeMinutes: 15,
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
