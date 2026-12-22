const RSSParser = require('rss-parser');
const db = require('../db-postgres');

const parser = new RSSParser({ timeout: 8000 });
const DUREE_CACHE_MS = 45 * 60 * 1000;
let cache = { items: null, recupereLe: 0 };

function nettoyerTexte(texte) {
  if (!texte) return '';
  return texte.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

function tronquer(texte, longueur) {
  if (!texte || texte.length <= longueur) return texte;
  return texte.slice(0, longueur).replace(/\s+\S*$/, '') + '…';
}

async function recupererUneSource(source) {
  try {
    const flux = await parser.parseURL(source.url);
    return (flux.items || []).slice(0, 12).map((item) => ({
      titre: nettoyerTexte(item.title) || 'Sans titre',
      resume: tronquer(nettoyerTexte(item.contentSnippet || item.content || item.summary || ''), 220),
      lien: item.link || null,
      source: source.nom,
      date: item.isoDate || item.pubDate || null,
      type: 'rss',
    }));
  } catch (err) {
    console.warn(`[actualites] Echec recuperation source "${source.nom}" (${source.url}) : ${err.message}`);
    return null;
  }
}

async function recupererItemsRss({ forcerRafraichissement = false } = {}) {
  const maintenant = Date.now();
  if (!forcerRafraichissement && cache.items && maintenant - cache.recupereLe < DUREE_CACHE_MS) {
    return cache.items;
  }

  const resultat = await db.query('SELECT * FROM actualites_sources WHERE actif = 1 ORDER BY id');
  const resultats = await Promise.all(resultat.rows.map(recupererUneSource));
  const itemsRss = resultats.filter((r) => r !== null).flat();
  if (itemsRss.length === 0 && cache.items) return cache.items;

  cache = { items: itemsRss, recupereLe: maintenant };
  return itemsRss;
}

async function recupererActualites({ forcerRafraichissement = false } = {}) {
  const itemsRss = await recupererItemsRss({ forcerRafraichissement });
  const resultat = await db.query('SELECT * FROM actualites_manuelles ORDER BY cree_le DESC');
  const manuelles = resultat.rows.map((m) => ({
    titre: m.titre,
    resume: m.resume || '',
    lien: m.lien || null,
    source: 'Publication de l\'association',
    date: m.cree_le,
    type: 'manuel',
  }));

  return [...itemsRss, ...manuelles].sort((a, b) => {
    const da = a.date ? new Date(a.date).getTime() : 0;
    const db_ = b.date ? new Date(b.date).getTime() : 0;
    return db_ - da;
  });
}

async function etatSources() {
  const resultat = await db.query('SELECT * FROM actualites_sources ORDER BY cree_le DESC');
  return resultat.rows;
}

module.exports = { recupererActualites, etatSources };
