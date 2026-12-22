const express = require('express');
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const db = require('../db-postgres');
const { exigerAdmin } = require('../middleware/auth');
const { genererMotDePasseTemporaire, genererIdentifiant, periodeCourante, formaterPeriode } = require('../utils/helpers');
const { envoyerIdentifiantsParSms } = require('../utils/sms');
const { genererExcelRecap, genererExcelRecapSimplifie, genererExcelRecapNomPoids, genererPdfRecap, genererExcelHistorique, genererPdfHistorique } = require('../utils/export');
const { upload, typeDepuisMime, UPLOAD_DIR } = require('../utils/upload');
const { recupererActualites, etatSources } = require('../utils/actualites');
const { verifieToken } = require('../middleware/csrf');
const { validateBody, validateParamsId, validateQuery, validateMultipartBody } = require('../middleware/validation');

const router = express.Router();
router.use(exigerAdmin, validateParamsId, validateQuery);
router.use((req, res, next) => {
  if (req.method === 'GET' || req.is('multipart/form-data')) return next();
  const p = req.path;
  let schema = null;
  if (req.method === 'POST') {
    if (p === '/planteurs') schema = 'planteurCreate';
    else if (/^\/planteurs\/\d+$/.test(p)) schema = 'planteurUpdate';
    else if (/^\/planteurs\/\d+\/(supprimer|reactiver|supprimer-definitivement)$/.test(p) || /^\/pesees\/\d+\/supprimer$/.test(p) || /^\/informations\/\d+\/supprimer$/.test(p) || /^\/actualites\/sources\/\d+\/(toggle|supprimer)$/.test(p) || /^\/actualites\/manuelles\/\d+\/supprimer$/.test(p)) schema = 'csrfOnly';
    else if (p === '/mois/prix') schema = 'prix';
    else if (p === '/mois/pesee') schema = 'pesee';
    else if (p === '/actualites/sources') schema = 'actualiteSource';
    else if (p === '/actualites/manuelles') schema = 'actualiteManuelle';
  }
  return schema ? validateBody(schema)(req, res, next) : next();
});

const nomPropre = v => String(v || '').trim().replace(/\s+/g, ' ').toLocaleUpperCase('fr-FR');
const trier = rows => rows.sort((a,b) => String(a.nom || '').localeCompare(String(b.nom || ''),'fr',{sensitivity:'base',ignorePunctuation:true}) || String(a.prenoms || '').localeCompare(String(b.prenoms || ''),'fr',{sensitivity:'base',ignorePunctuation:true}));
const complet = p => (String(p.nom || '') + ' ' + String(p.prenoms || '')).trim();
const q = async (sql, values=[]) => db.query(sql, values);

async function calculerRecap(periode) {
  const pr = await q('SELECT prix_kg FROM prix_mois WHERE periode = $1',[periode]);
  const prixKg = pr.rows[0] ? Number(pr.rows[0].prix_kg) : null;
  const result = await q("SELECT p.id AS planteur_id, (p.nom || ' ' || p.prenoms) AS nom_complet, p.contact, p.contact_paiement, p.moyen_paiement, COUNT(pz.id)::int AS nb_pesees, COALESCE(SUM(pz.poids_kg),0)::float AS poids_total FROM planteurs p JOIN pesees pz ON pz.planteur_id=p.id AND pz.periode=$1 WHERE p.statut='actif' GROUP BY p.id",[periode]);
  const lignes = result.rows.map(l => ({...l, montant: prixKg ? Number(l.poids_total)*prixKg : 0}));
  lignes.sort((a,b)=>String(a.nom_complet).localeCompare(String(b.nom_complet),'fr',{sensitivity:'base',ignorePunctuation:true}));
  const totaux = lignes.reduce((a,l)=>({nb_pesees:a.nb_pesees+Number(l.nb_pesees),poids_total:a.poids_total+Number(l.poids_total),montant:a.montant+l.montant}),{nb_pesees:0,poids_total:0,montant:0});
  return {prixKg,lignes,totaux};
}
async function construireHistorique() {
  const r=await q('SELECT DISTINCT periode FROM pesees ORDER BY periode DESC');
  const periodes=r.rows.map(x=>x.periode), lignesHistorique=[];
  for (const periode of periodes) {
    const {prixKg,lignes,totaux}=await calculerRecap(periode);
    lignesHistorique.push({periode,libellePeriode:formaterPeriode(periode),prixKg,nbPlanteurs:lignes.length,nbPesees:totaux.nb_pesees,poidsTotal:totaux.poids_total,montantTotal:totaux.montant});
  }
  const totauxGeneraux=lignesHistorique.reduce((a,l)=>({nbPesees:a.nbPesees+l.nbPesees,poidsTotal:a.poidsTotal+l.poidsTotal,montantTotal:a.montantTotal+l.montantTotal}),{nbPesees:0,poidsTotal:0,montantTotal:0});
  return {periodes,lignesHistorique,totauxGeneraux};
}

