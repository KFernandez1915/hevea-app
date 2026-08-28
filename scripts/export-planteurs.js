const { DatabaseSync } = require('node:sqlite');
const ExcelJS = require('exceljs');
const path = require('path');

const dbPath = path.join(__dirname, '..', 'data', 'hevea.db');
const db = new DatabaseSync(dbPath, { open: true, readOnly: true });

async function exporter() {
  const planteurs = db.prepare("SELECT nom, prenoms, contact, moyen_paiement FROM planteurs WHERE statut = 'actif' ORDER BY nom, prenoms").all();
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Planteurs');
  ws.columns = [
    { header: 'N°', key: 'numero', width: 8 },
    { header: 'Nom et Prenoms', key: 'nom_complet', width: 45 },
    { header: 'Contact', key: 'contact', width: 20 },
    { header: 'Moyen de paiement', key: 'moyen_paiement', width: 22 },
  ];
  ws.getRow(1).font = { bold: true };
  planteurs.forEach((p, i) => ws.addRow({ numero: i + 1, nom_complet: p.nom + ' ' + p.prenoms, contact: p.contact, moyen_paiement: p.moyen_paiement }));
  const outPath = path.join(process.env.USERPROFILE || process.env.HOME || '', 'Desktop', 'liste-planteurs-v2.xlsx');
  await wb.xlsx.writeFile(outPath);
  console.log(planteurs.length + ' planteurs exportes vers ' + outPath);
  db.close();
}

exporter().catch(e => { console.error(e); process.exit(1); });