// Tableau de bord
router.get('/', async (req,res,next)=>{try{
  const periode=req.query.periode || periodeCourante(), recap=await calculerRecap(periode);
  const n=await q("SELECT COUNT(*)::int AS n FROM planteurs WHERE statut='actif'");
  const p=await q("SELECT pz.date_pesee,pz.poids_kg,(p.nom || ' ' || p.prenoms) AS nom_complet FROM pesees pz JOIN planteurs p ON p.id=pz.planteur_id WHERE p.statut='actif' ORDER BY pz.date_pesee,pz.id");
  res.render('admin/dashboard',{adminNom:req.session.adminNom,periode,...recap,nbPlanteursActifs:n.rows[0].n,toutesLesPesees:p.rows});
}catch(e){next(e);}});

// Planteurs
router.get('/planteurs',async(req,res,next)=>{try{
  const search=String(req.query.q||'').trim().toLocaleUpperCase('fr-FR');
  const r=search?await q("SELECT * FROM planteurs WHERE statut='actif' AND (nom ILIKE $1 OR prenoms ILIKE $1 OR identifiant ILIKE $1)",['%'+search+'%']):await q("SELECT * FROM planteurs WHERE statut='actif'");
  const c=await q("SELECT COUNT(*)::int AS n FROM planteurs WHERE statut='inactif'");
  res.render('admin/planteurs',{adminNom:req.session.adminNom,planteurs:trier(r.rows),q:search,message:req.query.message||null,nbCorbeille:c.rows[0].n});
}catch(e){next(e);}});
router.get('/planteurs/nouveau',(req,res)=>res.render('admin/planteur-form',{adminNom:req.session.adminNom,planteur:null,erreur:null}));
router.post('/planteurs',async(req,res,next)=>{try{
  const {contact,contact_paiement,moyen_paiement}=req.body, nom=nomPropre(req.body.nom), prenoms=nomPropre(req.body.prenoms);
  if(!nom||!prenoms)return res.render('admin/planteur-form',{adminNom:req.session.adminNom,planteur:{...req.body,nom,prenoms},erreur:'Nom et prenoms sont obligatoires.'});
  const ex=await q('SELECT identifiant FROM planteurs'); const identifiant=genererIdentifiant(nom,prenoms,new Set(ex.rows.map(x=>x.identifiant)));
  const mdp=genererMotDePasseTemporaire(), hash=await bcrypt.hash(mdp,10);
  await q('INSERT INTO planteurs(nom,prenoms,contact,contact_paiement,moyen_paiement,identifiant,mot_de_passe_hash) VALUES($1,$2,$3,$4,$5,$6,$7)',[nom,prenoms,contact||null,contact_paiement||null,moyen_paiement||null,identifiant,hash]);
  if(contact) await envoyerIdentifiantsParSms(contact,identifiant,mdp);
  res.redirect('/admin/planteurs?message='+encodeURIComponent('Planteur créé. Identifiant: '+identifiant+' / Mot de passe temporaire: '+mdp));
}catch(e){next(e);}});
router.get('/planteurs/:id/modifier',async(req,res,next)=>{try{const r=await q('SELECT * FROM planteurs WHERE id=$1',[req.params.id]);if(!r.rows[0])return res.redirect('/admin/planteurs');res.render('admin/planteur-form',{adminNom:req.session.adminNom,planteur:r.rows[0],erreur:null});}catch(e){next(e);}});
router.post('/planteurs/:id',async(req,res,next)=>{try{const {contact,contact_paiement,moyen_paiement}=req.body;await q('UPDATE planteurs SET nom=$1,prenoms=$2,contact=$3,contact_paiement=$4,moyen_paiement=$5 WHERE id=$6',[nomPropre(req.body.nom),nomPropre(req.body.prenoms),contact||null,contact_paiement||null,moyen_paiement||null,req.params.id]);res.redirect('/admin/planteurs?message=Planteur mis à jour.');}catch(e){next(e);}});
router.post('/planteurs/:id/supprimer',async(req,res,next)=>{try{await q("UPDATE planteurs SET statut='inactif',supprime_le=CURRENT_TIMESTAMP WHERE id=$1",[req.params.id]);res.redirect('/admin/planteurs?message=Planteur déplacé vers la corbeille.');}catch(e){next(e);}});
router.post('/planteurs/:id/reactiver',async(req,res,next)=>{try{await q("UPDATE planteurs SET statut='actif',supprime_le=NULL WHERE id=$1",[req.params.id]);res.redirect('/admin/corbeille?message=Planteur restauré.');}catch(e){next(e);}});
router.get('/corbeille',async(req,res,next)=>{try{const r=await q("SELECT * FROM planteurs WHERE statut='inactif' ORDER BY supprime_le DESC");res.render('admin/corbeille',{adminNom:req.session.adminNom,planteurs:r.rows,message:req.query.message||null,erreur:req.query.erreur||null});}catch(e){next(e);}});
router.post('/planteurs/:id/supprimer-definitivement',async(req,res,next)=>{try{
  const r=await q('SELECT * FROM planteurs WHERE id=$1',[req.params.id]), p=r.rows[0];
  if(!p||p.statut!=='inactif')return res.redirect('/admin/corbeille?erreur='+encodeURIComponent('Ce planteur doit d’abord être dans la corbeille.'));
  const c=await q('SELECT COUNT(*)::int AS n FROM pesees WHERE planteur_id=$1',[req.params.id]);
  if(c.rows[0].n>0)return res.redirect('/admin/corbeille?erreur='+encodeURIComponent('Suppression définitive impossible : historique de pesées présent.'));
  await q('DELETE FROM planteurs WHERE id=$1',[req.params.id]);res.redirect('/admin/corbeille?message='+encodeURIComponent('Planteur supprimé définitivement.'));
}catch(e){next(e);}});

// Saisie mensuelle et pesées
router.get('/mois',async(req,res,next)=>{try{
  const periode=req.query.periode||periodeCourante(), pr=await q('SELECT prix_kg FROM prix_mois WHERE periode=$1',[periode]);
  const ps=await q("SELECT * FROM planteurs WHERE statut='actif'"), pes=await q("SELECT pz.*,(p.nom || ' ' || p.prenoms) AS nom_complet FROM pesees pz JOIN planteurs p ON p.id=pz.planteur_id WHERE pz.periode=$1 ORDER BY pz.date_pesee DESC",[periode]);
  res.render('admin/mois',{adminNom:req.session.adminNom,periode,prixKg:pr.rows[0]?pr.rows[0].prix_kg:'',planteurs:trier(ps.rows),pesees:pes.rows,planteursPesesIds:new Set(pes.rows.map(x=>x.planteur_id)),message:req.query.message||null});
}catch(e){next(e);}});
router.post('/mois/prix',async(req,res,next)=>{try{const {periode,prix_kg}=req.body;await q('INSERT INTO prix_mois(periode,prix_kg) VALUES($1,$2) ON CONFLICT(periode) DO UPDATE SET prix_kg=EXCLUDED.prix_kg',[periode,parseFloat(prix_kg)]);res.redirect('/admin/mois?periode='+encodeURIComponent(periode)+'&message='+encodeURIComponent('Prix du kg enregistré.'));}catch(e){next(e);}});
router.post('/mois/pesee',async(req,res,next)=>{try{
  const {periode,planteur_id,date_pesee,poids_kg}=req.body, poids=parseFloat(poids_kg);
  if(!planteur_id||!poids||poids<=0)return res.redirect('/admin/mois?periode='+encodeURIComponent(periode)+'&message=Poids%20invalide.');
  const ex=await q('SELECT id FROM pesees WHERE planteur_id=$1 AND periode=$2',[planteur_id,periode]);
  if(ex.rows[0])return res.redirect('/admin/mois?periode='+encodeURIComponent(periode)+'&message='+encodeURIComponent('Ce planteur a déjà été pesé ce mois.'));
  await q('INSERT INTO pesees(planteur_id,periode,date_pesee,poids_kg) VALUES($1,$2,$3,$4)',[planteur_id,periode,date_pesee||new Date().toISOString().slice(0,10),poids]);
  res.redirect('/admin/mois?periode='+encodeURIComponent(periode)+'&message=Pesée%20enregistrée.');
}catch(e){next(e);}});
router.post('/pesees/:id/supprimer',async(req,res,next)=>{try{const r=await q('DELETE FROM pesees WHERE id=$1 RETURNING periode',[req.params.id]);res.redirect('/admin/mois?periode='+encodeURIComponent(r.rows[0]?.periode||'')+'&message=Pesée%20supprimée.');}catch(e){next(e);}});
router.post('/pesees/:id/modifier',async(req,res,next)=>{try{
  const poids=parseFloat(req.body.poids_kg);if(!poids||poids<=0){const p=await q('SELECT periode FROM pesees WHERE id=$1',[req.params.id]);return res.redirect('/admin/mois?periode='+encodeURIComponent(p.rows[0]?.periode||'')+'&message=Poids%20invalide.');}
  const r=await q('UPDATE pesees SET poids_kg=$1,date_pesee=$2 WHERE id=$3 RETURNING periode',[poids,req.body.date_pesee,req.params.id]);
  res.redirect('/admin/mois?periode='+encodeURIComponent(r.rows[0]?.periode||'')+'&message=Pesée%20modifiée.');
}catch(e){next(e);}});

// Récapitulatif et exports
router.get('/recap',async(req,res,next)=>{try{const periode=req.query.periode||periodeCourante();res.render('admin/recap',{adminNom:req.session.adminNom,periode,...await calculerRecap(periode)});}catch(e){next(e);}});
router.get('/recap/export/excel',async(req,res,next)=>{try{const periode=req.query.periode||periodeCourante(),d=await calculerRecap(periode),b=await genererExcelRecap(periode,d.prixKg||0,d.lignes,d.totaux);res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.setHeader('Content-Disposition','attachment; filename="recap-'+periode+'.xlsx"');res.send(Buffer.from(b));}catch(e){next(e);}});
router.get('/recap/export/excel-simplifie',async(req,res,next)=>{try{const periode=req.query.periode||periodeCourante(),d=await calculerRecap(periode),b=await genererExcelRecapSimplifie(periode,d.lignes);res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.setHeader('Content-Disposition','attachment; filename="contacts-planteurs-'+periode+'.xlsx"');res.send(Buffer.from(b));}catch(e){next(e);}});
router.get('/recap/export/excel-nom-poids',async(req,res,next)=>{try{const periode=req.query.periode||periodeCourante(),d=await calculerRecap(periode),b=await genererExcelRecapNomPoids(periode,d.prixKg||0,d.lignes);res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.setHeader('Content-Disposition','attachment; filename="noms-poids-planteurs-'+periode+'.xlsx"');res.send(Buffer.from(b));}catch(e){next(e);}});
router.get('/recap/export/pdf',async(req,res,next)=>{try{const periode=req.query.periode||periodeCourante(),d=await calculerRecap(periode),b=await genererPdfRecap(periode,d.prixKg||0,d.lignes,d.totaux);res.setHeader('Content-Type','application/pdf');res.setHeader('Content-Disposition','attachment; filename="recap-'+periode+'.pdf"');res.send(b);}catch(e){next(e);}});
router.get('/historique',async(req,res,next)=>{try{res.render('admin/historique',{adminNom:req.session.adminNom,...await construireHistorique()});}catch(e){next(e);}});
router.get('/historique/export/excel',async(req,res,next)=>{try{const d=await construireHistorique(),b=await genererExcelHistorique(d.lignesHistorique,d.totauxGeneraux);res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.setHeader('Content-Disposition','attachment; filename="historique-hevea.xlsx"');res.send(Buffer.from(b));}catch(e){next(e);}});
router.get('/historique/export/pdf',async(req,res,next)=>{try{const d=await construireHistorique(),b=await genererPdfHistorique(d.lignesHistorique,d.totauxGeneraux);res.setHeader('Content-Type','application/pdf');res.setHeader('Content-Disposition','attachment; filename="historique-hevea.pdf"');res.send(b);}catch(e){next(e);}});

// Informations avec pièces jointes
router.get('/informations',async(req,res,next)=>{try{const r=await q('SELECT * FROM informations ORDER BY cree_le DESC');res.render('admin/informations',{adminNom:req.session.adminNom,informations:r.rows,message:req.query.message||null,erreur:req.query.erreur||null});}catch(e){next(e);}});
router.post('/informations',(req,res,next)=>{upload.single('fichier')(req,res,err=>{if(err)return res.redirect('/admin/informations?erreur='+encodeURIComponent(err.message));if(!verifieToken(req)){if(req.file)fs.unlink(req.file.path,()=>{});return res.status(403).send('Session invalide. Rechargez la page.');}validateMultipartBody(req,res,next);});},async(req,res,next)=>{try{
  const {titre,contenu}=req.body;if(!titre||!titre.trim()){if(req.file)fs.unlink(req.file.path,()=>{});return res.redirect('/admin/informations?erreur='+encodeURIComponent('Le titre est obligatoire.'));}
  const f=req.file;await q('INSERT INTO informations(titre,contenu,fichier_nom,fichier_type,fichier_mime) VALUES($1,$2,$3,$4,$5)',[titre.trim(),contenu?contenu.trim():null,f?f.filename:null,f?typeDepuisMime(f.mimetype):null,f?f.mimetype:null]);
  res.redirect('/admin/informations?message='+encodeURIComponent('Information publiée.'));
}catch(e){if(req.file)fs.unlink(req.file.path,()=>{});next(e);}});
router.post('/informations/:id/supprimer',async(req,res,next)=>{try{
  const r=await q('DELETE FROM informations WHERE id=$1 RETURNING fichier_nom',[req.params.id]);
  if(r.rows[0]?.fichier_nom){const file=path.join(UPLOAD_DIR,path.basename(r.rows[0].fichier_nom));if(file.startsWith(UPLOAD_DIR))fs.unlink(file,()=>{});}
  res.redirect('/admin/informations?message='+encodeURIComponent('Information supprimée.'));
}catch(e){next(e);}});

// Actualités RSS et publications manuelles
router.get('/actualites',async(req,res,next)=>{try{
  let actualites=[],erreurChargement=null;try{actualites=await recupererActualites({forcerRafraichissement:req.query.rafraichir==='1'});}catch(e){erreurChargement='Impossible de récupérer les actualités pour le moment.';}
  const sources=await etatSources();res.render('admin/actualites',{adminNom:req.session.adminNom,actualites,sources,erreurChargement,message:req.query.message||null,erreur:req.query.erreur||null});
}catch(e){next(e);}});
router.post('/actualites/sources',async(req,res,next)=>{try{
  const {nom,url}=req.body;if(!nom?.trim()||!url?.trim())return res.redirect('/admin/actualites?erreur='+encodeURIComponent('Le nom et l’URL du flux sont obligatoires.'));
  let u;try{u=new URL(url.trim());if(!['http:','https:'].includes(u.protocol))throw new Error();}catch{return res.redirect('/admin/actualites?erreur=URL%20de%20flux%20invalide.');}
  await q('INSERT INTO actualites_sources(nom,url) VALUES($1,$2)',[nom.trim(),u.toString()]);res.redirect('/admin/actualites?message='+encodeURIComponent('Source ajoutée.'));
}catch(e){next(e);}});
router.post('/actualites/sources/:id/toggle',async(req,res,next)=>{try{await q('UPDATE actualites_sources SET actif=CASE WHEN actif=1 THEN 0 ELSE 1 END WHERE id=$1',[req.params.id]);res.redirect('/admin/actualites');}catch(e){next(e);}});
router.post('/actualites/sources/:id/supprimer',async(req,res,next)=>{try{await q('DELETE FROM actualites_sources WHERE id=$1',[req.params.id]);res.redirect('/admin/actualites?message='+encodeURIComponent('Source supprimée.'));}catch(e){next(e);}});
router.post('/actualites/manuelles',async(req,res,next)=>{try{
  const {titre,resume,lien}=req.body;if(!titre?.trim())return res.redirect('/admin/actualites?erreur='+encodeURIComponent('Le titre est obligatoire.'));
  let lienValide=null;if(lien?.trim()){try{const u=new URL(lien.trim());if(!['http:','https:'].includes(u.protocol))throw new Error();lienValide=u.toString();}catch{return res.redirect('/admin/actualites?erreur=Lien%20invalide.');}}
  await q('INSERT INTO actualites_manuelles(titre,resume,lien) VALUES($1,$2,$3)',[titre.trim(),resume?resume.trim():null,lienValide]);res.redirect('/admin/actualites?message='+encodeURIComponent('Actualité publiée.'));
}catch(e){next(e);}});
router.post('/actualites/manuelles/:id/supprimer',async(req,res,next)=>{try{await q('DELETE FROM actualites_manuelles WHERE id=$1',[req.params.id]);res.redirect('/admin/actualites?message='+encodeURIComponent('Actualité supprimée.'));}catch(e){next(e);}});

module.exports=router;
